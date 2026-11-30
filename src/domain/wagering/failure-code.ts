/**
 * Stable, machine-readable reasons for a transaction ending in REJECTED or
 * FAILED. Providers branch on these values, never on human-readable messages.
 *
 * Every code here is terminal for the given transaction: resending the same
 * payload yields the same stored result (idempotent replay). A provider that
 * wants a different outcome must send a new externalTransactionId.
 */
export enum FailureCode {
  // --- balance
  /** BET larger than the available balance. */
  InsufficientFunds = "INSUFFICIENT_FUNDS",
  /** A ROLLBACK/REFUND would drive the balance negative (e.g. rolling back a WIN already spent). */
  ReversalInsufficientFunds = "REVERSAL_INSUFFICIENT_FUNDS",

  // --- wallet ownership
  WalletNotFound = "WALLET_NOT_FOUND",
  /** The playerId in the request does not own the walletId. */
  WalletPlayerMismatch = "WALLET_PLAYER_MISMATCH",
  /** Operation currency differs from the wallet currency. */
  CurrencyMismatch = "CURRENCY_MISMATCH",

  // --- references (REFUND / ROLLBACK, optionally WIN / LOSS)
  /** The referenced transaction never arrived within the retry budget. */
  ReferenceNotFound = "REFERENCE_NOT_FOUND",
  /** Reference belongs to another player, wallet, currency or round. */
  ReferenceMismatch = "REFERENCE_MISMATCH",
  /** Reference kind not allowed (e.g. REFUND of a WIN). */
  InvalidReferenceKind = "INVALID_REFERENCE_KIND",
  /** Reference exists but ended REJECTED or FAILED, so there is nothing to reverse. */
  ReferenceNotProcessed = "REFERENCE_NOT_PROCESSED",
  /** Reference was already reversed by another transaction. */
  ReferenceAlreadyReversed = "REFERENCE_ALREADY_REVERSED",
  /** Reversal amount differs from the referenced amount (partial reversal is out of scope). */
  ReversalAmountMismatch = "REVERSAL_AMOUNT_MISMATCH",

  // --- infrastructure (status FAILED)
  /** Processing failed permanently after exhausting infrastructure retries. */
  ProcessingFailed = "PROCESSING_FAILED",
}
