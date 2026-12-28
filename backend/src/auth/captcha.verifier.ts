import type { PinoLogger } from 'nestjs-pino';

export type CaptchaProvider = 'turnstile' | 'hcaptcha';

/** Server-side verification endpoints; both take the same form fields. */
export const CAPTCHA_VERIFY_URLS: Record<CaptchaProvider, string> = {
  turnstile: 'https://challenges.cloudflare.com/turnstile/v0/siteverify',
  hcaptcha: 'https://api.hcaptcha.com/siteverify',
};

/** `unavailable`: the provider could not be asked; callers fall back to their normal limits. */
export type CaptchaResult = 'valid' | 'invalid' | 'unavailable';

const TIMEOUT_MS = 5_000;

/**
 * Verifies CAPTCHA tokens (Cloudflare Turnstile or hCaptcha) with the provider's `siteverify`
 * API. Sign-in asks for one only after repeated failures for an account (docs/auth.md), so a
 * distributed password-guessing attack has to solve one per attempt, and the account owner
 * can still sign in instead of being locked out.
 */
export class CaptchaVerifier {
  readonly enabled = true;

  constructor(
    readonly provider: CaptchaProvider,
    private readonly secret: string,
    private readonly logger: PinoLogger,
    private readonly verifyUrl = CAPTCHA_VERIFY_URLS[provider],
  ) {}

  async verify(token: string, remoteIp: string | undefined): Promise<CaptchaResult> {
    const body = new URLSearchParams({ secret: this.secret, response: token });
    if (remoteIp !== undefined) body.set('remoteip', remoteIp);
    try {
      const response = await fetch(this.verifyUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!response.ok) {
        this.logger.warn(
          { provider: this.provider, status: response.status },
          'CAPTCHA check failed',
        );
        return 'unavailable';
      }
      const result = (await response.json()) as { success?: unknown; 'error-codes'?: unknown };
      if (result.success === true) return 'valid';
      const codes = Array.isArray(result['error-codes']) ? result['error-codes'] : [];
      // A wrong secret is our misconfiguration, not the user's failure.
      if (
        codes.some((code) => code === 'invalid-input-secret' || code === 'missing-input-secret')
      ) {
        this.logger.error(
          { provider: this.provider, codes },
          'CAPTCHA secret refused by the provider',
        );
        return 'unavailable';
      }
      return 'invalid';
    } catch (error: unknown) {
      this.logger.warn({ err: error, provider: this.provider }, 'CAPTCHA provider unreachable');
      return 'unavailable';
    }
  }
}

/** When no provider is configured: sign-in keeps its plain failure limits. */
export class NoCaptcha {
  readonly enabled = false;
}

export type Captcha = CaptchaVerifier | NoCaptcha;
export const CAPTCHA = Symbol('CAPTCHA');
