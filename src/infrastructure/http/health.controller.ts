import { Controller, Get, Inject, Res } from "@nestjs/common";
import type { Response } from "express";
import type { SQSClient } from "@aws-sdk/client-sqs";
import type { AppConfig } from "@/config";
import type { WageringReadModel } from "@/application/queries";
import { pingQueue, QueueUrls } from "../messaging/sqs";
import { CONFIG, READ_MODEL, SQS_CLIENT } from "../tokens";

const CHECK_TIMEOUT_MS = 2_000;

/** Health endpoints are intentionally unauthenticated (no guard). */
@Controller("health")
export class HealthController {
  constructor(
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(READ_MODEL) private readonly read: WageringReadModel,
    @Inject(SQS_CLIENT) private readonly sqs: SQSClient,
    @Inject(QueueUrls) private readonly urls: QueueUrls,
  ) {}

  /** Liveness: the process is up and the event loop answers. No dependencies checked. */
  @Get("live")
  live() {
    return { status: "ok", instanceId: this.config.instanceId };
  }

  /** Readiness: PostgreSQL and SQS are reachable. 503 takes the instance out of rotation. */
  @Get("ready")
  async ready(@Res({ passthrough: true }) res: Response) {
    const [database, sqs] = await Promise.all([
      check(() => this.read.ping()),
      check(() => pingQueue(this.sqs, this.urls, this.config.sqs.queueName)),
    ]);
    const ok = database.status === "up" && sqs.status === "up";
    res.status(ok ? 200 : 503);
    return { status: ok ? "ok" : "unavailable", checks: { database, sqs } };
  }
}

async function check(probe: () => Promise<unknown>): Promise<{ status: "up" | "down"; latencyMs: number; error?: string }> {
  const started = performance.now();
  try {
    await Promise.race([
      probe(),
      Bun.sleep(CHECK_TIMEOUT_MS).then(() => {
        throw new Error("timeout");
      }),
    ]);
    return { status: "up", latencyMs: Math.round(performance.now() - started) };
  } catch (error) {
    return {
      status: "down",
      latencyMs: Math.round(performance.now() - started),
      error: error instanceof Error ? error.name === "Error" ? error.message : error.name : "unknown",
    };
  }
}
