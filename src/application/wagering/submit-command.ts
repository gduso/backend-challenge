import { Money, type MoneyProps } from "@/domain/shared/money";
import { DomainError } from "@/domain/shared/domain-error";
import { EXTERNAL_KINDS, type WagerTransactionKind } from "@/domain/wagering/wager-transaction";
import { ValidationError } from "../errors";

export interface SubmitWagerCommand {
  idempotencyKey: string;
  providerId: string;
  externalTransactionId: string;
  playerId: string;
  walletId: string;
  roundId: string;
  gameId: string;
  kind: WagerTransactionKind;
  money: Money;
  referenceExternalTransactionId?: string;
  /** The amount exactly as received, kept for the payload hash input. */
  rawMoney: MoneyProps;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IDENTIFIER = /^[A-Za-z0-9._:\-]{1,200}$/;

/**
 * Validates an untrusted payload (HTTP body or SQS `data`) into a command.
 * The same function serves both entry points, so validation never diverges.
 */
export function parseSubmitCommand(raw: unknown, idempotencyKey: unknown): SubmitWagerCommand {
  const errors: string[] = [];
  const body = (raw !== null && typeof raw === "object" ? raw : {}) as Record<string, unknown>;

  const str = (field: string, pattern: RegExp, required = true): string | undefined => {
    const value = body[field];
    if (value === undefined || value === null || value === "") {
      if (required) errors.push(`${field} is required`);
      return undefined;
    }
    if (typeof value !== "string" || !pattern.test(value)) {
      errors.push(`${field} is invalid`);
      return undefined;
    }
    return value;
  };

  if (typeof idempotencyKey !== "string" || !/^[\x21-\x7e]{1,300}$/.test(idempotencyKey)) {
    errors.push("Idempotency-Key is required (1-300 visible ASCII characters)");
  }

  const providerId = str("providerId", IDENTIFIER);
  const externalTransactionId = str("externalTransactionId", IDENTIFIER);
  const playerId = str("playerId", UUID);
  const walletId = str("walletId", UUID);
  const roundId = str("roundId", IDENTIFIER);
  const gameId = str("gameId", IDENTIFIER);
  const referenceExternalTransactionId = str("referenceExternalTransactionId", IDENTIFIER, false);

  const kind = body.kind;
  if (typeof kind !== "string" || !EXTERNAL_KINDS.includes(kind as WagerTransactionKind)) {
    errors.push(`kind must be one of ${EXTERNAL_KINDS.join(", ")}`);
  }

  let money: Money | undefined;
  try {
    money = Money.from(body.money as MoneyProps);
  } catch (error) {
    errors.push(`money: ${error instanceof DomainError ? error.message : "invalid"}`);
  }

  if (errors.length > 0) {
    throw new ValidationError("Invalid wager transaction payload", errors);
  }

  return {
    idempotencyKey: idempotencyKey as string,
    providerId: providerId!,
    externalTransactionId: externalTransactionId!,
    playerId: playerId!.toLowerCase(),
    walletId: walletId!.toLowerCase(),
    roundId: roundId!,
    gameId: gameId!,
    kind: kind as WagerTransactionKind,
    money: money!,
    referenceExternalTransactionId,
    rawMoney: body.money as MoneyProps,
  };
}
