// R-DATA-42 逐表比對的正規化（P1 計畫任務 9 步驟 4 第 2 項）。純函式，不連任何資料庫；
// PG 端與 SQLite 端都經同一組函式，雜湊相等才代表內容相等。
// - JSON：穩定鍵序重新序列化（鍵序同 encodeJson：整數索引鍵在前，其餘依字典序）；數字不經 Number，以十進位無損正規化。
// - 時間：UTC、6 位小數的文字逐字比對，不轉成毫秒；格式不符直接列為差異。
// - 整數（含 BigInt）一律十進位字串；boolean 一律 1/0。
import { createHash } from "node:crypto";

import type { BaselineColumnType, LegacyTable } from "@riftversus/database/sqlite";

export type ColumnTypes = Readonly<Record<string, BaselineColumnType>>;
export type NormalizedValue = string | null;

/** canonical 的 21 張表（與 legacyTables 同序，由測試核對）。 */
export const parityTables = [
  "entities", "entity_aliases", "team_eras", "entity_public_ids", "team_era_public_ids", "media_objects", "media_assets",
  "tournaments", "sync_runs", "source_objects", "override_applications", "series_facts", "game_facts", "game_players",
  "team_region_history", "source_cursors", "dataset_versions", "coverage_status", "override_application_runs",
  "fact_mutation_authorizations", "fact_mutation_audits",
] as const satisfies readonly LegacyTable[];

/** PG 原有主鍵（複合鍵依欄位順序）；讀 PG 時以 catalog 核對，不符就失敗。 */
export const primaryKeys: Readonly<Record<LegacyTable, readonly string[]>> = {
  entities: ["id"],
  entity_aliases: ["id"],
  team_eras: ["id"],
  entity_public_ids: ["kind", "public_id"],
  team_era_public_ids: ["entity_id", "public_id"],
  media_objects: ["object_key"],
  media_assets: ["id"],
  tournaments: ["id"],
  sync_runs: ["id"],
  source_objects: ["id"],
  override_applications: ["id"],
  series_facts: ["id"],
  game_facts: ["id"],
  game_players: ["game_id", "player_entity_id"],
  team_region_history: ["provider", "source_key"],
  source_cursors: ["provider", "cursor_key"],
  dataset_versions: ["id"],
  coverage_status: ["id"],
  override_application_runs: ["override_application_id", "sync_run_id"],
  fact_mutation_authorizations: ["transaction_id", "backend_pid", "fact_table", "fact_id", "provenance_kind", "provenance_id"],
  fact_mutation_audits: ["audit_id"],
};

/** SQLite 專用欄位（R-DATA-42 欄位映射表）：不納入雜湊，由第 3 項另外檢查。 */
export const sqliteOnlyColumns: Readonly<Partial<Record<LegacyTable, readonly string[]>>> = {
  entities: ["canonical_name_fold", "slug_fold", "player_id_fold"],
  entity_aliases: ["display_name_fold"],
  fact_mutation_authorizations: ["id", "state", "legacy_transaction_id", "legacy_backend_pid"],
};

/** `*_fold` 欄位與其來源欄位。 */
export const foldColumns: ReadonlyArray<{ table: LegacyTable; column: string; source: string }> = [
  { table: "entities", column: "canonical_name_fold", source: "canonical_name" },
  { table: "entities", column: "slug_fold", source: "slug" },
  { table: "entities", column: "player_id_fold", source: "player_id" },
  { table: "entity_aliases", column: "display_name_fold", source: "display_name" },
];

export class NormalizationError extends Error {
  override name = "NormalizationError";
}

const timestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/u;
const datePattern = /^\d{4}-\d{2}-\d{2}$/u;
const integerPattern = /^-?\d+$/u;
const numberPattern = /(-?)(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?/uy;
const arrayIndex = /^(?:0|[1-9]\d*)$/u;

/** JS 物件列舉順序：陣列索引鍵依數值遞增，其餘依插入順序（此處為字典序）。與 encodeJson 一致。 */
function jsKeyOrder(keys: readonly string[]): string[] {
  const isIndex = (key: string) => arrayIndex.test(key) && Number(key) < 2 ** 32 - 1;
  const indexes = keys.filter(isIndex).sort((left, right) => Number(left) - Number(right));
  const names = keys.filter((key) => !isIndex(key)).sort();
  return [...indexes, ...names];
}

/**
 * 帶小數點或指數的數字字面值的無損正規形，只由數值決定（1.50、1.5、15e-1 相同）。整數值寫成完整位數
 * （與整數字面值相同）；非整數的寫法與 JSON.stringify 一致，但保留全部有效位數。呼叫端已確認數值落在
 * double 的有限範圍內，因此整數值的展開長度有上限。
 */
function canonicalDecimal(sign: string, integer: string, fraction: string, exponent: string): string {
  const digits = integer + fraction;
  let start = 0;
  while (digits[start] === "0") start += 1;
  let end = digits.length;
  while (end > start && digits[end - 1] === "0") end -= 1;
  if (start === end) return "0";
  const significant = digits.slice(start, end);
  // 數值 = 0.<significant> × 10^point
  const point = BigInt(exponent) + BigInt(integer.length - start);
  if (point >= BigInt(significant.length)) return `${sign}${significant}${"0".repeat(Number(point) - significant.length)}`;
  if (point > 0n) return `${sign}${significant.slice(0, Number(point))}.${significant.slice(Number(point))}`;
  if (point > -6n) return `${sign}0.${"0".repeat(Number(-point))}${significant}`;
  const rest = significant.length > 1 ? `.${significant.slice(1)}` : "";
  return `${sign}${significant[0]!}${rest}e${(point - 1n).toString()}`;
}

/** JSON 文字的穩定序列化；數字保留原值（十進位正規形）。安全整數與 double 可精確表示的非整數，結果同 encodeJson(JSON.parse(x))。 */
export function canonicalJson(text: string): string {
  let index = 0;
  const fail = (message: string): never => { throw new NormalizationError(`Invalid JSON at offset ${index}: ${message}`); };
  const whitespace = () => { while (index < text.length && " \t\n\r".includes(text[index]!)) index += 1; };
  const expect = (character: string) => { if (text[index] !== character) fail(`expected ${character}`); index += 1; };
  const string = (): string => {
    const start = index;
    expect("\"");
    while (index < text.length && text[index] !== "\"") index += text[index] === "\\" ? 2 : 1;
    expect("\"");
    try {
      return JSON.parse(text.slice(start, index)) as string;
    } catch {
      return fail("invalid string");
    }
  };
  const value = (): string => {
    whitespace();
    const character = text[index];
    if (character === "{") {
      index += 1;
      const entries = new Map<string, string>();
      whitespace();
      if (text[index] === "}") { index += 1; return "{}"; }
      for (;;) {
        whitespace();
        const key = string();
        if (entries.has(key)) fail(`duplicate key ${key}`);
        whitespace();
        expect(":");
        entries.set(key, value());
        whitespace();
        if (text[index] === ",") { index += 1; continue; }
        expect("}");
        break;
      }
      return `{${jsKeyOrder([...entries.keys()]).map((key) => `${JSON.stringify(key)}:${entries.get(key)!}`).join(",")}}`;
    }
    if (character === "[") {
      index += 1;
      const items: string[] = [];
      whitespace();
      if (text[index] === "]") { index += 1; return "[]"; }
      for (;;) {
        items.push(value());
        whitespace();
        if (text[index] === ",") { index += 1; continue; }
        expect("]");
        break;
      }
      return `[${items.join(",")}]`;
    }
    if (character === "\"") return JSON.stringify(string());
    for (const literal of ["true", "false", "null"]) {
      if (text.startsWith(literal, index)) { index += literal.length; return literal; }
    }
    numberPattern.lastIndex = index;
    const match = numberPattern.exec(text);
    if (match === null) return fail("unexpected token");
    index += match[0].length;
    if (integerPattern.test(match[0])) return BigInt(match[0]).toString();
    // Number 只用來維持原有的範圍限制，不參與比較
    if (!Number.isFinite(Number(match[0]))) fail("number out of range");
    const [, sign = "", integer = "", fraction = "", exponent = "0"] = match;
    return canonicalDecimal(sign, integer, fraction, exponent);
  };
  const result = value();
  whitespace();
  if (index !== text.length) fail("trailing characters");
  return result;
}

function integerText(value: unknown, label: string): string {
  if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "string" && integerPattern.test(value)) return BigInt(value).toString();
  throw new NormalizationError(`${label} is not an integer: ${String(value)}`);
}

/** 單一欄位值的正規形；null 保留為 null。 */
export function normalizeValue(type: BaselineColumnType, value: unknown, label: string): NormalizedValue {
  if (value === null) return null;
  switch (type) {
    case "text":
    case "uuid":
      if (typeof value !== "string") throw new NormalizationError(`${label} is not text.`);
      return value;
    case "date":
      if (typeof value !== "string" || !datePattern.test(value)) throw new NormalizationError(`${label} is not a YYYY-MM-DD date: ${String(value)}`);
      return value;
    case "timestamp":
      if (typeof value !== "string" || !timestampPattern.test(value)) {
        throw new NormalizationError(`${label} is not a UTC timestamp with 6 fractional digits: ${String(value)}`);
      }
      return value;
    case "json":
      if (typeof value !== "string") throw new NormalizationError(`${label} is not JSON text.`);
      return canonicalJson(value);
    case "boolean":
      if (value === true || value === 1) return "1";
      if (value === false || value === 0) return "0";
      throw new NormalizationError(`${label} is not a boolean: ${String(value)}`);
    case "smallint":
    case "integer":
    case "bigint":
      return integerText(value, label);
  }
}

export interface NormalizedRow {
  /** 主鍵值的 JSON（差異定位用） */
  key: string;
  values: readonly NormalizedValue[];
}

export interface NormalizedTable {
  table: LegacyTable;
  columns: readonly string[];
  rows: readonly NormalizedRow[];
  count: number;
  sha256: string;
  /** 無法正規化的值（例如毫秒精度時間）；非空即視為不相等 */
  errors: readonly string[];
}

function compareKey(types: readonly BaselineColumnType[], left: readonly NormalizedValue[], right: readonly NormalizedValue[]): number {
  for (const [position, type] of types.entries()) {
    const a = left[position] ?? null;
    const b = right[position] ?? null;
    if (a === b) continue;
    if (a === null) return -1;
    if (b === null) return 1;
    if (type === "smallint" || type === "integer" || type === "bigint") {
      const difference = BigInt(a) - BigInt(b);
      if (difference !== 0n) return difference < 0n ? -1 : 1;
      continue;
    }
    return a < b ? -1 : 1;
  }
  return 0;
}

/** 依 PG 主鍵排序後計算 sha256；輸入列的順序不影響結果。 */
export function normalizeTable(table: LegacyTable, types: ColumnTypes, rows: ReadonlyArray<Readonly<Record<string, unknown>>>): NormalizedTable {
  const columns = Object.keys(types).sort();
  const keyColumns = primaryKeys[table];
  const keyTypes = keyColumns.map((column) => {
    const type = types[column];
    if (type === undefined) throw new NormalizationError(`${table} primary key column ${column} has no type.`);
    return type;
  });
  const errors: string[] = [];
  const normalized = rows.map((row) => {
    const extra = Object.keys(row).filter((column) => !(column in types));
    if (extra.length > 0) throw new NormalizationError(`${table} row has unexpected columns: ${extra.join(", ")}`);
    const keyValues = keyColumns.map((column, position) => normalizeValue(keyTypes[position]!, row[column], `${table}.${column}`));
    const key = JSON.stringify(Object.fromEntries(keyColumns.map((column, position) => [column, keyValues[position]])));
    const values = columns.map((column) => {
      if (!(column in row)) throw new NormalizationError(`${table} row ${key} is missing column ${column}.`);
      try {
        return normalizeValue(types[column]!, row[column], `${table}.${column}`);
      } catch (error) {
        if (!(error instanceof NormalizationError)) throw error;
        errors.push(`${table} ${key}: ${error.message}`);
        return `<invalid:${String(row[column])}>`;
      }
    });
    return { key, keyValues, values };
  });
  normalized.sort((left, right) => compareKey(keyTypes, left.keyValues, right.keyValues));
  for (const [index, row] of normalized.entries()) {
    if (index > 0 && row.key === normalized[index - 1]!.key) errors.push(`${table} has a duplicate primary key ${row.key}`);
  }
  const hash = createHash("sha256").update(`${JSON.stringify(columns)}\n`);
  for (const row of normalized) hash.update(`${JSON.stringify(row.values)}\n`);
  return {
    table, columns, count: normalized.length, sha256: hash.digest("hex"), errors,
    rows: normalized.map(({ key, values }) => ({ key, values })),
  };
}

/** SQLite 列轉回 PG 欄位形狀：去掉 SQLite 專用欄位，legacy_* 還原為 PG 的 transaction_id／backend_pid。 */
export function sqliteRowToSource(table: LegacyTable, row: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const dropped = new Set(sqliteOnlyColumns[table] ?? []);
  const output = Object.fromEntries(Object.entries(row).filter(([column]) => !dropped.has(column)));
  if (table === "fact_mutation_authorizations") {
    output.transaction_id = row.legacy_transaction_id ?? null;
    output.backend_pid = row.legacy_backend_pid ?? null;
  }
  return output;
}

/** 兩邊同一張表的差異（最多 limit 筆）；空陣列代表相等。 */
export function diffTables(expected: NormalizedTable, actual: NormalizedTable, limit = 20): string[] {
  const differences: string[] = [...expected.errors.map((error) => `PostgreSQL ${error}`), ...actual.errors.map((error) => `SQLite ${error}`)];
  if (expected.count !== actual.count) differences.push(`${expected.table}: row count ${expected.count} (PostgreSQL) != ${actual.count} (SQLite)`);
  if (expected.sha256 === actual.sha256 && differences.length === 0) return [];
  const left = new Map(expected.rows.map((row) => [row.key, row.values]));
  const right = new Map(actual.rows.map((row) => [row.key, row.values]));
  for (const [key, values] of left) {
    const other = right.get(key);
    if (other === undefined) { differences.push(`${expected.table} ${key}: missing in SQLite`); continue; }
    const columns = expected.columns.filter((_column, index) => values[index] !== other[index]);
    if (columns.length > 0) differences.push(`${expected.table} ${key}: ${columns.join(", ")} differ`);
  }
  for (const key of right.keys()) if (!left.has(key)) differences.push(`${expected.table} ${key}: not in PostgreSQL`);
  if (differences.length === 0) differences.push(`${expected.table}: sha256 ${expected.sha256} (PostgreSQL) != ${actual.sha256} (SQLite)`);
  return differences.length > limit ? [...differences.slice(0, limit), `${expected.table}: ${differences.length - limit} more differences`] : differences;
}

export interface TableDigest { rows: number; sha256: string }

export function tableDigests(tables: readonly NormalizedTable[]): Record<string, TableDigest> {
  return Object.fromEntries(tables.map((table) => [table.table, { rows: table.count, sha256: table.sha256 }]));
}
