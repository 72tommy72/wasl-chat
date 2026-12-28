import { stdSerializers } from 'pino';

/**
 * pino `err` serializer that keeps errors useful but safe to ship to a log aggregator.
 *
 * Database driver errors can embed row data: a CHECK violation reported through Prisma's driver
 * adapter carries `detail: "Failing row contains (<id>, <email>, …, <password hash>, …)"` in
 * `meta`. Only an allowlist of metadata (codes, constraint and model names) is kept.
 */
export function serializeError(error: unknown): unknown {
  if (!(error instanceof Error)) {
    return error;
  }
  const serialized = stdSerializers.err(error) as Record<string, unknown>;
  if ('meta' in serialized) {
    serialized.meta = safeMeta(serialized.meta);
  }
  return serialized;
}

function safeMeta(meta: unknown): Record<string, unknown> | undefined {
  if (typeof meta !== 'object' || meta === null) {
    return undefined;
  }
  const source = meta as Record<string, unknown>;
  const cause = pickCause(source.driverAdapterError);
  return {
    ...(typeof source.modelName === 'string' ? { modelName: source.modelName } : {}),
    ...(typeof source.target === 'string' || Array.isArray(source.target)
      ? { target: source.target }
      : {}),
    ...(cause === undefined ? {} : { driverError: cause }),
  };
}

function pickCause(adapterError: unknown): Record<string, unknown> | undefined {
  if (typeof adapterError !== 'object' || adapterError === null || !('cause' in adapterError)) {
    return undefined;
  }
  const cause = adapterError.cause;
  if (typeof cause !== 'object' || cause === null) return undefined;
  const record = cause as Record<string, unknown>;
  const allowed = ['kind', 'originalCode', 'code', 'constraint', 'table', 'column'] as const;
  return Object.fromEntries(
    allowed.filter((key) => record[key] !== undefined).map((key) => [key, record[key]]),
  );
}
