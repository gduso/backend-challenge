import { Money } from "../shared/money";
import { newId } from "../shared/id";
import { LedgerDirection, invertDirection } from "../wallet/ledger-direction";
import { FailureCode } from "./failure-code";
import {
  InvalidTransactionStateError,
  InvalidWagerTransactionError,
} from "./wager-transaction-errors";

export enum WagerTransactionKind {
  /** Internal: opening credit of a wallet. Never accepted from API or queue. */
  Opening = "OPENING",
  Bet = "BET",
  Win = "WIN",
  Loss = "LOSS",
  Refund = "REFUND",
  Rollback = "ROLLBACK",
}

export enum WagerTransactionStatus {
  Pending = "PENDING",
  PendingReference = "PENDING_REFERENCE",
  Processed = "PROCESSED",
  Rejected = "REJECTED",
  Failed = "FAILED",
}

/** Kinds a provider may submit through HTTP or SQS. */
export const EXTERNAL_KINDS: readonly WagerTransactionKind[] = [
  WagerTransactionKind.Bet,
  WagerTransactionKind.Win,
  WagerTransactionKind.Loss,
  WagerTransactionKind.Refund,
  WagerTransactionKind.Rollback,
];

/** Which kinds each kind may reference. Missing key = no reference allowed. */
const ALLOWED_REFERENCE_KINDS: Partial<Record<WagerTransactionKind, readonly WagerTransactionKind[]>> = {
  [WagerTransactionKind.Win]: [WagerTransactionKind.Bet],
  [WagerTransactionKind.Loss]: [WagerTransactionKind.Bet],
  [WagerTransactionKind.Refund]: [WagerTransactionKind.Bet],
  [WagerTransactionKind.Rollback]: [
    WagerTransactionKind.Bet,
    WagerTransactionKind.Win,
    WagerTransactionKind.Refund,
  ],
};

const TERMINAL = new Set([
  WagerTransactionStatus.Processed,
  WagerTransactionStatus.Rejected,
  WagerTransactionStatus.Failed,
]);

export interface CreateWagerTransactionProps {
  providerId: string;
  externalTransactionId: string;
  idempotencyKey: string;
  payloadHash: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: WagerTransactionKind;
  money: Money;
  referenceExternalTransactionId?: string;
  createdAt: Date;
}

export interface WagerTransactionState extends CreateWagerTransactionProps {
  id: string;
  status: WagerTransactionStatus;
  referenceTransactionId?: string;
  failureCode?: FailureCode;
  processedAt?: Date;
  /** Wallet balance observed when the transaction reached its outcome (for replays). */
  resultingBalance?: Money;
  referenceAttempts: number;
  nextReferenceAttemptAt?: Date;
}

/** Outcome of checking a candidate reference. */
export type ReferenceCheck =
  | { outcome: "ok" }
  | { outcome: "wait" }
  | { outcome: "reject"; code: FailureCode };

/**
 * A provider operation on a wallet within a round.
 *
 * Transitions (anything else throws InvalidTransactionStateError):
 *   PENDING           -> PROCESSED | PENDING_REFERENCE | REJECTED | FAILED
 *   PENDING_REFERENCE -> PROCESSED | PENDING_REFERENCE (retry) | REJECTED | FAILED
 *   PROCESSED, REJECTED, FAILED are terminal.
 */
export class WagerTransaction {
  private constructor(
    public readonly id: string,
    public readonly providerId: string,
    public readonly externalTransactionId: string,
    public readonly idempotencyKey: string,
    public readonly payloadHash: string,
    public readonly walletId: string,
    public readonly playerId: string,
    public readonly roundId: string,
    public readonly gameId: string,
    public readonly kind: WagerTransactionKind,
    public readonly money: Money,
    /** id at the provider — not the internal id */
    public readonly referenceExternalTransactionId: string | undefined,
    public readonly createdAt: Date,
    private _status: WagerTransactionStatus,
    private _referenceTransactionId: string | undefined,
    private _failureCode: FailureCode | undefined,
    private _processedAt: Date | undefined,
    private _resultingBalance: Money | undefined,
    private _referenceAttempts: number,
    private _nextReferenceAttemptAt: Date | undefined,
  ) {}

  /** Born PENDING. Validates kind, amount and the reference requirement. */
  static create(props: CreateWagerTransactionProps): WagerTransaction {
    if (!EXTERNAL_KINDS.includes(props.kind)) {
      throw new InvalidWagerTransactionError(`Kind ${props.kind} cannot be submitted externally`);
    }
    return WagerTransaction.build(props);
  }

  /** Internal OPENING credit created together with a wallet. Born PROCESSED. */
  static createOpening(props: {
    walletId: string;
    playerId: string;
    money: Money;
    at: Date;
  }): WagerTransaction {
    const id = newId(props.at.getTime());
    const tx = WagerTransaction.build(
      {
        providerId: "internal",
        externalTransactionId: `opening:${props.walletId}`,
        idempotencyKey: `internal:opening:${props.walletId}`,
        payloadHash: "internal",
        walletId: props.walletId,
        playerId: props.playerId,
        roundId: "opening",
        gameId: "internal",
        kind: WagerTransactionKind.Opening,
        money: props.money,
        createdAt: props.at,
      },
      id,
    );
    tx.markProcessed(undefined, props.at, props.money);
    return tx;
  }

  static rehydrate(state: WagerTransactionState): WagerTransaction {
    return new WagerTransaction(
      state.id,
      state.providerId,
      state.externalTransactionId,
      state.idempotencyKey,
      state.payloadHash,
      state.walletId,
      state.playerId,
      state.roundId,
      state.gameId,
      state.kind,
      state.money,
      state.referenceExternalTransactionId,
      state.createdAt,
      state.status,
      state.referenceTransactionId,
      state.failureCode,
      state.processedAt,
      state.resultingBalance,
      state.referenceAttempts,
      state.nextReferenceAttemptAt,
    );
  }

  private static build(props: CreateWagerTransactionProps, id?: string): WagerTransaction {
    const { kind, money } = props;
    const isLoss = kind === WagerTransactionKind.Loss;

    if (money.isNegative() || (!isLoss && money.isZero())) {
      throw new InvalidWagerTransactionError(
        isLoss ? "LOSS amount cannot be negative" : `${kind} amount must be positive`,
      );
    }

    const hasReference = Boolean(props.referenceExternalTransactionId);
    const mayReference = ALLOWED_REFERENCE_KINDS[kind] !== undefined;
    const mustReference = kind === WagerTransactionKind.Refund || kind === WagerTransactionKind.Rollback;

    if (mustReference && !hasReference) {
      throw new InvalidWagerTransactionError(`${kind} requires referenceExternalTransactionId`);
    }
    if (hasReference && !mayReference) {
      throw new InvalidWagerTransactionError(`${kind} cannot reference another transaction`);
    }

    return new WagerTransaction(
      id ?? newId(props.createdAt.getTime()),
      props.providerId,
      props.externalTransactionId,
      props.idempotencyKey,
      props.payloadHash,
      props.walletId,
      props.playerId,
      props.roundId,
      props.gameId,
      kind,
      money,
      props.referenceExternalTransactionId || undefined,
      props.createdAt,
      WagerTransactionStatus.Pending,
      undefined,
      undefined,
      undefined,
      undefined,
      0,
      undefined,
    );
  }

  // ---- state accessors

  get status(): WagerTransactionStatus {
    return this._status;
  }
  get referenceTransactionId(): string | undefined {
    return this._referenceTransactionId;
  }
  get failureCode(): FailureCode | undefined {
    return this._failureCode;
  }
  get processedAt(): Date | undefined {
    return this._processedAt;
  }
  get resultingBalance(): Money | undefined {
    return this._resultingBalance;
  }
  get referenceAttempts(): number {
    return this._referenceAttempts;
  }
  get nextReferenceAttemptAt(): Date | undefined {
    return this._nextReferenceAttemptAt;
  }

  // ---- transitions

  markProcessed(referenceTransactionId: string | undefined, at: Date, resultingBalance: Money): void {
    this.assertNotTerminal("markProcessed");
    this._status = WagerTransactionStatus.Processed;
    this._referenceTransactionId = referenceTransactionId;
    this._processedAt = at;
    this._resultingBalance = resultingBalance;
    this._nextReferenceAttemptAt = undefined;
  }

  /** Records a failed attempt to resolve the reference and when to try again. */
  markPendingReference(nextAttemptAt: Date): void {
    this.assertNotTerminal("markPendingReference");
    this._status = WagerTransactionStatus.PendingReference;
    this._referenceAttempts += 1;
    this._nextReferenceAttemptAt = nextAttemptAt;
  }

  reject(code: FailureCode, at: Date, observedBalance?: Money): void {
    this.assertNotTerminal("reject");
    this._status = WagerTransactionStatus.Rejected;
    this._failureCode = code;
    this._processedAt = at;
    this._resultingBalance = observedBalance;
    this._nextReferenceAttemptAt = undefined;
  }

  fail(code: FailureCode, at: Date): void {
    this.assertNotTerminal("fail");
    this._status = WagerTransactionStatus.Failed;
    this._failureCode = code;
    this._processedAt = at;
    this._nextReferenceAttemptAt = undefined;
  }

  // ---- domain queries

  isTerminal(): boolean {
    return TERMINAL.has(this._status);
  }

  affectsBalance(): boolean {
    return this.kind !== WagerTransactionKind.Loss;
  }

  requiresReference(): boolean {
    return this.kind === WagerTransactionKind.Refund || this.kind === WagerTransactionKind.Rollback;
  }

  isReversal(): boolean {
    return this.requiresReference();
  }

  hasReference(): boolean {
    return this.referenceExternalTransactionId !== undefined;
  }

  matchesPayload(payloadHash: string): boolean {
    return this.payloadHash === payloadHash;
  }

  /**
   * Checks whether `reference` is a valid target for this transaction.
   * "Already reversed" depends on other rows and is enforced by the
   * application service plus a database unique index.
   */
  checkReference(reference: WagerTransaction): ReferenceCheck {
    const allowed = ALLOWED_REFERENCE_KINDS[this.kind] ?? [];

    const sameScope =
      reference.providerId === this.providerId &&
      reference.playerId === this.playerId &&
      reference.walletId === this.walletId &&
      reference.money.currency === this.money.currency &&
      reference.roundId === this.roundId;

    if (!sameScope) return { outcome: "reject", code: FailureCode.ReferenceMismatch };
    if (!allowed.includes(reference.kind)) {
      return { outcome: "reject", code: FailureCode.InvalidReferenceKind };
    }
    if (!reference.isTerminal()) return { outcome: "wait" };
    if (reference.status !== WagerTransactionStatus.Processed) {
      return { outcome: "reject", code: FailureCode.ReferenceNotProcessed };
    }
    if (this.isReversal() && !reference.money.equals(this.money)) {
      return { outcome: "reject", code: FailureCode.ReversalAmountMismatch };
    }
    return { outcome: "ok" };
  }

  /** Direction of the ledger movement this transaction produces. */
  ledgerDirectionFor(reference?: WagerTransaction): LedgerDirection {
    switch (this.kind) {
      case WagerTransactionKind.Bet:
        return LedgerDirection.Debit;
      case WagerTransactionKind.Opening:
      case WagerTransactionKind.Win:
      case WagerTransactionKind.Refund:
        return LedgerDirection.Credit;
      case WagerTransactionKind.Rollback:
        if (!reference) {
          throw new InvalidWagerTransactionError("ROLLBACK direction depends on its reference");
        }
        return invertDirection(reference.ledgerDirectionFor());
      case WagerTransactionKind.Loss:
        throw new InvalidWagerTransactionError("LOSS does not move the balance");
    }
  }

  /** Failure code to use when this transaction's debit lacks funds. */
  insufficientFundsCode(): FailureCode {
    return this.isReversal() ? FailureCode.ReversalInsufficientFunds : FailureCode.InsufficientFunds;
  }

  private assertNotTerminal(attempted: string): void {
    if (this.isTerminal()) {
      throw new InvalidTransactionStateError(this.id, this._status, attempted);
    }
  }
}
