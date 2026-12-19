import { type RequestHandler } from 'express';
import { pool } from '../lib/db.js';
import { ApiError } from '../lib/errors.js';
import { findMerchantByApiKey } from '../services/merchants.js';

export const authenticate: RequestHandler = async (req, res, next) => {
  const header = req.header('authorization') ?? '';
  const match = /^Bearer (sk_test_[A-Za-z0-9_-]+)$/.exec(header);
  if (!match) throw new ApiError(401, 'unauthorized', 'Missing or malformed API key');
  const merchant = await findMerchantByApiKey(pool, match[1]!);
  if (!merchant) throw new ApiError(401, 'unauthorized', 'Invalid API key');
  res.locals.merchant = merchant;
  next();
};
