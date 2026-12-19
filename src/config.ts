import { z } from 'zod';

const base64Key = z
  .string()
  .refine((v) => Buffer.from(v, 'base64').length === 32, 'must be a base64-encoded 32-byte key');

const schema = z.object({
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  DATABASE_URL: z.string().url(),
  VAULT_ENCRYPTION_KEY: base64Key,
  FINGERPRINT_KEY: base64Key,
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error('Invalid configuration:', z.treeifyError(parsed.error));
  process.exit(1);
}

export const config = {
  ...parsed.data,
  vaultKey: Buffer.from(parsed.data.VAULT_ENCRYPTION_KEY, 'base64'),
  fingerprintKey: Buffer.from(parsed.data.FINGERPRINT_KEY, 'base64'),
};
