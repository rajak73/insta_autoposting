import { pino, type Logger, type LoggerOptions } from 'pino';

export type { Logger };

/** Paths pino must never serialize, wherever they appear in a log object. */
const REDACT_PATHS = [
  'accessToken',
  'access_token',
  'token',
  'secret',
  'appSecret',
  'password',
  'authorization',
  'headers.authorization',
  'req.headers.authorization',
  'req.headers["x-hub-signature-256"]',
  'req.headers.cookie',
  '*.accessToken',
  '*.access_token',
  '*.token',
  '*.secret',
  '*.secretAccessKey',
  '*.password',
  '*.authorization',
];

export function createLogger(
  opts: { level?: string; pretty?: boolean; name?: string } = {},
): Logger {
  const options: LoggerOptions = {
    name: opts.name ?? 'reel-bot',
    level: opts.level ?? 'info',
    redact: { paths: REDACT_PATHS, censor: '<redacted>' },
    base: undefined,
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: { level: (label) => ({ level: label }) },
  };
  if (opts.pretty) {
    return pino({
      ...options,
      transport: {
        target: 'pino-pretty',
        options: { colorize: true, translateTime: 'SYS:HH:MM:ss' },
      },
    });
  }
  return pino(options);
}

/** Logger that discards everything (tests). */
export function createSilentLogger(): Logger {
  return pino({ level: 'silent' });
}
