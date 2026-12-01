import { sql, type Kysely } from "kysely";
import type { Migration } from "kysely/migration";

import { baselineMigration } from "./migrations/001_baseline.js";
import type { SqliteSchema } from "./types.js";

// 版本記在 PRAGMA user_version（= 已套用的 migration 數），不另建 metadata 表
const migrations: ReadonlyArray<readonly [name: string, migration: Migration]> = [["001_baseline", baselineMigration]];

/** 以 BEGIN IMMEDIATE 佔住唯一連線執行 work；失敗時整個回滾。 */
async function inImmediateTransaction<T>(db: Kysely<SqliteSchema>, work: (connection: Kysely<SqliteSchema>) => Promise<T>): Promise<T> {
  return db.connection().execute(async (connection) => {
    await sql`begin immediate`.execute(connection);
    try {
      const result = await work(connection);
      await sql`commit`.execute(connection);
      return result;
    } catch (error) {
      // 部分錯誤會讓 SQLite 自行結束交易，此時 rollback 失敗可忽略；回報原始錯誤
      await sql`rollback`.execute(connection).catch(() => undefined);
      throw error;
    }
  });
}

/** 套用尚未執行的 migration，回傳本次套用的名稱。 */
export async function migrateSqliteToLatest(db: Kysely<SqliteSchema>): Promise<string[]> {
  const applied: string[] = [];
  for (const [index, [name, migration]] of migrations.entries()) {
    await inImmediateTransaction(db, async (connection) => {
      const version = (await sql<{ user_version: number }>`pragma user_version`.execute(connection)).rows[0]!.user_version;
      if (version > migrations.length) throw new Error(`SQLite schema version ${version} is newer than this build supports (${migrations.length}).`);
      if (version > index) return;
      if (version === 0) {
        const existing = await sql`select 1 from sqlite_schema limit 1`.execute(connection);
        if (existing.rows.length > 0) throw new Error("Refusing to migrate a non-empty SQLite database without a schema version.");
      }
      await migration.up(connection);
      await sql.raw(`pragma user_version = ${index + 1}`).execute(connection);
      applied.push(name);
    });
  }
  return applied;
}
