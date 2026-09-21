import express, { type Express } from 'express';
import helmet from 'helmet';
import type { Container } from './container.js';
import { errorHandler, notFound } from './middleware/errorHandler.js';
import { buildRouter } from './routes/index.js';

export function createApp(c: Container): Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', c.config.trustProxy);
  app.use(helmet());
  app.use((req, _res, next) => {
    // Log method/path only: no query strings (verify tokens) or bodies.
    c.logger.debug({ method: req.method, path: req.path }, 'request');
    next();
  });
  app.use(buildRouter(c));
  app.use(notFound);
  app.use(errorHandler(c.logger));
  return app;
}
