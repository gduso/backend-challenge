import type { Subprocess } from "bun";
import { resolve } from "node:path";
import type { AppConfig } from "@/config";
import { TEST_DATABASE_URL } from "./database";

const ROOT = resolve(import.meta.dir, "../..");

export interface AppProcess {
  instanceId: string;
  port: number;
  url: string;
  proc: Subprocess;
  output: () => string;
}

/**
 * Starts the real application as a separate OS process (`bun run src/main.ts`),
 * exactly as in production, pointed at the test database and the given queues.
 */
export async function startAppProcess(instanceId: string, port: number, sqs: AppConfig["sqs"]): Promise<AppProcess> {
  const proc = Bun.spawn([process.execPath, "run", "src/main.ts"], {
    cwd: ROOT,
    env: {
      ...process.env,
      INSTANCE_ID: instanceId,
      PORT: String(port),
      LOG_LEVEL: "warn",
      DATABASE_URL: TEST_DATABASE_URL,
      DATABASE_POOL_MAX: "10",
      SQS_QUEUE_NAME: sqs.queueName,
      SQS_DLQ_NAME: sqs.dlqName,
      SQS_EVENTS_QUEUE_NAME: sqs.eventsQueueName,
      SQS_MAX_RECEIVE_COUNT: String(sqs.maxReceiveCount),
      SQS_RETRY_BASE_SECONDS: "0",
      SQS_RETRY_MAX_SECONDS: "0",
      SQS_WAIT_TIME_SECONDS: "1",
      OUTBOX_POLL_INTERVAL_MS: "100",
      REFERENCE_WORKER_POLL_INTERVAL_MS: "100",
    },
    stdout: "pipe",
    stderr: "pipe",
  });

  let buffer = "";
  const collect = async (stream: ReadableStream<Uint8Array>) => {
    for await (const chunk of stream) buffer += new TextDecoder().decode(chunk);
  };
  void collect(proc.stdout as ReadableStream<Uint8Array>);
  void collect(proc.stderr as ReadableStream<Uint8Array>);

  const url = `http://localhost:${port}`;
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) throw new Error(`${instanceId} exited early:\n${buffer}`);
    try {
      const res = await fetch(`${url}/health/ready`);
      if (res.ok) return { instanceId, port, url, proc, output: () => buffer };
    } catch {
      // not listening yet
    }
    await Bun.sleep(200);
  }
  proc.kill(9);
  throw new Error(`${instanceId} did not become ready:\n${buffer}`);
}

export async function killHard(app: AppProcess): Promise<void> {
  app.proc.kill(9); // SIGKILL: no shutdown hooks, in-flight transactions are cut
  await app.proc.exited;
}

export async function stopAll(apps: AppProcess[]): Promise<void> {
  await Promise.all(apps.map(killHard));
}

export async function waitUntil(condition: () => Promise<boolean>, timeoutMs = 60_000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await Bun.sleep(250);
  }
  throw new Error(`Timed out waiting for ${label}`);
}
