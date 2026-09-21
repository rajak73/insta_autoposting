import type { AppConfig, DownloaderName } from './config/env.js';
import { CleanupService } from './services/cleanup/cleanupService.js';
import { DirectVideoAttachmentDownloader } from './services/downloaders/directVideoDownloader.js';
import { DownloaderChain } from './services/downloaders/downloaderChain.js';
import { InstaloaderDownloader } from './services/downloaders/instaloaderDownloader.js';
import type { ReelDownloader } from './services/downloaders/types.js';
import { YtDlpDownloader } from './services/downloaders/ytDlpDownloader.js';
import { GraphClient } from './services/instagram/graphClient.js';
import { EventDeduplicator, InboundMessageHandler } from './services/instagram/inboundHandler.js';
import {
  InstagramMessenger,
  LoggingMessenger,
  type Messenger,
} from './services/instagram/messenger.js';
import {
  DryRunPublisher,
  GraphReelPublisher,
  ReelContainerApi,
  type ReelPublisher,
} from './services/instagram/publisher.js';
import { TokenProvider } from './services/instagram/tokenProvider.js';
import { JobRepository } from './services/jobs/jobRepository.js';
import { JobRunner } from './services/jobs/jobRunner.js';
import { JobService } from './services/jobs/jobService.js';
import { SourceVerifier } from './services/jobs/sourceVerifier.js';
import {
  R2ObjectStorage,
  UnconfiguredStorage,
  type ObjectStorage,
} from './services/storage/objectStorage.js';
import { FfmpegService } from './services/video/ffmpegService.js';
import { FfprobeService } from './services/video/ffprobe.js';
import { createLogger, type Logger } from './utils/logger.js';
import { PendingWork } from './utils/pendingWork.js';
import { DEFAULT_MEDIA_HOST_SUFFIXES, type HostResolver } from './utils/urlSafety.js';

export interface Container {
  config: AppConfig;
  logger: Logger;
  repo: JobRepository;
  jobs: JobService;
  inbound: InboundMessageHandler;
  cleanup: CleanupService;
  storage: ObjectStorage;
  messenger: Messenger;
  publisher: ReelPublisher;
  ffmpeg: FfmpegService;
  graph: GraphClient;
  tokens: TokenProvider;
  chain: DownloaderChain;
  processingRunner: JobRunner;
  publishRunner: JobRunner;
  pending: PendingWork;
}

/** Test seams: replace network-facing pieces with fakes. */
export interface ContainerOverrides {
  logger?: Logger;
  fetchImpl?: typeof fetch;
  resolver?: HostResolver;
  messenger?: Messenger;
  publisher?: ReelPublisher;
  storage?: ObjectStorage;
  downloaders?: ReelDownloader[];
  now?: () => Date;
}

export function buildContainer(config: AppConfig, o: ContainerOverrides = {}): Container {
  const logger = o.logger ?? createLogger({ level: config.logLevel, pretty: config.logPretty });
  const tokens = new TokenProvider(
    config.instagram.accessToken,
    config.security.tokenEncryptionKey,
    logger,
    {
      host: config.instagram.graphHost,
      ...(o.fetchImpl ? { fetchImpl: o.fetchImpl } : {}),
    },
  );
  const graph = new GraphClient({
    host: config.instagram.graphHost,
    version: config.instagram.apiVersion,
    token: () => tokens.get(),
    logger,
    ...(o.fetchImpl ? { fetchImpl: o.fetchImpl } : {}),
  });
  const igUserId = config.instagram.userId;

  const messenger =
    o.messenger ??
    (config.messaging.dmDryRun
      ? new LoggingMessenger(logger)
      : new InstagramMessenger(graph, igUserId, logger));

  const containers = new ReelContainerApi(
    graph,
    igUserId,
    {
      initialMs: config.publishing.pollInitialMs,
      maxMs: config.publishing.pollMaxMs,
      timeoutMs: config.publishing.timeoutMs,
    },
    logger,
  );
  const publisher =
    o.publisher ??
    (config.publishing.dryRun
      ? new DryRunPublisher(logger, config.publishing.dryRunValidateContainer ? containers : null)
      : new GraphReelPublisher(graph, containers, igUserId, logger));

  const storage =
    o.storage ?? (config.r2 ? new R2ObjectStorage(config.r2, logger) : new UnconfiguredStorage());

  const ffprobe = new FfprobeService(config.video.ffprobePath);
  const ffmpeg = new FfmpegService(config, ffprobe, logger);

  const mediaHosts = [...DEFAULT_MEDIA_HOST_SUFFIXES, ...config.downloads.extraAllowedHosts];
  const factories: Record<DownloaderName, () => ReelDownloader> = {
    instaloader: () =>
      new InstaloaderDownloader({
        pythonPath: config.downloads.pythonPath,
        helperPath: config.downloads.instaloaderHelperPath,
        timeoutMs: config.downloads.timeoutMs,
        mediaHostSuffixes: mediaHosts,
        logger,
        ...(o.fetchImpl ? { fetchImpl: o.fetchImpl } : {}),
        ...(o.resolver ? { resolver: o.resolver } : {}),
      }),
    'yt-dlp': () =>
      new YtDlpDownloader({
        ytDlpPath: config.downloads.ytDlpPath,
        ffmpegPath: config.video.ffmpegPath,
        timeoutMs: config.downloads.timeoutMs,
        logger,
      }),
    direct: () =>
      new DirectVideoAttachmentDownloader(mediaHosts, {
        ...(o.fetchImpl ? { fetchImpl: o.fetchImpl } : {}),
        ...(o.resolver ? { resolver: o.resolver } : {}),
      }),
  };
  const adapters = o.downloaders ?? config.downloads.order.map((name) => factories[name]());
  const chain = new DownloaderChain(
    adapters,
    (file, signal) => ffprobe.probe(file, signal),
    { maxBytes: config.downloads.maxBytes, timeoutMs: config.downloads.timeoutMs },
    logger,
  );
  const verifier = new SourceVerifier(
    (ref, signal) => chain.resolveOwner(ref, signal),
    config.instagram.allowedSourceUsernames,
  );

  const repo = new JobRepository(config.jobs.codeLength);
  const processingRunner = new JobRunner('processing', config.jobs.concurrency, logger);
  const publishRunner = new JobRunner('publishing', 1, logger);

  const jobs = new JobService({
    config,
    repo,
    chain,
    verifier,
    ffmpeg,
    storage,
    publisher,
    messenger,
    processingRunner,
    publishRunner,
    logger,
    ...(o.now ? { now: o.now } : {}),
  });
  const inbound = new InboundMessageHandler({
    config,
    jobs,
    dedupe: new EventDeduplicator(),
    logger,
  });
  const cleanup = new CleanupService({
    config,
    repo,
    jobs,
    storage,
    logger,
    ...(o.now ? { now: o.now } : {}),
  });

  return {
    config,
    logger,
    repo,
    jobs,
    inbound,
    cleanup,
    storage,
    messenger,
    publisher,
    ffmpeg,
    graph,
    tokens,
    chain,
    processingRunner,
    publishRunner,
    pending: new PendingWork(),
  };
}
