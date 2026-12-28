import { serializeError } from './error-serializer';

describe('serializeError', () => {
  it('drops row data that database errors embed in their metadata', () => {
    const error = Object.assign(new Error('Database error. Code: `23514`.'), {
      code: 'P2039',
      meta: {
        modelName: 'User',
        driverAdapterError: {
          name: 'DriverAdapterError',
          cause: {
            originalCode: '23514',
            kind: 'postgres',
            code: '23514',
            constraint: 'users_email_lowercase_chk',
            detail:
              'Failing row contains (0190…, Mo@Example.com, mohamed, $argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA, …).',
            message: 'new row for relation "users" violates check constraint',
          },
        },
      },
    });

    const serialized = serializeError(error) as Record<string, unknown>;
    const text = JSON.stringify(serialized);

    expect(text).not.toContain('Failing row');
    expect(text).not.toContain('argon2id');
    expect(text).not.toContain('Mo@Example.com');
    expect(serialized.meta).toEqual({
      modelName: 'User',
      driverError: {
        kind: 'postgres',
        originalCode: '23514',
        code: '23514',
        constraint: 'users_email_lowercase_chk',
      },
    });
    expect(serialized.message).toBe('Database error. Code: `23514`.');
    expect(serialized.stack).toEqual(expect.any(String));
  });

  it('serializes ordinary errors like pino does', () => {
    const serialized = serializeError(new TypeError('boom')) as Record<string, unknown>;
    expect(serialized).toMatchObject({ type: 'TypeError', message: 'boom' });
  });

  it('passes non-errors through', () => {
    expect(serializeError('a string')).toBe('a string');
  });
});
