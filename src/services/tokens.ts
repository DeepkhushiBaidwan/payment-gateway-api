import { type Db } from '../lib/db.js';
import { newId } from '../lib/ids.js';
import { ApiError, notFound } from '../lib/errors.js';
import { detectBrand, isExpired, isValidLuhn } from '../domain/card.js';
import { decryptPan, encryptPan, fingerprintPan } from '../domain/vault.js';

export interface CardInput {
  number: string;
  exp_month: number;
  exp_year: number;
  cvc: string;
}

export interface TokenRow {
  id: string;
  merchant_id: string;
  brand: string;
  last4: string;
  exp_month: number;
  exp_year: number;
  fingerprint: string;
  created_at: Date;
}

export function serializeToken(t: TokenRow) {
  return {
    id: t.id,
    object: 'token',
    card: { brand: t.brand, last4: t.last4, exp_month: t.exp_month, exp_year: t.exp_year, fingerprint: t.fingerprint },
    created_at: t.created_at,
  };
}

const PUBLIC_COLUMNS = 'id, merchant_id, brand, last4, exp_month, exp_year, fingerprint, created_at';

export async function createToken(db: Db, merchantId: string, card: CardInput): Promise<TokenRow> {
  const pan = card.number.replace(/[\s-]/g, '');
  if (!isValidLuhn(pan)) throw new ApiError(400, 'invalid_card_number', 'Card number is invalid');
  if (isExpired(card.exp_month, card.exp_year)) throw new ApiError(400, 'card_expired', 'Card is expired');
  // The CVC is validated and then discarded: card-industry rules (PCI DSS) forbid storing it after authorization.
  const enc = encryptPan(pan);
  const { rows } = await db.query<TokenRow>(
    `INSERT INTO card_tokens (id, merchant_id, pan_ciphertext, pan_iv, pan_auth_tag, fingerprint, brand, last4, exp_month, exp_year)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING ${PUBLIC_COLUMNS}`,
    [newId('tok'), merchantId, enc.ciphertext, enc.iv, enc.authTag, fingerprintPan(pan), detectBrand(pan), pan.slice(-4), card.exp_month, card.exp_year],
  );
  return rows[0]!;
}

export async function getToken(db: Db, merchantId: string, tokenId: string): Promise<TokenRow> {
  const { rows } = await db.query<TokenRow>(
    `SELECT ${PUBLIC_COLUMNS} FROM card_tokens WHERE id = $1 AND merchant_id = $2`,
    [tokenId, merchantId],
  );
  if (!rows[0]) throw notFound('Token');
  return rows[0];
}

/** Only the payment service calls this, and only to hand the PAN to the processor. Never returned or logged. */
export async function revealPan(db: Db, tokenId: string): Promise<string> {
  const { rows } = await db.query<{ pan_ciphertext: Buffer; pan_iv: Buffer; pan_auth_tag: Buffer }>(
    'SELECT pan_ciphertext, pan_iv, pan_auth_tag FROM card_tokens WHERE id = $1',
    [tokenId],
  );
  const row = rows[0];
  if (!row) throw notFound('Token');
  return decryptPan({ ciphertext: row.pan_ciphertext, iv: row.pan_iv, authTag: row.pan_auth_tag });
}
