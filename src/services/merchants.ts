import { createHash, randomBytes } from 'node:crypto';
import { type Db } from '../lib/db.js';
import { newId } from '../lib/ids.js';

export interface Merchant {
  id: string;
  name: string;
  webhook_url: string | null;
  webhook_secret: string;
}

export const hashApiKey = (key: string) => createHash('sha256').update(key).digest('hex');

/** Returns the plaintext API key exactly once; only its hash is stored. */
export async function createMerchant(db: Db, name: string, webhookUrl: string | null) {
  const apiKey = `sk_test_${randomBytes(24).toString('base64url')}`;
  const webhookSecret = `whsec_${randomBytes(24).toString('base64url')}`;
  const { rows } = await db.query<Merchant>(
    `INSERT INTO merchants (id, name, api_key_hash, webhook_url, webhook_secret)
     VALUES ($1,$2,$3,$4,$5) RETURNING id, name, webhook_url, webhook_secret`,
    [newId('mch'), name, hashApiKey(apiKey), webhookUrl, webhookSecret],
  );
  return { merchant: rows[0]!, apiKey };
}

export async function findMerchantByApiKey(db: Db, apiKey: string): Promise<Merchant | null> {
  const { rows } = await db.query<Merchant>(
    'SELECT id, name, webhook_url, webhook_secret FROM merchants WHERE api_key_hash = $1',
    [hashApiKey(apiKey)],
  );
  return rows[0] ?? null;
}
