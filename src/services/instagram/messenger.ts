import type { Logger } from '../../utils/logger.js';
import { sanitizeText } from '../../utils/redact.js';
import type { GraphClient } from './graphClient.js';

/** Instagram rejects text messages over 1000 bytes (UTF-8). */
export const MAX_DM_BYTES = 1000;

export interface SendOutcome {
  status: 'sent' | 'skipped_dry_run';
  messageIds: string[];
}

export interface Messenger {
  /** `quickReplies` become tap-to-send buttons on the last chunk; a tap sends the same text back. */
  sendText(
    recipientId: string,
    text: string,
    quickReplies?: readonly string[],
  ): Promise<SendOutcome>;
  /** Send a video by URL (≤25 MB per Meta's Send API limits). */
  sendVideo(recipientId: string, url: string): Promise<SendOutcome>;
}

const byteLength = (s: string) => Buffer.byteLength(s, 'utf8');

/** Split text into ≤maxBytes chunks, preferring line boundaries and never splitting graphemes. */
export function chunkMessage(text: string, maxBytes = MAX_DM_BYTES): string[] {
  const chunks: string[] = [];
  let current = '';
  const push = () => {
    if (current.trim()) chunks.push(current.replace(/\n+$/, ''));
    current = '';
  };
  const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  for (const line of text.split('\n')) {
    const candidate = current ? `${current}\n${line}` : line;
    if (byteLength(candidate) <= maxBytes) {
      current = candidate;
      continue;
    }
    push();
    if (byteLength(line) <= maxBytes) {
      current = line;
      continue;
    }
    // A single overlong line: split on grapheme boundaries.
    let piece = '';
    for (const { segment } of segmenter.segment(line)) {
      if (byteLength(piece + segment) > maxBytes) {
        chunks.push(piece);
        piece = '';
      }
      piece += segment;
    }
    current = piece;
  }
  push();
  return chunks;
}

/** Send API for Instagram Login: POST /<IG_ID>/messages with a Bearer token. */
export class InstagramMessenger implements Messenger {
  constructor(
    private readonly graph: GraphClient,
    private readonly igUserId: string,
    private readonly logger: Logger,
  ) {}

  async sendText(
    recipientId: string,
    text: string,
    quickReplies: readonly string[] = [],
  ): Promise<SendOutcome> {
    const ids: string[] = [];
    const chunks = chunkMessage(text);
    for (const [i, chunk] of chunks.entries()) {
      const message: Record<string, unknown> = { text: chunk };
      if (quickReplies.length && i === chunks.length - 1) {
        message.quick_replies = quickReplies.map((t) => ({
          content_type: 'text',
          title: t,
          payload: t,
        }));
      }
      const res = await this.graph.request<{ message_id?: string }>(
        'POST',
        `${this.igUserId}/messages`,
        { json: { recipient: { id: recipientId }, message } },
      );
      if (res.message_id) ids.push(res.message_id);
    }
    this.logger.debug({ recipientId, parts: ids.length }, 'DM sent');
    return { status: 'sent', messageIds: ids };
  }

  async sendVideo(recipientId: string, url: string): Promise<SendOutcome> {
    const res = await this.graph.request<{ message_id?: string }>(
      'POST',
      `${this.igUserId}/messages`,
      {
        json: {
          recipient: { id: recipientId },
          message: { attachment: { type: 'video', payload: { url } } },
        },
      },
    );
    return { status: 'sent', messageIds: res.message_id ? [res.message_id] : [] };
  }
}

/** DM_DRY_RUN=true: log instead of sending. Reported as `skipped_dry_run`, never as delivered. */
export class LoggingMessenger implements Messenger {
  readonly sent: { recipientId: string; text?: string; videoUrl?: string }[] = [];

  constructor(private readonly logger: Logger) {}

  sendText(recipientId: string, text: string): Promise<SendOutcome> {
    this.sent.push({ recipientId, text });
    // Preview links are presigned (bearer) URLs: log them without their query string.
    this.logger.info(
      { recipientId, text: sanitizeText(text, 2000) },
      'DM_DRY_RUN: message not sent',
    );
    return Promise.resolve({ status: 'skipped_dry_run', messageIds: [] });
  }

  sendVideo(recipientId: string, url: string): Promise<SendOutcome> {
    this.sent.push({ recipientId, videoUrl: url });
    this.logger.info({ recipientId }, 'DM_DRY_RUN: video not sent');
    return Promise.resolve({ status: 'skipped_dry_run', messageIds: [] });
  }
}
