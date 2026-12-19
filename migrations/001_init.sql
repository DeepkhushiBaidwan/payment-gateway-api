-- Payment gateway schema.
-- Money is always stored as BIGINT minor units (cents). Never floats.
-- Invariants live in the database (CHECK constraints, triggers), not only in application code,
-- so a bug in one service cannot corrupt balances.

CREATE TABLE merchants (
  id              TEXT PRIMARY KEY,
  name            TEXT NOT NULL,
  api_key_hash    TEXT NOT NULL UNIQUE,          -- sha256 of the secret key; the key itself is shown once
  webhook_url     TEXT,
  webhook_secret  TEXT NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Card vault. The PAN is encrypted (AES-256-GCM) and never returned by the API.
-- fingerprint = HMAC(PAN) lets merchants detect a repeat card without seeing it.
CREATE TABLE card_tokens (
  id              TEXT PRIMARY KEY,
  merchant_id     TEXT NOT NULL REFERENCES merchants(id),
  pan_ciphertext  BYTEA NOT NULL,
  pan_iv          BYTEA NOT NULL,
  pan_auth_tag    BYTEA NOT NULL,
  fingerprint     TEXT NOT NULL,
  brand           TEXT NOT NULL,
  last4           CHAR(4) NOT NULL,
  exp_month       SMALLINT NOT NULL CHECK (exp_month BETWEEN 1 AND 12),
  exp_year        SMALLINT NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX card_tokens_merchant_fingerprint_idx ON card_tokens (merchant_id, fingerprint);

CREATE TYPE payment_status AS ENUM (
  'pending',             -- created, waiting on the processor
  'authorized',          -- funds held on the card
  'captured',            -- funds settled to the merchant
  'partially_refunded',
  'refunded',
  'voided',              -- authorization released before capture
  'declined',            -- issuer said no
  'failed'               -- processor error or timeout
);

CREATE TABLE payments (
  id                TEXT PRIMARY KEY,
  merchant_id       TEXT NOT NULL REFERENCES merchants(id),
  token_id          TEXT NOT NULL REFERENCES card_tokens(id),
  idempotency_key   TEXT,
  amount            BIGINT NOT NULL CHECK (amount > 0),
  currency          CHAR(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  status            payment_status NOT NULL DEFAULT 'pending',
  captured_amount   BIGINT NOT NULL DEFAULT 0 CHECK (captured_amount >= 0 AND captured_amount <= amount),
  refunded_amount   BIGINT NOT NULL DEFAULT 0 CHECK (refunded_amount >= 0 AND refunded_amount <= captured_amount),
  processor_ref     TEXT,
  decline_code      TEXT,
  description       TEXT,
  metadata          JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Backstop for the idempotency layer: even if the idempotency record is lost,
  -- the same key can never create two payments.
  UNIQUE (merchant_id, idempotency_key)
);
CREATE INDEX payments_merchant_created_idx ON payments (merchant_id, created_at DESC, id DESC);

CREATE TABLE refunds (
  id           TEXT PRIMARY KEY,
  payment_id   TEXT NOT NULL REFERENCES payments(id),
  amount       BIGINT NOT NULL CHECK (amount > 0),
  reason       TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX refunds_payment_idx ON refunds (payment_id);

-- Append-only audit trail of every state transition.
CREATE TABLE payment_events (
  id           BIGSERIAL PRIMARY KEY,
  payment_id   TEXT NOT NULL REFERENCES payments(id),
  from_status  payment_status,
  to_status    payment_status NOT NULL,
  amount       BIGINT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX payment_events_payment_idx ON payment_events (payment_id, id);

-- Double-entry ledger. Every journal (one money movement) must balance: debits = credits.
CREATE TYPE ledger_direction AS ENUM ('debit', 'credit');
CREATE TABLE ledger_entries (
  id          BIGSERIAL PRIMARY KEY,
  journal_id  TEXT NOT NULL,
  payment_id  TEXT REFERENCES payments(id),
  account     TEXT NOT NULL,
  direction   ledger_direction NOT NULL,
  amount      BIGINT NOT NULL CHECK (amount > 0),
  currency    CHAR(3) NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX ledger_entries_journal_idx ON ledger_entries (journal_id);
CREATE INDEX ledger_entries_account_idx ON ledger_entries (account, currency);

-- Deferred constraint trigger: checked at COMMIT, so a transaction can insert
-- both legs of a journal before the balance is validated.
CREATE FUNCTION assert_journal_balanced() RETURNS trigger AS $$
DECLARE
  imbalance BIGINT;
BEGIN
  SELECT COALESCE(SUM(CASE WHEN direction = 'debit' THEN amount ELSE -amount END), 0)
    INTO imbalance
    FROM ledger_entries WHERE journal_id = NEW.journal_id;
  IF imbalance <> 0 THEN
    RAISE EXCEPTION 'ledger journal % is unbalanced by %', NEW.journal_id, imbalance
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER ledger_journal_balanced
  AFTER INSERT ON ledger_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION assert_journal_balanced();

-- The ledger is append-only: corrections are new reversing entries, never edits.
CREATE FUNCTION forbid_ledger_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'ledger_entries is append-only';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER ledger_no_update_delete
  BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION forbid_ledger_mutation();

-- Idempotency keys: a safe retry of the same request returns the stored response.
CREATE TABLE idempotency_keys (
  merchant_id     TEXT NOT NULL REFERENCES merchants(id),
  key             TEXT NOT NULL,
  request_method  TEXT NOT NULL,
  request_path    TEXT NOT NULL,
  request_hash    TEXT NOT NULL,
  response_code   INT,
  response_body   JSONB,
  locked_until    TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at    TIMESTAMPTZ,
  PRIMARY KEY (merchant_id, key)
);

-- Transactional outbox: events are written in the same transaction as the state change,
-- then a separate worker delivers them as webhooks. No lost or phantom events.
CREATE TYPE outbox_status AS ENUM ('pending', 'delivered', 'failed');
CREATE TABLE outbox_events (
  id               TEXT PRIMARY KEY,
  merchant_id      TEXT NOT NULL REFERENCES merchants(id),
  type             TEXT NOT NULL,
  payload          JSONB NOT NULL,
  status           outbox_status NOT NULL DEFAULT 'pending',
  attempts         INT NOT NULL DEFAULT 0,
  next_attempt_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  locked_until     TIMESTAMPTZ,
  last_error       TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  delivered_at     TIMESTAMPTZ
);
CREATE INDEX outbox_events_due_idx ON outbox_events (next_attempt_at) WHERE status = 'pending';
