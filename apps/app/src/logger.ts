import path from 'node:path';
import { pino } from 'pino';
import type { Logger, TransportTargetOptions } from 'pino';
import type { AppConfig } from './config.ts';

/** Never log credentials, cookies or the password, wherever they appear. */
export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
  'res.headers["set-cookie"]',
  'password',
  '*.password',
  'apiKey',
  '*.apiKey',
  'token',
  '*.token',
];

/**
 * pino to stdout (pretty in dev) and to data/logs/app.N.log (daily, 7 files kept),
 * as DESIGN.md puts logs in data/.
 */
export function createLogger(config: AppConfig): Logger {
  const level = config.logLevel;
  const targets: TransportTargetOptions[] = [
    config.env === 'development'
      ? { target: 'pino-pretty', level, options: { colorize: true, translateTime: 'SYS:HH:MM:ss' } }
      : { target: 'pino/file', level, options: { destination: 1 } },
    {
      target: 'pino-roll',
      level,
      options: {
        file: path.join(config.dataDir, 'logs', 'app'),
        extension: '.log',
        frequency: 'daily',
        size: '20m',
        limit: { count: 7 },
        mkdir: true,
      },
    },
  ];
  return pino({
    level,
    redact: { paths: REDACT_PATHS, censor: '[redacted]' },
    transport: { targets },
  });
}
