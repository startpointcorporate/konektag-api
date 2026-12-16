import { beforeEach, expect, it, vi } from 'vitest';
import { sendMeetingReceipt } from '../../src/application/shared/meeting-receipt.ts';

const send = vi.hoisted(() => vi.fn());
vi.mock('../../src/application/services/resend-service.ts', () => ({ emailService: { send } }));
const info = { id: 'TEST-001', siteKey: 'EUROPE', demo: true, date: '2031-02-13', time: '10:30',
  timezone: 'Europe/Paris', firstName: '<Test>', email: 'visitor@example.test', locale: 'fr' };

beforeEach(() => { send.mockReset().mockResolvedValue(true); });

it.each(['fr','en'])('acknowledges a demo once, without confirming the booking (%s)', async locale => {
  expect(await sendMeetingReceipt({ ...info, locale })).toBe(true);
  expect(send).toHaveBeenCalledTimes(1);
  const [message] = send.mock.calls[0];
  expect(message.to).toBe(info.email);
  expect(message.subject).toContain(locale === 'fr' ? 'demande de démonstration' : 'demo request');
  expect(message.html).toContain(locale === 'fr' ? "pas encore confirmé" : 'not confirmed yet');
  expect(message.html).toContain('10:30 (Europe/Paris)');
  expect(message.html).toContain('&lt;Test&gt;');
  expect(message.idempotencyKey).toBe('meeting-receipt/EUROPE/TEST-001');
  expect(Buffer.from(message.attachments[0].content,'base64').toString()).toContain('STATUS:TENTATIVE');
});

it('keeps ordinary appointments separate and scopes duplicate IDs to their network', async () => {
  await sendMeetingReceipt({ ...info, demo: false });
  await sendMeetingReceipt({ ...info, siteKey: 'KONEKTAG_CG' });
  expect(send.mock.calls[0][0].subject).toContain('demande de rendez-vous');
  expect(send.mock.calls[0][0].idempotencyKey).not.toBe(send.mock.calls[1][0].idempotencyKey);
});
