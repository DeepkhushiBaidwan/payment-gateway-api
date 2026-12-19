import { pool } from './lib/db.js';
import { logger } from './lib/logger.js';
import { deliverDueEvents } from './services/webhooks.js';

let running = true;

async function loop() {
  logger.info('webhook worker started');
  while (running) {
    try {
      const delivered = await deliverDueEvents();
      if (delivered === 0) await new Promise((r) => setTimeout(r, 1000));
    } catch (err) {
      logger.error({ err }, 'worker iteration failed');
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
  await pool.end();
  logger.info('webhook worker stopped');
}

for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => (running = false));
void loop();
