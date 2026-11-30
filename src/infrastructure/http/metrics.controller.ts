import { Controller, Get, Header, Inject } from "@nestjs/common";
import type { Metrics } from "@/application/observability";
import { PrometheusMetrics } from "../observability/prometheus-metrics";
import { METRICS } from "../tokens";

/** Prometheus scrape endpoint (unauthenticated, like health; restrict at the network level). */
@Controller("metrics")
export class MetricsController {
  constructor(@Inject(METRICS) private readonly metrics: Metrics) {}

  @Get()
  @Header("content-type", "text/plain; version=0.0.4; charset=utf-8")
  async scrape(): Promise<string> {
    return this.metrics instanceof PrometheusMetrics ? this.metrics.registry.metrics() : "";
  }
}
