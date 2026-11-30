export interface BackoffPolicy {
  /** Delay before the first retry. */
  baseDelayMs: number;
  /** Upper bound for a single delay. */
  maxDelayMs: number;
}

/**
 * Exponential backoff: base * 2^(attempt-1), capped at maxDelayMs.
 * `attempt` is 1-based (the first retry uses the base delay).
 *
 * Deterministic on purpose — callers that need jitter add it at the edge.
 */
export function nextAttemptAt(now: Date, attempt: number, policy: BackoffPolicy): Date {
  const exponent = Math.max(0, attempt - 1);
  const delay = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** exponent);
  return new Date(now.getTime() + delay);
}
