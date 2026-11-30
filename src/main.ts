import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import { AppModule, type AppModuleOptions } from "./app.module";
import { loadConfig } from "./config";
import { PinoLogger } from "./infrastructure/observability/pino-logger";
import { PrometheusMetrics } from "./infrastructure/observability/prometheus-metrics";

export async function createApp(options: Partial<AppModuleOptions> = {}): Promise<INestApplication> {
  const config = options.config ?? loadConfig();
  const logger = options.logger ?? new PinoLogger({ level: config.logLevel, instanceId: config.instanceId });
  const metrics = options.metrics ?? new PrometheusMetrics(config.instanceId);
  const app = await NestFactory.create(AppModule.forRoot({ ...options, config, logger, metrics }), {
    logger: ["error", "warn"],
  });
  app.enableShutdownHooks();
  return app;
}

if (import.meta.main) {
  const config = loadConfig();
  const app = await createApp({ config });
  await app.listen(config.port);
  new PinoLogger({ level: config.logLevel, instanceId: config.instanceId }).info("http server listening", {
    port: config.port,
  });
}
