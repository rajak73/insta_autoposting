import type { NextFunction, Request, Response } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rateLimit } from '../../src/middleware/security.js';

function hit(mw: ReturnType<typeof rateLimit>, ip: string): number {
  let status = 200;
  const res = {
    setHeader: () => undefined,
    status(code: number) {
      status = code;
      return this;
    },
    json() {
      return this;
    },
  } as unknown as Response;
  const next = vi.fn() as unknown as NextFunction;
  mw({ ip } as Request, res, next);
  return status;
}

describe('rateLimit', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
  });
  afterEach(() => vi.useRealTimers());

  it('throttles after max requests and resets after the window', () => {
    const mw = rateLimit({ windowMs: 60_000, max: 2 });
    expect(hit(mw, '1.1.1.1')).toBe(200);
    expect(hit(mw, '1.1.1.1')).toBe(200);
    expect(hit(mw, '1.1.1.1')).toBe(429);
    vi.advanceTimersByTime(60_001);
    expect(hit(mw, '1.1.1.1')).toBe(200);
  });

  it('a flood of new clients does not release a client that is currently throttled', () => {
    const mw = rateLimit({ windowMs: 60_000, max: 1, maxKeys: 10 });
    expect(hit(mw, '6.6.6.6')).toBe(200);
    expect(hit(mw, '6.6.6.6')).toBe(429);

    // Fill the table several times over within the same window.
    for (let i = 0; i < 30; i++) hit(mw, `20.0.0.${i}`);

    // The previous implementation wiped every counter once the table was full.
    expect(hit(mw, '6.6.6.6')).toBe(429);
  });

  it('sweeps expired windows before evicting live ones', () => {
    const mw = rateLimit({ windowMs: 60_000, max: 1, maxKeys: 10 });
    for (let i = 0; i < 9; i++) hit(mw, `10.0.0.${i}`);
    vi.advanceTimersByTime(60_001);
    expect(hit(mw, '6.6.6.6')).toBe(200);
    expect(hit(mw, '6.6.6.6')).toBe(429);
    for (let i = 0; i < 5; i++) hit(mw, `30.0.0.${i}`);
    expect(hit(mw, '6.6.6.6')).toBe(429);
  });

  it('keeps memory bounded under many distinct clients', () => {
    const mw = rateLimit({ windowMs: 60_000, max: 5, maxKeys: 100 });
    for (let i = 0; i < 10_000; i++) expect(hit(mw, `ip-${i}`)).toBe(200);
  });
});
