// 把 PG 欄位形狀的列寫成單一 SQLite canonical 檔，供 acceptance 測試使用。
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { createSqliteDb, ensurePublicIds, finalizeSingleFile, loadLegacyRows, migrateSqliteToLatest, withWriteTransaction, type LegacyRows } from "@riftversus/database/sqlite";

export const fileSha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

export async function writeSqliteCanonical(path: string, rows: LegacyRows, options: { allocatePublicIds: boolean }): Promise<string> {
  const writer = createSqliteDb({ path, mode: "writer" });
  try {
    await migrateSqliteToLatest(writer);
    await loadLegacyRows(writer, rows);
    if (options.allocatePublicIds) await withWriteTransaction(writer, (trx) => ensurePublicIds(trx));
  } catch (error) {
    await writer.destroy();
    throw error;
  }
  await finalizeSingleFile(writer);
  return path;
}
