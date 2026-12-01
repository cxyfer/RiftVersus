// SQLite repository 測試共用：每個測試使用獨立的暫存 DB 檔（§9.1）。
// 昂貴的 fixture 只建一次樣板（收尾成單一檔案），每個測試複製成自己的檔案。
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Kysely } from "kysely";

import { createSqliteDb, finalizeSingleFile, type SqliteMode } from "../../src/sqlite/db.js";
import { migrateSqliteToLatest } from "../../src/sqlite/migrator.js";
import type { SqliteSchema } from "../../src/sqlite/types.js";

export function createSqliteSandbox(label: string) {
  const directory = mkdtempSync(join(tmpdir(), `riftversus-sqlite-${label}-`));
  const opened: Array<Kysely<SqliteSchema>> = [];
  let sequence = 0;
  const nextPath = () => join(directory, `${(sequence += 1)}.sqlite`);
  const open = (path: string, mode: SqliteMode = "writer") => {
    const db = createSqliteDb({ path, mode });
    opened.push(db);
    return db;
  };
  return {
    directory,
    nextPath,
    open,
    /** 建立新檔、migrate、執行 seed，收尾成沒有 WAL 的單一檔案；回傳路徑。 */
    async build(seed: (db: Kysely<SqliteSchema>) => Promise<void>): Promise<string> {
      const path = nextPath();
      const db = createSqliteDb({ path, mode: "writer" });
      try {
        await migrateSqliteToLatest(db);
        await seed(db);
      } catch (error) {
        await db.destroy();
        throw error;
      }
      await finalizeSingleFile(db);
      return path;
    },
    /** 把樣板複製成新的獨立檔案；回傳路徑。 */
    copy(template: string): string {
      const path = nextPath();
      copyFileSync(template, path);
      return path;
    },
    async dispose(): Promise<void> {
      for (const db of opened.splice(0)) await db.destroy();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

export type SqliteSandbox = ReturnType<typeof createSqliteSandbox>;
