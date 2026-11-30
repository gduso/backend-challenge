import { createHash } from "node:crypto";

/**
 * Canonical JSON: object keys sorted recursively, no whitespace, `undefined`
 * fields dropped. Two payloads with the same content always serialise to the
 * same string, regardless of key order on the wire.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
        .sort()
        .map((k) => [k, sortKeys((value as Record<string, unknown>)[k])]),
    );
  }
  return value;
}

/** Business fields that define "the same operation". Transport metadata is excluded. */
export interface WagerPayloadFields {
  providerId: string;
  externalTransactionId: string;
  playerId: string;
  walletId: string;
  roundId: string;
  gameId: string;
  kind: string;
  money: { amount: string; currency: string };
  referenceExternalTransactionId?: string;
}

/**
 * payloadHash = hex(SHA-256(canonicalJson(businessFields))).
 *
 * The Idempotency-Key header, messageId, occurredAt and correlation ids are
 * NOT part of the hash. The amount is hashed in its normalised form
 * ("25" and "25.00" are the same operation).
 */
export function wagerPayloadHash(fields: WagerPayloadFields, normalisedAmount: string): string {
  const subset = {
    providerId: fields.providerId,
    externalTransactionId: fields.externalTransactionId,
    playerId: fields.playerId,
    walletId: fields.walletId,
    roundId: fields.roundId,
    gameId: fields.gameId,
    kind: fields.kind,
    money: { amount: normalisedAmount, currency: fields.money.currency },
    referenceExternalTransactionId: fields.referenceExternalTransactionId || undefined,
  };
  return sha256(canonicalJson(subset));
}

export function sha256(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}
