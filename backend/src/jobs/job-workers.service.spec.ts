import { EventEmitter } from 'node:events';

import type { ConfigService } from '@nestjs/config';
import type { PinoLogger } from 'nestjs-pino';

import type { EnvironmentVariables } from '../config/env.validation';
import type { JobQueues } from './job-queues.service';
import { JobHandlers, JobWorkers } from './job-workers.service';
import { QUEUE_NAMES, SCHEDULES } from './jobs.types';

const workers: { emitter: EventEmitter; close: jest.Mock }[] = [];
jest.mock('bullmq', () => ({
  Worker: jest.fn().mockImplementation(() => {
    const emitter = new EventEmitter();
    const worker = { emitter, close: jest.fn(() => Promise.resolve()) };
    workers.push(worker);
    return Object.assign(emitter, { close: worker.close });
  }),
}));

class FakeConnection extends EventEmitter {
  status = 'connecting';
  readonly disconnect = jest.fn();
  duplicate(): FakeConnection {
    const copy = new FakeConnection();
    copy.status = this.status;
    duplicates.push(copy);
    return copy;
  }
}
let duplicates: FakeConnection[] = [];

function setup() {
  workers.length = 0;
  duplicates = [];
  const connection = new FakeConnection();
  const upsertJobScheduler = jest.fn(() => Promise.resolve({}));
  const queues = {
    connection,
    queue: () => ({ upsertJobScheduler, add: jest.fn() }),
  } as unknown as JobQueues;
  const logger = { setContext: jest.fn(), info: jest.fn(), warn: jest.fn() };
  const config = { get: () => 'test' } as unknown as ConfigService<EnvironmentVariables, true>;
  const service = new JobWorkers(
    queues,
    new JobHandlers(),
    config,
    true,
    logger as unknown as PinoLogger,
  );
  return { service, connection, upsertJobScheduler, logger };
}

describe('JobWorkers', () => {
  it('starts without waiting for Redis, and registers schedules once it is reachable', async () => {
    const { service, connection, upsertJobScheduler } = setup();

    // Redis down at boot: bootstrap completes at once and registers nothing yet.
    service.onApplicationBootstrap();
    expect(workers).toHaveLength(QUEUE_NAMES.length);
    expect(upsertJobScheduler).not.toHaveBeenCalled();

    connection.status = 'ready';
    connection.emit('ready');
    await new Promise(setImmediate);
    expect(upsertJobScheduler).toHaveBeenCalledTimes(SCHEDULES.length);

    // Every reconnect registers them again (idempotent upserts survive a Redis flush).
    connection.emit('ready');
    await new Promise(setImmediate);
    expect(upsertJobScheduler).toHaveBeenCalledTimes(2 * SCHEDULES.length);
  });

  it('logs a worker outage once, and its end once', () => {
    const { service, logger } = setup();
    service.onApplicationBootstrap();
    const first = workers[0];
    const connection = duplicates[0];
    if (first === undefined || connection === undefined) throw new Error('no worker');

    for (let attempt = 0; attempt < 20; attempt++) {
      first.emitter.emit('error', new Error('connect ECONNREFUSED'));
    }
    expect(logger.warn).toHaveBeenCalledTimes(1);
    connection.emit('ready');
    connection.emit('ready');
    expect(logger.info).toHaveBeenCalledWith(
      { queue: QUEUE_NAMES[0] },
      'Worker connection restored',
    );
    expect(
      logger.info.mock.calls.filter(([, message]) => message === 'Worker connection restored'),
    ).toHaveLength(1);
  });

  it('force-closes disconnected workers on shutdown instead of waiting for Redis', async () => {
    const { service } = setup();
    service.onApplicationBootstrap();
    const [connected] = duplicates;
    if (connected === undefined) throw new Error('no connection');
    connected.status = 'ready';

    await service.onApplicationShutdown();

    expect(workers[0]?.close).toHaveBeenCalledWith(false); // graceful: let jobs finish
    expect(workers[1]?.close).toHaveBeenCalledWith(true); // no connection: do not wait
    for (const connection of duplicates) expect(connection.disconnect).toHaveBeenCalled();
  });

  it('does nothing in processes without workers', () => {
    const { connection, upsertJobScheduler } = setup();
    const disabled = new JobWorkers(
      { connection } as unknown as JobQueues,
      new JobHandlers(),
      {} as ConfigService<EnvironmentVariables, true>,
      false,
      { setContext: jest.fn() } as unknown as PinoLogger,
    );
    disabled.onApplicationBootstrap();
    expect(workers).toHaveLength(0);
    expect(upsertJobScheduler).not.toHaveBeenCalled();
  });
});
