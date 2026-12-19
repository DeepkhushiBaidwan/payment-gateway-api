import { randomBytes } from 'node:crypto';
import { type AuthResult, type PaymentProcessor, ProcessorUnavailableError } from './processor.js';

/**
 * Test card numbers drive deterministic outcomes, like a real gateway's sandbox.
 * Any other Luhn-valid number is approved.
 */
export const TEST_CARDS = {
  approve: '4242424242424242',
  approveMastercard: '5555555555554444',
  decline: '4000000000000002',
  insufficientFunds: '4000000000009995',
  processorTimeout: '4000000000000119',
} as const;

const DECLINES: Record<string, string> = {
  [TEST_CARDS.decline]: 'do_not_honor',
  [TEST_CARDS.insufficientFunds]: 'insufficient_funds',
};

export class SimulatedProcessor implements PaymentProcessor {
  constructor(private readonly latencyMs = 0) {}

  private async wait() {
    if (this.latencyMs) await new Promise((r) => setTimeout(r, this.latencyMs));
  }

  async authorize({ pan }: { pan: string }): Promise<AuthResult> {
    await this.wait();
    if (pan === TEST_CARDS.processorTimeout) throw new ProcessorUnavailableError('processor timed out');
    const declineCode = DECLINES[pan];
    if (declineCode) return { outcome: 'declined', declineCode };
    return { outcome: 'approved', processorRef: `sim_${randomBytes(8).toString('hex')}` };
  }

  async capture(): Promise<void> {
    await this.wait();
  }

  async void(): Promise<void> {
    await this.wait();
  }

  async refund(): Promise<void> {
    await this.wait();
  }
}
