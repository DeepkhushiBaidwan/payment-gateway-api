import { type PoolClient } from 'pg';
import { newId } from '../lib/ids.js';

/**
 * Accounts:
 *   processor_receivable        money the acquirer owes the platform for captured payments
 *   merchant_payable:<id>       money the platform owes the merchant
 *
 * Capture:  debit processor_receivable, credit merchant_payable
 * Refund:   debit merchant_payable,     credit processor_receivable
 *
 * A deferred trigger in Postgres rejects any transaction whose journal doesn't balance.
 */
export interface LedgerLeg {
  account: string;
  direction: 'debit' | 'credit';
  amount: number;
}

export async function postJournal(
  client: PoolClient,
  { paymentId, currency, legs }: { paymentId: string | null; currency: string; legs: LedgerLeg[] },
): Promise<string> {
  const journalId = newId('jrn');
  for (const leg of legs) {
    await client.query(
      `INSERT INTO ledger_entries (journal_id, payment_id, account, direction, amount, currency)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [journalId, paymentId, leg.account, leg.direction, leg.amount, currency],
    );
  }
  return journalId;
}

export const merchantPayable = (merchantId: string) => `merchant_payable:${merchantId}`;
export const PROCESSOR_RECEIVABLE = 'processor_receivable';

export function captureLegs(merchantId: string, amount: number): LedgerLeg[] {
  return [
    { account: PROCESSOR_RECEIVABLE, direction: 'debit', amount },
    { account: merchantPayable(merchantId), direction: 'credit', amount },
  ];
}

export function refundLegs(merchantId: string, amount: number): LedgerLeg[] {
  return [
    { account: merchantPayable(merchantId), direction: 'debit', amount },
    { account: PROCESSOR_RECEIVABLE, direction: 'credit', amount },
  ];
}
