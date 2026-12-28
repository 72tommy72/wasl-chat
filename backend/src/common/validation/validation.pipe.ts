import { ValidationPipe, type ArgumentMetadata, type ValidationError } from '@nestjs/common';

import { RequestValidationException, type ErrorDetail } from '../errors/app.exception';

/**
 * Global validation for DTOs (body, query, params).
 *
 * - `whitelist` + `forbidNonWhitelisted`: unknown properties are rejected, which blocks mass
 *   assignment (e.g. a client sending `role: "ADMIN"` on a profile update).
 * - `forbidUnknownValues`: objects that are not DTO instances are rejected.
 * - No implicit type conversion: DTOs opt in explicitly with `@Type()`/`@Transform()`.
 * - Submitted values are never echoed back in error details.
 */
export function createValidationPipe(): ValidationPipe {
  return new AppValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    forbidUnknownValues: true,
    transform: true,
    transformOptions: { enableImplicitConversion: false },
    validationError: { target: false, value: false },
    exceptionFactory: (errors) => new RequestValidationException(flattenValidationErrors(errors)),
  });
}

/** Flattens nested class-validator errors into `{ field: 'a.b.0.c', rule, message }` entries. */
export function flattenValidationErrors(
  errors: readonly ValidationError[],
  parentPath = '',
): ErrorDetail[] {
  return errors.flatMap((error) => {
    const field = parentPath === '' ? error.property : `${parentPath}.${error.property}`;
    const own = Object.entries(error.constraints ?? {}).map(([rule, message]) => ({
      field,
      rule,
      message,
    }));
    const nested = flattenValidationErrors(error.children ?? [], field);
    return [...own, ...nested];
  });
}

/**
 * Checks on raw input, before DTO validation, for every body, query and route parameter:
 *
 * - PostgreSQL text cannot store U+0000. Without this check a NUL character anywhere in user
 *   input (a message, a display name, a search query) would surface as a database error and a 500.
 * - Keys that target prototypes (`__proto__`, `constructor`, `prototype`) are refused outright.
 *   class-transformer already drops them, so nothing would be polluted, but such a request is
 *   an attack, not a client bug, and is answered as invalid rather than half-applied.
 */
class AppValidationPipe extends ValidationPipe {
  override async transform(value: unknown, metadata: ArgumentMetadata): Promise<unknown> {
    if (metadata.type !== 'custom') {
      const forbidden = findForbiddenKey(value, metadata.data ?? '');
      if (forbidden !== undefined) {
        throw new RequestValidationException([
          { field: forbidden, rule: 'forbiddenKey', message: `${forbidden} is not allowed` },
        ]);
      }
      const field = findNulCharacter(value, metadata.data ?? '');
      if (field !== undefined) {
        throw new RequestValidationException([
          {
            field,
            rule: 'noNulCharacters',
            message: `${field || 'value'} must not contain NUL characters`,
          },
        ]);
      }
    }
    return super.transform(value, metadata) as Promise<unknown>;
  }
}

const MAX_SCAN_DEPTH = 32;

/** Path of the first string (value or key) containing U+0000, if any. */
export function findNulCharacter(value: unknown, path = '', depth = 0): string | undefined {
  if (typeof value === 'string') return value.includes('\u0000') ? path : undefined;
  if (typeof value !== 'object' || value === null || depth > MAX_SCAN_DEPTH) return undefined;
  for (const [key, child] of Object.entries(value)) {
    const childPath = path === '' ? key : `${path}.${key}`;
    if (key.includes('\u0000')) return childPath;
    const found = findNulCharacter(child, childPath, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Path of the first key that targets an object prototype, if any. */
export function findForbiddenKey(value: unknown, path = '', depth = 0): string | undefined {
  if (typeof value !== 'object' || value === null || depth > MAX_SCAN_DEPTH) return undefined;
  for (const [key, child] of Object.entries(value)) {
    const childPath = path === '' ? key : `${path}.${key}`;
    if (FORBIDDEN_KEYS.has(key)) return childPath;
    const found = findForbiddenKey(child, childPath, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}
