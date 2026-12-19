import { createHash } from 'node:crypto';
import { type RequestHandler } from 'express';
import { pool } from '../lib/db.js';
import { ApiError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { type Merchant } from '../services/merchants.js';

const LOCK_SECONDS = 60;

/**
 * Idempotency-Key handling for mutating requests (POST):
 *  - first request with a key: claim it, run the handler, store the response
 *  - retry after completion: replay the stored response (no second charge)
 *  - retry while the first is still running: 409, client should back off and retry
 *  - same key with a different body: 422, almost always a client bug
 *  - 5xx responses are not stored, so a retry can succeed once the fault clears
 * A stale lock (crashed request) can be reclaimed after LOCK_SECONDS. The payments table
 * also has UNIQUE (merchant_id, idempotency_key) so a reclaimed key can never double-charge.
 */
export const idempotency: RequestHandler = async (req, res, next) => {
  const key = req.header('idempotency-key');
  if (!key || key.length > 255) {
    throw new ApiError(400, 'idempotency_key_required', 'An Idempotency-Key header (max 255 chars) is required for POST requests');
  }
  const merchant = res.locals.merchant as Merchant;
  const requestHash = createHash('sha256')
    .update(`${req.method} ${req.originalUrl}\n${JSON.stringify(req.body ?? {})}`)
    .digest('hex');

  const claimed = await pool.query(
    `INSERT INTO idempotency_keys (merchant_id, key, request_method, request_path, request_hash, locked_until)
     VALUES ($1,$2,$3,$4,$5, now() + make_interval(secs => $6))
     ON CONFLICT (merchant_id, key) DO UPDATE
       SET locked_until = EXCLUDED.locked_until
       WHERE idempotency_keys.completed_at IS NULL
         AND idempotency_keys.locked_until < now()
         AND idempotency_keys.request_hash = EXCLUDED.request_hash
     RETURNING key`,
    [merchant.id, key, req.method, req.originalUrl, requestHash, LOCK_SECONDS],
  );

  if (claimed.rowCount === 0) {
    const { rows } = await pool.query(
      'SELECT request_hash, response_code, response_body, completed_at FROM idempotency_keys WHERE merchant_id = $1 AND key = $2',
      [merchant.id, key],
    );
    const existing = rows[0];
    if (!existing || existing.request_hash !== requestHash) {
      throw new ApiError(422, 'idempotency_key_reused', 'This Idempotency-Key was already used with a different request');
    }
    if (!existing.completed_at) {
      throw new ApiError(409, 'idempotency_request_in_progress', 'A request with this Idempotency-Key is still being processed');
    }
    res.setHeader('Idempotent-Replayed', 'true');
    res.status(existing.response_code).json(existing.response_body);
    return;
  }

  res.locals.idempotencyKey = key;
  const originalJson = res.json.bind(res);
  res.json = (body: unknown) => {
    const status = res.statusCode;
    const persist =
      status >= 500
        ? pool.query('DELETE FROM idempotency_keys WHERE merchant_id = $1 AND key = $2', [merchant.id, key])
        : pool.query(
            `UPDATE idempotency_keys SET response_code = $3, response_body = $4, completed_at = now(), locked_until = NULL
             WHERE merchant_id = $1 AND key = $2`,
            [merchant.id, key, status, JSON.stringify(body)],
          );
    // Store before responding so a fast retry sees the completed record, not an in-progress lock.
    persist
      .catch((err) => logger.error({ err, key }, 'failed to persist idempotency result'))
      .finally(() => originalJson(body));
    return res;
  };
  next();
};
