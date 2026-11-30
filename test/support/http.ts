import type { INestApplication } from "@nestjs/common";
import { createApp } from "@/main";
import { loadConfig, type AppConfig } from "@/config";
import { noopLogger, type Logger, type Metrics } from "@/application/observability";
import { TEST_DATABASE_URL } from "./database";

export function testConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const base = loadConfig({
    DATABASE_URL: TEST_DATABASE_URL,
    SQS_CONSUMER_ENABLED: "false",
    OUTBOX_PUBLISHER_ENABLED: "false",
    REFERENCE_WORKER_ENABLED: "false",
  });
  return { ...base, ...overrides };
}

export interface TestServer {
  app: INestApplication;
  url: string;
  request(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<{
    status: number;
    headers: Headers;
    body: any;
  }>;
  close(): Promise<void>;
}

export async function startTestServer(
  options: { config?: AppConfig; logger?: Logger; metrics?: Metrics } = {},
): Promise<TestServer> {
  const app = await createApp({
    config: options.config ?? testConfig(),
    logger: options.logger ?? noopLogger,
    metrics: options.metrics,
  });
  await app.listen(0);
  const url = (await app.getUrl()).replace("[::1]", "localhost");

  return {
    app,
    url,
    async request(method, path, body, headers = {}) {
      const res = await fetch(`${url}${path}`, {
        method,
        headers: { "content-type": "application/json", ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : undefined };
    },
    close: () => app.close(),
  };
}
