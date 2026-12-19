/**
 * The boundary to the acquirer / card network. Swap SimulatedProcessor for a real
 * integration (ISO 8583 over TCP, or an acquirer's REST API) without touching the services.
 */
export type AuthResult =
  | { outcome: 'approved'; processorRef: string }
  | { outcome: 'declined'; declineCode: string };

export interface PaymentProcessor {
  authorize(input: { pan: string; amount: number; currency: string; expMonth: number; expYear: number }): Promise<AuthResult>;
  capture(input: { processorRef: string; amount: number }): Promise<void>;
  void(input: { processorRef: string }): Promise<void>;
  refund(input: { processorRef: string; amount: number }): Promise<void>;
}

export class ProcessorUnavailableError extends Error {
  constructor(message = 'processor unavailable') {
    super(message);
  }
}
