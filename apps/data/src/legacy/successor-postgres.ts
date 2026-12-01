// successor-check 的 PG 17 讀取端：把 dump 還原到空的 staging DB、migrate 到最新狀態（同 import-postgres）後讀出 21 張表。
import { createDb, createMigrator, migrateToLatest, type Database } from "@riftversus/database";
import { sql, type Kysely } from "kysely";

import { restoreDatabase } from "../postgres-checkpoint.js";
import { parityTables } from "./normalize.js";
import { appliedMigrations, readPostgresCanonical } from "./postgres-rows.js";
import type { LoadedSuccessorDatabase } from "./successor-input.js";

const migrationTables = ["kysely_migration", "kysely_migration_lock"];

/** 任何非系統 schema 中、21 張表與 migration 紀錄以外的資料表（比對範圍看不到它們的內容）。 */
async function unexpectedTables(db: Kysely<Database>): Promise<string[]> {
  const relations = (await sql<{ schema: string; name: string; current: boolean }>`
    select n.nspname as schema, c.relname as name, n.nspname = current_schema() as current
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where c.relkind in ('r', 'p', 'm', 'f') and n.nspname not in ('pg_catalog', 'information_schema') and n.nspname not like 'pg\\_toast%'
    order by 1, 2`.execute(db)).rows;
  const known = new Set<string>([...parityTables, ...migrationTables]);
  return relations.filter((relation) => !relation.current || !known.has(relation.name)).map((relation) => `${relation.schema}.${relation.name}`);
}

export async function loadSuccessorDatabase(databaseUrl: string, packDirectory: string): Promise<LoadedSuccessorDatabase> {
  const db = createDb({ databaseUrl });
  try {
    // restoreDatabase 要求空的 PG 17 DB，不會覆寫既有資料
    await restoreDatabase(databaseUrl, packDirectory);
    const before = await appliedMigrations(db);
    await migrateToLatest(db);
    const pending = (await createMigrator(db).getMigrations()).filter((migration) => migration.executedAt === undefined);
    if (pending.length > 0) throw new Error(`PostgreSQL migrations are still pending: ${pending.map((migration) => migration.name).join(", ")}`);
    const applied = (await appliedMigrations(db)).filter((name) => !before.includes(name));
    const unexpected = await unexpectedTables(db);
    return { rows: (await readPostgresCanonical(db)).rows, unexpectedTables: unexpected, appliedMigrations: applied };
  } finally {
    await db.destroy();
  }
}
