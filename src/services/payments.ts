import { type PoolClient } from 'pg';
import { pool, withTransaction } from '../lib/db.js';
import { newId } from '../lib/ids.js';
import { ApiError, invalidState, notFound } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { canTransition, type PaymentStatus } from '../domain/paymentState.js';
import { isExpired } from '../domain/card.js';
import { type PaymentProcessor, ProcessorUnavailableError } from '../processor/processor.js';
import { getToken, revealPan } from './tokens.js';
import { captureLegs, postJournal, refundLegs } from './ledger.js';
import { enqueueEvent, type EventType } from './outbox.js';

export interface PaymentRow {
  id: string;
  merchant_id: string;
  token_id: string;
  idempotency_key: string | null;
  amount: number;
  currency: string;
  status: PaymentStatus;
  captured_amount: number;
  refunded_amount: number;
  processor_ref: string | null;
  decline_code: string | null;
  description: string | null;
  metadata: Record<string, string>;
  created_at: Date;
  updated_at: Date;
}

export interface RefundRow {
  id: string;
  payment_id: string;
  amount: number;
  reason: string | null;
  created_at: Date;
}

export function serializePayment(p: PaymentRow, refunds?: RefundRow[]) {
  return {
    id: p.id,
    object: 'payment',
    status: p.status,
    amount: p.amount,
    currency: p.currency,
    amount_captured: p.captured_amount,
    amount_refunded: p.refunded_amount,
    token: p.token_id,
    decline_code: p.decline_code,
    description: p.description,
    metadata: p.metadata,
    created_at: p.created_at,
    updated_at: p.updated_at,
    ...(refunds && { refunds: refunds.map(serializeRefund) }),
  };
}

export function serializeRefund(r: RefundRow) {
  return { id: r.id, object: 'refund', payment: r.payment_id, amount: r.amount, reason: r.reason, created_at: r.created_at };
}

export interface CreatePaymentInput {
  token: string;
  amount: number;
  currency: string;
  capture: boolean;
  description?: string;
  metadata?: Record<string, string>;
}

const PG_UNIQUE_VIOLATION = '23505';

export class PaymentService {
  constructor(private readonly processor: PaymentProcessor) {}

  /**
   * Authorization flow, in three steps so no DB transaction or row lock is held during the network call:
   *   1. commit the payment as `pending`
   *   2. call the processor
   *   3. commit the outcome, ledger entries and outbox event atomically
   * A crash between 1 and 3 leaves a `pending` row that a reconciliation job resolves against the processor.
   */
  async create(merchantId: string, input: CreatePaymentInput, idempotencyKey: string): Promise<PaymentRow> {
    const token = await getToken(pool, merchantId, input.token);
    if (isExpired(token.exp_month, token.exp_year)) throw new ApiError(400, 'card_expired', 'Card is expired');

    let payment: PaymentRow;
    try {
      payment = await withTransaction(async (client) => {
        const { rows } = await client.query<PaymentRow>(
          `INSERT INTO payments (id, merchant_id, token_id, idempotency_key, amount, currency, description, metadata)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
          [newId('pay'), merchantId, token.id, idempotencyKey, input.amount, input.currency, input.description ?? null, input.metadata ?? {}],
        );
        const created = rows[0]!;
        await recordEvent(client, created.id, null, 'pending', created.amount);
        return created;
      });
    } catch (err) {
      // Same idempotency key raced past the idempotency layer: return the payment that won.
      if ((err as { code?: string }).code === PG_UNIQUE_VIOLATION) {
        const existing = await pool.query<PaymentRow>(
          'SELECT * FROM payments WHERE merchant_id = $1 AND idempotency_key = $2',
          [merchantId, idempotencyKey],
        );
        if (existing.rows[0]) return existing.rows[0];
      }
      throw err;
    }

    const pan = await revealPan(pool, token.id);
    let auth;
    try {
      auth = await this.processor.authorize({
        pan,
        amount: payment.amount,
        currency: payment.currency,
        expMonth: token.exp_month,
        expYear: token.exp_year,
      });
    } catch (err) {
      if (!(err instanceof ProcessorUnavailableError)) throw err;
      logger.warn({ paymentId: payment.id, err: err.message }, 'processor unavailable during authorization');
      // In production a timeout is ambiguous (the issuer may have approved), so we would also
      // send a reversal to the processor. Here we mark it failed so the merchant can retry with a new key.
      return this.transition(payment.id, 'failed', { decline_code: 'processor_unavailable' }, 'payment.failed');
    }

    if (auth.outcome === 'declined') {
      return this.transition(payment.id, 'declined', { decline_code: auth.declineCode }, 'payment.declined');
    }

    if (!input.capture) {
      return this.transition(payment.id, 'authorized', { processor_ref: auth.processorRef }, 'payment.authorized');
    }

    await this.processor.capture({ processorRef: auth.processorRef, amount: payment.amount });
    return this.transition(
      payment.id,
      'captured',
      { processor_ref: auth.processorRef, captured_amount: payment.amount },
      'payment.captured',
      (client, p) => postJournal(client, { paymentId: p.id, currency: p.currency, legs: captureLegs(p.merchant_id, p.amount) }),
    );
  }

  /** Capture all or part of an authorization. Any uncaptured remainder is released to the cardholder. */
  async capture(merchantId: string, paymentId: string, amount?: number): Promise<PaymentRow> {
    return withTransaction(async (client) => {
      const p = await lockPayment(client, merchantId, paymentId);
      assertCan(p, 'captured');
      const captureAmount = amount ?? p.amount;
      if (captureAmount > p.amount) {
        throw new ApiError(400, 'amount_too_large', `Cannot capture ${captureAmount}; authorized amount is ${p.amount}`);
      }
      // The row lock is held across this call so two captures can't both succeed.
      // Acceptable here because capture against an existing auth is fast; see README trade-offs.
      await this.processor.capture({ processorRef: p.processor_ref!, amount: captureAmount });
      const updated = await applyTransition(client, p, 'captured', { captured_amount: captureAmount }, captureAmount);
      await postJournal(client, { paymentId: p.id, currency: p.currency, legs: captureLegs(p.merchant_id, captureAmount) });
      await enqueueEvent(client, p.merchant_id, 'payment.captured', serializePayment(updated));
      return updated;
    });
  }

  async void(merchantId: string, paymentId: string): Promise<PaymentRow> {
    return withTransaction(async (client) => {
      const p = await lockPayment(client, merchantId, paymentId);
      assertCan(p, 'voided');
      await this.processor.void({ processorRef: p.processor_ref! });
      const updated = await applyTransition(client, p, 'voided', {}, null);
      await enqueueEvent(client, p.merchant_id, 'payment.voided', serializePayment(updated));
      return updated;
    });
  }

  /**
   * Partial or full refund. SELECT ... FOR UPDATE serializes concurrent refunds on the same payment,
   * and the CHECK (refunded_amount <= captured_amount) constraint is the last line of defence.
   */
  async refund(merchantId: string, paymentId: string, amount?: number, reason?: string): Promise<{ payment: PaymentRow; refund: RefundRow }> {
    return withTransaction(async (client) => {
      const p = await lockPayment(client, merchantId, paymentId);
      const refundable = p.captured_amount - p.refunded_amount;
      if (p.status !== 'captured' && p.status !== 'partially_refunded') {
        throw invalidState(`Cannot refund a payment with status '${p.status}'`);
      }
      const refundAmount = amount ?? refundable;
      if (refundAmount <= 0 || refundAmount > refundable) {
        throw new ApiError(400, 'amount_too_large', `Cannot refund ${refundAmount}; refundable amount is ${refundable}`);
      }
      await this.processor.refund({ processorRef: p.processor_ref!, amount: refundAmount });

      const { rows } = await client.query<RefundRow>(
        'INSERT INTO refunds (id, payment_id, amount, reason) VALUES ($1,$2,$3,$4) RETURNING *',
        [newId('re'), p.id, refundAmount, reason ?? null],
      );
      const newRefunded = p.refunded_amount + refundAmount;
      const to: PaymentStatus = newRefunded === p.captured_amount ? 'refunded' : 'partially_refunded';
      const updated = await applyTransition(client, p, to, { refunded_amount: newRefunded }, refundAmount);
      await postJournal(client, { paymentId: p.id, currency: p.currency, legs: refundLegs(p.merchant_id, refundAmount) });
      await enqueueEvent(client, p.merchant_id, 'payment.refunded', { ...serializePayment(updated), refund: serializeRefund(rows[0]!) });
      return { payment: updated, refund: rows[0]! };
    });
  }

  async get(merchantId: string, paymentId: string): Promise<{ payment: PaymentRow; refunds: RefundRow[] }> {
    const { rows } = await pool.query<PaymentRow>('SELECT * FROM payments WHERE id = $1 AND merchant_id = $2', [paymentId, merchantId]);
    if (!rows[0]) throw notFound('Payment');
    const refunds = await pool.query<RefundRow>('SELECT * FROM refunds WHERE payment_id = $1 ORDER BY created_at', [paymentId]);
    return { payment: rows[0], refunds: refunds.rows };
  }

  /** Audit trail and ledger entries for one payment: what happened, and how money moved. */
  async timeline(merchantId: string, paymentId: string) {
    await this.get(merchantId, paymentId); // ownership check
    const [events, ledger] = await Promise.all([
      pool.query(
        'SELECT from_status, to_status, amount, created_at FROM payment_events WHERE payment_id = $1 ORDER BY id',
        [paymentId],
      ),
      pool.query(
        'SELECT journal_id, account, direction, amount, currency, created_at FROM ledger_entries WHERE payment_id = $1 ORDER BY id',
        [paymentId],
      ),
    ]);
    return { events: events.rows, ledger: ledger.rows };
  }

  /** Keyset pagination: stable under concurrent inserts and O(log n) at any depth, unlike OFFSET. */
  async list(merchantId: string, limit: number, startingAfter?: string): Promise<{ data: PaymentRow[]; hasMore: boolean }> {
    const params: unknown[] = [merchantId, limit + 1];
    let cursor = '';
    if (startingAfter) {
      params.push(startingAfter);
      cursor = `AND (created_at, id) < (SELECT created_at, id FROM payments WHERE id = $3 AND merchant_id = $1)`;
    }
    const { rows } = await pool.query<PaymentRow>(
      `SELECT * FROM payments WHERE merchant_id = $1 ${cursor} ORDER BY created_at DESC, id DESC LIMIT $2`,
      params,
    );
    return { data: rows.slice(0, limit), hasMore: rows.length > limit };
  }

  private transition(
    paymentId: string,
    to: PaymentStatus,
    patch: Partial<PaymentRow>,
    eventType: EventType,
    extra?: (client: PoolClient, p: PaymentRow) => Promise<unknown>,
  ): Promise<PaymentRow> {
    return withTransaction(async (client) => {
      const { rows } = await client.query<PaymentRow>('SELECT * FROM payments WHERE id = $1 FOR UPDATE', [paymentId]);
      const p = rows[0]!;
      assertCan(p, to);
      const updated = await applyTransition(client, p, to, patch, patch.captured_amount ?? null);
      if (extra) await extra(client, updated);
      await enqueueEvent(client, p.merchant_id, eventType, serializePayment(updated));
      return updated;
    });
  }
}

async function lockPayment(client: PoolClient, merchantId: string, paymentId: string): Promise<PaymentRow> {
  const { rows } = await client.query<PaymentRow>(
    'SELECT * FROM payments WHERE id = $1 AND merchant_id = $2 FOR UPDATE',
    [paymentId, merchantId],
  );
  if (!rows[0]) throw notFound('Payment');
  return rows[0];
}

function assertCan(p: PaymentRow, to: PaymentStatus) {
  if (!canTransition(p.status, to)) {
    throw invalidState(`Cannot move payment from '${p.status}' to '${to}'`);
  }
}

const PATCHABLE = ['processor_ref', 'decline_code', 'captured_amount', 'refunded_amount'] as const;

async function applyTransition(
  client: PoolClient,
  p: PaymentRow,
  to: PaymentStatus,
  patch: Partial<Pick<PaymentRow, (typeof PATCHABLE)[number]>>,
  eventAmount: number | null,
): Promise<PaymentRow> {
  const sets = ['status = $2', 'updated_at = now()'];
  const values: unknown[] = [p.id, to];
  for (const col of PATCHABLE) {
    if (patch[col] !== undefined) {
      values.push(patch[col]);
      sets.push(`${col} = $${values.length}`);
    }
  }
  const { rows } = await client.query<PaymentRow>(`UPDATE payments SET ${sets.join(', ')} WHERE id = $1 RETURNING *`, values);
  await recordEvent(client, p.id, p.status, to, eventAmount);
  return rows[0]!;
}

async function recordEvent(client: PoolClient, paymentId: string, from: PaymentStatus | null, to: PaymentStatus, amount: number | null) {
  await client.query(
    'INSERT INTO payment_events (payment_id, from_status, to_status, amount) VALUES ($1,$2,$3,$4)',
    [paymentId, from, to, amount],
  );
}
