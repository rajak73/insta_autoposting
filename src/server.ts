import fs from 'node:fs/promises';
import type { Server } from 'node:http';
import mongoose from 'mongoose';
import { createApp } from './app.js';
import { loadConfig, loadDotEnv } from './config/index.js';
import { buildContainer, type Container } from './container.js';
import { JobModel } from './models/Job.js';
import { ProcessedEventModel } from './models/ProcessedEvent.js';
import { StoredTokenModel } from './models/StoredToken.js';
import { ConfigError } from './utils/errors.js';
import { maskSecret, sanitizeText } from './utils/redact.js';

async function start(): Promise<{ c: Container; server: Server }> {
  loadDotEnv();
  const config = loadConfig();
  const c = buildContainer(config);
  const { logger } = c;

  const caps = await c.ffmpeg.checkCapabilities();
  if (!caps.ok) {
    for (const p of caps.problems) logger.error(p);
    if (config.env === 'production') throw new Error('FFmpeg capability check failed');
  }
  if (!config.r2)
    logger.warn('R2 is not configured: previews cannot be uploaded until R2_* variables are set');

  if (config.instagram.allowedSenderIds.size === 0) {
    logger.warn(
      'ALLOWED_SENDER_IDS is empty: every DM is rejected and its sender ID logged (setup/discovery mode)',
    );
  }

  await fs.mkdir(config.jobs.tempDir, { recursive: true, mode: 0o700 });
  await mongoose.connect(config.mongodbUri, { serverSelectionTimeoutMS: 15_000 });
  await Promise.all([
    JobModel.syncIndexes(),
    ProcessedEventModel.syncIndexes(),
    StoredTokenModel.syncIndexes(),
  ]);

  logger.info(
    {
      env: config.env,
      dryRun: config.publishing.dryRun,
      dmDryRun: config.messaging.dmDryRun,
      apiVersion: config.instagram.apiVersion,
      igUserId: config.instagram.userId,
      tokenFingerprint: maskSecret(config.instagram.accessToken),
      allowedSenders: config.instagram.allowedSenderIds.size,
      allowedSources: [...config.instagram.allowedSourceUsernames],
      downloaders: config.downloads.order,
      adminApi: Boolean(config.admin.apiToken),
    },
    'configuration loaded',
  );

  const recovery = await c.jobs.recoverInterruptedJobs();
  if (recovery.resumed + recovery.failed + recovery.publishing > 0)
    logger.info(recovery, 'recovered interrupted jobs');
  c.cleanup.start();

  if (config.security.tokenAutoRefresh) {
    const refresh = () =>
      c.tokens
        .refreshIfStale(7)
        .catch((err: unknown) =>
          logger.error({ msg: sanitizeText((err as Error).message) }, 'token refresh failed'),
        );
    void refresh();
    setInterval(() => void refresh(), 24 * 3600_000).unref();
  }

  const app = createApp(c);
  const server = app.listen(config.port, () => logger.info({ port: config.port }, 'listening'));
  server.requestTimeout = 30_000;
  server.headersTimeout = 20_000;
  return { c, server };
}

function installShutdown(c: Container, server: Server): void {
  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    const timeout = c.config.jobs.shutdownTimeoutMs;
    c.logger.info({ signal }, 'shutting down gracefully');
    const force = setTimeout(() => {
      c.logger.error('forced exit after shutdown timeout');
      process.exit(1);
    }, timeout + 10_000);
    force.unref();
    server.close();
    c.cleanup.stop();
    await c.pending.drain(timeout);
    await Promise.all([c.processingRunner.shutdown(timeout), c.publishRunner.shutdown(timeout)]);
    await mongoose.disconnect().catch(() => undefined);
    c.logger.info('shutdown complete');
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('unhandledRejection', (reason) => {
    c.logger.error(
      { msg: sanitizeText((reason as Error)?.message ?? String(reason)) },
      'unhandled rejection',
    );
  });
}

start()
  .then(({ c, server }) => installShutdown(c, server))
  .catch((err: unknown) => {
    if (err instanceof ConfigError) console.error(err.message);
    else console.error('Startup failed:', (err as Error).message);
    process.exit(1);
  });
