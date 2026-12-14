import type { AppConfig } from '../../config/env.js';
import { ProcessedEventModel } from '../../models/ProcessedEvent.js';
import { errorCode, errorMessage } from '../../utils/errors.js';
import type { Logger } from '../../utils/logger.js';
import { sanitizeForLog, sanitizeText } from '../../utils/redact.js';
import { parseCommand } from '../jobs/commandParser.js';
import type { JobService } from '../jobs/jobService.js';
import { Messages } from './messages.js';
import { parseWebhookPayload, type InboundEvent } from './webhookParser.js';

/** Webhook deduplication backed by a unique index (Meta retries deliveries). */
export class EventDeduplicator {
  async claim(key: string, kind: string): Promise<boolean> {
    try {
      await ProcessedEventModel.create({ key, kind });
      return true;
    } catch (err) {
      if ((err as { code?: number }).code === 11000) return false;
      throw err;
    }
  }

  /** Forget a claim so the same delivery can be processed again (used when handling failed). */
  async release(key: string): Promise<void> {
    await ProcessedEventModel.deleteOne({ key });
  }
}

/**
 * Routes parsed webhook events. Order of checks is deliberate: cheap in-memory
 * allowlisting happens before deduplication writes, database lookups or any download.
 */
export class InboundMessageHandler {
  /** Per-sender promise chains: one sender's messages are handled strictly in arrival order. */
  private readonly senderQueues = new Map<string, Promise<void>>();

  constructor(
    private readonly d: {
      config: AppConfig;
      jobs: JobService;
      dedupe: EventDeduplicator;
      logger: Logger;
    },
  ) {}

  async handlePayload(body: unknown): Promise<void> {
    const { events, unknown } = parseWebhookPayload(body);
    for (const u of unknown) {
      this.d.logger.warn(
        { payload: sanitizeForLog(u) },
        'unrecognised webhook payload (stored sanitized)',
      );
    }
    // Chains are linked synchronously, so e.g. "POST 4821" then "CANCEL 4821" sent in quick
    // succession (separate webhook deliveries) are processed in that order.
    await Promise.all(events.map((ev) => this.enqueue(ev)));
  }

  private enqueue(ev: InboundEvent): Promise<void> {
    const key = ev.senderId ?? '';
    const run = async () => {
      try {
        await this.handleEvent(ev);
      } catch (err) {
        this.d.logger.error(
          { code: errorCode(err), msg: sanitizeText(errorMessage(err)) },
          'failed to handle webhook event',
        );
      }
    };
    const next = (this.senderQueues.get(key) ?? Promise.resolve()).then(run);
    this.senderQueues.set(key, next);
    void next.finally(() => {
      if (this.senderQueues.get(key) === next) this.senderQueues.delete(key);
    });
    return next;
  }

  async handleEvent(ev: InboundEvent): Promise<'ignored' | 'rejected' | 'duplicate' | 'handled'> {
    const { logger, config } = this.d;
    if (ev.kind === 'ignored') {
      logger.debug({ reason: ev.reason }, 'ignored webhook event');
      return 'ignored';
    }
    const ownId = config.instagram.userId;
    if (ev.senderId === ownId) return 'ignored';
    if (ev.recipientId !== ownId) {
      logger.warn(
        { recipientId: ev.recipientId },
        'message addressed to a different account; ignored (INSTAGRAM_USER_ID must be the user_id from GET /me?fields=user_id)',
      );
      return 'ignored';
    }
    // Sender allowlist — before any storage, lookup or download.
    if (!config.instagram.allowedSenderIds.has(ev.senderId)) {
      logger.info(
        { senderId: ev.senderId, kind: ev.kind },
        'rejected message from non-allowlisted sender (if this is you, add this IGSID to ALLOWED_SENDER_IDS)',
      );
      return 'rejected';
    }
    const claimKey = `mid:${ev.mid}`;
    if (!(await this.d.dedupe.claim(claimKey, ev.kind))) {
      logger.info({ kind: ev.kind }, 'duplicate webhook delivery ignored');
      return 'duplicate';
    }

    // The webhook was already acknowledged with 200 (Meta expects a fast reply), so Meta
    // will not redeliver it. If handling fails, release the dedupe claim — so a replay of
    // the same delivery can still be processed — and tell the sender to resend, instead
    // of silently dropping the message. A hard crash between claim and handling can still
    // lose a message; see README "Delivery guarantees".
    try {
      await this.dispatch(ev);
    } catch (err) {
      await this.d.dedupe.release(claimKey).catch((releaseErr: unknown) => {
        logger.error(
          { code: errorCode(releaseErr), msg: sanitizeText(errorMessage(releaseErr)) },
          'failed to release dedupe claim',
        );
      });
      await this.d.jobs.sendToSender(ev.senderId, Messages.handlingFailed());
      throw err;
    }
    return 'handled';
  }

  private async dispatch(ev: Exclude<InboundEvent, { kind: 'ignored' }>): Promise<void> {
    const { logger } = this.d;
    const jobs = this.d.jobs;
    switch (ev.kind) {
      case 'text': {
        const cmd = parseCommand(ev.text);
        logger.info({ command: cmd?.type ?? 'none', textLength: ev.text.length }, 'text message');
        if (cmd) await jobs.executeCommand(ev.senderId, cmd);
        else await jobs.sendToSender(ev.senderId, Messages.help());
        break;
      }
      case 'reel_share':
        logger.info(
          {
            attachmentType: ev.attachmentType,
            hasReelId: Boolean(ev.reelId),
            hasPermalink: Boolean(ev.permalink),
          },
          'reel shared',
        );
        await jobs.handleReelShare({
          senderId: ev.senderId,
          messageId: ev.mid,
          sourceKind: ev.attachmentType === 'text_link' ? 'url' : ev.attachmentType,
          permalink: ev.permalink?.canonicalUrl ?? null,
          shortcode: ev.permalink?.shortcode ?? null,
          reelId: ev.reelId,
          attachmentUrl: ev.permalink ? null : ev.url,
          title: ev.title,
        });
        break;
      case 'video':
        await jobs.handleVideoAttachment(ev.senderId, ev.mid, ev.url);
        break;
      case 'unsupported':
        logger.info({ attachmentTypes: ev.attachmentTypes }, 'unsupported message type');
        await jobs.sendToSender(ev.senderId, Messages.unsupported(ev.attachmentTypes));
        break;
    }
  }
}
