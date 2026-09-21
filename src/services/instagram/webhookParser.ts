/**
 * Adapter that turns raw Instagram webhook payloads into typed inbound events.
 *
 * Meta documents (Instagram Platform > Webhooks > Examples):
 *   { object: "instagram", entry: [{ id, time, messaging: [{ sender:{id}, recipient:{id},
 *     timestamp, message: { mid, text?, attachments?: [{ type, payload: { url } }],
 *     is_echo?, is_self?, is_deleted?, is_unsupported?, reply_to?, quick_reply?, referral? } }] }] }
 * Attachment types: media, audio, file, image, video, share, ig_post, story_mention,
 * ig_reel, reel, story, ig_story. The Messenger Platform reference additionally documents
 * `title` and `reel_video_id` for reel/ig_reel and `id` for ig_post; they are read if
 * present but never required. The App Dashboard "Test" button sends an
 * `entry[].changes[{ field: "messages", value: {...} }]` shape, which is also accepted.
 *
 * Everything is parsed defensively: unknown shapes are returned as `unknown` for
 * sanitized logging, never thrown.
 */
import {
  findInstagramPermalinkInText,
  parseInstagramPermalink,
  type InstagramPermalink,
} from '../../utils/instagramUrls.js';

interface Base {
  mid: string;
  senderId: string;
  recipientId: string;
  timestamp: number;
}

export type InboundEvent =
  | (Base & { kind: 'text'; text: string })
  | (Base & {
      kind: 'reel_share';
      attachmentType: 'ig_reel' | 'reel' | 'ig_post' | 'share' | 'text_link';
      url: string | null;
      reelId: string | null;
      title: string | null;
      permalink: InstagramPermalink | null;
    })
  | (Base & { kind: 'video'; url: string })
  | (Base & { kind: 'unsupported'; attachmentTypes: string[] })
  | { kind: 'ignored'; reason: string; mid?: string; senderId?: string };

export interface ParseResult {
  events: InboundEvent[];
  /** Fragments we could not interpret (logged in sanitized form). */
  unknown: unknown[];
  object: string | null;
}

const REEL_TYPES = new Set(['ig_reel', 'reel']);
const POST_TYPES = new Set(['ig_post', 'share']);
const ID_RE = /^[0-9]{1,30}$/;

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
function str(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : typeof v === 'number' ? String(v) : null;
}
function httpsUrl(v: unknown): string | null {
  const s = str(v);
  if (!s) return null;
  try {
    return new URL(s).protocol === 'https:' ? s : null;
  } catch {
    return null;
  }
}

function parseMessaging(m: Record<string, unknown>): InboundEvent | { unknown: unknown } {
  const senderId = str(isObj(m.sender) ? m.sender.id : undefined);
  const recipientId = str(isObj(m.recipient) ? m.recipient.id : undefined);
  const timestamp = Number(m.timestamp ?? 0) || Date.now();

  // Non-message events delivered on the same webhook (reactions, seen, postbacks, edits…)
  if (!isObj(m.message)) {
    const kind = ['reaction', 'read', 'postback', 'referral', 'message_edit', 'optin'].find(
      (k) => k in m,
    );
    if (kind) return { kind: 'ignored', reason: kind, ...(senderId ? { senderId } : {}) };
    return { unknown: m };
  }
  const msg = m.message;
  const mid = str(msg.mid);
  if (!mid || !senderId || !recipientId || !ID_RE.test(senderId) || !ID_RE.test(recipientId)) {
    return { unknown: m };
  }
  const base: Base = { mid, senderId, recipientId, timestamp };

  if (msg.is_echo === true) return { kind: 'ignored', reason: 'echo', mid, senderId };
  if (msg.is_self === true) return { kind: 'ignored', reason: 'self', mid, senderId };
  if (msg.is_deleted === true) return { kind: 'ignored', reason: 'deleted', mid, senderId };

  const attachments = Array.isArray(msg.attachments) ? msg.attachments.filter(isObj) : [];
  if (attachments.length > 0) {
    const types = attachments.map((a) => str(a.type) ?? 'unknown');
    // Prefer a Reel/post share, then a video; ignore stickers etc. alongside them.
    const share = attachments.find(
      (a) => REEL_TYPES.has(String(a.type)) || POST_TYPES.has(String(a.type)),
    );
    if (share) {
      const payload = isObj(share.payload) ? share.payload : {};
      const url = httpsUrl(payload.url);
      const permalink = url ? parseInstagramPermalink(url) : null;
      const reelId = str(payload.reel_video_id) ?? str(payload.id);
      return {
        ...base,
        kind: 'reel_share',
        attachmentType: String(share.type) as 'ig_reel' | 'reel' | 'ig_post' | 'share',
        url,
        reelId: reelId && ID_RE.test(reelId) ? reelId : null,
        title: str(payload.title),
        permalink,
      };
    }
    const video = attachments.find((a) => a.type === 'video');
    if (video) {
      const url = httpsUrl(isObj(video.payload) ? video.payload.url : undefined);
      if (url) return { ...base, kind: 'video', url };
    }
    return { ...base, kind: 'unsupported', attachmentTypes: types };
  }

  if (msg.is_unsupported === true)
    return { ...base, kind: 'unsupported', attachmentTypes: ['unsupported'] };

  const text = typeof msg.text === 'string' ? msg.text : null;
  if (text !== null) {
    const permalink = findInstagramPermalinkInText(text);
    if (permalink) {
      return {
        ...base,
        kind: 'reel_share',
        attachmentType: 'text_link',
        url: permalink.canonicalUrl,
        reelId: null,
        title: null,
        permalink,
      };
    }
    return { ...base, kind: 'text', text };
  }
  return { unknown: m };
}

export function parseWebhookPayload(body: unknown): ParseResult {
  const result: ParseResult = { events: [], unknown: [], object: null };
  if (!isObj(body)) {
    result.unknown.push(body);
    return result;
  }
  result.object = str(body.object);
  if (result.object !== 'instagram') {
    result.unknown.push({ object: body.object });
    return result;
  }
  const entries = Array.isArray(body.entry) ? body.entry : [];
  for (const entry of entries) {
    if (!isObj(entry)) {
      result.unknown.push(entry);
      continue;
    }
    const items: Record<string, unknown>[] = [];
    if (Array.isArray(entry.messaging)) items.push(...entry.messaging.filter(isObj));
    if (Array.isArray(entry.changes)) {
      for (const c of entry.changes) {
        if (isObj(c) && c.field === 'messages' && isObj(c.value)) items.push(c.value);
        else result.unknown.push(c);
      }
    }
    if (items.length === 0 && !Array.isArray(entry.messaging)) result.unknown.push(entry);
    for (const item of items) {
      const parsed = parseMessaging(item);
      if ('unknown' in parsed) result.unknown.push(parsed.unknown);
      else result.events.push(parsed);
    }
  }
  return result;
}
