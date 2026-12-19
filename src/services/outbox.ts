import { type PoolClient } from 'pg';
import { newId } from '../lib/ids.js';

export type EventType =
  | 'payment.authorized'
  | 'payment.captured'
  | 'payment.voided'
  | 'payment.declined'
  | 'payment.failed'
  | 'payment.refunded';

/** Must be called with the same client/transaction as the state change it describes. */
export async function enqueueEvent(
  client: PoolClient,
  merchantId: string,
  type: EventType,
  data: unknown,
): Promise<void> {
  const id = newId('evt');
  const payload = { id, type, created_at: new Date().toISOString(), data };
  await client.query(
    'INSERT INTO outbox_events (id, merchant_id, type, payload) VALUES ($1,$2,$3,$4)',
    [id, merchantId, type, payload],
  );
}
