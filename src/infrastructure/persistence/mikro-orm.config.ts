import { defineConfig, type Options } from "@mikro-orm/postgresql";
import { Migrator } from "@mikro-orm/migrations";
import { ENTITIES } from "./entities";
import { Migration20261201000100_wallets_and_transactions } from "./migrations/Migration20261201000100_wallets_and_transactions";
import { Migration20261201000200_wallet_ledger } from "./migrations/Migration20261201000200_wallet_ledger";
import { Migration20261201000300_inbox_and_outbox } from "./migrations/Migration20261201000300_inbox_and_outbox";

/** Ordered list of migrations, registered explicitly (no filesystem globbing). */
export const MIGRATIONS = [
  Migration20261201000100_wallets_and_transactions,
  Migration20261201000200_wallet_ledger,
  Migration20261201000300_inbox_and_outbox,
];

export interface OrmConfigOverrides {
  clientUrl?: string;
  entities?: Options["entities"];
  poolMax?: number;
  debug?: boolean;
}

export function createOrmConfig(overrides: OrmConfigOverrides = {}): Options {
  return defineConfig({
    clientUrl:
      overrides.clientUrl ??
      process.env.DATABASE_URL ??
      "postgres://wagering:wagering@localhost:5432/wagering",
    entities: overrides.entities ?? ENTITIES,
    extensions: [Migrator],
    discovery: { warnWhenNoEntities: false },
    forceUtcTimezone: true,
    pool: { min: 0, max: overrides.poolMax ?? 10 },
    debug: overrides.debug ?? false,
    migrations: {
      migrationsList: MIGRATIONS.map((cls) => ({ name: cls.name, class: cls })),
      tableName: "schema_migrations",
      transactional: true,
      allOrNothing: true,
      snapshot: false,
    },
  });
}
