import { PushTransport, type PushMessage, type PushOutcome, type PushTarget } from '../push.types';

export interface CapturedPush extends PushTarget {
  message: PushMessage;
  outcome: PushOutcome;
}

/**
 * Test transport: records every push and answers `delivered`, unless a test scripted another
 * outcome for a token (`respond`).
 */
export class MemoryPushTransport extends PushTransport {
  readonly name = 'memory';
  readonly sent: CapturedPush[] = [];
  private readonly scripted = new Map<string, PushOutcome>();

  send(target: PushTarget, message: PushMessage): Promise<PushOutcome> {
    const outcome = this.scripted.get(target.token) ?? 'delivered';
    this.sent.push({ ...target, message, outcome });
    if (this.sent.length > 1_000) this.sent.splice(0, this.sent.length - 1_000);
    return Promise.resolve(outcome);
  }

  /** Makes every later push to `token` end with `outcome` (until changed). */
  respond(token: string, outcome: PushOutcome): void {
    this.scripted.set(token, outcome);
  }

  to(token: string): CapturedPush[] {
    return this.sent.filter((push) => push.token === token);
  }
}
