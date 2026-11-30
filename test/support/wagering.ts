import type { SQL } from "bun";
import type { MikroORM } from "@mikro-orm/postgresql";
import { newId } from "@/domain/shared/id";
import { systemClock } from "@/application/ports";
import { WagerApplier } from "@/application/wagering/wager-applier";
import {
  SubmitWagerTransaction,
  type SubmissionContext,
  type SubmitWagerResult,
} from "@/application/wagering/submit-wager-transaction";
import { parseSubmitCommand } from "@/application/wagering/submit-command";
import { OpenWallet } from "@/application/wallets/open-wallet";
import { MikroOrmUnitOfWork } from "@/infrastructure/persistence/mikro-orm-unit-of-work";

export const TEST_RETRY_POLICY = { baseDelayMs: 1_000, maxDelayMs: 60_000, maxAttempts: 5 };

export function buildUseCases(orm: MikroORM) {
  const uow = new MikroOrmUnitOfWork(orm);
  const applier = new WagerApplier(TEST_RETRY_POLICY);
  return {
    uow,
    applier,
    openWallet: new OpenWallet(uow, systemClock),
    submit: new SubmitWagerTransaction(uow, applier, systemClock),
  };
}

export type UseCases = ReturnType<typeof buildUseCases>;

export async function openWallet(useCases: UseCases, balance = "100.00", currency = "BRL") {
  const playerId = newId();
  const wallet = await useCases.openWallet.execute({ playerId, initialBalance: { amount: balance, currency } });
  return { walletId: wallet.id, playerId };
}

let seq = 0;
export function wagerPayload(
  wallet: { walletId: string; playerId: string },
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  seq += 1;
  return {
    providerId: "provider-a",
    externalTransactionId: `tx-${Date.now()}-${seq}`,
    playerId: wallet.playerId,
    walletId: wallet.walletId,
    roundId: "round-1",
    gameId: "fortune-chimp",
    kind: "BET",
    money: { amount: "10.00", currency: "BRL" },
    ...overrides,
  };
}

/** Result with enum fields widened to string, so tests can assert on wire values. */
export type LooseSubmitResult = Omit<SubmitWagerResult, "status" | "failureCode"> & {
  status: string;
  failureCode?: string;
};

export function submit(
  useCases: UseCases,
  payload: Record<string, unknown>,
  ctx: Partial<SubmissionContext> = {},
  idempotencyKey = `${payload.providerId}:${payload.externalTransactionId}`,
): Promise<LooseSubmitResult> {
  return useCases.submit.execute(parseSubmitCommand(payload, idempotencyKey), {
    correlationId: ctx.correlationId ?? newId(),
    ...ctx,
  });
}

/** The global invariant: materialised balance == balance rebuilt from the ledger. */
export async function assertLedgerConsistent(sql: SQL, walletId: string) {
  const [row] = await sql`
    select w.balance as stored,
           coalesce(sum(case l.direction when 'CREDIT' then l.amount else -l.amount end), 0)::numeric(20,2) as rebuilt,
           count(l.id)::int as entries
      from wallets w
      left join wallet_ledger_entries l on l.wallet_id = w.id
     where w.id = ${walletId}
     group by w.id, w.balance`;
  return row as { stored: string; rebuilt: string; entries: number };
}
