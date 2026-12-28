import type { ArgumentMetadata } from '@nestjs/common';
import { Type } from 'class-transformer';
import { IsEmail, IsInt, IsString, MinLength, ValidateNested } from 'class-validator';

import { RequestValidationException } from '../errors/app.exception';
import {
  createValidationPipe,
  findForbiddenKey,
  findNulCharacter,
  flattenValidationErrors,
} from './validation.pipe';

class AddressDto {
  @IsString()
  city!: string;
}

class CreateProfileDto {
  @IsString()
  @MinLength(3)
  username!: string;

  @IsEmail()
  email!: string;

  @ValidateNested()
  @Type(() => AddressDto)
  address!: AddressDto;
}

class PageQueryDto {
  @IsInt()
  limit!: number;
}

const body: ArgumentMetadata = { type: 'body', metatype: CreateProfileDto };

async function validationError(value: unknown, metadata: ArgumentMetadata = body) {
  try {
    await createValidationPipe().transform(value, metadata);
  } catch (error: unknown) {
    if (error instanceof RequestValidationException) return error;
    throw error;
  }
  throw new Error('expected validation to fail');
}

describe('createValidationPipe', () => {
  const valid = { username: 'mohamed', email: 'm@example.com', address: { city: 'Giza' } };

  it('returns a DTO instance for valid input', async () => {
    const result: unknown = await createValidationPipe().transform(valid, body);

    expect(result).toBeInstanceOf(CreateProfileDto);
    expect(result).toEqual(valid);
  });

  it('responds 422 VALIDATION_FAILED with one detail per failed rule', async () => {
    const error = await validationError({ username: 'mo', email: 'nope', address: { city: 1 } });

    expect(error.getStatus()).toBe(422);
    expect(error.code).toBe('VALIDATION_FAILED');
    expect(error.details).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ field: 'username', rule: 'minLength' }),
        expect.objectContaining({ field: 'email', rule: 'isEmail' }),
        expect.objectContaining({ field: 'address.city', rule: 'isString' }),
      ]),
    );
  });

  it('rejects unknown properties (mass-assignment protection)', async () => {
    const error = await validationError({ ...valid, role: 'ADMIN', isVerified: true });

    expect(error.details).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ field: 'role', rule: 'whitelistValidation' }),
        expect.objectContaining({ field: 'isVerified', rule: 'whitelistValidation' }),
      ]),
    );
  });

  it('never echoes submitted values back', async () => {
    const error = await validationError({ ...valid, email: 'not-an-email-<script>' });

    expect(JSON.stringify(error.details)).not.toContain('<script>');
  });

  it('does not convert types implicitly', async () => {
    // "20" from a query string stays a string unless the DTO opts in with @Type(() => Number).
    const error = await validationError({ limit: '20' }, { type: 'query', metatype: PageQueryDto });
    expect(error.details).toEqual([expect.objectContaining({ field: 'limit', rule: 'isInt' })]);
  });
});

describe('flattenValidationErrors', () => {
  it('builds dotted paths for nested and array children', () => {
    const details = flattenValidationErrors([
      {
        property: 'members',
        children: [
          {
            property: '0',
            children: [{ property: 'userId', constraints: { isUuid: 'userId must be a UUID' } }],
          },
        ],
      },
    ]);

    expect(details).toEqual([
      { field: 'members.0.userId', rule: 'isUuid', message: 'userId must be a UUID' },
    ]);
  });
});

describe('prototype keys', () => {
  it('finds __proto__, constructor and prototype keys at any depth', () => {
    expect(findForbiddenKey(JSON.parse('{"a":{"__proto__":{"x":1}}}'))).toBe('a.__proto__');
    expect(findForbiddenKey({ list: [{ constructor: { prototype: {} } }] })).toBe(
      'list.0.constructor',
    );
    expect(findForbiddenKey({ proto: 1, constructors: 2 })).toBeUndefined();
    expect(findForbiddenKey('__proto__')).toBeUndefined();
  });

  it('rejects them before DTO validation', async () => {
    const error = await validationError(
      JSON.parse('{"username":"mohamed","email":"m@example.com","__proto__":{"admin":true}}'),
    );
    expect(error.details).toEqual([
      { field: '__proto__', rule: 'forbiddenKey', message: '__proto__ is not allowed' },
    ]);
  });
});

describe('NUL characters', () => {
  it('finds them in nested values and keys', () => {
    expect(findNulCharacter({ a: 'ok', b: { c: ['x', 'y\u0000'] } })).toBe('b.c.1');
    expect(findNulCharacter({ ['k\u0000']: 1 })).toBe('k\u0000');
    expect(findNulCharacter('plain')).toBeUndefined();
    expect(findNulCharacter(null)).toBeUndefined();
  });

  it('rejects them before DTO validation, naming the field', async () => {
    const error = await validationError({
      ...{ username: 'mohamed', email: 'm@example.com' },
      address: { city: 'Gi\u0000za' },
    });
    expect(error.details).toEqual([
      {
        field: 'address.city',
        rule: 'noNulCharacters',
        message: 'address.city must not contain NUL characters',
      },
    ]);
  });

  it('checks route parameters and query strings too', async () => {
    const pipe = createValidationPipe();
    await expect(
      pipe.transform('a\u0000b', { type: 'param', data: 'username', metatype: String }),
    ).rejects.toBeInstanceOf(RequestValidationException);
    await expect(
      pipe.transform('fine', { type: 'param', data: 'username', metatype: String }),
    ).resolves.toBe('fine');
  });
});
