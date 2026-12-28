export class TimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`Operation timed out after ${String(timeoutMs)}ms`);
    this.name = 'TimeoutError';
  }
}

/**
 * Rejects with {@link TimeoutError} if `operation` has not settled within `timeoutMs`.
 *
 * The underlying operation is not cancelled (a Postgres query keeps running until it finishes);
 * this bounds how long the caller waits, which is what health checks need.
 */
export async function withTimeout<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new TimeoutError(timeoutMs));
    }, timeoutMs);
  });
  try {
    return await Promise.race([operation, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
