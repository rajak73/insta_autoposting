import type { Request, Response } from 'express';
import type { Container } from '../container.js';
import { safeEqual } from '../utils/crypto.js';
import { sanitizeText } from '../utils/redact.js';

/**
 * GET /webhooks/instagram — Meta's verification handshake:
 * respond with hub.challenge only when hub.mode=subscribe and hub.verify_token matches.
 */
export function verifyWebhook(c: Container) {
  return (req: Request, res: Response): void => {
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];
    if (
      mode === 'subscribe' &&
      typeof token === 'string' &&
      safeEqual(token, c.config.instagram.verifyToken) &&
      typeof challenge === 'string' &&
      /^[A-Za-z0-9_-]{1,256}$/.test(challenge)
    ) {
      c.logger.info('webhook verification succeeded');
      res.status(200).type('text/plain').send(challenge);
      return;
    }
    c.logger.warn(
      { mode: typeof mode === 'string' ? mode : undefined },
      'webhook verification failed',
    );
    res.sendStatus(403);
  };
}

/**
 * POST /webhooks/instagram — signature already verified by middleware. Acknowledge
 * immediately (Meta expects a fast 200) and process asynchronously.
 */
export function receiveWebhook(c: Container) {
  return (req: Request, res: Response): void => {
    let body: unknown;
    try {
      body = JSON.parse((req.body as Buffer).toString('utf8'));
    } catch {
      res.status(400).json({ error: 'invalid JSON' });
      return;
    }
    res.status(200).send('EVENT_RECEIVED');
    c.pending.track(
      c.inbound.handlePayload(body).catch((err: unknown) => {
        c.logger.error({ msg: sanitizeText((err as Error).message) }, 'webhook processing failed');
      }),
    );
  };
}
