import { sql, type Kysely } from "kysely";
import type { Migration } from "kysely/migration";

import { baselineMigration } from "./migrations/001_baseline.js";
import type { SqliteSchema } from "./types.js";
import { withSchemaTransaction } from "./write-transaction.js";

// 版本記在 PRAGMA user_version（= 已套用的 migration 數），不另建 metadata 表
const migrations: ReadonlyArray<readonly [name: string, migration: Migration]> = [["001_baseline", baselineMigration]];

/**
 * 套用尚未執行的 migration，回傳本次套用的名稱。每個 migration 在 withSchemaTransaction 內執行
 * （交易控制由 wrapper 獨占，writer 的 authorizer 拒絕其他 BEGIN／COMMIT），失敗時整個回滾。
 */
export async function migrateSqliteToLatest(db: Kysely<SqliteSchema>): Promise<string[]> {
  const applied: string[] = [];
  for (const [index, [name, migration]] of migrations.entries()) {
    await withSchemaTransaction(db, async (trx) => {
      const version = (await sql<{ user_version: number }>`pragma user_version`.execute(trx)).rows[0]!.user_version;
      if (version > migrations.length) throw new Error(`SQLite schema version ${version} is newer than this build supports (${migrations.length}).`);
      if (version > index) return;
      if (version === 0) {
        const existing = await sql`select 1 from sqlite_schema limit 1`.execute(trx);
        if (existing.rows.length > 0) throw new Error("Refusing to migrate a non-empty SQLite database without a schema version.");
      }
      await migration.up(trx);
      await sql.raw(`pragma user_version = ${index + 1}`).execute(trx);
      applied.push(name);
    });
  }
  return applied;
}
