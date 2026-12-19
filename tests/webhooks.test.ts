import { createServer, type IncomingMessage } from 'node:http';
import { type AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newMerchant, pool } from './helpers.js';
import { deliverDueEvents, signPayload } from '../src/services/webhooks.js';

interface Received { headers: IncomingMessage['headers']; body: string }
const received: Received[] = [];
let failNext = 0;
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    if (failNext > 0) {
      failNext--;
      res.writeHead(500).end();
      return;
    }
    received.push({ headers: req.headers, body });
    res.writeHead(200).end();
  });
});

let url = '';
beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hooks`;
  // Start from a clean outbox so other test files' events don't interfere.
  await pool.query(`UPDATE outbox_events SET status = 'delivered' WHERE status = 'pending'`);
});
afterAll(async () => {
  server.close();
  await pool.end();
});

describe('webhook delivery (transactional outbox)', () => {
  it('delivers signed events written atomically with the payment', async () => {
    const m = await newMerchant(url);
    const pay = await m.payment();
    await deliverDueEvents();

    const evt = received.find((r) => JSON.parse(r.body).data.id === pay.body.id);
    expect(evt).toBeDefined();
    const payload = JSON.parse(evt!.body);
    expect(payload.type).toBe('payment.captured');

    // Receiver-side verification, as a merchant would do it.
    const header = String(evt!.headers['x-gateway-signature']);
    const t = Number(/t=(\d+)/.exec(header)![1]);
    expect(header).toBe(signPayload(m.merchant.webhook_secret, evt!.body, t));
  });

  it('retries failed deliveries with backoff', async () => {
    const m = await newMerchant(url);
    failNext = 1;
    const pay = await m.payment();
    await deliverDueEvents();
    const { rows } = await pool.query(
      `SELECT status, attempts, next_attempt_at > now() AS deferred FROM outbox_events WHERE payload->'data'->>'id' = $1`,
      [pay.body.id],
    );
    expect(rows[0]).toMatchObject({ status: 'pending', attempts: 1, deferred: true });

    await pool.query(`UPDATE outbox_events SET next_attempt_at = now() WHERE payload->'data'->>'id' = $1`, [pay.body.id]);
    await deliverDueEvents();
    const after = await pool.query(`SELECT status, attempts FROM outbox_events WHERE payload->'data'->>'id' = $1`, [pay.body.id]);
    expect(after.rows[0]).toMatchObject({ status: 'delivered', attempts: 2 });
  });
});
