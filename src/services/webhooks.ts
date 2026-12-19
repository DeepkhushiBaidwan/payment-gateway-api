import { createHmac } from 'node:crypto';
import { pool } from '../lib/db.js';
import { logger } from '../lib/logger.js';

const MAX_ATTEMPTS = 8;
const BATCH_SIZE = 20;
const LEASE_SECONDS = 60;
const TIMEOUT_MS = 5_000;

/** Signature header: t=<unix seconds>,v1=<hex HMAC-SHA256 of "t.body">. Timestamp lets receivers reject replays. */
export function signPayload(secret: string, body: string, timestamp: number): string {
  const sig = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
  return `t=${timestamp},v1=${sig}`;
}

/** Exponential backoff: 10s, 20s, 40s ... capped at 1 hour. */
export function backoffSeconds(attempts: number): number {
  return Math.min(10 * 2 ** (attempts - 1), 3600);
}

interface DueEvent {
  id: string;
  type: string;
  payload: unknown;
  attempts: number;
  webhook_url: string | null;
  webhook_secret: string;
}

/**
 * Claims a batch with FOR UPDATE SKIP LOCKED and a short lease, so many worker replicas can run
 * in parallel without delivering the same event twice concurrently. HTTP calls happen outside
 * any transaction. Delivery is at-least-once: receivers dedupe on the event id.
 */
export async function deliverDueEvents(fetchImpl: typeof fetch = fetch): Promise<number> {
  const { rows } = await pool.query<DueEvent>(
    `UPDATE outbox_events o SET locked_until = now() + make_interval(secs => $2)
     FROM merchants m
     WHERE o.merchant_id = m.id AND o.id IN (
       SELECT id FROM outbox_events
       WHERE status = 'pending' AND next_attempt_at <= now() AND (locked_until IS NULL OR locked_until < now())
       ORDER BY next_attempt_at
       LIMIT $1
       FOR UPDATE SKIP LOCKED
     )
     RETURNING o.id, o.type, o.payload, o.attempts, m.webhook_url, m.webhook_secret`,
    [BATCH_SIZE, LEASE_SECONDS],
  );

  await Promise.all(rows.map((event) => deliver(event, fetchImpl)));
  return rows.length;
}

async function deliver(event: DueEvent, fetchImpl: typeof fetch) {
  if (!event.webhook_url) {
    await pool.query(`UPDATE outbox_events SET status = 'delivered', delivered_at = now(), locked_until = NULL WHERE id = $1`, [event.id]);
    return;
  }
  const body = JSON.stringify(event.payload);
  try {
    const res = await fetchImpl(event.webhook_url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-gateway-event-id': event.id,
        'x-gateway-signature': signPayload(event.webhook_secret, body, Math.floor(Date.now() / 1000)),
      },
      body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    await pool.query(
      `UPDATE outbox_events SET status = 'delivered', delivered_at = now(), attempts = attempts + 1, locked_until = NULL WHERE id = $1`,
      [event.id],
    );
  } catch (err) {
    const attempts = event.attempts + 1;
    const failed = attempts >= MAX_ATTEMPTS;
    logger.warn({ eventId: event.id, attempts, err: (err as Error).message }, 'webhook delivery failed');
    await pool.query(
      `UPDATE outbox_events
       SET attempts = $2, last_error = $3, locked_until = NULL,
           status = CASE WHEN $4 THEN 'failed'::outbox_status ELSE 'pending'::outbox_status END,
           next_attempt_at = now() + make_interval(secs => $5)
       WHERE id = $1`,
      [event.id, attempts, (err as Error).message.slice(0, 500), failed, backoffSeconds(attempts)],
    );
  }
}
