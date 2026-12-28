import type { PinoLogger } from 'nestjs-pino';

import { PushTransport, type PushMessage, type PushOutcome, type PushTarget } from '../push.types';

/**
 * Development transport: logs pushes instead of sending them. The device token is a credential
 * for that device and is never logged.
 */
export class LogPushTransport extends PushTransport {
  readonly name = 'log';

  constructor(private readonly logger: PinoLogger) {
    super();
  }

  send(target: PushTarget, message: PushMessage): Promise<PushOutcome> {
    this.logger.info(
      { event: 'push', platform: target.platform, ...message },
      'Push not sent (PUSH_TRANSPORT=log)',
    );
    return Promise.resolve('delivered');
  }
}
