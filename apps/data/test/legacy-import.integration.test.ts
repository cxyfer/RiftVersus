// legacy 匯入與 parity（P1 計畫任務 9；需要 PG 17）。由 vitest.legacy.config.ts 收錄，缺 env 時 setup file 直接失敗。
// 兩個 CHECKPOINT_TEST_* DB 與 postgres-checkpoint integration 共用：每個案例先重建 schema，不依賴外部 reset。
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { createDb, createMigrator, createPostgresCanonicalRepository, migrateToLatest } from "@riftversus/database";
import { createFilesystemObjectStore } from "@riftversus/sync";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { loadGoldenRows, syntheticRows } from "../../../packages/database/test/golden/fixture.js";
import { exportPublicSnapshot } from "../src/export-snapshot.js";
import { importPostgres, type ImportReport } from "../src/legacy/import-postgres.js";
import type { ParityReport } from "../src/legacy/parity.js";
import { readPostgresCanonical } from "../src/legacy/postgres-rows.js";
import { tableDigests } from "../src/legacy/normalize.js";
import { readSqliteCanonical } from "../src/legacy/sqlite-rows.js";
import {
  approvedEndpoint, goldenObjects, goldenReviewed, insertCanonicalRows, packCheckpoint, repositoryRoot, resetDatabase, runLegacy, runNode, syntheticFixture, writeCanonical, type CliResult,
} from "./support/legacy-postgres.js";
import { holdImportAtAllowlist } from "./support/import-gate.js";

const sourceUrl = process.env.CHECKPOINT_TEST_SOURCE_DATABASE_URL!;
const targetUrl = process.env.CHECKPOINT_TEST_TARGET_DATABASE_URL!;
const syntheticReviewed = join(syntheticFixture, "reviewed-snapshot.json");
const syntheticRowsFile = JSON.parse(readFileSync(join(syntheticFixture, "canonical-rows.json"), "utf8")) as Record<string, Record<string, unknown>[]>;

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "riftversus-legacy-import-"));
  await resetDatabase(sourceUrl);
  await resetDatabase(targetUrl);
});
afterAll(async () => {
  await resetDatabase(sourceUrl);
  await resetDatabase(targetUrl);
});

const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

async function withSource<T>(work: (db: ReturnType<typeof createDb>) => Promise<T>): Promise<T> {
  const db = createDb({ databaseUrl: sourceUrl });
  try { return await work(db); } finally { await db.destroy(); }
}

/** 來源 DB 的公開匯出（basePath 與 parity 相同），作為「同一份 checkpoint 的 Pages」。 */
async function pagesManifest(checkpointId: string, objects: string): Promise<string> {
  const canonical = createPostgresCanonicalRepository(createDb({ databaseUrl: sourceUrl }));
  const directory = join(root, "pages");
  let snapshotId: string;
  try {
    snapshotId = (await exportPublicSnapshot({ canonical, directory, store: createFilesystemObjectStore(objects), basePath: "/RiftVersus/" })).snapshotId;
  } finally { await canonical.close(); }
  const path = join(root, "site-manifest.json");
  const file = { file: "index.html", checksum: "0".repeat(64), byteSize: 1 };
  await writeFile(path, JSON.stringify({ siteManifestSchemaVersion: 1, siteId: "site-legacy-fixture", codeSha: "a".repeat(40), checkpointId, snapshotId, immutableFiles: [file.file], immutableFileChecksums: [file] }));
  return path;
}

async function importCheckpoint(source: "checkpoint" | "local", input: string, out: string, extra: string[] = []): Promise<CliResult> {
  return runLegacy(["import-postgres", "--source", source, "--input", input, "--out", out, ...extra], { DATABASE_URL: targetUrl });
}

async function parity(args: string[]): Promise<{ result: CliResult; report: ParityReport }> {
  const result = await runLegacy(["parity", ...args], { DATABASE_URL: targetUrl, LEAGUEPEDIA_ENDPOINT: approvedEndpoint });
  // CI 的 legacy job 不上傳 artifact，parity 報告以 job log 留存（內容只來自 repo 內的 fixture）
  if (result.json !== null) console.info(`legacy parity report: ${result.stdout.trim()}`);
  return { result, report: result.json as ParityReport };
}

function failedItems(report: ParityReport): Record<string, string[]> {
  return Object.fromEntries(Object.entries(report.items).filter(([, item]) => item.status !== "passed").map(([name, item]) => [name, item.differences]));
}

describe("legacy import-postgres and parity", () => {
  it("imports the golden checkpoint and passes parity with links and the clean directory", async () => {
    await withSource(async (db) => { await migrateToLatest(db); await loadGoldenRows(db, syntheticRows); });
    const input = join(root, "checkpoint");
    await packCheckpoint({ databaseUrl: sourceUrl, objects: goldenObjects, directory: input, id: "checkpoint-legacy-golden" });
    const out = join(root, "imported");
    const imported = await importCheckpoint("checkpoint", input, out);
    expect(imported.stderr).toBe("");
    expect(imported.code).toBe(0);
    const report = imported.json as ImportReport;
    expect(report).toMatchObject({ status: "imported", source: "checkpoint", input: { checkpointId: "checkpoint-legacy-golden", sequence: 1 }, migrations: { beforeLatest: "014_entity_name_bounds", afterLatest: "014_entity_name_bounds", applied: [] }, postgresUnchanged: true });
    expect(report.objects!.every((object) => object.origin === "input")).toBe(true);
    expect(JSON.parse(await readFile(join(out, "import-report.json"), "utf8"))).toEqual(report);

    // 單一檔案：沒有 -wal／-shm，readonly 重新開啟為 delete，重算 sha256 與報告相同
    const canonical = join(out, "canonical.sqlite");
    expect(existsSync(`${canonical}-wal`) || existsSync(`${canonical}-shm`)).toBe(false);
    const reopened = new DatabaseSync(canonical, { readOnly: true });
    try {
      expect(reopened.prepare("pragma journal_mode").get()).toEqual({ journal_mode: "delete" });
      expect(reopened.prepare("pragma foreign_key_check").all()).toEqual([]);
    } finally { reopened.close(); }
    expect(existsSync(`${canonical}-wal`) || existsSync(`${canonical}-shm`)).toBe(false);
    expect(sha256(canonical)).toBe(report.sqlite!.sha256);

    // 授權表只有 historical；reservation 表為空；unchanged run 的雙向引用保留
    const sqlite = await readSqliteCanonical(canonical);
    expect(sqlite.raw.fact_mutation_authorizations.length).toBeGreaterThan(0);
    expect(new Set(sqlite.raw.fact_mutation_authorizations.map((row) => row.state))).toEqual(new Set(["historical"]));
    expect(sqlite.reservations).toEqual({ entity_public_id_reservations: 0, team_era_public_id_reservations: 0 });
    const reused = sqlite.raw.sync_runs.filter((row) => row.reused_dataset_version_id !== null);
    expect(reused.map((row) => [row.id, row.reused_dataset_version_id]).sort()).toEqual(
      syntheticRows.sync_runs.filter((row) => row.reused_dataset_version_id !== null).map((row) => [row.id, row.reused_dataset_version_id]).sort());
    expect(reused.every((row) => sqlite.raw.dataset_versions.some((version) => version.id === row.reused_dataset_version_id))).toBe(true);

    const { result, report: parityReport } = await parity(["--source", "checkpoint", "--imported", out, "--reviewed", goldenReviewed, "--pages-manifest", await pagesManifest("checkpoint-legacy-golden", goldenObjects)]);
    expect(failedItems(parityReport)).toEqual({});
    expect(result.code).toBe(0);
    expect(parityReport).toMatchObject({ status: "passed", source: "checkpoint", input: { checkpointId: "checkpoint-legacy-golden", sqliteSha256: report.sqlite!.sha256 }, reviewed: { sha256: sha256(goldenReviewed) } });
    expect(parityReport.items.export.reference).toMatchObject({ kind: "pages", checkpointId: "checkpoint-legacy-golden" });
    expect(parityReport.items.publicIds).toMatchObject({ uuidFallback: { status: "passed" } });
    expect((parityReport.items.publicIds.links as { cases: number }).cases).toBeGreaterThan(10);
  });

  it("imports the synthetic gen-4 fixture, passes parity and archival acceptance in gen-4 mode", async () => {
    await withSource(async (db) => { await migrateToLatest(db); await insertCanonicalRows(db, syntheticRowsFile); });
    const input = join(root, "checkpoint");
    await packCheckpoint({ databaseUrl: sourceUrl, objects: join(syntheticFixture, "objects"), directory: input, id: "checkpoint-legacy-synthetic" });
    const out = join(root, "imported");
    const imported = await importCheckpoint("checkpoint", input, out, ["--archival-snapshot", syntheticReviewed]);
    expect(imported.stderr).toBe("");
    expect(imported.json).toMatchObject({ status: "imported", gen4: { datasetVersion: "synthetic-gen-4" } });

    const { report } = await parity(["--source", "checkpoint", "--imported", out, "--reviewed", syntheticReviewed, "--pages-manifest", await pagesManifest("checkpoint-legacy-synthetic", join(syntheticFixture, "objects"))]);
    expect(failedItems(report)).toEqual({});
    expect(report.status).toBe("passed");

    // 獨立於 parity 的 archival 驗收（任務 8a 的 gen-4 模式）
    const archival = await runAcceptanceCli(["--canonical", join(out, "canonical.sqlite"), "--objects", join(out, "objects"), "--snapshot", syntheticReviewed]);
    expect(archival.json).toMatchObject({ status: "ready", blockers: [], input: { kind: "gen-4", canonicalSha256: (imported.json as ImportReport).sqlite!.sha256 } });
    expect(archival.code).toBe(0);
  });

  it("migrates a 008-state local archive to 014 before importing and compares with the legacy export", async () => {
    await withSource(async (db) => {
      const migrated = await createMigrator(db).migrateTo("008_entity_search_indexes");
      expect(migrated.error).toBeUndefined();
      // 008 之前沒有 player_id、rights_basis 與 public ID 表；唯一的 rights_basis 媒體在當時以 license 記錄
      await insertCanonicalRows(db, syntheticRowsFile, {
        existingOnly: true,
        transform: (table, row) => (table === "media_assets" && row.license === null ? { ...row, license: "CC BY-SA 4.0" } : row),
      });
    });
    const input = join(root, "checkpoint");
    await packCheckpoint({ databaseUrl: sourceUrl, objects: join(syntheticFixture, "objects"), directory: input, id: "checkpoint-legacy-008" });
    const out = join(root, "imported");
    const imported = await importCheckpoint("local", input, out);
    expect(imported.stderr).toBe("");
    expect(imported.json).toMatchObject({
      status: "imported", source: "local",
      migrations: { beforeLatest: "008_entity_search_indexes", afterLatest: "014_entity_name_bounds", applied: ["009_player_public_id", "010_public_route_ids", "011_media_rights_basis", "012_media_sync_mode", "013_historical_series_formats", "014_entity_name_bounds"] },
    });

    // local 輸入不接受 Pages；基準是 legacy 路徑對同一份 DB 的匯出
    const rejected = await parity(["--source", "local", "--imported", out, "--reviewed", syntheticReviewed, "--pages-manifest", join(root, "unused.json")]);
    expect(rejected.result.code).not.toBe(0);
    expect(rejected.result.stderr).toMatch(/legacy export, not Pages/u);
    const { result, report } = await parity(["--source", "local", "--imported", out, "--reviewed", syntheticReviewed]);
    expect(failedItems(report)).toEqual({});
    expect(result.code).toBe(0);
    expect(report.items.export.reference).toEqual({ kind: "legacy-export", snapshotId: report.items.export.postgresSnapshotId });
    expect(report.items.export.sqliteSnapshotId).toBe(report.items.export.postgresSnapshotId);
  });

  it("carries audit decimals beyond double precision byte for byte and compares them without loss", async () => {
    const audit = syntheticRowsFile.fact_mutation_audits![0]!;
    const payload = '{"ratio": 1.000000000000000000001, "scaled": 1.50, "tiny": 0.00000015, "generation": 9223372036854775807}';
    await withSource(async (db) => {
      await migrateToLatest(db);
      await insertCanonicalRows(db, syntheticRowsFile, {
        transform: (table, row) => (table === "fact_mutation_audits" && row.audit_id === audit.audit_id ? { ...row, new_payload: payload } : row),
      });
    });
    const input = join(root, "checkpoint");
    await packCheckpoint({ databaseUrl: sourceUrl, objects: join(syntheticFixture, "objects"), directory: input, id: "checkpoint-legacy-decimal" });
    const out = join(root, "imported");
    expect((await importCheckpoint("local", input, out)).stderr).toBe("");

    const target = createDb({ databaseUrl: targetUrl });
    let rows;
    try { rows = (await readPostgresCanonical(target)).rows; } finally { await target.destroy(); }
    const stored = String(rows.fact_mutation_audits.find((row) => String(row.audit_id) === String(audit.audit_id))!.new_payload);
    for (const text of ["1.000000000000000000001", "1.50", "0.00000015", "9223372036854775807"]) expect(stored).toContain(text);
    const sqlite = await readSqliteCanonical(join(out, "canonical.sqlite"));
    // 匯入原樣保存 PG 的 jsonb 文字，不經 JS number
    expect(sqlite.raw.fact_mutation_audits.find((row) => String(row.audit_id) === String(audit.audit_id))!.new_payload).toBe(stored);

    /** 以改過的 payload 重建匯入產出（報告 checksum 同步更新），回傳 parity 的逐表結果。 */
    const parityWith = async (name: string, newPayload: string) => {
      const directory = join(root, name);
      await cp(out, directory, { recursive: true });
      const canonical = join(directory, "canonical.sqlite");
      await rm(canonical);
      await writeCanonical(canonical, { ...rows, fact_mutation_audits: rows.fact_mutation_audits.map((row) => (String(row.audit_id) === String(audit.audit_id) ? { ...row, new_payload: newPayload } : row)) });
      const importReport = JSON.parse(await readFile(join(directory, "import-report.json"), "utf8")) as ImportReport;
      importReport.sqlite = { ...importReport.sqlite!, sha256: sha256(canonical) };
      await writeFile(join(directory, "import-report.json"), JSON.stringify(importReport));
      return (await parity(["--source", "local", "--imported", directory, "--reviewed", syntheticReviewed])).report;
    };
    const equivalent = await parityWith("equivalent", stored.replace("1.50", "15e-1").replace("0.00000015", "1.5E-7"));
    expect(failedItems(equivalent)).toEqual({});
    const different = await parityWith("different", stored.replace("1.000000000000000000001", "1.000000000000000000002"));
    expect(Object.keys(failedItems(different))).toEqual(["tables"]);
    expect(different.items.tables.differences.join("\n")).toContain("new_payload differ");
  });

  it("keeps the finished output when a second import targets the same --out", async () => {
    await withSource(async (db) => { await migrateToLatest(db); await insertCanonicalRows(db, syntheticRowsFile); });
    const input = join(root, "checkpoint");
    await packCheckpoint({ databaseUrl: sourceUrl, objects: join(syntheticFixture, "objects"), directory: input, id: "checkpoint-legacy-race" });
    // 兩個匯入各用一個空的 staging DB
    await resetDatabase(sourceUrl);
    const out = join(root, "imported");
    const gate = await holdImportAtAllowlist(join(root, "allowlist.fifo"), (allowlistPath) => importPostgres({
      source: "local", input, out, allowlistPath, databaseUrl: sourceUrl, releaseStore: () => { throw new Error("no release access"); },
    }));
    const first = await importCheckpoint("local", input, out);
    expect(first.stderr).toBe("");
    const second = await gate.release();
    const report = JSON.parse(await readFile(join(out, "import-report.json"), "utf8")) as ImportReport;
    expect(report).toEqual(first.json);
    expect(report.status).toBe("imported");
    expect(sha256(join(out, "canonical.sqlite"))).toBe(report.sqlite!.sha256);
    expect(second).toMatchObject({ error: { message: `Import output directory already exists: ${out}` } });
    // 失敗方沒有還原任何東西到它的 staging DB
    await withSource(async (db) => {
      await expect(readPostgresCanonical(db)).rejects.toThrow(/does not exist/u);
    });
  });

  it("stops on a missing entity public ID without writing to PostgreSQL", async () => {
    const omitted = syntheticRowsFile.entity_public_ids![0]!;
    await withSource(async (db) => {
      await migrateToLatest(db);
      await insertCanonicalRows(db, { ...syntheticRowsFile, entity_public_ids: syntheticRowsFile.entity_public_ids!.slice(1) });
    });
    const sourceDigests = await withSource(async (db) => tableDigests((await readPostgresCanonical(db)).tables));
    const input = join(root, "checkpoint");
    await packCheckpoint({ databaseUrl: sourceUrl, objects: join(syntheticFixture, "objects"), directory: input, id: "checkpoint-legacy-gap" });
    const out = join(root, "imported");
    const imported = await importCheckpoint("local", input, out);
    expect(imported.code).not.toBe(0);
    expect(imported.stderr).toContain(String(omitted.entity_id));
    const report = JSON.parse(await readFile(join(out, "import-report.json"), "utf8")) as ImportReport;
    expect(report).toMatchObject({ status: "failed", missingPublicIds: { entities: [omitted.entity_id], teamEras: [] } });
    expect(existsSync(join(out, "canonical.sqlite"))).toBe(false);
    const target = createDb({ databaseUrl: targetUrl });
    try {
      const after = tableDigests((await readPostgresCanonical(target)).tables);
      expect(after).toEqual(report.baseline);
      expect(after).toEqual(sourceDigests);
    } finally { await target.destroy(); }
  });

  it("fails closed on an unreferenced object unless the allowlist binds its key and checksum", async () => {
    await withSource(async (db) => { await migrateToLatest(db); await insertCanonicalRows(db, syntheticRowsFile); });
    const objects = join(root, "objects");
    await cp(join(syntheticFixture, "objects"), objects, { recursive: true });
    const bytes = new TextEncoder().encode("sync run failed after this object was stored");
    const checksum = createHash("sha256").update(bytes).digest("hex");
    const key = `sources/leaguepedia/${checksum}`;
    await createFilesystemObjectStore(objects).putImmutable({ key, bytes, checksum, contentType: "application/json" });
    const input = join(root, "checkpoint");
    await packCheckpoint({ databaseUrl: sourceUrl, objects, directory: input, id: "checkpoint-legacy-orphan",
      extraObjects: [{ key, checksum, contentType: "application/json", byteSize: bytes.byteLength }] });

    const rejected = await importCheckpoint("checkpoint", input, join(root, "rejected"));
    expect(rejected.code).not.toBe(0);
    expect(rejected.stderr).toContain(`orphan object ${key}`);
    expect(JSON.parse(await readFile(join(root, "rejected", "import-report.json"), "utf8"))).toMatchObject({ status: "failed", orphans: [{ key, checksum }] });

    const allowlist = join(root, "allowlist.json");
    await writeFile(allowlist, JSON.stringify([{ key, checksum, reason: "test: stored before a failed sync run" }]));
    await resetDatabase(targetUrl);
    const accepted = await importCheckpoint("checkpoint", input, join(root, "accepted"), ["--allowlist", allowlist]);
    expect(accepted.stderr).toBe("");
    expect(accepted.json).toMatchObject({ status: "imported", orphans: [], allowlisted: [{ key, checksum }] });

    await writeFile(allowlist, JSON.stringify([{ key, checksum: "f".repeat(64), reason: "test: wrong checksum" }]));
    await resetDatabase(targetUrl);
    const mismatched = await importCheckpoint("checkpoint", input, join(root, "mismatched"), ["--allowlist", allowlist]);
    expect(mismatched.code).not.toBe(0);
    expect(mismatched.stderr).toContain(`orphan object ${key}`);
  });
});

function runAcceptanceCli(args: string[]): Promise<CliResult> {
  return runNode(join(repositoryRoot, "apps/data/dist/acceptance-cli.js"), args, { LEAGUEPEDIA_ENDPOINT: approvedEndpoint });
}
