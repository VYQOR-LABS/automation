import pino from 'pino';
import { config } from '../config.js';
import { summarizeFlowStageLog } from './terminal-log-filter.js';

export const logger = pino({
  level: config.logLevel,
  hooks: {
    logMethod(args, method, level) {
      if (level >= pino.levels.values.error) {
        method.apply(this, args);
        return;
      }
      if (level !== pino.levels.values.info && level !== pino.levels.values.warn) return;

      let message: string | undefined;
      for (let index = args.length - 1; index >= 0; index -= 1) {
        const candidate = args[index];
        if (typeof candidate === 'string') {
          message = candidate;
          break;
        }
      }
      if (!message) return;

      const fields = args.find((argument) =>
        typeof argument === 'object' && argument !== null && !Array.isArray(argument),
      );
      const summary = summarizeFlowStageLog(message, fields);
      if (summary) method.apply(this, [summary.fields, summary.message]);
    },
  },
  redact: { paths: ['userId', '*.userId'], censor: '[REDACTED]' },
  base: { service: config.appName },
  timestamp: pino.stdTimeFunctions.isoTime,
  transport: {
    target: 'pino-pretty',
    options: {
      colorize: Boolean(process.stdout.isTTY),
      translateTime: 'SYS:yyyy-mm-dd HH:MM:ss.l',
      ignore: 'pid,hostname',
      singleLine: true,
    },
  },
});
