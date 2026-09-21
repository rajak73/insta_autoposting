import type { NextFunction, Request, Response } from 'express';
import { hmacSha256Hex, safeEqual } from '../utils/crypto.js';
import type { Logger } from '../utils/logger.js';

export const SIGNATURE_HEADER = 'x-hub-signature-256';

/**
 * Returns the index of the secret that produced `header` for `rawBody`, or -1.
 * Header format: "sha256=<hex HMAC-SHA256 of the raw request body>".
 */
export function matchSignature(
  rawBody: Buffer,
  header: string | undefined,
  secrets: readonly string[],
): number {
  if (!header || !header.startsWith('sha256=')) return -1;
  const provided = header.slice('sha256='.length).trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(provided)) return -1;
  // Compare against every secret without short-circuiting on the first mismatch.
  let match = -1;
  secrets.forEach((secret, i) => {
    if (safeEqual(hmacSha256Hex(secret, rawBody), provided) && match === -1) match = i;
  });
  return match;
}

/**
 * Must run after express.raw(): verifies X-Hub-Signature-256 over the exact bytes Meta sent.
 * Unsigned or wrongly signed requests are rejected with 401 before any parsing.
 */
export function verifyWebhookSignature(secrets: readonly string[], logger: Logger) {
  const logged = new Set<number>();
  return (req: Request, res: Response, next: NextFunction): void => {
    const raw = req.body as unknown;
    if (!Buffer.isBuffer(raw)) {
      res.status(400).json({ error: 'expected raw body' });
      return;
    }
    const idx = matchSignature(raw, req.get(SIGNATURE_HEADER), secrets);
    if (idx < 0) {
      logger.warn(
        { ip: req.ip, hasHeader: Boolean(req.get(SIGNATURE_HEADER)) },
        'rejected webhook with invalid signature',
      );
      res.status(401).json({ error: 'invalid signature' });
      return;
    }
    if (!logged.has(idx)) {
      logged.add(idx);
      logger.info(
        { signedWith: idx === 0 ? 'META_APP_SECRET' : 'INSTAGRAM_APP_SECRET' },
        'webhook signature verified',
      );
    }
    next();
  };
}
