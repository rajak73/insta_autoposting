/**
 * Helpers that keep secrets and personal content out of logs, stored errors and DMs.
 */

const SECRET_KEY_PATTERN =
  /(access[_-]?token|token|secret|password|passwd|authorization|signature|api[_-]?key|credential|cookie|session)/i;

const MAX_STRING_IN_LOG = 300;

/** Show only enough of a secret to identify it: "EAAB…9f2c (len 190)". */
export function maskSecret(value: string | undefined | null): string {
  if (!value) return '<unset>';
  if (value.length <= 8) return '****';
  return `${value.slice(0, 4)}…${value.slice(-4)} (len ${value.length})`;
}

/** Drop query string and fragment (signed CDN / presigned URLs carry credentials there). */
export function stripUrlQuery(raw: string): string {
  try {
    const u = new URL(raw);
    const hadQuery = u.search.length > 0;
    return `${u.protocol}//${u.host}${u.pathname}${hadQuery ? '?<redacted>' : ''}`;
  } catch {
    return '<invalid-url>';
  }
}

const URL_IN_TEXT = /\bhttps?:\/\/[^\s"'<>]+/gi;
const BEARER = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi;
const TOKEN_PARAM =
  /\b(access_token|token|signature|sig|X-Amz-Signature|X-Amz-Credential)=([^&\s"']+)/gi;
const LONG_TOKEN = /\b(EAA|IGQ|IGAA)[A-Za-z0-9_-]{20,}\b/g;

/**
 * Sanitize arbitrary text (subprocess stderr, API error messages) before storing or logging.
 * Removes URL query strings, bearer tokens and Meta token-shaped strings; truncates.
 */
export function sanitizeText(input: string, maxLength = 500): string {
  let out = input
    .replace(BEARER, '$1 <redacted>')
    .replace(TOKEN_PARAM, '$1=<redacted>')
    .replace(LONG_TOKEN, '<redacted-token>')
    .replace(URL_IN_TEXT, (m) => stripUrlQuery(m));
  // Collapse control characters (keeps logs single-line friendly).
  // eslint-disable-next-line no-control-regex -- stripping control characters is the point
  out = out.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
  if (out.length > maxLength) out = `${out.slice(0, maxLength)}…[truncated]`;
  return out;
}

/**
 * Produce a structural summary of an unknown payload that is safe to log:
 * secret-looking keys are masked, URLs lose their query strings, message text is
 * replaced by its length, and depth/array sizes are bounded.
 */
export function sanitizeForLog(value: unknown, depth = 0): unknown {
  if (depth > 6) return '<max-depth>';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    if (/^https?:\/\//i.test(value)) return stripUrlQuery(value);
    return value.length > MAX_STRING_IN_LOG ? `<string len=${value.length}>` : value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    const items = value.slice(0, 10).map((v) => sanitizeForLog(v, depth + 1));
    if (value.length > 10) items.push(`<+${value.length - 10} more>`);
    return items;
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 50)) {
      if (SECRET_KEY_PATTERN.test(k)) {
        out[k] = '<redacted>';
      } else if ((k === 'text' || k === 'title' || k === 'caption') && typeof v === 'string') {
        // Message bodies are personal content: log only their size.
        out[k] = `<text len=${v.length}>`;
      } else {
        out[k] = sanitizeForLog(v, depth + 1);
      }
    }
    return out;
  }
  return `<${typeof value}>`;
}
