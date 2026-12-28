import { JobQueues } from '../../src/jobs/job-queues.service';
import { configWith, fakeLogger } from '../utils/test-app';

describe('JobQueues with Redis unavailable', () => {
  it('refuses to enqueue at once (no offline buffering), so callers can fall back', async () => {
    const logger = fakeLogger();
    const queues = new JobQueues(
      configWith({ REDIS_URL: 'redis://127.0.0.1:1', NODE_ENV: 'test' }),
      logger,
    );
    try {
      const started = Date.now();
      const queued = await queues.add('maintenance', 'delete-files', { keys: ['a/b'] });
      expect(queued).toBe(false);
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ queue: 'maintenance', job: 'delete-files' }),
        expect.stringContaining('Could not enqueue job'),
      );
    } finally {
      await queues.onApplicationShutdown();
    }
  });
});
