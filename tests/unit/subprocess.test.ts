import { describe, expect, it } from 'vitest';
import { runProcess, safeChildEnv } from '../../src/utils/subprocess.js';

const node = process.execPath;

describe('runProcess', () => {
  it('passes arguments verbatim without a shell (no command injection)', async () => {
    const evil = '"; rm -rf / #$(whoami)`id`';
    const res = await runProcess(
      node,
      ['-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))', evil],
      {
        timeoutMs: 10_000,
      },
    );
    expect(res.exitCode).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual([evil]);
  });

  it('kills processes that exceed the timeout', async () => {
    const res = await runProcess(node, ['-e', 'setTimeout(()=>{}, 60000)'], {
      timeoutMs: 300,
      killGraceMs: 200,
    });
    expect(res.timedOut).toBe(true);
    expect(res.exitCode).not.toBe(0);
  });

  it('caps captured output', async () => {
    const res = await runProcess(node, ['-e', 'process.stdout.write("x".repeat(100000))'], {
      timeoutMs: 10_000,
      maxOutputBytes: 1000,
    });
    expect(res.stdout.length).toBe(1000);
  });

  it('reports a missing binary with a stable code', async () => {
    await expect(runProcess('/nonexistent/binary', [], { timeoutMs: 1000 })).rejects.toMatchObject({
      code: 'BINARY_NOT_FOUND',
    });
  });

  it('supports aborting', async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 100);
    const res = await runProcess(node, ['-e', 'setTimeout(()=>{}, 60000)'], {
      timeoutMs: 10_000,
      signal: ac.signal,
    });
    expect(res.aborted).toBe(true);
  });

  it('never leaks application secrets into child environments', () => {
    process.env.INSTAGRAM_ACCESS_TOKEN = 'secret-token';
    process.env.R2_SECRET_ACCESS_KEY = 'secret-key';
    const env = safeChildEnv();
    expect(env.INSTAGRAM_ACCESS_TOKEN).toBeUndefined();
    expect(env.R2_SECRET_ACCESS_KEY).toBeUndefined();
    expect(env.PATH).toBeDefined();
    delete process.env.INSTAGRAM_ACCESS_TOKEN;
    delete process.env.R2_SECRET_ACCESS_KEY;
  });
});
