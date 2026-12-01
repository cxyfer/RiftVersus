// 任務 6：SQLite 版 CanonicalRepository adapter 與行程內 provider 鎖（§5.3、R-DEP-20 的 P1 實作）。
// 不需要 PG；每個測試使用獨立的暫存 DB 檔。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, expect, it } from "vitest";

import { createSqliteCanonicalRepository } from "../src/sqlite/canonical-repository.js";
import { createSqliteDb } from "../src/sqlite/db.js";
import { loadLegacyRows, type LegacyRows } from "../src/sqlite/legacy-row-map.js";
import { migrateSqliteToLatest } from "../src/sqlite/migrator.js";
import { ensurePublicIds } from "../src/sqlite/repositories/public-ids.js";
import { exportSnapshotFacts, PublicIdMissingError } from "../src/sqlite/repositories/snapshot.js";
import { createInProcessLock } from "../src/sqlite/repositories/sync.js";
import { withWriteTransaction } from "../src/sqlite/write-transaction.js";
import { goldenIds, syntheticRows } from "./golden/fixture.js";
import { describeSqlite } from "./support/sqlite-suite.js";

const provider = "leaguepedia";
describeSqlite("sqlite canonical repository adapter", () => {
  let directory: string;
  let path: string;

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), "riftversus-sqlite-adapter-"));
    path = join(directory, "canonical.sqlite");
    const db = createSqliteDb({ path, mode: "writer" });
    await migrateSqliteToLatest(db);
    await loadLegacyRows(db, syntheticRows as unknown as LegacyRows);
    await db.destroy();
  });

  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  it("serializes writer operations and serves the same reads from a readonly adapter", async () => {
    const writer = createSqliteCanonicalRepository({ path, mode: "writer" });
    try {
      expect(writer.engine).toBe("sqlite");
      const run = await writer.beginSyncRun({ provider, mode: "sync", parserVersion: "test" });
      // 同時送出的讀寫由佇列串接，不會撞上開著的寫入範圍
      const [published, statusDuring] = await Promise.all([
        writer.publishDataset({ syncRunId: run.id, version: "adapter-v1", coverage: [] }),
        writer.getDatasetStatus(),
      ]);
      expect(statusDuring?.version).toBe("adapter-v1");
      expect(await writer.findDatasetVersion("adapter-v1")).toEqual(published);
      const reader = createSqliteCanonicalRepository({ path, mode: "readonly" });
      try {
        expect("publishDataset" in reader).toBe(false);
        expect(await reader.getDatasetStatus()).toEqual(await writer.getDatasetStatus());
        expect(await reader.listTeamEras()).toEqual(expect.arrayContaining([expect.objectContaining({ id: goldenIds.t1Era, teamEntityId: goldenIds.t1 })]));
      } finally {
        await reader.close();
      }
    } finally {
      await writer.close();
    }
  });

  it("exports the snapshot read-only and fails closed on a missing public ID", async () => {
    // synthetic rows 只預配一部分 public ID；匯出不得自行配置
    const reader = createSqliteCanonicalRepository({ path, mode: "readonly" });
    const writer = createSqliteCanonicalRepository({ path, mode: "writer" });
    try {
      await expect(reader.exportSnapshotFacts()).rejects.toThrow(PublicIdMissingError);
      await expect(writer.exportSnapshotFacts()).rejects.toThrow(/public ID missing/u);
      const direct = createSqliteDb({ path, mode: "writer" });
      try {
        await expect(exportSnapshotFacts(direct)).rejects.toThrow(/readonly connection/u);
        await withWriteTransaction(direct, (trx) => ensurePublicIds(trx));
      } finally {
        await direct.destroy();
      }
      // writer adapter 的連線開著時，另開的暫時唯讀連線與 readonly adapter 讀到相同結果
      await writer.getDatasetStatus();
      const fromReader = await reader.exportSnapshotFacts();
      expect(await writer.exportSnapshotFacts()).toEqual(fromReader);
      expect(fromReader.entities.length).toBeGreaterThan(0);
    } finally {
      await writer.close();
      await reader.close();
    }
  });

  it("returns locked while the same provider key is held", async () => {
    const withLock = createInProcessLock();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const first = withLock("leaguepedia", () => held);
    expect(await withLock("leaguepedia", async () => undefined)).toBe("locked");
    expect(await withLock("other", async () => undefined)).toBe("ran");
    release();
    expect(await first).toBe("ran");
    expect(await withLock("leaguepedia", async () => undefined)).toBe("ran");
  });
});
