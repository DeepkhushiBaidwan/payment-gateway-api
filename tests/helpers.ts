import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { pool } from '../src/lib/db.js';
import { createMerchant } from '../src/services/merchants.js';
import { TEST_CARDS } from '../src/processor/simulated.js';

export const app = createApp();
export { pool, TEST_CARDS };

export async function newMerchant(webhookUrl: string | null = null) {
  const { merchant, apiKey } = await createMerchant(pool, `Test ${randomUUID()}`, webhookUrl);
  const auth = { Authorization: `Bearer ${apiKey}` };

  const post = (path: string, body: object = {}, key: string = randomUUID()) =>
    request(app).post(path).set(auth).set('Idempotency-Key', key).send(body);
  const get = (path: string) => request(app).get(path).set(auth);

  async function token(number: string = TEST_CARDS.approve) {
    const res = await post('/v1/tokens', { card: { number, exp_month: 12, exp_year: new Date().getFullYear() + 2, cvc: '123' } });
    if (res.status !== 201) throw new Error(`token failed: ${JSON.stringify(res.body)}`);
    return res.body.id as string;
  }

  async function payment(opts: { amount?: number; capture?: boolean; card?: string } = {}) {
    const res = await post('/v1/payments', {
      token: await token(opts.card),
      amount: opts.amount ?? 10_000,
      currency: 'cad',
      capture: opts.capture ?? true,
    });
    return res;
  }

  return { merchant, apiKey, auth, post, get, token, payment };
}
