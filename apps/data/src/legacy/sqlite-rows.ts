// 讀取匯入產出的 SQLite canonical（唯讀連線），供 parity 與物件對帳使用。
import { createSqliteDb, legacySourceColumnTypes, sqliteOnlyTables, type LegacyTable } from "@riftversus/database/sqlite";
import { sql } from "kysely";

import { normalizeTable, parityTables, sqliteRowToSource, type NormalizedTable } from "./normalize.js";

export interface SqliteCanonicalState {
  /** SQLite 儲存形式的原始列（含 SQLite 專用欄位） */
  raw: Record<LegacyTable, Record<string, unknown>[]>;
  tables: NormalizedTable[];
  /** SQLite 專用 reservation 表的列數（cutover 時必須為 0） */
  reservations: Record<(typeof sqliteOnlyTables)[number], number>;
}

export async function readSqliteCanonical(path: string): Promise<SqliteCanonicalState> {
  const db = createSqliteDb({ path, mode: "readonly" });
  try {
    const raw: Partial<Record<LegacyTable, Record<string, unknown>[]>> = {};
    const tables: NormalizedTable[] = [];
    for (const table of parityTables) {
      const rows = (await sql<Record<string, unknown>>`select * from ${sql.table(table)}`.execute(db)).rows;
      raw[table] = rows;
      tables.push(normalizeTable(table, legacySourceColumnTypes(table), rows.map((row) => sqliteRowToSource(table, row))));
    }
    const reservations = {} as SqliteCanonicalState["reservations"];
    for (const table of sqliteOnlyTables) {
      reservations[table] = Number((await sql<{ count: number }>`select count(*) as count from ${sql.table(table)}`.execute(db)).rows[0]?.count ?? 0);
    }
    return { raw: raw as SqliteCanonicalState["raw"], tables, reservations };
  } finally {
    await db.destroy();
  }
}
