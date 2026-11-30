/**
 * Migration CLI.
 *   bun run db:migrate            apply all pending migrations
 *   bun run db:rollback           revert the last migration
 *   bun run db:rollback -- --all  revert every migration
 *   bun run db:status             list executed and pending migrations
 */
import { MikroORM } from "@mikro-orm/postgresql";
import { createOrmConfig } from "./mikro-orm.config";

const command = process.argv[2] ?? "up";
const all = process.argv.includes("--all");

const orm = await MikroORM.init(createOrmConfig());
const migrator = orm.migrator;

try {
  switch (command) {
    case "up": {
      const applied = await migrator.up();
      console.log(applied.length ? `Applied: ${applied.map((m) => m.name).join(", ")}` : "Nothing to apply");
      break;
    }
    case "down": {
      const reverted = all ? await migrator.down({ to: 0 }) : await migrator.down();
      console.log(reverted.length ? `Reverted: ${reverted.map((m) => m.name).join(", ")}` : "Nothing to revert");
      break;
    }
    case "status": {
      const executed = await migrator.getExecuted();
      const pending = await migrator.getPending();
      console.log("Executed:", executed.map((m) => m.name));
      console.log("Pending: ", pending.map((m) => m.name));
      break;
    }
    default:
      throw new Error(`Unknown command "${command}" (use up | down | status)`);
  }
} finally {
  await orm.close(true);
}
