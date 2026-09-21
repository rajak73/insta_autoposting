import { spawn } from 'node:child_process';
import { AppError } from './errors.js';
import { sanitizeText } from './redact.js';

export interface RunOptions {
  timeoutMs: number;
  /** Cap on captured stdout/stderr each; extra output is discarded (not buffered). */
  maxOutputBytes?: number;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  /** Grace period between SIGTERM and SIGKILL. */
  killGraceMs?: number;
}

export interface RunResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
}

/** Environment variables a child process may inherit. Secrets (tokens, R2 keys) are never passed. */
const INHERITED_ENV = [
  'PATH',
  'HOME',
  'LANG',
  'LC_ALL',
  'TMPDIR',
  'TZ',
  'SystemRoot',
  'FONTCONFIG_PATH',
  'FONTCONFIG_FILE',
];

export function safeChildEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of INHERITED_ENV) {
    const v = process.env[k];
    if (v !== undefined) env[k] = v;
  }
  return { ...env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1', ...extra };
}

/**
 * Run a binary with an argument vector — never through a shell, so no argument can be
 * interpreted as shell syntax. Enforces a wall-clock timeout and bounded output capture.
 */
export function runProcess(
  command: string,
  args: readonly string[],
  opts: RunOptions,
): Promise<RunResult> {
  const maxOut = opts.maxOutputBytes ?? 1024 * 1024;
  const started = Date.now();

  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new AppError('ABORTED', 'Operation aborted before start'));
      return;
    }
    const child = spawn(command, args as string[], {
      shell: false,
      cwd: opts.cwd,
      env: opts.env ?? safeChildEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outLen = 0;
    let errLen = 0;
    let timedOut = false;
    let aborted = false;
    let killTimer: NodeJS.Timeout | undefined;

    const kill = () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill('SIGTERM');
      killTimer = setTimeout(() => child.kill('SIGKILL'), opts.killGraceMs ?? 3000);
      killTimer.unref();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, opts.timeoutMs);
    timer.unref();

    const onAbort = () => {
      aborted = true;
      kill();
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', (chunk: Buffer) => {
      if (outLen < maxOut) {
        out.push(chunk.subarray(0, maxOut - outLen));
        outLen += chunk.length;
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (errLen < maxOut) {
        err.push(chunk.subarray(0, maxOut - errLen));
        errLen += chunk.length;
      }
    });

    child.on('error', (e: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      opts.signal?.removeEventListener('abort', onAbort);
      const code = e.code === 'ENOENT' ? 'BINARY_NOT_FOUND' : 'SPAWN_FAILED';
      reject(
        new AppError(code, `Could not start ${command}: ${e.code ?? e.message}`, { cause: e }),
      );
    });

    child.on('close', (exitCode, signal) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      opts.signal?.removeEventListener('abort', onAbort);
      resolve({
        exitCode,
        signal,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
        timedOut,
        aborted,
        durationMs: Date.now() - started,
      });
    });
  });
}

/** Last meaningful stderr lines, sanitized for storage/logging. */
export function summarizeStderr(stderr: string, maxLength = 400): string {
  const lines = stderr
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return sanitizeText(lines.slice(-4).join(' | '), maxLength);
}
