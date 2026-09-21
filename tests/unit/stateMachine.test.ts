import { describe, expect, it } from 'vitest';
import {
  ACTIVE_STATES,
  allowedTransitions,
  assertTransition,
  canTransition,
  isCancellable,
  JOB_STATES,
  statesThatCanReach,
  TERMINAL_STATES,
} from '../../src/services/jobs/stateMachine.js';
import { IllegalTransitionError } from '../../src/utils/errors.js';

describe('job state machine', () => {
  it('allows the happy path RECEIVED → PUBLISHED', () => {
    const path = [
      'RECEIVED',
      'VALIDATING',
      'DOWNLOADING',
      'PROCESSING',
      'UPLOADING_PREVIEW',
      'AWAITING_CONFIRMATION',
      'PUBLISHING',
      'PUBLISHED',
    ] as const;
    for (let i = 0; i < path.length - 1; i++) {
      expect(canTransition(path[i]!, path[i + 1]!)).toBe(true);
    }
  });

  it.each([
    ['RECEIVED', 'PUBLISHING'],
    ['VALIDATING', 'PUBLISHED'],
    ['DOWNLOADING', 'AWAITING_CONFIRMATION'],
    ['AWAITING_CONFIRMATION', 'PUBLISHED'], // must pass through PUBLISHING
    ['PUBLISHING', 'CANCELLED'], // cannot cancel an in-flight publish
    ['PUBLISHED', 'PUBLISHING'], // never publish twice
    ['CANCELLED', 'PUBLISHING'],
    ['EXPIRED', 'AWAITING_CONFIRMATION'],
    ['REJECTED', 'DOWNLOADING'],
  ] as const)('rejects illegal transition %s → %s', (from, to) => {
    expect(canTransition(from, to)).toBe(false);
    expect(() => assertTransition(from, to)).toThrow(IllegalTransitionError);
  });

  it('terminal states have no outgoing transitions', () => {
    expect([...TERMINAL_STATES].sort()).toEqual(['CANCELLED', 'EXPIRED', 'PUBLISHED', 'REJECTED']);
    for (const s of TERMINAL_STATES) expect(allowedTransitions(s)).toHaveLength(0);
  });

  it('only AWAITING_CONFIRMATION and retryable PUBLISH_FAILED can start publishing', () => {
    expect(statesThatCanReach('PUBLISHING').sort()).toEqual([
      'AWAITING_CONFIRMATION',
      'PUBLISH_FAILED',
    ]);
  });

  it('a failed download can be resumed with an MP4 but not skip processing', () => {
    expect(canTransition('DOWNLOAD_FAILED', 'DOWNLOADING')).toBe(true);
    expect(canTransition('DOWNLOAD_FAILED', 'AWAITING_CONFIRMATION')).toBe(false);
  });

  it('every active state except PUBLISHING is cancellable', () => {
    for (const s of ACTIVE_STATES) {
      expect(isCancellable(s)).toBe(s !== 'PUBLISHING');
    }
  });

  it('every state is reachable from RECEIVED', () => {
    const seen = new Set<string>(['RECEIVED']);
    const queue = ['RECEIVED'] as (typeof JOB_STATES)[number][];
    while (queue.length) {
      const s = queue.shift()!;
      for (const n of allowedTransitions(s)) {
        if (!seen.has(n)) {
          seen.add(n);
          queue.push(n);
        }
      }
    }
    expect([...seen].sort()).toEqual([...JOB_STATES].sort());
  });
});
