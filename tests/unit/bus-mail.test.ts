import { carrierUrl, localDossier } from '../../src/infrastructure/adapters/bus/dossier.ts';
import { fixture } from './booking-fixture.ts';
import { it, expect, vi } from 'vitest';
import { BusProviders } from '../../src/application/bus/providers.ts';
import type { sendEmail } from '../../src/application/services/resend-service.ts';
import { journey } from '../../src/api/bus-journey.ts';
import { createContext } from '../../src/api/http.ts';
const names = ['Alice', 'Maria', 'Jean'];
const contact = { email: 'test@example.invalid', account: false };
const q = {
  origin: 'Pointe-Noire',
  destination: 'Brazzaville',
  date: '2099-12-29',
  travelers: 3,
  scenario: 'success' as const,
};
const owner = 'a'.repeat(64);
async function setup(send: typeof sendEmail) {
  let time = Date.now();
  const provider = fixture(':memory:', () => time, send);
  const r = new BusProviders([provider]);
  const h = await r.hold(owner, q, (await r.search(q)).departures[0].reference, false);
  return { r, provider, h, expire: () => (time = Date.parse('2100-01-02')) };
}
it('commits before sending and gives guest link access only to the selected order', async () => {
  const send = vi.fn<typeof sendEmail>().mockResolvedValue(true);
  const { r, h, expire, provider } = await setup(send);
  let committed = false;
  send.mockImplementation(async () => {
    committed = (await r.trips(owner)).upcoming[0].tickets.length === 3;
    return true;
  });
  await r.confirm(owner, h.holdReference, names, contact);
  await provider.deliverPending();
  const order = await r.confirm(owner, h.holdReference, names, contact);
  expect(committed).toBe(true);
  expect(order.emailStatus).toBe('sent');
  expect(await r.confirm(owner, h.holdReference, names, contact)).toEqual(order);
  expect(await r.retry(owner, h.holdReference)).toBe('sent');
  expect(send).toHaveBeenCalledTimes(1);
  const mail = send.mock.calls[0][0];
  expect(mail.to).toBe(contact.email);
  expect(mail.subject).toContain('Vos billets de bus sont confirmés');
  expect(mail.attachments).toHaveLength(1);
  expect(mail.attachments![0].contentType).toBe('application/pdf');
  const pdf = Buffer.from(mail.attachments![0].content, 'base64').toString('ascii');
  expect(pdf).toContain('/Count 3');
  for (const name of names) expect(pdf).toContain(Buffer.from(name).toString('hex'));
  expect(pdf).not.toContain('VOY-');
  for (const text of [
    order.orderReference,
    q.origin,
    q.destination,
    'Voir mes billets',
    '07:00',
    'voyageurs : 3',
  ])
    expect(mail.html).toContain(text);
  const token = mail.html.split('/billets/#')[1].split('"')[0];
  expect(JSON.stringify(order)).not.toContain(token);
  expect((await r.tickets('another', token)).tickets).toEqual(order.tickets);
  await expect(r.tickets(owner, order.orderReference)).rejects.toMatchObject({ status: 404 });
  await expect(r.tickets(owner, token + 'x')).rejects.toMatchObject({ status: 404 });
  expire();
  await expect(r.tickets(owner, token)).rejects.toMatchObject({ status: 404 });
  provider.close();
});
it('keeps orders on failure, retries only explicitly and binds account links to their owner', async () => {
  const send = vi.fn<typeof sendEmail>().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(true);
  const { r, h, provider } = await setup(send);
  const confirm = () => r.confirm(owner, h.holdReference, names, { ...contact, account: true });
  await confirm();
  await provider.deliverPending();
  const order = await confirm();
  expect(order.emailStatus).toBe('failed');
  expect((await r.trips(owner)).upcoming).toEqual([order]);
  expect(await confirm()).toEqual(order);
  await expect(r.retry('someone', h.holdReference)).rejects.toMatchObject({ status: 404 });
  expect(send).toHaveBeenCalledTimes(1);
  await Promise.all([r.retry(owner, h.holdReference), r.retry(owner, h.holdReference)]);
  expect(send).toHaveBeenCalledTimes(1);
  await provider.deliverPending();
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[0]).toEqual(send.mock.calls[1]);
  const token = send.mock.calls[1][0].html.split('/billets/#')[1].split('"')[0];
  await expect(r.tickets('another', token)).rejects.toMatchObject({ status: 403 });
  expect((await r.tickets(owner, token)).orderReference).toBe(order.orderReference);
  expect((await confirm()).emailStatus).toBe('sent');
  expect(send).toHaveBeenCalledTimes(2);
  provider.close();
});
it('rejects invalid addresses and reference-only ticket access at the HTTP boundary', async () => {
  const send = vi.fn<typeof sendEmail>().mockResolvedValue(true);
  const { r, h, provider } = await setup(send);
  const post = (op: 'orders' | 'tickets' | 'retry', data: unknown) =>
    journey(
      op,
      async () => r,
    )(
      createContext(
        new Request('https://api.test/api/public/bus/' + op, {
          method: 'POST',
          headers: { 'x-bus-owner': owner },
          body: JSON.stringify(data),
        }),
      ),
    );
  expect(
    (await post('orders', { checkoutRequired: true, holdReference: h.holdReference, passengers: names, email: 'invalid' })).status,
  ).toBe(400);
  expect(send).not.toHaveBeenCalled();
  const data = { checkoutRequired: true, holdReference: h.holdReference, passengers: names, email: contact.email };
  expect((await post('orders', { ...data, site: 'OTHER' })).status).toBe(400);
  const res = await Promise.all([post('orders', data), post('orders', data)]);
  await provider.deliverPending();
  const order = (await res[0].json()) as any;
  expect(((await res[1].json()) as any).orderReference).toBe(order.orderReference);
  expect(send).toHaveBeenCalledTimes(1);
  expect((await post('tickets', { orderReference: order.orderReference })).status).toBe(404);
  expect((await post('retry', { holdReference: h.holdReference })).status).toBe(200);
  expect(send).toHaveBeenCalledTimes(1);
  provider.close();
});
for (const kind of ['pdf', 'page'] as const)
  it('uses the carrier travel code for ' + kind + ' after issuance and on retry', async () => {
    const origin = 'https://carrier.example.invalid';
    vi.stubEnv('BUS_SANDBOX_DOCUMENT_KIND', kind);
    vi.stubEnv('BUS_SANDBOX_DOCUMENT_ORIGIN', origin);
    vi.stubEnv('BUS_SANDBOX_DOCUMENT_TEMPLATE', origin + '/voyages/{travelCode}/dossier');
    const send = vi.fn<typeof sendEmail>().mockResolvedValueOnce(false).mockResolvedValue(true);
    const { r, h, provider, expire } = await setup(send);
    try {
      const confirm = () => r.confirm(owner, h.holdReference, names, { ...contact, account: true });
      const order = await confirm();
      const file = localDossier(order, order.orderReference, 'en').bytes;
      const get = vi.fn(async (_url: URL, options: RequestInit) => {
        expect(options.redirect).toBe('error');
        return new Response(new Uint8Array(file), { headers: { 'content-type': 'application/pdf' } });
      });
      vi.stubGlobal('fetch', get);
      if (kind === 'pdf') {
        get.mockResolvedValueOnce(
          new Response('not a document', { headers: { 'content-type': 'text/html' } }),
        );
        await provider.deliverPending();
        expect(send).not.toHaveBeenCalled();
        expect((await confirm()).emailStatus).toBe('failed');
        await r.retry(owner, h.holdReference);
      }
      await provider.deliverPending();
      expect((await confirm()).emailStatus).toBe('failed');
      await r.retry(owner, h.holdReference);
      await provider.deliverPending();
      expect((await confirm()).emailStatus).toBe('sent');
      expect(send.mock.calls[0]).toEqual(send.mock.calls[1]);
      const message = send.mock.calls[1][0];
      expect(message.html).not.toContain('VOY-');
      expect(JSON.stringify(await r.trips(owner))).not.toContain('VOY-');
      const token = message.html.split('/billets/#')[1].split('"')[0];
      await expect(r.tickets('another', token)).rejects.toMatchObject({ status: 403 });
      const folder = await r.tickets(owner, token);
      const url = kind === 'pdf' ? get.mock.calls[0][0].href : folder.carrierPage!;
      expect(url).toMatch(/^https:\/\/carrier\.example\.invalid\/voyages\/VOY-[A-F0-9]{32}\/dossier$/);
      expect(url).not.toContain(order.orderReference.split('~')[1]);
      expect(get).toHaveBeenCalledTimes(kind === 'pdf' ? 2 : 0);
      if (kind === 'pdf') {
        expect(get.mock.calls[1][0].href).toBe(url);
        expect(message.attachments![0].content).toBe(file.toString('base64'));
        expect(folder.carrierPage).toBeUndefined();
      } else {
        expect((await r.tickets(owner, token)).carrierPage).toBe(url);
        expect(message.html).toContain('générer vos documents');
      }
      expect(() =>
        carrierUrl(
          'sandbox',
          { kind, template: 'https://other.invalid/{travelCode}' },
          'VOY-test',
          Date.now(),
        ),
      ).toThrow();
      expect(() =>
        carrierUrl(
          'sandbox',
          { kind, template: origin + '/{travelCode}', expiresAt: 0 },
          'VOY-test',
          Date.now(),
        ),
      ).toThrow();
      expire();
      await expect(r.tickets(owner, token)).rejects.toMatchObject({ status: 404 });
    } finally {
      provider.close();
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });
