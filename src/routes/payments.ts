import { Router, type Response } from 'express';
import { z } from 'zod';
import { type PaymentService, serializePayment, serializeRefund } from '../services/payments.js';
import { type Merchant } from '../services/merchants.js';
import { idempotency } from '../middleware/idempotency.js';

const amount = z.number().int('amount must be an integer in minor units (cents)').positive().max(99_999_999);

const createSchema = z.object({
  token: z.string().startsWith('tok_'),
  amount,
  currency: z.string().regex(/^[A-Za-z]{3}$/).transform((c) => c.toUpperCase()),
  capture: z.boolean().default(true),
  description: z.string().max(500).optional(),
  metadata: z.record(z.string().max(40), z.string().max(500)).refine((m) => Object.keys(m).length <= 20, 'at most 20 metadata keys').optional(),
});
const captureSchema = z.object({ amount: amount.optional() });
const refundSchema = z.object({ amount: amount.optional(), reason: z.string().max(500).optional() });
const listSchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  starting_after: z.string().optional(),
});

const merchantId = (res: Response) => (res.locals.merchant as Merchant).id;

export function paymentRoutes(payments: PaymentService) {
  const router = Router();

  router.post('/', idempotency, async (req, res) => {
    const input = createSchema.parse(req.body);
    const payment = await payments.create(merchantId(res), input, res.locals.idempotencyKey as string);
    res.status(201).json(serializePayment(payment));
  });

  router.get('/', async (req, res) => {
    const { limit, starting_after } = listSchema.parse(req.query);
    const { data, hasMore } = await payments.list(merchantId(res), limit, starting_after);
    res.json({ object: 'list', data: data.map((p) => serializePayment(p)), has_more: hasMore });
  });

  router.get('/:id', async (req, res) => {
    const { payment, refunds } = await payments.get(merchantId(res), req.params.id);
    res.json(serializePayment(payment, refunds));
  });

  router.get('/:id/timeline', async (req, res) => {
    res.json(await payments.timeline(merchantId(res), String(req.params.id)));
  });

  router.post('/:id/capture', idempotency, async (req, res) => {
    const { amount } = captureSchema.parse(req.body ?? {});
    res.json(serializePayment(await payments.capture(merchantId(res), String(req.params.id), amount)));
  });

  router.post('/:id/void', idempotency, async (req, res) => {
    res.json(serializePayment(await payments.void(merchantId(res), String(req.params.id))));
  });

  router.post('/:id/refunds', idempotency, async (req, res) => {
    const { amount, reason } = refundSchema.parse(req.body ?? {});
    const { payment, refund } = await payments.refund(merchantId(res), String(req.params.id), amount, reason);
    res.status(201).json({ ...serializeRefund(refund), payment: serializePayment(payment) });
  });

  return router;
}
