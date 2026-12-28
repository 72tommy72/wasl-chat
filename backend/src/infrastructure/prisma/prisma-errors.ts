import { Prisma } from '../../generated/prisma/client';

/**
 * Helpers to translate driver errors into domain decisions. Services catch the specific error
 * they expect (a unique violation, a missing row) and rethrow an AppException; anything else
 * propagates as an unexpected 500.
 */

interface DriverAdapterCause {
  constraint?: { index?: string; fields?: string[] };
}

function driverCause(error: Prisma.PrismaClientKnownRequestError): DriverAdapterCause | undefined {
  const meta = error.meta;
  if (meta === undefined || typeof meta.driverAdapterError !== 'object') return undefined;
  const adapterError = meta.driverAdapterError as { cause?: DriverAdapterCause } | null;
  return adapterError?.cause;
}

/** Name of the violated unique index (e.g. `users_email_key`), or undefined if not a unique violation. */
export function uniqueViolation(error: unknown): string | undefined {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') {
    return undefined;
  }
  return driverCause(error)?.constraint?.index ?? 'unknown';
}

/** `update`/`delete` on a row that does not exist. */
export function isRecordNotFound(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025';
}

/** A foreign key points to a row that does not exist (e.g. replying to a purged message). */
export function isForeignKeyViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2003';
}
