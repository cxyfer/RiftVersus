// R-DATA-42 欄位映射表的實作：把 PG 欄位形狀的列轉成 SQLite 列，並在 withHistoricalImport 內依序載入。
// 使用者：任務 6 的 golden fixture、任務 8a 的 synthetic fixture、任務 9 的 import-postgres。
//
// 來源列的表示法（R-DATA-42 的正規化）：timestamptz 為 UTC、6 位小數的文字；date 為 YYYY-MM-DD；
// boolean 為 true/false 或 1/0；bigint 為十進位字串（也接受 bigint 與安全範圍內的 number）；jsonb 為 JSON 文字。
// jsonb 一律原樣保存、不重新序列化：PG 歷史稽核的 payload 可能含超出 double 精度的整數（generation sentinel），
// 經 JSON.parse 往返會失真。鍵序的正規化屬於 parity 的比較端（任務 9）。
//
// 遷移與匯入路徑不配置 public ID：*_public_ids 原樣複製，缺漏由呼叫端處理（任務 6「public ID 的配置入口」）。
import { createHash } from "node:crypto";

import { sql, type Kysely } from "kysely";

import { encodeDate, encodeGeneration, encodeInteger, encodeTimestamp, encodeUuid } from "./codec.js";
import { fold } from "./fold.js";
import { baselineTables, type BaselineColumn, type BaselineColumnType } from "./migrations/001_baseline.js";
import { chunks } from "./repositories/shared.js";
import type { SqliteSchema } from "./types.js";
import { requireHistoricalImportScope, withHistoricalImport } from "./write-transaction.js";

/**
 * canonical 的 21 張表與載入順序。entities 必須最先：實體類型 trigger 在 INSERT 時查 entities.kind，
 * 不受 defer_foreign_keys 影響。dataset_versions 與 sync_runs 的互相引用由 defer_foreign_keys 處理。
 */
export const legacyTables = [
  "entities", "entity_aliases", "team_eras", "entity_public_ids", "team_era_public_ids", "media_objects", "media_assets",
  "tournaments", "sync_runs", "source_objects", "override_applications", "series_facts", "game_facts", "game_players",
  "team_region_history", "source_cursors", "dataset_versions", "coverage_status", "override_application_runs",
  "fact_mutation_authorizations", "fact_mutation_audits",
] as const satisfies ReadonlyArray<keyof SqliteSchema>;

export type LegacyTable = (typeof legacyTables)[number];
export type LegacyRow = Readonly<Record<string, unknown>>;
export type LegacyRows = { readonly [T in LegacyTable]: readonly LegacyRow[] };

/** 只在 SQLite 存在、不參與 PG parity 的兩張表（R-DATA-16）；匯入不寫入，cutover 時必須為空。 */
export const sqliteOnlyTables = ["entity_public_id_reservations", "team_era_public_id_reservations"] as const;

const generationColumns = new Set([
  "dataset_versions.generation",
  "series_facts.publication_generation", "series_facts.retired_generation",
  "game_facts.publication_generation", "game_facts.retired_generation",
]);

type Derived = (row: LegacyRow) => unknown;

const foldOf = (column: string, nullable = false): Derived => (row) => {
  const value = row[column];
  if (nullable && value === null) return null;
  if (typeof value !== "string") throw new TypeError(`Cannot fold non-text column ${column}.`);
  return fold(value);
};

/** PG 授權列的複合主鍵；SQLite 的授權 id 由它決定性產生，同一份輸入每次匯入得到同一個檔案內容。 */
const authorizationKey = ["transaction_id", "backend_pid", "fact_table", "fact_id", "provenance_kind", "provenance_id"] as const;

function historicalAuthorizationId(row: LegacyRow): string {
  const hex = createHash("sha256").update(JSON.stringify(authorizationKey.map((column) => String(row[column])))).digest("hex");
  // UUID 版本 8（自訂）、RFC 4122 variant
  const variant = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * R-DATA-42 欄位映射表中「SQLite 專用」的欄位：不從來源複製，由此計算。
 * - `*_fold`：fold(來源欄位)；
 * - 授權列的 `id`（決定性）、`state`（一律 historical）、`legacy_*`（PG 的 transaction_id／backend_pid）。
 */
export const derivedColumns: Readonly<Partial<Record<LegacyTable, Readonly<Record<string, Derived>>>>> = {
  entities: {
    canonical_name_fold: foldOf("canonical_name"),
    slug_fold: foldOf("slug"),
    player_id_fold: foldOf("player_id", true),
  },
  entity_aliases: { display_name_fold: foldOf("display_name") },
  fact_mutation_authorizations: {
    id: historicalAuthorizationId,
    state: () => "historical",
    legacy_transaction_id: (row) => integer(row.transaction_id, "fact_mutation_authorizations.transaction_id"),
    legacy_backend_pid: (row) => integer(row.backend_pid, "fact_mutation_authorizations.backend_pid"),
  },
};

/** 只在 PG 存在的欄位（由 derivedColumns 改寫到 legacy_*）。 */
export const sourceOnlyColumns: Readonly<Partial<Record<LegacyTable, readonly string[]>>> = {
  fact_mutation_authorizations: ["transaction_id", "backend_pid"],
};

/** 來源列必須恰好有這些欄位（多或少都拒絕，避免 schema 漂移時靜默遺漏）。 */
export function legacySourceColumns(table: LegacyTable): string[] {
  const derived = derivedColumns[table] ?? {};
  return [
    ...baselineTables[table].columns.map((column) => column.name).filter((name) => !(name in derived)),
    ...(sourceOnlyColumns[table] ?? []),
  ].sort();
}

/** R-DATA-42 正規化所需的來源欄位型別（PG 欄位名稱；transaction_id／backend_pid 取對應 legacy_* 的型別）。 */
export function legacySourceColumnTypes(table: LegacyTable): Readonly<Record<string, BaselineColumnType>> {
  const types = Object.fromEntries(baselineTables[table].columns.map((column) => [column.name, column.type])) as Record<string, BaselineColumnType>;
  const sourceTypes: Record<string, BaselineColumnType> = { ...types, transaction_id: types.legacy_transaction_id!, backend_pid: types.legacy_backend_pid! };
  return Object.fromEntries(legacySourceColumns(table).map((name) => [name, sourceTypes[name]!]));
}

function text(value: unknown, label: string): string {
  if (typeof value !== "string") throw new TypeError(`${label} must be text.`);
  // node:sqlite 讀回時在第一個 NUL 截斷；PG text 本身也拒絕 U+0000（ADR-0002 text-nul）
  if (value.includes("\u0000")) throw new TypeError(`${label} must not contain U+0000.`);
  return value;
}

function integer(value: unknown, label: string): number {
  if (typeof value === "number") return encodeInteger(value);
  if (typeof value === "bigint") return encodeInteger(value);
  if (typeof value === "string" && /^-?\d+$/u.test(value)) return encodeInteger(BigInt(value));
  throw new TypeError(`${label} must be an integer.`);
}

function boolean(value: unknown, label: string): 0 | 1 {
  if (value === true || value === 1) return 1;
  if (value === false || value === 0) return 0;
  throw new TypeError(`${label} must be a boolean (true/false or 1/0).`);
}

function encodeColumn(table: LegacyTable, column: BaselineColumn, value: unknown): unknown {
  const label = `${table}.${column.name}`;
  if (value === null) {
    if (!column.nullable) throw new TypeError(`${label} must not be null.`);
    return null;
  }
  switch (column.type) {
    case "text": return text(value, label);
    case "json": return text(value, label);
    case "uuid": return encodeUuid(text(value, label));
    case "date": return encodeDate(text(value, label));
    // 時間必須是文字：Date 只有毫秒，會靜默丟掉微秒
    case "timestamp": return encodeTimestamp(text(value, label));
    case "boolean": return boolean(value, label);
    case "smallint":
    case "integer": return integer(value, label);
    case "bigint":
      if (!generationColumns.has(label)) return integer(value, label);
      if (typeof value !== "string" && typeof value !== "bigint" && typeof value !== "number") throw new TypeError(`${label} must be a generation.`);
      return encodeGeneration(value);
  }
}

/** 一列 PG 欄位形狀的資料轉成 SQLite 儲存形式（欄位依 baseline 的宣告順序）。 */
export function mapLegacyRow(table: LegacyTable, row: LegacyRow): Record<string, unknown> {
  const expected = legacySourceColumns(table);
  const actual = Object.keys(row).sort();
  if (actual.length !== expected.length || actual.some((name, index) => name !== expected[index])) {
    throw new Error(`Legacy ${table} row columns [${actual.join(", ")}] do not match the expected [${expected.join(", ")}].`);
  }
  const derived = derivedColumns[table] ?? {};
  return Object.fromEntries(baselineTables[table].columns.map((column) => {
    const compute = derived[column.name];
    return [column.name, compute === undefined ? encodeColumn(table, column, row[column.name]) : compute(row)];
  }));
}

/** 在已開啟的 withHistoricalImport 範圍內插入一張表的列。 */
export async function insertLegacyRows(trx: Kysely<SqliteSchema>, table: LegacyTable, rows: readonly LegacyRow[]): Promise<number> {
  requireHistoricalImportScope(trx);
  if (!(legacyTables as readonly string[]).includes(table)) throw new Error(`Not a canonical legacy table: ${String(table)}`);
  const columns = baselineTables[table].columns.map((column) => column.name);
  const mapped = rows.map((row) => mapLegacyRow(table, row));
  // 欄位數最多 19，每批 500 列，綁定變數數低於 SQLite 的 32766 上限
  for (const batch of chunks(mapped, 500)) {
    const values = batch.map((row) => sql`(${sql.join(columns.map((column) => sql`${row[column]}`))})`);
    await sql`insert into ${sql.table(table)} (${sql.join(columns.map((column) => sql.ref(column)))}) values ${sql.join(values)}`.execute(trx);
  }
  return mapped.length;
}

export type LegacyLoadReport = { readonly [T in LegacyTable]: number };

/**
 * R-DATA-41 第 2 步：在單一 withHistoricalImport 交易內設定 defer_foreign_keys、依序載入 21 張表，
 * commit 前執行 foreign_key_check。不配置 public ID、不寫入 reservation 表。
 */
export async function loadLegacyRows(db: Kysely<SqliteSchema>, rows: LegacyRows): Promise<LegacyLoadReport> {
  const unknown = Object.keys(rows).filter((table) => !(legacyTables as readonly string[]).includes(table));
  if (unknown.length > 0) throw new Error(`Unknown legacy tables: ${unknown.join(", ")}`);
  const missing = legacyTables.filter((table) => !Array.isArray(rows[table]));
  if (missing.length > 0) throw new Error(`Legacy rows are missing tables: ${missing.join(", ")}`);
  return withHistoricalImport(db, async (trx) => {
    await sql`pragma defer_foreign_keys = on`.execute(trx);
    const report: Partial<Record<LegacyTable, number>> = {};
    for (const table of legacyTables) report[table] = await insertLegacyRows(trx, table, rows[table]);
    const violations = (await sql<{ table: string; rowid: number | null; parent: string }>`pragma foreign_key_check`.execute(trx)).rows;
    if (violations.length > 0) {
      throw new Error(`Legacy import violates foreign keys: ${violations.slice(0, 20).map((item) => `${item.table}#${String(item.rowid)} -> ${item.parent}`).join(", ")}`);
    }
    return report as LegacyLoadReport;
  });
}
