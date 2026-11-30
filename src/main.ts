import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import { AppModule, type AppModuleOptions } from "./app.module";
import { loadConfig } from "./config";

export async function createApp(options: Partial<AppModuleOptions> = {}): Promise<INestApplication> {
  const config = options.config ?? loadConfig();
  const app = await NestFactory.create(AppModule.forRoot({ ...options, config }), {
    logger: ["error", "warn"],
  });
  app.enableShutdownHooks();
  return app;
}

if (import.meta.main) {
  const app = await createApp();
  const port = loadConfig().port;
  await app.listen(port);
}
