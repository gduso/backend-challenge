import type { MoneyProps } from "@/domain/shared/money";
import { NotFoundError, ValidationError } from "../errors";
import type { Logger, Metrics } from "../observability";
import type { WageringReadModel } from "../queries";

export interface ReconciliationResult {
  walletId: string;
  storedBalance: MoneyProps;
  calculatedBalance: MoneyProps;
  difference: MoneyProps;
  consistent: boolean;
  checkedEntries: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Compares the materialised wallet balance with the balance rebuilt from the
 * ledger. Divergence is NEVER corrected silently: it is logged, counted in a
 * metric and flagged in the response for a human to investigate.
 */
export class ReconcileWallet {
  constructor(
    private readonly read: WageringReadModel,
    private readonly logger: Logger,
    private readonly metrics: Metrics,
  ) {}

  async execute(walletId: string, correlationId?: string): Promise<ReconciliationResult> {
    if (!UUID.test(walletId)) throw new ValidationError("walletId must be a UUID");

    const snapshot = await this.read.balanceSnapshot(walletId);
    if (!snapshot) throw new NotFoundError("Wallet", walletId);

    const difference = snapshot.stored.subtract(snapshot.calculated);
    const consistent = difference.isZero();
    this.metrics.reconciliation(consistent);

    if (!consistent) {
      this.logger.error("wallet balance diverges from ledger", {
        correlationId,
        walletId,
        checkedEntries: snapshot.entries,
      });
    }

    return {
      walletId,
      storedBalance: snapshot.stored.toJSON(),
      calculatedBalance: snapshot.calculated.toJSON(),
      difference: difference.toJSON(),
      consistent,
      checkedEntries: snapshot.entries,
    };
  }
}
