// constraint-cases.ts 的 SQLite 執行器：把引擎中立的列轉成儲存形式，在交易內插入後回滾。
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { sql, type Kysely } from "kysely";

import { createSqliteDb } from "../../src/sqlite/db.js";
import { fold } from "../../src/sqlite/fold.js";
import { baselineTables, type BaselineTable } from "../../src/sqlite/migrations/001_baseline.js";
import { migrateSqliteToLatest } from "../../src/sqlite/migrator.js";
import type { SqliteSchema } from "../../src/sqlite/types.js";
import { issueAuthorizationTicket, withHistoricalImport, withWriteTransaction } from "../../src/sqlite/write-transaction.js";
import { constraintParents, sqliteActiveAuthorizationParent, sqliteOnlyParents, type Row } from "./constraint-cases.js";
import type { PgSchemaInventory } from "./pg-schema-inventory.js";

export type SqliteValue = string | number | bigint | null;
export type SqliteOutcome = "ok" | { kind: "check"; constraint: string } | { kind: "unique" | "foreign-key"; columns: string[] };

export const readInventory = (): PgSchemaInventory =>
  JSON.parse(readFileSync(new URL("./pg-schema-inventory.json", import.meta.url), "utf8")) as PgSchemaInventory;

export function toSqliteRow(table: string, row: Row): Record<string, SqliteValue> {
  const definition = (baselineTables as Record<string, BaselineTable>)[table]!;
  const bigintColumns = new Set(definition.columns.filter((column) => column.type === "bigint" && column.name !== "audit_id").map((column) => column.name));
  // PG 的授權列沒有這幾欄；預設為匯入歷史列
  const engineRow: Row = table === "fact_mutation_authorizations"
    ? { id: randomUUID(), state: "historical", legacy_transaction_id: 1, legacy_backend_pid: 1, ...row }
    : row;
  const values = Object.fromEntries(Object.entries(engineRow).map(([name, value]): [string, SqliteValue] => {
    if (typeof value === "boolean") return [name, value ? 1 : 0];
    if (typeof value === "string" && bigintColumns.has(name)) return [name, BigInt(value)];
    return [name, value];
  }));
  const folded = (value: Row[string] | undefined) => (typeof value === "string" ? fold(value) : null);
  if (table === "entities") {
    return { canonical_name_fold: folded(row.canonical_name), slug_fold: folded(row.slug), player_id_fold: folded(row.player_id), ...values };
  }
  if (table === "entity_aliases") return { display_name_fold: folded(row.display_name), ...values };
  return values;
}

export async function insertRow(db: Kysely<SqliteSchema>, table: string, row: Record<string, SqliteValue>): Promise<void> {
  await sql`insert into ${sql.table(table)} (${sql.join(Object.keys(row).map((name) => sql.ref(name)))}) values (${sql.join(Object.values(row))})`.execute(db);
}

const rollbackSignal = Symbol("rollback");

/**
 * 在一定回滾的寫入範圍內執行。交易控制由 wrapper 獨占（authorizer 拒絕其他 BEGIN／ROLLBACK），
 * 因此以拋出訊號讓 wrapper 回滾。預設為 withHistoricalImport；active 授權列需要 withWriteTransaction。
 */
export async function inRollback<T>(db: Kysely<SqliteSchema>, work: (trx: Kysely<SqliteSchema>) => Promise<T>, scope: "historical" | "write" = "historical"): Promise<T> {
  const wrapper = scope === "write" ? withWriteTransaction : withHistoricalImport;
  let result: { value: T } | undefined;
  try {
    await wrapper(db, async (trx) => {
      result = { value: await work(trx) };
      throw rollbackSignal;
    });
  } catch (error) {
    if (error !== rollbackSignal) throw error;
  }
  return result!.value;
}

/** 經與 authorizeFactMutation 相同的 ticket 路徑插入一筆 active 授權列。 */
export async function insertActiveAuthorization(trx: Kysely<SqliteSchema>, row: Record<string, SqliteValue>): Promise<void> {
  issueAuthorizationTicket(trx, {
    id: String(row.id), factTable: String(row.fact_table), factId: String(row.fact_id),
    provenanceKind: String(row.provenance_kind), provenanceId: String(row.provenance_id),
  });
  await insertRow(trx, "fact_mutation_authorizations", row);
}

/**
 * 插入一列並回報拒絕原因。SQLite 的 FK 訊息不含約束與欄位，延後檢查後由 foreign_key_check 定位欄位。
 * CHECK／UNIQUE 以外的錯誤（型別、NOT NULL 等）原樣拋出。
 */
export async function runSqliteCase(db: Kysely<SqliteSchema>, table: string, row: Row): Promise<SqliteOutcome> {
  const sqliteRow = toSqliteRow(table, row);
  // historical 列只能在 withHistoricalImport 內插入；active 列經 ticket 路徑，前面先插入交易內的 active 父列
  const active = table === "fact_mutation_authorizations" && sqliteRow.state === "active";
  return inRollback(db, async (connection): Promise<SqliteOutcome> => {
    await sql`pragma defer_foreign_keys = on`.execute(connection);
    if (active) await insertActiveAuthorization(connection, toSqliteRow(table, sqliteActiveAuthorizationParent));
    try {
      await (active ? insertActiveAuthorization(connection, sqliteRow) : insertRow(connection, table, sqliteRow));
    } catch (error) {
      const { errcode, message } = error as Error & { errcode?: number };
      if (errcode === 275) return { kind: "check", constraint: message.replace("CHECK constraint failed: ", "") };
      // SQLITE_CONSTRAINT_PRIMARYKEY、SQLITE_CONSTRAINT_UNIQUE
      if (errcode === 1555 || errcode === 2067) {
        return { kind: "unique", columns: message.replace("UNIQUE constraint failed: ", "").split(", ").map((name) => name.replace(`${table}.`, "")) };
      }
      throw error;
    }
    const violations = (await sql<{ table: string; fkid: number }>`pragma foreign_key_check`.execute(connection)).rows;
    if (violations.length === 0) return "ok";
    if (violations.length > 1 || violations[0]!.table !== table) throw new Error(`Unexpected foreign key violations: ${JSON.stringify(violations)}`);
    const columns = await sql<{ from: string }>`select "from" from pragma_foreign_key_list(${table}) where id = ${violations[0]!.fkid} order by seq`.execute(connection);
    return { kind: "foreign-key", columns: columns.rows.map((column) => column.from) };
  }, active ? "write" : "historical");
}

export interface TemporarySqlite {
  db: Kysely<SqliteSchema>;
  directory: string;
  path: string;
  destroy(): Promise<void>;
}

/** 每次建立獨立的暫存 DB 檔並套用 baseline。 */
export async function createTemporarySqlite({ parents = false } = {}): Promise<TemporarySqlite> {
  const directory = mkdtempSync(join(tmpdir(), "riftversus-sqlite-"));
  const path = join(directory, "canonical.sqlite");
  const db = createSqliteDb({ path, mode: "writer" });
  const destroy = async () => {
    await db.destroy();
    rmSync(directory, { recursive: true, force: true });
  };
  await migrateSqliteToLatest(db);
  if (parents) {
    // 父列含 historical 授權列，只能在 withHistoricalImport 內插入
    await withHistoricalImport(db, async (trx) => {
      for (const { table, row } of [...constraintParents, ...sqliteOnlyParents]) await insertRow(trx, table, toSqliteRow(table, row));
    });
  }
  return { db, directory, path, destroy };
}
