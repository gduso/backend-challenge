import { SQL } from "bun";
import { MikroORM } from "@mikro-orm/postgresql";
import { createOrmConfig, type OrmConfigOverrides } from "@/infrastructure/persistence/mikro-orm.config";

const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL ?? "postgres://wagering:wagering@localhost:5432/postgres";
export const TEST_DATABASE_NAME = process.env.TEST_DATABASE_NAME ?? "wagering_test";
export const TEST_DATABASE_URL = `postgres://wagering:wagering@localhost:5432/${TEST_DATABASE_NAME}`;

/** Drops and recreates the test database, then applies every migration. */
export async function resetTestDatabase(): Promise<void> {
  const admin = new SQL(ADMIN_URL);
  try {
    await admin.unsafe(`drop database if exists ${TEST_DATABASE_NAME} with (force)`);
    await admin.unsafe(`create database ${TEST_DATABASE_NAME}`);
  } finally {
    await admin.close();
  }

  const orm = await MikroORM.init(createOrmConfig({ clientUrl: TEST_DATABASE_URL }));
  try {
    await orm.migrator.up();
  } finally {
    await orm.close(true);
  }
}

export async function initTestOrm(overrides: OrmConfigOverrides = {}): Promise<MikroORM> {
  return MikroORM.init(createOrmConfig({ clientUrl: TEST_DATABASE_URL, ...overrides }));
}

export function testSql(): SQL {
  return new SQL(TEST_DATABASE_URL);
}
