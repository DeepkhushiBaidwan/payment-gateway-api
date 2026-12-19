import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../lib/db.js';
import { createToken, serializeToken } from '../services/tokens.js';
import { type Merchant } from '../services/merchants.js';

const createTokenSchema = z.object({
  card: z.object({
    number: z.string().min(12).max(23),
    exp_month: z.number().int().min(1).max(12),
    exp_year: z.number().int().min(2000).max(2100),
    cvc: z.string().regex(/^\d{3,4}$/, 'cvc must be 3 or 4 digits'),
  }),
});

export function tokenRoutes() {
  const router = Router();
  router.post('/', async (req, res) => {
    const { card } = createTokenSchema.parse(req.body);
    const token = await createToken(pool, (res.locals.merchant as Merchant).id, card);
    res.status(201).json(serializeToken(token));
  });
  return router;
}
