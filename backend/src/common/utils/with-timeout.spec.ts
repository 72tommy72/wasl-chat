import { TimeoutError, withTimeout } from './with-timeout';

describe('withTimeout', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('resolves with the value when the operation finishes in time', async () => {
    await expect(withTimeout(Promise.resolve('ok'), 1_000)).resolves.toBe('ok');
  });

  it('propagates the original rejection', async () => {
    const failure = new Error('connection refused');
    await expect(withTimeout(Promise.reject(failure), 1_000)).rejects.toBe(failure);
  });

  it('rejects with TimeoutError when the operation takes too long', async () => {
    const never = new Promise<never>(() => undefined);
    const result = withTimeout(never, 1_000);
    const assertion = expect(result).rejects.toEqual(new TimeoutError(1_000));

    await jest.advanceTimersByTimeAsync(1_000);

    await assertion;
  });

  it('clears its timer once the operation settles', async () => {
    await withTimeout(Promise.resolve('done'), 60_000);

    expect(jest.getTimerCount()).toBe(0);
  });
});
