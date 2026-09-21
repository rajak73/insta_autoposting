import type { AdapterAttempt, ReelMetadata, ReelRef } from '../downloaders/types.js';
import type { OwnerResolution } from '../downloaders/downloaderChain.js';

export type SourceVerdict =
  | {
      status: 'allowed';
      owner: string;
      verifiedBy: string;
      metadata: ReelMetadata;
      attempts: AdapterAttempt[];
    }
  | { status: 'not_allowed'; owner: string; verifiedBy: string; attempts: AdapterAttempt[] }
  | { status: 'unverified'; attempts: AdapterAttempt[] };

export function normalizeUsername(u: string): string {
  return u.trim().replace(/^@/, '').toLowerCase();
}

export function isAllowedSource(username: string, allowlist: ReadonlySet<string>): boolean {
  return allowlist.has(normalizeUsername(username));
}

/**
 * Decide whether a Reel may be processed. Meta's webhooks do not include the Reel owner,
 * so ownership comes from anonymous public metadata (Instaloader / yt-dlp). If no owner
 * can be resolved the verdict is `unverified` and nothing is downloaded.
 */
export class SourceVerifier {
  constructor(
    private readonly resolveOwner: (ref: ReelRef, signal?: AbortSignal) => Promise<OwnerResolution>,
    private readonly allowlist: ReadonlySet<string>,
  ) {}

  async verify(ref: ReelRef, signal?: AbortSignal): Promise<SourceVerdict> {
    const { metadata, attempts } = await this.resolveOwner(ref, signal);
    if (!metadata?.ownerUsername) return { status: 'unverified', attempts };
    const owner = normalizeUsername(metadata.ownerUsername);
    if (!this.allowlist.has(owner)) {
      return { status: 'not_allowed', owner, verifiedBy: metadata.source, attempts };
    }
    return { status: 'allowed', owner, verifiedBy: metadata.source, metadata, attempts };
  }
}
