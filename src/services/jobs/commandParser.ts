export type Command =
  | { type: 'POST' | 'CANCEL' | 'STATUS'; code: string }
  | { type: 'CAPTION'; code: string; caption: string }
  | { type: 'SOURCE'; code: string; username: string }
  | { type: 'HELP' }
  | { type: 'MALFORMED'; verb: string };

const SIMPLE = /^\s*(post|cancel|status)\s+#?(\d{4,8})\s*[.!]?\s*$/i;
const CAPTION = /^\s*caption\s+#?(\d{4,8})\s+([\s\S]+)$/i;
const SOURCE = /^\s*source\s+#?(\d{4,8})\s+@?([A-Za-z0-9._]{1,30})\s*$/i;
const HELP = /^\s*(help|commands|\?)\s*$/i;
const VERB_ONLY = /^\s*(post|cancel|status|caption|source)\b/i;

/**
 * Parse an operator command. Commands are case-insensitive; codes are the numeric
 * confirmation codes shown in the preview DM. Returns null for ordinary text.
 */
export function parseCommand(text: string): Command | null {
  const t = text.normalize('NFKC');
  let m = SIMPLE.exec(t);
  if (m) return { type: m[1]!.toUpperCase() as 'POST' | 'CANCEL' | 'STATUS', code: m[2]! };
  m = CAPTION.exec(t);
  if (m) return { type: 'CAPTION', code: m[1]!, caption: m[2]!.trim() };
  m = SOURCE.exec(t);
  if (m) return { type: 'SOURCE', code: m[1]!, username: m[2]!.toLowerCase() };
  if (HELP.test(t)) return { type: 'HELP' };
  m = VERB_ONLY.exec(t);
  if (m) return { type: 'MALFORMED', verb: m[1]!.toUpperCase() };
  return null;
}
