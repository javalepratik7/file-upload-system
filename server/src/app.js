import express from 'express';
import cors from 'cors';
import { pinoHttp } from 'pino-http';
import { config } from './config/index.js';
import { logger } from './lib/logger.js';
import { notFound, errorHandler } from './middleware/errors.js';
import healthRouter from './routes/health.js';
import authRouter from './routes/auth.js';
import filesRouter from './routes/files.js';
import naiveRouter from './routes/naive.js';
import adminRouter from './routes/admin.js';

export function createApp({ log = true } = {}) {
  const app = express();

  app.use(cors({ origin: config.clientOrigin }));
  if (log) {
    app.use(pinoHttp({
      logger,
      autoLogging: { ignore: (req) => req.url === '/api/health' },
      customLogLevel: (_req, res, err) => (err || res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info'),
    }));
  }
  // The API only ever receives small JSON. 100 KB is plenty: file bytes go to storage.
  app.use(express.json({ limit: '100kb' }));

  app.use('/api/health', healthRouter);
  app.use('/api/auth', authRouter);
  app.use('/api/files', filesRouter);
  app.use('/api/naive', naiveRouter);
  app.use('/api/admin', adminRouter);

  app.use(notFound);
  app.use(errorHandler);
  return app;
}
