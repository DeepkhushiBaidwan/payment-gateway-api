# Payment Gateway API

A payment gateway back end in **Node.js, TypeScript and PostgreSQL**. It is built around the problems that make payment systems hard: double charges, race conditions, money that doesn't add up, card-data exposure and lost notifications.

It covers card tokenization, the authorize → capture → refund / void lifecycle, idempotent retries, a double-entry ledger enforced by the database, and webhooks delivered through a transactional outbox. The card processor is simulated behind an interface, so everything runs locally.

## Quick start

Needs Node 20+ and PostgreSQL 17 on `localhost:5432`.

```bash
brew install postgresql@17 && brew services start postgresql@17
psql -d postgres -c "CREATE ROLE gateway LOGIN PASSWORD 'gateway'" \
  -c "CREATE DATABASE gateway OWNER gateway" -c "CREATE DATABASE gateway_test OWNER gateway"

cp .env.example .env            # then generate the two keys (command is in the file)
npm install
npm run migrate
npm run seed                    # creates a merchant and prints its API key
npm run dev                     # API on PORT (default 3000)
npm run dev:worker              # webhook worker, in a second terminal
npm test                        # 29 tests against a real Postgres (gateway_test)
```

**With Docker instead:** `docker compose up -d --build` runs Postgres, the API (port 8080) and the worker in containers. Postgres is then on port 5433, so change `DATABASE_URL` in `.env`, and pass `TEST_DATABASE_URL` when running tests.

## Demo console

Open **http://localhost:3000/demo/** while `npm run dev` is running and paste the API key from `npm run seed`.

- **Pay** with any test card, then capture, void or refund. A lifecycle diagram, the audit trail and the double-entry ledger update after each step.
- **Try to break it** runs three live checks: retrying a payment with the same Idempotency-Key, firing 10 parallel refunds (only 3 fit), and firing 5 parallel captures (exactly 1 succeeds).
- **API requests** logs every call with its status, Idempotency-Key and JSON. Card numbers are masked before they reach the log.

It's a single static page (`public/demo/index.html`) with no build step, calling the same `/v1` API a merchant would. It also uses `GET /v1/payments/:id/timeline`, which returns a payment's audit events and ledger entries.

## Try it

```bash
KEY=sk_test_...   # from npm run seed
API=localhost:3000

# 1. Tokenize a card. The raw number is encrypted in the vault and never returned.
curl -s $API/v1/tokens -H "Authorization: Bearer $KEY" -H "Idempotency-Key: $(uuidgen)" \
  -H 'content-type: application/json' \
  -d '{"card":{"number":"4242424242424242","exp_month":12,"exp_year":2030,"cvc":"123"}}'

# 2. Authorize $50.00 CAD (hold funds, don't capture yet)
curl -s $API/v1/payments -H "Authorization: Bearer $KEY" -H "Idempotency-Key: order-1001" \
  -H 'content-type: application/json' \
  -d '{"token":"tok_...","amount":5000,"currency":"CAD","capture":false}'

# Send the same request again with the same key: you get the same payment back,
# with the header Idempotent-Replayed: true. No second charge.

# 3. Capture $40.00, then refund $15.00
curl -s -X POST $API/v1/payments/pay_.../capture -H "Authorization: Bearer $KEY" \
  -H "Idempotency-Key: $(uuidgen)" -H 'content-type: application/json' -d '{"amount":4000}'
curl -s -X POST $API/v1/payments/pay_.../refunds -H "Authorization: Bearer $KEY" \
  -H "Idempotency-Key: $(uuidgen)" -H 'content-type: application/json' -d '{"amount":1500}'
```

### Test cards (simulated processor)

| Card number        | Result                          |
| ------------------ | ------------------------------- |
| `4242424242424242` | Approved (Visa)                 |
| `5555555555554444` | Approved (Mastercard)           |
| `4000000000000002` | Declined: `do_not_honor`        |
| `4000000000009995` | Declined: `insufficient_funds`  |
| `4000000000000119` | Processor timeout → `failed`    |

## API

All `/v1` routes need `Authorization: Bearer sk_test_...`. Every `POST` needs an `Idempotency-Key` header. Amounts are integers in minor units (cents).

| Method | Path                         | Purpose                                        |
| ------ | ---------------------------- | ---------------------------------------------- |
| POST   | `/v1/tokens`                 | Tokenize a card                                |
| POST   | `/v1/payments`               | Authorize (`capture:false`) or charge          |
| GET    | `/v1/payments`               | List, cursor-paginated (`limit`, `starting_after`) |
| GET    | `/v1/payments/:id`           | Payment with its refunds                       |
| GET    | `/v1/payments/:id/timeline`  | Audit events and ledger entries                |
| POST   | `/v1/payments/:id/capture`   | Capture all or part of an authorization        |
| POST   | `/v1/payments/:id/void`      | Release an authorization                       |
| POST   | `/v1/payments/:id/refunds`   | Full or partial refund (repeatable)            |
| GET    | `/health/live`, `/health/ready` | Liveness and readiness (readiness checks the DB) |

Errors are always `{"error": {"code", "message", "details?"}}`, with 400 (validation), 401, 404, 409 (invalid state or request in progress) and 422 (idempotency key reused with a different body).

## Architecture

```mermaid
flowchart LR
  M[Merchant] -->|HTTPS + API key| API[API service<br/>Express + TypeScript]
  API -->|tokenize / authorize / capture| P[(PostgreSQL)]
  API -->|authorize, capture, refund| PR[Processor interface<br/>simulated acquirer]
  P -->|outbox_events| W[Webhook worker<br/>SKIP LOCKED, N replicas]
  W -->|signed POST, retries| M
```

### Payment state machine

```mermaid
stateDiagram-v2
  [*] --> pending
  pending --> authorized
  pending --> captured: capture=true
  pending --> declined
  pending --> failed: processor timeout
  authorized --> captured
  authorized --> voided
  captured --> partially_refunded
  captured --> refunded
  partially_refunded --> partially_refunded
  partially_refunded --> refunded
```

Legal transitions live in one table (`src/domain/paymentState.ts`). Every transition is also written to the append-only `payment_events` audit trail.

### Authorization data flow

```mermaid
sequenceDiagram
  participant C as Merchant
  participant A as API
  participant DB as Postgres
  participant P as Processor
  C->>A: POST /v1/payments (Idempotency-Key)
  A->>DB: claim idempotency key
  A->>DB: TX1: insert payment (pending) + audit event
  A->>P: authorize (no DB lock held)
  P-->>A: approved / declined / timeout
  A->>DB: TX2: status + ledger journal + outbox event (atomic)
  A->>DB: store response under idempotency key
  A-->>C: 201 payment
  Note over DB: worker later delivers the outbox event as a signed webhook
```

## Design decisions

**Idempotency, in two layers.** The middleware (`src/middleware/idempotency.ts`) claims the key with a single `INSERT ... ON CONFLICT`, then stores the response. A retry gets the stored response replayed. A concurrent duplicate gets 409, and the same key with a different body gets 422. 5xx responses aren't stored, so a retry can succeed once the fault clears. As a backstop, `payments` has `UNIQUE (merchant_id, idempotency_key)`: even if a key's lock expires after a crash, the same key can never create a second payment.

**Concurrency is handled by the database, not by hope.** Capture, void and refund take `SELECT ... FOR UPDATE` on the payment row, so parallel requests are serialized. `CHECK (refunded_amount <= captured_amount)` is the last line of defence. The tests fire 10 parallel refunds of $30 at a $100 payment and assert that exactly 3 succeed.

**Double-entry ledger with a database-enforced balance.** Capture debits `processor_receivable` and credits `merchant_payable:<merchant>`. A refund reverses that. A `DEFERRABLE INITIALLY DEFERRED` constraint trigger rejects any transaction whose journal doesn't sum to zero at commit. Another trigger makes the table append-only. Corrections are new entries, never edits, which is what auditors and reconciliation need.

**No network calls inside a transaction during authorization.** The payment is committed as `pending` first, then the processor is called, then the outcome is committed atomically with its ledger entries and outbox event. A crash in between leaves a visible `pending` row for reconciliation rather than a silent gap.

**Transactional outbox for webhooks.** Events are inserted in the same transaction as the state change, so an event exists if and only if the change committed. The worker claims batches with `FOR UPDATE SKIP LOCKED` plus a lease, so you can run several replicas safely. It retries with exponential backoff (10s doubling, capped at 1h, 8 attempts) and signs each payload with HMAC-SHA256 over `timestamp.body`, so receivers can verify it and reject replays. Delivery is at-least-once, and receivers dedupe on the event id.

**Card data handling (PCI-minded).** The PAN is encrypted with AES-256-GCM (confidentiality plus tamper detection) and is decrypted only in memory, to hand to the processor. The CVC is validated and never stored. A keyed HMAC fingerprint lets merchants spot repeat cards without seeing the number. Logs redact card fields and auth headers, and request bodies are never logged. API keys are stored only as SHA-256 hashes.

**Money is `BIGINT` minor units.** No floats anywhere. The `int8` parser refuses values beyond `Number.MAX_SAFE_INTEGER` instead of silently losing precision.

**Other details.** Keyset pagination (stable under concurrent inserts, fast at any depth). Strict input validation with zod. Config validated at startup. Request ids are propagated via `x-request-id`. Graceful shutdown drains in-flight requests. Migrations run under an advisory lock so two starting instances can't race.

## Trade-offs and what production would add

- **Row lock held during capture, void and refund processor calls.** This is simpler and correct, but a slow processor would hold locks. At scale I'd switch to the same pending-then-finalize pattern used for authorization.
- **Timeouts are ambiguous.** The issuer may have approved. This version marks the payment `failed`. A real gateway sends a reversal and runs a reconciliation job against processor settlement files.
- **Key management.** The vault and fingerprint keys come from env vars. Production would use Azure Key Vault or an HSM with envelope encryption and key rotation, and the vault would be a separate, tightly scoped service to shrink PCI scope.
- **Not yet built:** authorization expiry (auths lapse after ~7 days), multi-currency settlement and FX, rate limiting per API key, OpenTelemetry tracing and metrics, a webhook replay endpoint, and table partitioning for `payment_events` and `ledger_entries`.

## Project layout

```
migrations/001_init.sql     schema, constraints, ledger triggers
src/
  app.ts, server.ts         HTTP app and process lifecycle
  worker.ts                 webhook delivery loop
  domain/                   pure logic: card validation, vault crypto, state machine
  processor/                processor interface + simulated acquirer
  services/                 payments, tokens, ledger, outbox, webhooks, merchants
  middleware/               auth, idempotency, error handling
  routes/                   request validation and HTTP mapping
tests/                      unit + integration tests (real Postgres)
```
