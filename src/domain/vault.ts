import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { config } from '../config.js';

export interface EncryptedPan {
  ciphertext: Buffer;
  iv: Buffer;
  authTag: Buffer;
}

/** AES-256-GCM: confidentiality plus integrity (a tampered ciphertext fails to decrypt). */
export function encryptPan(pan: string): EncryptedPan {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', config.vaultKey, iv);
  const ciphertext = Buffer.concat([cipher.update(pan, 'utf8'), cipher.final()]);
  return { ciphertext, iv, authTag: cipher.getAuthTag() };
}

export function decryptPan({ ciphertext, iv, authTag }: EncryptedPan): string {
  const decipher = createDecipheriv('aes-256-gcm', config.vaultKey, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

/** Keyed hash so the fingerprint can't be brute-forced from the (small) space of valid PANs. */
export function fingerprintPan(pan: string): string {
  return createHmac('sha256', config.fingerprintKey).update(pan).digest('base64url');
}
