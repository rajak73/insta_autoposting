import { createHash } from 'node:crypto';
import { StoredTokenModel } from '../../models/StoredToken.js';
import { decrypt, encrypt } from '../../utils/crypto.js';
import { AppError } from '../../utils/errors.js';
import type { Logger } from '../../utils/logger.js';
import { maskSecret, sanitizeText } from '../../utils/redact.js';

const TOKEN_NAME = 'instagram_user_token';

/** Non-reversible identifier of a token (never logged in full, never stored in plaintext). */
export function tokenFingerprint(token: string): string {
  return createHash('sha256').update(token).digest('hex').slice(0, 16);
}

/**
 * Supplies the Instagram user access token. The token from INSTAGRAM_ACCESS_TOKEN is the
 * baseline; after a refresh the new token is stored encrypted (AES-256-GCM with
 * TOKEN_ENCRYPTION_KEY) in MongoDB and preferred from then on. Plaintext tokens are never
 * written to the database or logs.
 *
 * A stored token is used only while it (a) descends from the *current* INSTAGRAM_ACCESS_TOKEN
 * and (b) has not expired. Replacing the token in .env therefore always takes effect.
 */
export class TokenProvider {
  private cached: { token: string; loadedAt: number } | null = null;

  constructor(
    private readonly envToken: string,
    private readonly key: Buffer | undefined,
    private readonly logger: Logger,
    private readonly opts: { host: string; fetchImpl?: typeof fetch } = {
      host: 'https://graph.instagram.com',
    },
  ) {}

  async get(): Promise<string> {
    if (this.cached && Date.now() - this.cached.loadedAt < 5 * 60_000) return this.cached.token;
    let token = this.envToken;
    if (this.key) {
      const stored = await StoredTokenModel.findOne({ name: TOKEN_NAME })
        .lean()
        .exec()
        .catch(() => null);
      const fromCurrentEnv = stored?.sourceFingerprint === tokenFingerprint(this.envToken);
      const unexpired = !stored?.expiresAt || stored.expiresAt.getTime() > Date.now();
      if (stored && !fromCurrentEnv) {
        this.logger.info(
          'INSTAGRAM_ACCESS_TOKEN changed since the last refresh; using the .env token',
        );
      } else if (stored && !unexpired) {
        this.logger.warn('stored refreshed token has expired; using the .env token');
      } else if (stored) {
        try {
          token = decrypt(stored, this.key);
        } catch {
          this.logger.error(
            'stored token could not be decrypted (TOKEN_ENCRYPTION_KEY changed?); using env token',
          );
        }
      }
    }
    this.cached = { token, loadedAt: Date.now() };
    return token;
  }

  async storedTokenInfo(): Promise<{ refreshedAt: Date; expiresAt: Date | null } | null> {
    const t = await StoredTokenModel.findOne({ name: TOKEN_NAME }, { refreshedAt: 1, expiresAt: 1 })
      .lean()
      .exec();
    return t ? { refreshedAt: t.refreshedAt, expiresAt: t.expiresAt } : null;
  }

  /**
   * Refresh the long-lived token (must be ≥24h old and unexpired):
   * GET https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token
   */
  async refresh(): Promise<{ expiresAt: Date | null }> {
    if (!this.key) {
      throw new AppError(
        'NO_ENCRYPTION_KEY',
        'Set TOKEN_ENCRYPTION_KEY so the refreshed token can be stored encrypted',
      );
    }
    const current = await this.get();
    // Documented form uses the access_token query parameter; this URL is never logged.
    const url = new URL(`${this.opts.host}/refresh_access_token`);
    url.searchParams.set('grant_type', 'ig_refresh_token');
    url.searchParams.set('access_token', current);
    const res = await (this.opts.fetchImpl ?? fetch)(url, { signal: AbortSignal.timeout(30_000) });
    const body = (await res.json().catch(() => ({}))) as {
      access_token?: string;
      expires_in?: number;
      error?: { message?: string };
    };
    if (!res.ok || !body.access_token) {
      throw new AppError(
        'TOKEN_REFRESH_FAILED',
        sanitizeText(`Token refresh failed: ${body.error?.message ?? `HTTP ${res.status}`}`),
      );
    }
    const expiresAt = body.expires_in ? new Date(Date.now() + body.expires_in * 1000) : null;
    await StoredTokenModel.updateOne(
      { name: TOKEN_NAME },
      {
        $set: {
          ...encrypt(body.access_token, this.key),
          sourceFingerprint: tokenFingerprint(this.envToken),
          expiresAt,
          refreshedAt: new Date(),
        },
      },
      { upsert: true },
    );
    this.cached = { token: body.access_token, loadedAt: Date.now() };
    this.logger.info(
      { tokenFingerprint: maskSecret(body.access_token), expiresAt },
      'access token refreshed and stored encrypted',
    );
    return { expiresAt };
  }

  /** Refresh when the stored token is older than `maxAgeDays` (or none was stored yet). */
  async refreshIfStale(maxAgeDays = 7): Promise<boolean> {
    const info = await this.storedTokenInfo();
    if (info && Date.now() - info.refreshedAt.getTime() < maxAgeDays * 86_400_000) return false;
    await this.refresh();
    return true;
  }
}
