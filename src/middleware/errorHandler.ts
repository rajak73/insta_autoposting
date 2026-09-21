import type { NextFunction, Request, Response } from 'express';
import { AppError } from '../utils/errors.js';
import type { Logger } from '../utils/logger.js';
import { sanitizeText } from '../utils/redact.js';

export function notFound(_req: Request, res: Response): void {
  res.status(404).json({ error: 'not found' });
}

/** Final error handler: stable codes, no stack traces or secrets in responses. */
export function errorHandler(logger: Logger) {
  return (err: unknown, req: Request, res: Response, _next: NextFunction): void => {
    const e = err as { type?: string; status?: number };
    if (e.type === 'entity.too.large') {
      res.status(413).json({ error: 'payload too large' });
      return;
    }
    if (e.type === 'entity.parse.failed') {
      res.status(400).json({ error: 'invalid JSON' });
      return;
    }
    if (err instanceof AppError) {
      res.status(400).json({ error: err.code, message: sanitizeText(err.message, 300) });
      return;
    }
    logger.error(
      { path: req.path, msg: sanitizeText((err as Error)?.message ?? String(err)) },
      'unhandled request error',
    );
    res.status(500).json({ error: 'internal error' });
  };
}
