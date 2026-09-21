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

/** Tiny fixed-window rate limiter (in memory; enough for a single-user service). */
export function rateLimit(opts: { windowMs: number; max: number }) {
  const hits = new Map<string, { count: number; resetAt: number }>();
  return (req: Request, res: Response, next: NextFunction): void => {
    const key = req.ip ?? 'unknown';
    const now = Date.now();
    const entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      hits.set(key, { count: 1, resetAt: now + opts.windowMs });
      if (hits.size > 10_000) hits.clear();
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
