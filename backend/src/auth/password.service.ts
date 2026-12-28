import { argon2, randomBytes, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

import { Injectable } from '@nestjs/common';

const argon2Async = promisify(argon2);

/**
 * Argon2id with the OWASP Password Storage Cheat Sheet baseline (19 MiB, 2 passes, 1 lane).
 * Node 24's built-in implementation runs on the libuv thread pool, so hashing never blocks the
 * event loop and there is no native addon to compile (Windows-friendly).
 */
export const PASSWORD_HASH_PARAMS = {
  memory: 19_456,
  passes: 2,
  parallelism: 1,
  tagLength: 32,
} as const;

const SALT_BYTES = 16;
const ALGORITHM = 'argon2id';

/** Bounds when parsing stored hashes, so a corrupted row cannot request absurd work. */
const MAX_MEMORY_KIB = 262_144;
const MAX_PASSES = 10;

export const PASSWORD_MIN_LENGTH = 10;
export const PASSWORD_MAX_LENGTH = 128;

interface ParsedHash {
  memory: number;
  passes: number;
  parallelism: number;
  salt: Buffer;
  hash: Buffer;
}

const PHC_PATTERN =
  /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/;

@Injectable()
export class PasswordService {
  private dummyHash: Promise<string> | undefined;
  private readonly slots = new Semaphore(MAX_CONCURRENT_HASHES);

  /** Returns a PHC string: `$argon2id$v=19$m=19456,t=2,p=1$<salt>$<hash>`. */
  async hash(password: string): Promise<string> {
    const salt = randomBytes(SALT_BYTES);
    const derived = await this.derive(normalize(password), salt, PASSWORD_HASH_PARAMS);
    const { memory, passes, parallelism } = PASSWORD_HASH_PARAMS;
    return `$argon2id$v=19$m=${String(memory)},t=${String(passes)},p=${String(parallelism)}$${b64(salt)}$${b64(derived)}`;
  }

  async verify(password: string, encoded: string): Promise<boolean> {
    const parsed = parse(encoded);
    if (parsed === undefined) return false;
    const derived = await this.derive(normalize(password), parsed.salt, {
      memory: parsed.memory,
      passes: parsed.passes,
      parallelism: parsed.parallelism,
      tagLength: parsed.hash.length,
    });
    return derived.length === parsed.hash.length && timingSafeEqual(derived, parsed.hash);
  }

  /** True when the stored hash uses weaker parameters than today's; rehash after a login. */
  needsRehash(encoded: string): boolean {
    const parsed = parse(encoded);
    return (
      parsed === undefined ||
      parsed.memory < PASSWORD_HASH_PARAMS.memory ||
      parsed.passes < PASSWORD_HASH_PARAMS.passes ||
      parsed.hash.length !== PASSWORD_HASH_PARAMS.tagLength
    );
  }

  /**
   * Burns the same time as a real verification. Used when the account does not exist, so
   * response time does not reveal which emails are registered.
   */
  async verifyAgainstDummy(password: string): Promise<void> {
    this.dummyHash ??= this.hash('dummy-password-for-timing-equalisation');
    await this.verify(password, await this.dummyHash);
  }

  private async derive(
    password: string,
    salt: Buffer,
    params: { memory: number; passes: number; parallelism: number; tagLength: number },
  ): Promise<Buffer> {
    await this.slots.acquire();
    try {
      return await argon2Async(ALGORITHM, { message: password, nonce: salt, ...params });
    } finally {
      this.slots.release();
    }
  }
}

/**
 * Argon2 runs on libuv's thread pool (4 threads by default), which file I/O and DNS share. A
 * flood of hashing requests must not take all of it: at most MAX_CONCURRENT_HASHES run at once,
 * the rest wait their turn. (Also caps memory: 19 MiB per running hash.)
 */
export const MAX_CONCURRENT_HASHES = 2;

class Semaphore {
  private available: number;
  private readonly waiting: (() => void)[] = [];

  constructor(size: number) {
    this.available = size;
  }

  async acquire(): Promise<void> {
    if (this.available > 0) {
      this.available -= 1;
      return;
    }
    await new Promise<void>((resolve) => this.waiting.push(resolve));
  }

  release(): void {
    const next = this.waiting.shift();
    if (next === undefined) this.available += 1;
    else next();
  }
}

/** NFKC so the same password typed on different keyboards/OSes hashes identically. */
function normalize(password: string): string {
  return password.normalize('NFKC');
}

function b64(buffer: Buffer): string {
  return buffer.toString('base64').replace(/=+$/, '');
}

function parse(encoded: string): ParsedHash | undefined {
  const match = PHC_PATTERN.exec(encoded);
  if (match === null) return undefined;
  const [, m, t, p, salt, hash] = match;
  const memory = Number(m);
  const passes = Number(t);
  const parallelism = Number(p);
  if (
    memory < 8 ||
    memory > MAX_MEMORY_KIB ||
    passes < 1 ||
    passes > MAX_PASSES ||
    parallelism < 1 ||
    parallelism > 16 ||
    salt === undefined ||
    hash === undefined
  ) {
    return undefined;
  }
  return {
    memory,
    passes,
    parallelism,
    salt: Buffer.from(salt, 'base64'),
    hash: Buffer.from(hash, 'base64'),
  };
}
