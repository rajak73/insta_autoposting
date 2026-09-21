import fs from 'node:fs/promises';
import path from 'node:path';
import { AppError } from './errors.js';

const JOB_ID_RE = /^[0-9a-f-]{36}$/;

/** Keep only safe filename characters; never allow separators or leading dots. */
export function sanitizeFilename(name: string, fallback = 'file'): string {
  const base = path.basename(name).normalize('NFKD');
  const cleaned = base
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^[._]+/, '')
    .slice(0, 80);
  return cleaned || fallback;
}

/** True if `target` is inside `root` (after resolution). */
export function isInside(root: string, target: string): boolean {
  const r = path.resolve(root);
  const t = path.resolve(target);
  return t === r || t.startsWith(r + path.sep);
}

/** Create (or reuse) the per-job working directory `<tempRoot>/<jobId>`. */
export async function ensureJobDir(tempRoot: string, jobId: string): Promise<string> {
  if (!JOB_ID_RE.test(jobId)) throw new AppError('INVALID_JOB_ID', 'Invalid job id');
  const dir = path.join(path.resolve(tempRoot), jobId);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** Resolve a file inside the job dir, refusing traversal. */
export function jobFile(jobDir: string, filename: string): string {
  const p = path.join(jobDir, sanitizeFilename(filename));
  if (!isInside(jobDir, p)) throw new AppError('PATH_TRAVERSAL', 'Refusing path outside job dir');
  return p;
}

/**
 * Recursively delete a path, but only if it is inside the configured temp root.
 * Never throws on "already gone".
 */
export async function removeInside(
  tempRoot: string,
  target: string | null | undefined,
): Promise<boolean> {
  if (!target) return false;
  if (!isInside(tempRoot, target) || path.resolve(target) === path.resolve(tempRoot)) {
    throw new AppError('PATH_TRAVERSAL', 'Refusing to delete outside the temp directory');
  }
  await fs.rm(target, { recursive: true, force: true });
  return true;
}

export async function fileSize(p: string): Promise<number> {
  return (await fs.stat(p)).size;
}

export async function removeQuietly(p: string | null | undefined): Promise<void> {
  if (!p) return;
  await fs.rm(p, { force: true }).catch(() => undefined);
}
