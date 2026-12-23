import { sendEmail } from '../services/resend-service.ts';
type Confirmation = {
  product: string;
  language: 'fr' | 'en';
  recipient: string;
  reference: string;
  access: string;
};
type Message = Pick<Parameters<typeof sendEmail>[0], 'subject' | 'html' | 'attachments'>;
export class ConfirmationService {
  constructor(
    private templates: Record<string, (event: Confirmation) => Message | Promise<Message>>,
    private send = sendEmail,
  ) {}
  async handle(event: Confirmation) {
    const render = this.templates[event.product];
    if (!render) throw Error('UNSUPPORTED_PRODUCT');
    return this.send({
      to: event.recipient,
      idempotencyKey: event.product + '-order/' + event.reference,
      ...(await render(event)),
    });
  }
}
