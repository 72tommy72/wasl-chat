import type { MailTransport, OutgoingMail } from '../mail.types';

export interface CapturedMail extends OutgoingMail {
  from: string;
}

/** Test transport: keeps emails in memory so tests can read links and tokens. */
export class MemoryMailTransport implements MailTransport {
  readonly name = 'memory';
  readonly sent: CapturedMail[] = [];

  send(mail: OutgoingMail, from: string): Promise<void> {
    this.sent.push({ ...mail, from });
    return Promise.resolve();
  }

  clear(): void {
    this.sent.length = 0;
  }

  /** Emails are dispatched asynchronously; waits until one matching the predicate arrives. */
  async waitFor(
    predicate: (mail: CapturedMail) => boolean,
    timeoutMs = 3_000,
  ): Promise<CapturedMail> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = this.sent.find(predicate);
      if (found !== undefined) return found;
      if (Date.now() > deadline) throw new Error('Expected email was not sent');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}
