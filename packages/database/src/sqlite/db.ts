import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";

import { Kysely, SqliteDialect, sql, type SqliteDatabase, type SqliteStatement } from "kysely";

import type { SqliteSchema } from "./types.js";

export type SqliteMode = "writer" | "readonly";

export interface CreateSqliteDbOptions {
  path: string;
  mode: SqliteMode;
}

// R-DEP-24：不依賴驅動預設值，每一項都明確設定並回讀。busy_timeout 放最前面，之後的 PRAGMA 才會等鎖
const connectionPragmas = [["busy_timeout", "5000", 5000], ["foreign_keys", "ON", 1]] as const;
// recursive_triggers 讓 REPLACE 造成的刪除也觸發 DELETE trigger
const writerPragmas = [["journal_mode", "WAL", "wal"], ["synchronous", "NORMAL", 1], ["recursive_triggers", "ON", 1]] as const;

/** 開檔並在任何交易之外設定連線 PRAGMA（foreign_keys 在交易內設定無效）。 */
function openConnection({ path, mode }: CreateSqliteDbOptions): DatabaseSync {
  const handle = new DatabaseSync(path, { readOnly: mode === "readonly" });
  try {
    for (const [name, value, expected] of [...connectionPragmas, ...(mode === "writer" ? writerPragmas : [])]) {
      handle.exec(`pragma ${name} = ${value}`);
      const actual = Object.values(handle.prepare(`pragma ${name}`).get() ?? {})[0];
      if (actual !== expected) throw new Error(`SQLite pragma ${name} is ${String(actual)}, expected ${expected}.`);
    }
  } catch (error) {
    handle.close();
    throw error;
  }
  return handle;
}

// 以 64-bit 讀回的 generation 類欄位；其他整數超出 safe range 就 fail closed（§7.2 bigint）
const generationColumns = new Set([
  "dataset_versions.generation",
  "series_facts.publication_generation", "series_facts.retired_generation",
  "game_facts.publication_generation", "game_facts.retired_generation",
]);

function rowDecoder(statement: StatementSync): (row: Record<string, unknown>) => Record<string, unknown> {
  // 有來源欄位時依來源判定（別名、子查詢不影響）；運算式沒有來源，依結果名稱是否以 generation 結尾
  const generations = new Set(statement.columns()
    .filter(({ table, column, name }) => column === null ? /generation$/iu.test(name) : generationColumns.has(`${table}.${column}`))
    .map(({ name }) => name));
  return (row) => Object.fromEntries(Object.entries(row).map(([name, value]) => {
    if (typeof value !== "bigint" || generations.has(name)) return [name, value];
    if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) {
      throw new RangeError(`SQLite integer in column ${name} exceeds the safe integer range.`);
    }
    return [name, Number(value)];
  }));
}

// node:sqlite 把純物件當成具名參數，其後的位置參數會錯位而不報錯
function bindings(parameters: ReadonlyArray<unknown>): SQLInputValue[] {
  if (parameters.some((value) => typeof value === "object" && value !== null && !ArrayBuffer.isView(value))) {
    throw new TypeError("SQLite parameters must be scalar values; encode them with the sqlite codec.");
  }
  return parameters as SQLInputValue[];
}

// 每個分支的結尾都唯一，避免回溯爆炸
const onlyTrivia = /^(?:\s|;|--[^\n]*(?:\n|$)|\/\*(?:[^*]|\*(?!\/))*\*\/)*$/u;

/** 驅動只編譯第一個 statement，其餘靜默忽略；多段 SQL 一律拒絕。 */
function assertSingleStatement(text: string, compiled: string): void {
  if (!onlyTrivia.test(text.slice(text.indexOf(compiled) + compiled.length))) {
    throw new Error("SQLite queries must contain exactly one statement.");
  }
}

/** Kysely 使用的連線 adapter。原始的 DatabaseSync 不外露，所有 statement 都經 #execute。 */
class SqliteConnectionAdapter implements SqliteDatabase {
  readonly #handle: DatabaseSync;

  constructor(handle: DatabaseSync) {
    this.#handle = handle;
  }

  prepare(text: string): SqliteStatement {
    const statement = this.#execute(() => this.#handle.prepare(text));
    assertSingleStatement(text, statement.sourceSQL);
    statement.setReadBigInts(true);
    return {
      reader: statement.columns().length > 0,
      all: (parameters) => this.#execute(() => statement.all(...bindings(parameters)).map(rowDecoder(statement))),
      run: (parameters) => this.#execute(() => statement.run(...bindings(parameters))),
      // iterate() 到 next() 才執行，會逸出呼叫端的交易範圍
      iterate: () => { throw new Error("Streaming SQLite queries is not supported."); },
    };
  }

  close(): void {
    if (this.#handle.isOpen) this.#handle.close();
  }

  /** statement 的單一執行入口；交易範圍檢查加在這裡。 */
  #execute<T>(operation: () => T): T {
    return operation();
  }
}

/** SQLite canonical DB 唯一的開檔入口。連線在第一次查詢時建立。 */
export function createSqliteDb(options: CreateSqliteDbOptions): Kysely<SqliteSchema> {
  const { path, mode } = options;
  return new Kysely<SqliteSchema>({
    dialect: new SqliteDialect({ database: async () => new SqliteConnectionAdapter(openConnection({ path, mode })) }),
  });
}

/**
 * 提交前把 writer 的 DB 切回單一檔案並驗證完整性（R-DEP-24），最後關閉連線；失敗時同樣關閉並拋錯。
 * 呼叫時不可有其他連線開著同一個檔案。
 */
export async function finalizeSingleFile(db: Kysely<SqliteSchema>): Promise<void> {
  try {
    await db.connection().execute(async (connection) => {
      const checkpoint = await sql<{ busy: number }>`pragma wal_checkpoint(truncate)`.execute(connection);
      if (checkpoint.rows[0]?.busy !== 0) throw new Error("SQLite WAL checkpoint could not complete.");
      const journal = await sql<{ journal_mode: string }>`pragma journal_mode = delete`.execute(connection);
      if (journal.rows[0]?.journal_mode !== "delete") throw new Error("SQLite journal mode could not be switched to delete.");
      const integrity = await sql<{ integrity_check: string }>`pragma integrity_check`.execute(connection);
      if (integrity.rows.length !== 1 || integrity.rows[0]?.integrity_check !== "ok") {
        throw new Error(`SQLite integrity_check failed: ${integrity.rows.map((row) => row.integrity_check).join("; ")}`);
      }
      const violations = await sql<{ table: string }>`pragma foreign_key_check`.execute(connection);
      if (violations.rows.length > 0) {
        throw new Error(`SQLite foreign_key_check failed in: ${[...new Set(violations.rows.map((row) => row.table))].join(", ")}`);
      }
    });
  } finally {
    await db.destroy();
  }
}
