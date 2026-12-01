// canonical 選擇器（規格 §5.3、P1 計畫任務 6）：由環境變數決定唯讀指令讀哪一個 canonical。
// 兩個變數恰好設定一個；P1 的寫入指令只走 PG，不經本選擇器。
import { createDb, createPostgresCanonicalRepository, type CanonicalReader } from "@riftversus/database";

/** SQLite 以唯讀開啟（檔案必須已存在）；呼叫端負責 close()。 */
export async function openCanonicalRepository(env: Record<string, string | undefined>): Promise<CanonicalReader> {
  const sqlitePath = env.CANONICAL_SQLITE_PATH?.trim() ? env.CANONICAL_SQLITE_PATH : undefined;
  const databaseUrl = env.DATABASE_URL?.trim() ? env.DATABASE_URL : undefined;
  if (sqlitePath !== undefined && databaseUrl !== undefined) throw new Error("CANONICAL_SQLITE_PATH and DATABASE_URL are both set; set exactly one.");
  if (databaseUrl !== undefined) return createPostgresCanonicalRepository(createDb({ databaseUrl }));
  if (sqlitePath === undefined) throw new Error("No canonical database is configured; set CANONICAL_SQLITE_PATH or DATABASE_URL.");
  // 只有選到 SQLite 才載入 node:sqlite 的 canonical 模組
  const { createSqliteCanonicalRepository } = await import("@riftversus/database/sqlite");
  return createSqliteCanonicalRepository({ path: sqlitePath, mode: "readonly" });
}
