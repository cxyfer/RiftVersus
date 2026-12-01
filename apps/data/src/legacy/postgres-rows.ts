// 讀取 PG staging DB 的 21 張表（PG 欄位形狀，R-DATA-42 正規化的文字表示），只讀、單一 repeatable read 交易。
// 欄位集合、型別與主鍵以 catalog 核對；漂移一律失敗，不靜默略過。import-postgres、parity、successor-check 都經由這裡讀取。
import type { Database } from "@riftversus/database";
import { legacySourceColumnTypes, type BaselineColumnType, type LegacyRows, type LegacyTable } from "@riftversus/database/sqlite";
import { sql, type Kysely, type RawBuilder } from "kysely";

import { normalizeTable, parityTables, primaryKeys, type NormalizedTable } from "./normalize.js";

const catalogTypes: Readonly<Record<string, BaselineColumnType>> = {
  "uuid": "uuid",
  "text": "text",
  "timestamp with time zone": "timestamp",
  "date": "date",
  "jsonb": "json",
  "boolean": "boolean",
  "smallint": "smallint",
  "integer": "integer",
  "bigint": "bigint",
};

function selectExpression(column: string, type: BaselineColumnType): RawBuilder<unknown> {
  const ref = sql.ref(column);
  switch (type) {
    // UTC、6 位小數；不經 Date（只有毫秒）
    case "timestamp": return sql`to_char(${ref} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
    case "date": return sql`to_char(${ref}, 'YYYY-MM-DD')`;
    // jsonb 以文字原樣取出，不經 JSON.parse（sentinel 整數會失真）
    case "json":
    case "bigint":
    case "uuid": return sql`${ref}::text`;
    default: return sql`${ref}`;
  }
}

async function assertCatalog(db: Kysely<Database>, table: LegacyTable, types: Readonly<Record<string, BaselineColumnType>>): Promise<void> {
  const columns = (await sql<{ column_name: string; data_type: string }>`
    select column_name, data_type from information_schema.columns
    where table_schema = current_schema() and table_name = ${table}`.execute(db)).rows;
  if (columns.length === 0) throw new Error(`PostgreSQL table ${table} does not exist in the current schema.`);
  const actual = Object.fromEntries(columns.map((column) => [column.column_name, catalogTypes[column.data_type] ?? column.data_type]));
  const expected = Object.keys(types).sort();
  const names = Object.keys(actual).sort();
  if (JSON.stringify(names) !== JSON.stringify(expected)) {
    throw new Error(`PostgreSQL ${table} columns [${names.join(", ")}] do not match the expected [${expected.join(", ")}].`);
  }
  for (const name of expected) {
    if (actual[name] !== types[name]) throw new Error(`PostgreSQL ${table}.${name} has type ${actual[name]}, expected ${types[name]}.`);
  }
  const key = (await sql<{ column_name: string }>`
    select a.attname as column_name
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
    join pg_namespace n on n.oid = t.relnamespace
    cross join lateral unnest(c.conkey) with ordinality as k(attnum, position)
    join pg_attribute a on a.attrelid = t.oid and a.attnum = k.attnum
    where c.contype = 'p' and n.nspname = current_schema() and t.relname = ${table}
    order by k.position`.execute(db)).rows.map((row) => row.column_name);
  if (JSON.stringify(key) !== JSON.stringify(primaryKeys[table])) {
    throw new Error(`PostgreSQL ${table} primary key (${key.join(", ")}) does not match the expected (${primaryKeys[table].join(", ")}).`);
  }
}

/** SQLite canonical 可無損表示的時間範圍：有限值且 UTC 年份 0001–9999（上界不含）。 */
const temporalBounds = {
  date: [sql`date '0001-01-01'`, sql`date '10000-01-01'`],
  timestamp: [sql`timestamptz '0001-01-01 00:00:00+00'`, sql`timestamptz '10000-01-01 00:00:00+00'`],
} as const;

/**
 * 必須在格式化之前檢查原始值：to_char 的 'YYYY' 不含紀元（BC 與 AD 相同），對 infinity／-infinity 回傳 null。
 */
async function assertTemporalRange(db: Kysely<Database>, table: LegacyTable, types: Readonly<Record<string, BaselineColumnType>>): Promise<void> {
  for (const [column, type] of Object.entries(types)) {
    if (type !== "date" && type !== "timestamp") continue;
    const ref = sql.ref(column);
    const [lower, upper] = temporalBounds[type];
    const found = (await sql<{ count: string; sample: string | null }>`
      select count(*)::text as count, min(${ref}::text) as sample from ${sql.table(table)}
      where not (${ref} >= ${lower} and ${ref} < ${upper})`.execute(db)).rows[0]!;
    if (found.count !== "0") {
      throw new Error(`PostgreSQL ${table}.${column} has ${found.count} value(s) outside the range the SQLite canonical can represent without loss (finite, UTC years 0001-9999), for example ${String(found.sample)}.`);
    }
  }
}

export interface PostgresCanonicalState {
  rows: LegacyRows;
  tables: NormalizedTable[];
}

/** 一次 read only、repeatable read 交易內讀出 21 張表與其正規化結果；之後的複製與基準雜湊都來自同一份列。 */
export async function readPostgresCanonical(db: Kysely<Database>): Promise<PostgresCanonicalState> {
  return db.transaction().setIsolationLevel("repeatable read").execute(async (trx) => {
    await sql`set transaction read only`.execute(trx);
    const rows: Partial<Record<LegacyTable, Record<string, unknown>[]>> = {};
    const tables: NormalizedTable[] = [];
    for (const table of parityTables) {
      const types = legacySourceColumnTypes(table);
      await assertCatalog(trx, table, types);
      await assertTemporalRange(trx, table, types);
      const columns = Object.keys(types).sort();
      const selected = (await sql<Record<string, unknown>>`
        select ${sql.join(columns.map((column) => sql`${selectExpression(column, types[column]!)} as ${sql.ref(column)}`))}
        from ${sql.table(table)}
        order by ${sql.join(primaryKeys[table].map((column) => sql.ref(column)))}`.execute(trx)).rows;
      rows[table] = selected;
      tables.push(normalizeTable(table, types, selected));
    }
    return { rows: rows as LegacyRows, tables };
  });
}

/** PG 端只計算正規化結果（parity 匯出前後的基準核對）。 */
export async function postgresTableDigests(db: Kysely<Database>): Promise<NormalizedTable[]> {
  return (await readPostgresCanonical(db)).tables;
}

/** 已套用的 PG migration（kysely_migration）；表不存在時為空陣列。 */
export async function appliedMigrations(db: Kysely<Database>): Promise<string[]> {
  const exists = (await sql<{ name: string | null }>`select to_regclass('kysely_migration')::text as name`.execute(db)).rows[0]?.name;
  if (exists === null || exists === undefined) return [];
  return (await sql<{ name: string }>`select name from kysely_migration order by name`.execute(db)).rows.map((row) => row.name);
}

/** 沒有 public ID 的主體（R-DATA-42：視為輸入差異，不補配）。 */
export function missingPublicIds(rows: LegacyRows): { entities: string[]; teamEras: string[] } {
  const entities = new Set(rows.entity_public_ids.map((row) => String(row.entity_id)));
  const eras = new Set(rows.team_era_public_ids.map((row) => String(row.team_era_id)));
  return {
    entities: rows.entities.map((row) => String(row.id)).filter((id) => !entities.has(id)).sort(),
    teamEras: rows.team_eras.map((row) => String(row.id)).filter((id) => !eras.has(id)).sort(),
  };
}
