import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { app, newMerchant, pool, TEST_CARDS } from './helpers.js';

afterAll(() => pool.end());

describe('authentication', () => {
  it('rejects missing and invalid API keys', async () => {
    expect((await request(app).get('/v1/payments')).status).toBe(401);
    const res = await request(app).get('/v1/payments').set('Authorization', 'Bearer sk_test_nope');
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('unauthorized');
  });

  it('isolates merchants from each other', async () => {
    const a = await newMerchant();
    const b = await newMerchant();
    const pay = await a.payment();
    expect((await b.get(`/v1/payments/${pay.body.id}`)).status).toBe(404);
    expect((await b.post(`/v1/payments/${pay.body.id}/refunds`)).status).toBe(404);
  });
});

describe('tokenization', () => {
  it('never stores or returns the card number in plaintext', async () => {
    const m = await newMerchant();
    const res = await m.post('/v1/tokens', { card: { number: '4242 4242 4242 4242', exp_month: 1, exp_year: 2099, cvc: '123' } });
    expect(res.status).toBe(201);
    expect(res.body.card).toMatchObject({ brand: 'visa', last4: '4242' });
    expect(JSON.stringify(res.body)).not.toContain('4242424242424242');

    const { rows } = await pool.query('SELECT row_to_json(t)::text AS j FROM card_tokens t WHERE id = $1', [res.body.id]);
    expect(rows[0].j).not.toContain('4242424242424242');
    expect(rows[0].j).not.toContain('123"');
  });

  it('rejects invalid and expired cards', async () => {
    const m = await newMerchant();
    const bad = await m.post('/v1/tokens', { card: { number: '4242424242424241', exp_month: 1, exp_year: 2099, cvc: '123' } });
    expect(bad.body.error.code).toBe('invalid_card_number');
    const expired = await m.post('/v1/tokens', { card: { number: TEST_CARDS.approve, exp_month: 1, exp_year: 2020, cvc: '123' } });
    expect(expired.body.error.code).toBe('card_expired');
  });
});

describe('payment lifecycle', () => {
  it('authorizes, partially captures, refunds in parts, and keeps the ledger balanced', async () => {
    const m = await newMerchant();
    const auth = await m.payment({ amount: 10_000, capture: false });
    expect(auth.status).toBe(201);
    expect(auth.body.status).toBe('authorized');
    const id = auth.body.id;

    const cap = await m.post(`/v1/payments/${id}/capture`, { amount: 8_000 });
    expect(cap.body).toMatchObject({ status: 'captured', amount_captured: 8_000 });

    const r1 = await m.post(`/v1/payments/${id}/refunds`, { amount: 3_000, reason: 'damaged' });
    expect(r1.status).toBe(201);
    expect(r1.body.payment).toMatchObject({ status: 'partially_refunded', amount_refunded: 3_000 });

    const r2 = await m.post(`/v1/payments/${id}/refunds`); // remainder
    expect(r2.body.amount).toBe(5_000);
    expect(r2.body.payment.status).toBe('refunded');

    const over = await m.post(`/v1/payments/${id}/refunds`, { amount: 1 });
    expect(over.status).toBe(409);

    const full = await m.get(`/v1/payments/${id}`);
    expect(full.body.refunds).toHaveLength(2);

    const { rows } = await pool.query(
      `SELECT account, SUM(CASE WHEN direction='debit' THEN amount ELSE -amount END)::int AS balance
       FROM ledger_entries WHERE payment_id = $1 GROUP BY account`,
      [id],
    );
    // Captured 80.00 then refunded 80.00: every account nets to zero.
    expect(rows.every((r) => r.balance === 0)).toBe(true);

    const events = await pool.query('SELECT to_status FROM payment_events WHERE payment_id = $1 ORDER BY id', [id]);
    expect(events.rows.map((e) => e.to_status)).toEqual(['pending', 'authorized', 'captured', 'partially_refunded', 'refunded']);
  });

  it('exposes the audit trail and balanced ledger via the timeline endpoint', async () => {
    const m = await newMerchant();
    const pay = await m.payment({ amount: 5_000 });
    await m.post(`/v1/payments/${pay.body.id}/refunds`, { amount: 2_000 });
    const res = await m.get(`/v1/payments/${pay.body.id}/timeline`);
    expect(res.status).toBe(200);
    expect(res.body.events.map((e: { to_status: string }) => e.to_status)).toEqual(['pending', 'captured', 'partially_refunded']);
    expect(res.body.ledger).toHaveLength(4);
    const net = res.body.ledger.reduce((a: number, l: { direction: string; amount: number }) => a + (l.direction === 'debit' ? l.amount : -l.amount), 0);
    expect(net).toBe(0);
    const other = await newMerchant();
    expect((await other.get(`/v1/payments/${pay.body.id}/timeline`)).status).toBe(404);
  });

  it('serves the demo console', async () => {
    const res = await request(app).get('/demo/');
    expect(res.status).toBe(200);
    expect(res.text).toContain('Demo console');
  });

  it('records declines and processor failures without moving money', async () => {
    const m = await newMerchant();
    const declined = await m.payment({ card: TEST_CARDS.insufficientFunds });
    expect(declined.body).toMatchObject({ status: 'declined', decline_code: 'insufficient_funds' });
    const failed = await m.payment({ card: TEST_CARDS.processorTimeout });
    expect(failed.body).toMatchObject({ status: 'failed', decline_code: 'processor_unavailable' });
    const ledger = await pool.query('SELECT 1 FROM ledger_entries WHERE payment_id = ANY($1)', [[declined.body.id, failed.body.id]]);
    expect(ledger.rowCount).toBe(0);
  });

  it('rejects illegal transitions', async () => {
    const m = await newMerchant();
    const captured = await m.payment();
    const v = await m.post(`/v1/payments/${captured.body.id}/void`);
    expect(v.status).toBe(409);
    expect(v.body.error.code).toBe('invalid_state');

    const authorized = await m.payment({ capture: false });
    expect((await m.post(`/v1/payments/${authorized.body.id}/refunds`)).status).toBe(409);
    expect((await m.post(`/v1/payments/${authorized.body.id}/void`)).body.status).toBe('voided');
    expect((await m.post(`/v1/payments/${authorized.body.id}/capture`)).status).toBe(409);
  });

  it('validates input', async () => {
    const m = await newMerchant();
    const res = await m.post('/v1/payments', { token: await m.token(), amount: 10.5, currency: 'CAD' });
    expect(res.status).toBe(400);
    expect(res.body.error.details[0].path).toBe('amount');
  });

  it('paginates with a stable cursor', async () => {
    const m = await newMerchant();
    for (let i = 0; i < 5; i++) await m.payment({ amount: 100 + i });
    const page1 = await m.get('/v1/payments?limit=3');
    expect(page1.body.data).toHaveLength(3);
    expect(page1.body.has_more).toBe(true);
    const page2 = await m.get(`/v1/payments?limit=3&starting_after=${page1.body.data[2].id}`);
    expect(page2.body.data).toHaveLength(2);
    expect(page2.body.has_more).toBe(false);
    const ids = [...page1.body.data, ...page2.body.data].map((p: { id: string }) => p.id);
    expect(new Set(ids).size).toBe(5);
  });
});

describe('idempotency', () => {
  it('replays the original response instead of charging twice', async () => {
    const m = await newMerchant();
    const body = { token: await m.token(), amount: 2_500, currency: 'CAD' };
    const key = randomUUID();
    const first = await m.post('/v1/payments', body, key);
    const retry = await m.post('/v1/payments', body, key);
    expect(retry.status).toBe(first.status);
    expect(retry.body.id).toBe(first.body.id);
    expect(retry.headers['idempotent-replayed']).toBe('true');
    const count = await pool.query('SELECT count(*)::int AS n FROM payments WHERE merchant_id = $1', [m.merchant.id]);
    expect(count.rows[0].n).toBe(1);
  });

  it('creates exactly one payment when the same request races itself', async () => {
    const m = await newMerchant();
    const body = { token: await m.token(), amount: 2_500, currency: 'CAD' };
    const key = randomUUID();
    const results = await Promise.all(Array.from({ length: 5 }, () => m.post('/v1/payments', body, key)));
    const ok = results.filter((r) => r.status === 201);
    expect(new Set(ok.map((r) => r.body.id)).size).toBe(1);
    expect(results.every((r) => r.status === 201 || r.status === 409)).toBe(true);
    const count = await pool.query('SELECT count(*)::int AS n FROM payments WHERE merchant_id = $1', [m.merchant.id]);
    expect(count.rows[0].n).toBe(1);
  });

  it('rejects reuse of a key with a different body', async () => {
    const m = await newMerchant();
    const token = await m.token();
    const key = randomUUID();
    await m.post('/v1/payments', { token, amount: 100, currency: 'CAD' }, key);
    const res = await m.post('/v1/payments', { token, amount: 999, currency: 'CAD' }, key);
    expect(res.status).toBe(422);
  });

  it('requires a key on POST', async () => {
    const m = await newMerchant();
    const res = await request(app).post('/v1/payments').set(m.auth).send({});
    expect(res.body.error.code).toBe('idempotency_key_required');
  });
});

describe('concurrency', () => {
  it('never refunds more than was captured, even under parallel requests', async () => {
    const m = await newMerchant();
    const pay = await m.payment({ amount: 10_000 });
    // 10 parallel refunds of 30.00 against a 100.00 payment: exactly 3 may succeed.
    const results = await Promise.all(
      Array.from({ length: 10 }, () => m.post(`/v1/payments/${pay.body.id}/refunds`, { amount: 3_000 })),
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(3);
    const final = await m.get(`/v1/payments/${pay.body.id}`);
    expect(final.body.amount_refunded).toBe(9_000);
    expect(final.body.refunds).toHaveLength(3);
  });

  it('captures an authorization at most once under parallel requests', async () => {
    const m = await newMerchant();
    const pay = await m.payment({ capture: false });
    const results = await Promise.all(Array.from({ length: 5 }, () => m.post(`/v1/payments/${pay.body.id}/capture`)));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    const ledger = await pool.query('SELECT count(*)::int AS n FROM ledger_entries WHERE payment_id = $1', [pay.body.id]);
    expect(ledger.rows[0].n).toBe(2);
  });
});

describe('database invariants', () => {
  it('rejects an unbalanced ledger journal at commit', async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO ledger_entries (journal_id, account, direction, amount, currency) VALUES ('jrn_bad', 'x', 'debit', 100, 'CAD')`,
      );
      await expect(client.query('COMMIT')).rejects.toThrow(/unbalanced/);
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      client.release();
    }
  });

  it('makes the ledger append-only', async () => {
    await expect(pool.query('DELETE FROM ledger_entries')).rejects.toThrow(/append-only/);
  });
});
