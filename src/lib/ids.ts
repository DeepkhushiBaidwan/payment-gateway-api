import { randomBytes } from 'node:crypto';

/** Prefixed, URL-safe random ids (e.g. pay_3kTq...) so an id's type is obvious in logs and support tickets. */
export function newId(prefix: 'mch' | 'tok' | 'pay' | 're' | 'evt' | 'jrn'): string {
  return `${prefix}_${randomBytes(16).toString('base64url')}`;
}
