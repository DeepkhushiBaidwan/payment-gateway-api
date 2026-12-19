import { describe, expect, it } from 'vitest';
import { detectBrand, isExpired, isValidLuhn } from '../src/domain/card.js';
import { canTransition } from '../src/domain/paymentState.js';
import { decryptPan, encryptPan, fingerprintPan } from '../src/domain/vault.js';
import { backoffSeconds, signPayload } from '../src/services/webhooks.js';
import { createHmac } from 'node:crypto';

describe('card validation', () => {
  it('validates Luhn checksums', () => {
    expect(isValidLuhn('4242424242424242')).toBe(true);
    expect(isValidLuhn('4242424242424241')).toBe(false);
    expect(isValidLuhn('abcd')).toBe(false);
  });
  it('detects brands', () => {
    expect(detectBrand('4242424242424242')).toBe('visa');
    expect(detectBrand('5555555555554444')).toBe('mastercard');
    expect(detectBrand('2223003122003222')).toBe('mastercard');
    expect(detectBrand('378282246310005')).toBe('amex');
  });
  it('treats a card as valid through its expiry month', () => {
    const now = new Date(Date.UTC(2026, 11, 18));
    expect(isExpired(12, 2026, now)).toBe(false);
    expect(isExpired(11, 2026, now)).toBe(true);
  });
});

describe('vault', () => {
  it('round-trips and detects tampering', () => {
    const enc = encryptPan('4242424242424242');
    expect(enc.ciphertext.toString('utf8')).not.toContain('4242');
    expect(decryptPan(enc)).toBe('4242424242424242');
    enc.ciphertext[0]! ^= 1;
    expect(() => decryptPan(enc)).toThrow();
  });
  it('fingerprints deterministically', () => {
    expect(fingerprintPan('4242424242424242')).toBe(fingerprintPan('4242424242424242'));
    expect(fingerprintPan('4242424242424242')).not.toBe(fingerprintPan('5555555555554444'));
  });
});

describe('payment state machine', () => {
  it('allows the happy path and blocks illegal moves', () => {
    expect(canTransition('authorized', 'captured')).toBe(true);
    expect(canTransition('captured', 'voided')).toBe(false);
    expect(canTransition('refunded', 'partially_refunded')).toBe(false);
    expect(canTransition('declined', 'captured')).toBe(false);
  });
});

describe('webhooks', () => {
  it('signs timestamp.body with HMAC-SHA256', () => {
    const expected = createHmac('sha256', 'secret').update('100.{"a":1}').digest('hex');
    expect(signPayload('secret', '{"a":1}', 100)).toBe(`t=100,v1=${expected}`);
  });
  it('backs off exponentially with a cap', () => {
    expect([1, 2, 3].map(backoffSeconds)).toEqual([10, 20, 40]);
    expect(backoffSeconds(20)).toBe(3600);
  });
});
