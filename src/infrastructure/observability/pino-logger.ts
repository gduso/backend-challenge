import pino, { type Logger as Pino } from "pino";
import type { LogContext, Logger } from "@/application/observability";

/**
 * Defence in depth: even if a caller passes a payload by mistake, these paths
 * are censored before the line is written. Application code only logs ids.
 */
const REDACT_PATHS = [
  "money",
  "*.money",
  "amount",
  "*.amount",
  "balance",
  "*.balance",
  "payload",
  "*.payload",
  "body",
  "*.body",
  "data",
  "authorization",
  "*.authorization",
];

/** JSON logs on stdout, one object per line, with service/instance on every line. */
export class PinoLogger implements Logger {
  private readonly pino: Pino;

  constructor(options: { level: string; instanceId: string; destination?: pino.DestinationStream }) {
    this.pino = pino(
      {
        level: options.level,
        base: { service: "wagering-processor", instanceId: options.instanceId },
        timestamp: pino.stdTimeFunctions.isoTime,
        formatters: { level: (label) => ({ level: label }) },
        redact: { paths: REDACT_PATHS, censor: "[REDACTED]" },
      },
      options.destination,
    );
  }

  debug(message: string, context?: LogContext): void {
    this.pino.debug(context ?? {}, message);
  }
  info(message: string, context?: LogContext): void {
    this.pino.info(context ?? {}, message);
  }
  warn(message: string, context?: LogContext): void {
    this.pino.warn(context ?? {}, message);
  }
  error(message: string, context?: LogContext): void {
    this.pino.error(context ?? {}, message);
  }
}
