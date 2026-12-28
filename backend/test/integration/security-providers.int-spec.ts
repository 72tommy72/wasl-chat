import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ClamAvScanner, ScannerUnavailableError } from '../../src/attachments/malware-scanner';
import { CaptchaVerifier } from '../../src/auth/captcha.verifier';
import { EICAR, FakeCaptcha, FakeClamd } from '../utils/fake-servers';
import { fakeLogger } from '../utils/test-app';

describe('ClamAV scanner (clamd INSTREAM protocol)', () => {
  const clamd = new FakeClamd();
  let dir: string;
  let scanner: ClamAvScanner;

  const file = async (name: string, content: string | Buffer) => {
    const path = join(dir, name);
    await writeFile(path, content);
    return path;
  };

  beforeAll(async () => {
    await clamd.start();
    dir = await mkdtemp(join(tmpdir(), 'clamd-spec-'));
    scanner = new ClamAvScanner('127.0.0.1', clamd.port, 2_000);
  });

  afterAll(async () => {
    await clamd.stop();
    await rm(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    clamd.mode = 'normal';
  });

  it('streams the whole file and reports clean files', async () => {
    const content = Buffer.alloc(300 * 1024, 7); // several chunks
    await expect(scanner.scan(await file('clean.bin', content))).resolves.toEqual({ clean: true });
    expect(clamd.scanned.at(-1)?.equals(content)).toBe(true);
  });

  it('reports the signature of infected files', async () => {
    await expect(scanner.scan(await file('eicar.txt', EICAR))).resolves.toEqual({
      clean: false,
      signature: 'Win.Test.EICAR_HDB-1',
    });
  });

  it('treats errors, silence and an unreachable daemon as "unavailable"', async () => {
    clamd.mode = 'size-limit';
    await expect(scanner.scan(await file('big.bin', Buffer.alloc(200 * 1024)))).rejects.toThrow(
      ScannerUnavailableError,
    );
    clamd.mode = 'silent';
    await expect(
      new ClamAvScanner('127.0.0.1', clamd.port, 300).scan(await file('x.txt', 'x')),
    ).rejects.toThrow('timed out');
    await expect(new ClamAvScanner('127.0.0.1', 1).scan(await file('y.txt', 'y'))).rejects.toThrow(
      ScannerUnavailableError,
    );
  });
});

describe('CAPTCHA verifier (siteverify API)', () => {
  const provider = new FakeCaptcha();
  const logger = fakeLogger();
  let verifier: CaptchaVerifier;

  beforeAll(async () => {
    await provider.start();
    verifier = new CaptchaVerifier('turnstile', 'server-secret-123', logger, provider.url);
  });

  afterAll(async () => {
    await provider.stop();
  });

  it('accepts solved tokens and sends the secret, the token and the client IP', async () => {
    await expect(verifier.verify('solved', '203.0.113.7')).resolves.toBe('valid');
    expect(Object.fromEntries(provider.requests.at(-1) ?? [])).toEqual({
      secret: 'server-secret-123',
      response: 'solved',
      remoteip: '203.0.113.7',
    });
  });

  it('refuses unsolved or replayed tokens', async () => {
    await expect(verifier.verify('expired-or-forged', undefined)).resolves.toBe('invalid');
  });

  it('reports its own misconfiguration and outages as "unavailable", not as a user failure', async () => {
    logger.error.mockClear();
    await expect(verifier.verify('broken-secret', undefined)).resolves.toBe('unavailable');
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain('server-secret-123');
    await expect(verifier.verify('provider-down', undefined)).resolves.toBe('unavailable');
    const offline = new CaptchaVerifier(
      'hcaptcha',
      'secret-456',
      fakeLogger(),
      'http://127.0.0.1:1/',
    );
    await expect(offline.verify('solved', undefined)).resolves.toBe('unavailable');
  });
});
