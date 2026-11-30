import { Money, type MoneyProps } from "@/domain/shared/money";
import { DomainError } from "@/domain/shared/domain-error";
import { newId } from "@/domain/shared/id";
import { Wallet } from "@/domain/wallet/wallet";
import { WagerTransaction } from "@/domain/wagering/wager-transaction";
import { ConcurrentWriteError, ValidationError, WalletAlreadyExistsError } from "../errors";
import type { Clock, UnitOfWork } from "../ports";

export interface OpenWalletResult {
  id: string;
  playerId: string;
  balance: MoneyProps;
  version: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Opens a wallet. A positive initial balance is recorded as an internal
 * OPENING transaction plus its CREDIT ledger entry, in the same SQL
 * transaction as the wallet row.
 */
export class OpenWallet {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly clock: Clock,
  ) {}

  async execute(raw: unknown): Promise<OpenWalletResult> {
    const { playerId, initialBalance } = parse(raw);
    const now = this.clock.now();
    const walletId = newId(now.getTime());

    const opening = initialBalance.isPositive()
      ? WagerTransaction.createOpening({ walletId, playerId, money: initialBalance, at: now })
      : undefined;

    const { wallet, openingEntry } = Wallet.open({
      id: walletId,
      playerId,
      initialBalance,
      openingTransactionId: opening?.id,
      at: now,
    });

    try {
      await this.uow.run(async (store) => {
        store.insertWallet(wallet);
        if (opening && openingEntry) {
          store.insertTransaction(opening);
          store.appendLedgerEntry(openingEntry, wallet.version);
        }
      });
    } catch (error) {
      if (error instanceof ConcurrentWriteError && error.constraint === "wallets_player_currency_uq") {
        throw new WalletAlreadyExistsError(playerId, initialBalance.currency);
      }
      throw error;
    }

    return {
      id: wallet.id,
      playerId: wallet.playerId,
      balance: wallet.balance.toJSON(),
      version: wallet.version,
    };
  }
}

function parse(raw: unknown): { playerId: string; initialBalance: Money } {
  const body = (raw !== null && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const errors: string[] = [];

  const playerId = body.playerId;
  if (typeof playerId !== "string" || !UUID.test(playerId)) errors.push("playerId must be a UUID");

  let initialBalance: Money | undefined;
  try {
    initialBalance = Money.from(body.initialBalance as MoneyProps);
  } catch (error) {
    errors.push(`initialBalance: ${error instanceof DomainError ? error.message : "invalid"}`);
  }

  if (errors.length) throw new ValidationError("Invalid wallet payload", errors);
  return { playerId: (playerId as string).toLowerCase(), initialBalance: initialBalance! };
}
