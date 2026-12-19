import { pino } from 'pino';
import { config } from '../config.js';

// Redact anything that could carry card data or secrets, even if someone logs a request body by mistake.
export const logger = pino({
  level: config.LOG_LEVEL,
  redact: {
    paths: [
      'req.headers.authorization',
      '*.number',
      '*.card.number',
      '*.cvc',
      '*.card.cvc',
      '*.api_key',
      '*.webhook_secret',
    ],
    censor: '[REDACTED]',
  },
});
