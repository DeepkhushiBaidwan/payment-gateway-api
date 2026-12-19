import { pool } from '../src/lib/db.js';
import { createMerchant } from '../src/services/merchants.js';

const name = process.argv[2] ?? 'Demo Coffee Shop';
const webhookUrl = process.argv[3] ?? null;
const { merchant, apiKey } = await createMerchant(pool, name, webhookUrl);
console.log(`Merchant:       ${merchant.id} (${merchant.name})`);
console.log(`API key:        ${apiKey}   <- shown once, store it now`);
console.log(`Webhook secret: ${merchant.webhook_secret}`);
await pool.end();
