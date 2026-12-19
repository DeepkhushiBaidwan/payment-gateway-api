import { randomBytes } from 'node:crypto';
import { defineConfig } from 'vitest/config';

// Tests run against a real Postgres (the gateway_test database from docker compose),
// because the guarantees under test (locks, constraints, triggers) live in the database.
Object.assign(process.env, {
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  DATABASE_URL: process.env.TEST_DATABASE_URL ?? 'postgres://gateway:gateway@localhost:5432/gateway_test',
  VAULT_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  FINGERPRINT_KEY: randomBytes(32).toString('base64'),
});

export default defineConfig({
  test: {
    globalSetup: ['tests/globalSetup.ts'],
    fileParallelism: false,
    testTimeout: 15_000,
  },
});
