import { timingSafeEqual } from 'node:crypto';

/** `Authorization` value the metrics endpoints expect, or undefined when they are disabled. */
export function metricsAuthorization(token: string | undefined): Buffer | undefined {
  return token === undefined ? undefined : Buffer.from(`Bearer ${token}`);
}

/** Constant-time comparison of the presented header with the expected one. */
export function isMetricsAuthorized(expected: Buffer, presented: string | undefined): boolean {
  const value = Buffer.from(presented ?? '');
  return value.length === expected.length && timingSafeEqual(value, expected);
}
