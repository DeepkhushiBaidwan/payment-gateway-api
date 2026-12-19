import { createApp } from './app.js';
import { config } from './config.js';
import { pool } from './lib/db.js';
import { logger } from './lib/logger.js';

const server = createApp().listen(config.PORT, () => logger.info({ port: config.PORT }, 'payment API listening'));

// Graceful shutdown: stop accepting connections, let in-flight payments finish, then close the pool.
function shutdown(signal: string) {
  logger.info({ signal }, 'shutting down');
  server.close(async () => {
    await pool.end();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 15_000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
