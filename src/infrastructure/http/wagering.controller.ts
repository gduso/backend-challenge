import { Body, Controller, Get, Headers, Inject, Param, Post, Req, Res, UseGuards } from "@nestjs/common";
import type { Request, Response } from "express";
import { WagerTransactionStatus } from "@/domain/wagering/wager-transaction";
import { parseSubmitCommand } from "@/application/wagering/submit-command";
import {
  SubmitWagerTransaction,
  type SubmitWagerResult,
} from "@/application/wagering/submit-wager-transaction";
import { WageringQueries } from "@/application/queries";
import type { Logger, Metrics } from "@/application/observability";
import { LOGGER, METRICS } from "../tokens";
import { ProviderAuthGuard } from "./auth.guard";
import { presentTransaction } from "./presenters";

type CorrelatedRequest = Request & { correlationId: string };

/**
 * PROCESSED → 201 (200 on replay) · PENDING_REFERENCE → 202
 * REJECTED  → 422 with failureCode · FAILED → 500 (terminal, auditable)
 */
export function statusFor(result: SubmitWagerResult): number {
  switch (result.status) {
    case WagerTransactionStatus.Processed:
      return result.idempotentReplay ? 200 : 201;
    case WagerTransactionStatus.PendingReference:
    case WagerTransactionStatus.Pending:
      return 202;
    case WagerTransactionStatus.Rejected:
      return 422;
    case WagerTransactionStatus.Failed:
      return 500;
  }
}

@Controller()
@UseGuards(ProviderAuthGuard)
export class WageringController {
  constructor(
    @Inject(SubmitWagerTransaction) private readonly submit: SubmitWagerTransaction,
    @Inject(WageringQueries) private readonly queries: WageringQueries,
    @Inject(LOGGER) private readonly logger: Logger,
    @Inject(METRICS) private readonly metrics: Metrics,
  ) {}

  @Post("wagering/transactions")
  async submitTransaction(
    @Body() body: unknown,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @Req() req: CorrelatedRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const started = performance.now();
    const command = parseSubmitCommand(body, idempotencyKey);
    const result = await this.submit.execute(command, { correlationId: req.correlationId });

    this.metrics.processingLatency("http", (performance.now() - started) / 1000);
    if (result.idempotentReplay) {
      this.metrics.duplicateDetected("idempotency");
    } else {
      this.metrics.transactionOutcome(result.status, "http", result.failureCode);
    }
    this.logger.info("wager transaction submitted", {
      correlationId: req.correlationId,
      transactionId: result.transactionId,
      walletId: command.walletId,
      providerId: command.providerId,
      kind: command.kind,
      status: result.status,
      failureCode: result.failureCode,
      idempotentReplay: result.idempotentReplay,
    });

    res.status(statusFor(result));
    const { duplicateMessage: _internal, ...body_ } = result;
    return body_;
  }

  @Get("wagering/transactions/:transactionId")
  async getTransaction(@Param("transactionId") transactionId: string) {
    return presentTransaction(await this.queries.transaction(transactionId));
  }

  @Get("providers/:providerId/wagering/transactions/:externalTransactionId")
  async getByProvider(
    @Param("providerId") providerId: string,
    @Param("externalTransactionId") externalTransactionId: string,
  ) {
    return presentTransaction(await this.queries.transactionByProvider(providerId, externalTransactionId));
  }
}
