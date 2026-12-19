import express from 'express';
import { pinoHttp } from 'pino-http';
import { randomUUID } from 'node:crypto';
import { logger } from './lib/logger.js';
import { pool } from './lib/db.js';
import { authenticate } from './middleware/auth.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { paymentRoutes } from './routes/payments.js';
import { tokenRoutes } from './routes/tokens.js';
import { PaymentService } from './services/payments.js';
import { type PaymentProcessor } from './processor/processor.js';
import { SimulatedProcessor } from './processor/simulated.js';

export function createApp(processor: PaymentProcessor = new SimulatedProcessor()) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  app.use(
    pinoHttp({
      logger,
      genReqId: (req, res) => {
        const id = (req.headers['x-request-id'] as string) || randomUUID();
        res.setHeader('x-request-id', id);
        return id;
      },
      // Log method/url/status only: request bodies may contain card data.
      serializers: { req: (req) => ({ id: req.id, method: req.method, url: req.url }) },
      autoLogging: process.env.NODE_ENV !== 'test',
    }),
  );
  app.use(express.json({ limit: '32kb' }));

  app.get('/health/live', (_req, res) => {
    res.json({ status: 'ok' });
  });
  app.get('/health/ready', async (_req, res) => {
    try {
      await pool.query('SELECT 1');
      res.json({ status: 'ok' });
    } catch {
      res.status(503).json({ status: 'unavailable' });
    }
  });

  const v1 = express.Router();
  v1.use(authenticate);
  v1.use('/tokens', tokenRoutes());
  v1.use('/payments', paymentRoutes(new PaymentService(processor)));
  app.use('/v1', v1);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
