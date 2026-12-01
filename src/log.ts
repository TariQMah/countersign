import { pino } from 'pino';

/** JSON lines to stdout. Never log a secret, an email address or a prompt body. */
export const log = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  base: undefined,
  timestamp: pino.stdTimeFunctions.isoTime,
});
