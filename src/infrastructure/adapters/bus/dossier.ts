import type { BusOrder } from '../../../application/bus/contracts.ts';

// Internal carrier response only. Never accept a URL from a booking request.
export type CarrierDocument = { kind: 'pdf' | 'page'; template: string; expiresAt?: number };
export function carrierUrl(provider: string, doc: CarrierDocument, travelCode: string, now: number) {
  const origin = process.env['BUS_' + provider.toUpperCase().replaceAll('-', '_') + '_DOCUMENT_ORIGIN'];
  if (!/^[A-Za-z0-9_-]{6,128}$/.test(travelCode) || doc.template.split('{travelCode}').length !== 2)
    throw Error('CARRIER_CODE_INVALID');
  const url = new URL(doc.template.replace('{travelCode}', encodeURIComponent(travelCode)));
  if (
    !origin ||
    url.protocol !== 'https:' ||
    url.origin !== origin ||
    url.username ||
    url.password ||
    url.hash ||
    !(url.pathname + url.search).includes(travelCode) ||
    (doc.kind !== 'page' && doc.kind !== 'pdf') ||
    (doc.expiresAt !== undefined && (!Number.isSafeInteger(doc.expiresAt) || doc.expiresAt <= now))
  )
    throw Error('CARRIER_DOCUMENT_UNAVAILABLE');
  return url;
}
export function sandboxDocument(): CarrierDocument | undefined {
  const kind = process.env.BUS_SANDBOX_DOCUMENT_KIND;
  const template = process.env.BUS_SANDBOX_DOCUMENT_TEMPLATE;
  if (!kind && !template) return;
  // Validate at delivery so a bad document configuration never rolls back a paid ticket.
  return { kind: kind as CarrierDocument['kind'], template: template ?? '' };
}
const maxBytes = 5 * 1024 * 1024;
export async function downloadPdf(url: URL) {
  const response = await fetch(url, {
    headers: { accept: 'application/pdf' },
    credentials: 'omit',
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
  });
  if (
    response.status !== 200 ||
    !response.body ||
    response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/pdf' ||
    Number(response.headers.get('content-length')) > maxBytes
  ) {
    await response.body?.cancel();
    throw Error('CARRIER_DOCUMENT_REJECTED');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes) {
        await reader.cancel();
        throw Error('CARRIER_DOCUMENT_TOO_LARGE');
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  const file = Buffer.concat(chunks);
  if (!file.subarray(0, 5).equals(Buffer.from('%PDF-')) || !file.subarray(-1024).includes('%%EOF'))
    throw Error('CARRIER_DOCUMENT_INVALID');
  return file;
}
export function tripDetails(o: BusOrder, lang: 'fr' | 'en') {
  const locale = lang === 'fr' ? 'fr-FR' : 'en-GB';
  const time = new Intl.DateTimeFormat(locale, {
    timeZone: o.query.country==='LB'?'Asia/Beirut':o.query.country==='FR'?'Europe/Paris':'Africa/Brazzaville',
    dateStyle: 'long',
    timeStyle: 'short',
  });
  const d = o.departure;
  return {
    from: [o.query.origin, d.boardingPoint].filter(Boolean).join(' · '),
    to: [o.query.destination, d.arrivalPoint].filter(Boolean).join(' · '),
    departure: time.format(new Date(d.departureTime)),
    arrival: time.format(new Date(d.arrivalTime)),
    total: new Intl.NumberFormat(locale).format(d.totalPrice) + ' ' + d.currency,
  };
}

// Fixed-format, one page per issued ticket. All dynamic strings are hex operands,
// never PDF instructions. Keep a UTF-8 itinerary for names outside WinAnsi.
function printable(value: string) {
  return value
    .normalize('NFC')
    .replace(/[\u202f\u00a0]/g, ' ')
    .replaceAll('’', "'")
    .replaceAll('œ', '\x9c')
    .replaceAll('Œ', '\x8c');
}
function pdf(pages: string[][]) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>',
  ];
  const ids: string[] = [];
  for (const lines of pages) {
    const id = objects.length + 1;
    ids.push(id + ' 0 R');
    const commands = ['0.14 0.08 0.28 rg 0 713 595 129 re f', '0.95 0.94 1 rg 34 496 527 122 re f'];
    const rows = [
      [787, 15],
      [747, 20],
      [661, 11],
      [635, 19],
      [588, 11],
      [559, 17],
      [529, 13],
      [458, 11],
      [429, 17],
      [401, 13],
      [351, 11],
      [323, 16],
      [274, 11],
      [248, 13],
      [190, 11],
      [165, 12],
      [112, 12],
      [66, 11],
    ];
    lines.forEach((value, i) => {
      const [y, desired] = rows[i];
      const text = Buffer.from(printable(value), 'latin1');
      const size = Math.min(desired, Math.floor(48000 / Math.max(1, text.length)) / 100);
      const color = i < 2 ? '1 1 1' : desired === 11 ? '0.34 0.18 0.65' : '0.14 0.08 0.28';
      commands.push(
        color +
          ' rg BT /F' +
          (desired >= 15 ? 2 : 1) +
          ' ' +
          size +
          ' Tf 50 ' +
          y +
          ' Td <' +
          text.toString('hex') +
          '> Tj ET',
      );
    });
    const stream = commands.join('\n') + '\n';
    objects.push(
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ' +
        (id + 1) +
        ' 0 R >>',
      '<< /Length ' + stream.length + ' >>\nstream\n' + stream + 'endstream',
    );
  }
  objects[1] = '<< /Type /Pages /Count ' + ids.length + ' /Kids [' + ids.join(' ') + '] >>';
  let output = '%PDF-1.4\n';
  const offsets = ['0000000000 65535 f '];
  objects.forEach((obj, i) => {
    offsets.push(String(output.length).padStart(10, '0') + ' 00000 n ');
    output += i + 1 + ' 0 obj\n' + obj + '\nendobj\n';
  });
  return Buffer.from(
    output +
      'xref\n0 ' +
      offsets.length +
      '\n' +
      offsets.join('\n') +
      '\ntrailer\n<< /Size ' +
      offsets.length +
      ' /Root 1 0 R >>\nstartxref\n' +
      output.length +
      '\n%%EOF\n',
    'ascii',
  );
}
export function localDossier(o: BusOrder, reference: string, language: 'fr' | 'en') {
  const fr = language === 'fr';
  const t = tripDetails(o, language);
  const pages = o.tickets.map((ticket, i) => [
    'KONEKTAG   /   BUS         ' + (i + 1) + ' / ' + o.tickets.length,
    (fr ? 'Dossier de voyage' : 'Travel confirmation') + (o.publicWeb ? '' : ' · TEST'),
    fr ? 'VOYAGEUR' : 'PASSENGER',
    ticket.passenger,
    o.query.country ? (fr ? 'DÉPART · HEURE LOCALE' : 'DEPARTURE · LOCAL TIME') : fr ? 'DÉPART · HEURE DU CONGO' : 'DEPARTURE · CONGO TIME',
    t.from,
    t.departure,
    o.query.country ? (fr ? 'ARRIVÉE · HEURE LOCALE' : 'ARRIVAL · LOCAL TIME') : fr ? 'ARRIVÉE · HEURE DU CONGO' : 'ARRIVAL · CONGO TIME',
    t.to,
    t.arrival,
    fr ? 'TRANSPORTEUR' : 'CARRIER',
    o.departure.carrier,
    fr ? 'BILLET' : 'TICKET',
    reference.split('~')[0] + '~' + ticket.reference,
    fr ? 'COMMANDE' : 'ORDER',
    reference,
    (fr ? 'Total de la commande · ' : 'Order total · ') + t.total,
    fr
      ? 'Simulation uniquement. Ce document ne permet pas de voyager.'
      : 'Simulation only. This document is not valid for travel.',
  ]);
  if (pages.some((lines) => lines.some((line) => /[^\x00-\xff]/u.test(printable(line)))))
    return { format: 'txt', bytes: Buffer.from(pages.map((page) => page.join('\n')).join('\n\n')) };
  return { format: 'pdf', bytes: pdf(pages) };
}
