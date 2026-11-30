import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException, HttpStatus, Inject } from "@nestjs/common";
import type { Request, Response } from "express";
import { DomainError } from "@/domain/shared/domain-error";
import {
  ApplicationError,
  ConcurrentWriteError,
  IdempotencyConflictError,
  NotFoundError,
  TransientInfrastructureError,
  ValidationError,
  WalletAlreadyExistsError,
} from "@/application/errors";
import type { Logger } from "@/application/observability";
import { LOGGER } from "../tokens";

const RETRY_AFTER_SECONDS = "1";

/**
 * One place that maps errors to HTTP. The status alone tells a provider what
 * to do next — no need to parse messages:
 *
 *   400 invalid payload             fix the request
 *   404 not found
 *   409 idempotency conflict        same key, different payload (producer bug)
 *   422 business rejection          (returned by the controller, not thrown)
 *   503 transient infrastructure    resend the SAME request (safe: idempotent)
 *   500 unexpected                  bug; investigate
 */
@Catch()
export class ErrorFilter implements ExceptionFilter {
  constructor(@Inject(LOGGER) private readonly logger: Logger) {}

  catch(error: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const res = http.getResponse<Response>();
    const req = http.getRequest<Request & { correlationId?: string }>();
    const { status, body } = this.map(error);

    if (status >= 500) {
      this.logger.error("request failed", {
        correlationId: req.correlationId,
        status,
        errorName: error instanceof Error ? error.name : typeof error,
        errorMessage: error instanceof Error ? error.message : undefined,
        path: req.route?.path ?? req.path,
      });
    }
    if (status === HttpStatus.SERVICE_UNAVAILABLE) res.setHeader("Retry-After", RETRY_AFTER_SECONDS);
    res.status(status).json({ error: { ...body, correlationId: req.correlationId } });
  }

  private map(error: unknown): { status: number; body: Record<string, unknown> } {
    if (error instanceof ValidationError) {
      return { status: 400, body: { code: error.code, message: error.message, details: error.details } };
    }
    if (error instanceof DomainError) {
      return { status: 400, body: { code: error.code, message: error.message } };
    }
    if (error instanceof NotFoundError) {
      return { status: 404, body: { code: error.code, message: error.message } };
    }
    if (error instanceof IdempotencyConflictError) {
      return {
        status: 409,
        body: { code: error.code, message: error.message, existingTransactionId: error.existingTransactionId },
      };
    }
    if (error instanceof WalletAlreadyExistsError) {
      return { status: 409, body: { code: error.code, message: error.message } };
    }
    if (error instanceof TransientInfrastructureError || error instanceof ConcurrentWriteError) {
      return { status: 503, body: { code: "TEMPORARILY_UNAVAILABLE", message: "Temporarily unavailable, retry" } };
    }
    if (error instanceof ApplicationError) {
      return { status: 500, body: { code: error.code, message: "Internal error" } };
    }
    if (error instanceof HttpException) {
      const status = error.getStatus();
      return { status, body: { code: HttpStatus[status] ?? "HTTP_ERROR", message: error.message } };
    }
    return { status: 500, body: { code: "INTERNAL_ERROR", message: "Internal error" } };
  }
}
