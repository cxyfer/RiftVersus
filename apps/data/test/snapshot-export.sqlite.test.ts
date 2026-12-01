// 從 CLI 以 SQLite canonical 匯出公開成品（P1 計畫任務 6「唯讀匯出」）：canonical 檔不被改寫。
// env 以參數傳入，不含任何 PostgreSQL 或 Leaguepedia 設定。
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { createSqliteDb, ensurePublicIds, finalizeSingleFile, loadLegacyRows, migrateSqliteToLatest, withWriteTransaction } from "@riftversus/database/sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { syntheticRows } from "../../../packages/database/test/golden/fixture.js";
import { describeSqlite } from "../../../packages/database/test/support/sqlite-suite.js";
import { runDataCli } from "../src/cli.js";
import { verifyPublicSnapshot } from "../src/export-snapshot.js";

const objectsDirectory = fileURLToPath(new URL("../../../packages/database/test/golden/objects", import.meta.url));
const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

describeSqlite("snapshot export from SQLite canonical", () => {
  let directory: string;
  beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "riftversus-snapshot-export-")); });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(directory, { recursive: true, force: true });
  });

  /** 載入任務 2 的 synthetic fixture，收尾成單一檔案。 */
  async function canonicalFile(allocatePublicIds: boolean): Promise<string> {
    const path = join(directory, "canonical.sqlite");
    const writer = createSqliteDb({ path, mode: "writer" });
    await migrateSqliteToLatest(writer);
    await loadLegacyRows(writer, syntheticRows);
    if (allocatePublicIds) await withWriteTransaction(writer, (trx) => ensurePublicIds(trx));
    await finalizeSingleFile(writer);
    return path;
  }

  const exportTo = (canonical: string, output: string) =>
    runDataCli(["snapshot", "export", output], { CANONICAL_SQLITE_PATH: canonical, OBJECT_STORE_DIR: objectsDirectory });

  function expectUntouched(path: string, checksum: string) {
    expect(sha256(path)).toBe(checksum);
    expect(existsSync(`${path}-wal`)).toBe(false);
  }

  it("exports a verifiable artifact without changing the canonical file", async () => {
    const canonical = await canonicalFile(true);
    const checksum = sha256(canonical);
    const output = join(directory, "artifact");
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);

    await exportTo(canonical, output);

    const snapshot = await verifyPublicSnapshot(output);
    expect(snapshot.series.length).toBeGreaterThan(0);
    expect(log).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ status: "exported", snapshotId: snapshot.snapshotId, series: snapshot.series.length }));
    expect(existsSync(join(output, "presentation", "image-credits.html"))).toBe(true);
    expectUntouched(canonical, checksum);
  });

  it("fails closed without any artifact when a public ID is missing", async () => {
    // 不呼叫 ensurePublicIds：fixture 原本就有主體沒有 public ID（public ID 表不可刪除列）
    const canonical = await canonicalFile(false);
    const checksum = sha256(canonical);
    const output = join(directory, "artifact");

    await expect(exportTo(canonical, output)).rejects.toThrow("public ID missing");

    expect(existsSync(join(output, "data"))).toBe(false);
    expect(existsSync(join(output, "presentation"))).toBe(false);
    expectUntouched(canonical, checksum);
  });
});
