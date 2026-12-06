import { pino } from 'pino';
import { currentTraceId } from './trace';

export function createLogger(service: string) {
  return pino({
    base: { service },
    level: process.env.LOG_LEVEL ?? 'info',
    mixin: () => ({ traceId: currentTraceId() }),
    redact: ['req.headers.authorization', '*.password', '*.token'],
  });
}

export type Logger = ReturnType<typeof createLogger>;
