import type { NextFunction, Request, Response } from 'express';
import { safeEqual } from '../utils/crypto.js';

/** Bearer-token guard for the admin API (constant-time comparison). */
export function requireAdminToken(token: string) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const header = req.get('authorization') ?? '';
    const provided = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!provided || !safeEqual(provided, token)) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    next();
  };
}

/**
 * Tiny fixed-window rate limiter (in memory; enough for a single-user, single-instance
 * service). Memory is bounded by `maxKeys`: when the table is full, expired windows are
 * swept first, then the oldest non-throttled windows, so a flood of new addresses does not
 * release clients that are currently throttled (the previous version cleared every counter).
 */
export function rateLimit(opts: { windowMs: number; max: number; maxKeys?: number }) {
  const maxKeys = opts.maxKeys ?? 10_000;
  const hits = new Map<string, { count: number; resetAt: number }>();

  const makeRoom = (now: number): void => {
    for (const [key, entry] of hits) {
      if (entry.resetAt <= now) hits.delete(key);
    }
    // Still full: evict the oldest windows (Map iterates in insertion order) of clients
    // that are NOT currently throttled, then — only if that is not enough — the oldest of
    // the rest. Evict down to 90% of the cap so this doesn't run on every new client.
    const target = Math.floor(maxKeys * 0.9);
    for (const [key, entry] of hits) {
      if (hits.size <= target) return;
      if (entry.count <= opts.max) hits.delete(key);
    }
    for (const key of hits.keys()) {
      if (hits.size <= target) return;
      hits.delete(key);
    }
  };

  return (req: Request, res: Response, next: NextFunction): void => {
    const key = req.ip ?? 'unknown';
    const now = Date.now();
    const entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      // Re-insert so insertion order tracks window age.
      hits.delete(key);
      if (hits.size >= maxKeys) makeRoom(now);
      hits.set(key, { count: 1, resetAt: now + opts.windowMs });
      next();
      return;
    }
    entry.count++;
    if (entry.count > opts.max) {
      res.setHeader('retry-after', Math.ceil((entry.resetAt - now) / 1000));
      res.status(429).json({ error: 'too many requests' });
      return;
    }
    next();
  };
}
