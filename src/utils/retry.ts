import { AppError } from './errors.js';

export type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>;

export const sleep: Sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new AppError('ABORTED', 'Aborted'));
      return;
    }
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new AppError('ABORTED', 'Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

/** Exponential backoff delays: initial, initial*factor, ... capped at max. */
export function backoffDelay(
  attempt: number,
  initialMs: number,
  maxMs: number,
  factor = 1.6,
): number {
  return Math.min(maxMs, Math.round(initialMs * factor ** attempt));
}
