// parity 的刻意差異案例（P1 計畫任務 9「刻意製造差異」與第 5 項的孤兒物件；需要 PG 17）。
// 以一次 golden 匯入為基準，每個案例複製匯入產出後竄改，parity 必須逐項失敗並指出差異所在。
// runParity 取自 dist：它以子行程執行同一個 build 的 apps/data/dist/cli.js；竄改匯出成品的 hook 只在程式內提供。
import { createHash } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { createDb, createPostgresCanonicalRepository, migrateToLatest } from "@riftversus/database";
import type { LegacyRows } from "@riftversus/database/sqlite";
import { createFilesystemObjectStore } from "@riftversus/sync";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { loadGoldenRows, syntheticRows } from "../../../packages/database/test/golden/fixture.js";
import { runParity } from "../dist/legacy/parity.js";
import type { ImportReport } from "../src/legacy/import-postgres.js";
import type { ParityHooks, ParityReport } from "../src/legacy/parity.js";
import { readPostgresCanonical } from "../src/legacy/postgres-rows.js";
import { exportPublicSnapshot } from "../src/export-snapshot.js";
import { approvedEndpoint, goldenObjects, goldenReviewed, packCheckpoint, resetDatabase, runLegacy, writeCanonical } from "./support/legacy-postgres.js";

const sourceUrl = process.env.CHECKPOINT_TEST_SOURCE_DATABASE_URL!;
const targetUrl = process.env.CHECKPOINT_TEST_TARGET_DATABASE_URL!;
const checkpointId = "checkpoint-legacy-parity";

let root: string;
let imported: string;
let pagesManifest: string;
let rows: LegacyRows;
let copies = 0;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "riftversus-legacy-parity-"));
  await resetDatabase(sourceUrl);
  await resetDatabase(targetUrl);
  const source = createDb({ databaseUrl: sourceUrl });
  try {
    await migrateToLatest(source);
    await loadGoldenRows(source, syntheticRows);
  } finally { await source.destroy(); }
  const input = join(root, "checkpoint");
  await packCheckpoint({ databaseUrl: sourceUrl, objects: goldenObjects, directory: input, id: checkpointId });
  imported = join(root, "imported");
  const result = await runLegacy(["import-postgres", "--source", "checkpoint", "--input", input, "--out", imported], { DATABASE_URL: targetUrl });
  if (result.code !== 0) throw new Error(`golden import failed: ${result.stderr}`);
  const canonical = createPostgresCanonicalRepository(createDb({ databaseUrl: sourceUrl }));
  let snapshotId: string;
  try {
    snapshotId = (await exportPublicSnapshot({ canonical, directory: join(root, "pages"), store: createFilesystemObjectStore(goldenObjects), basePath: "/RiftVersus/" })).snapshotId;
  } finally { await canonical.close(); }
  pagesManifest = join(root, "site-manifest.json");
  const file = { file: "index.html", checksum: "0".repeat(64), byteSize: 1 };
  await writeFile(pagesManifest, JSON.stringify({ siteManifestSchemaVersion: 1, siteId: "site-legacy-parity", codeSha: "a".repeat(40), checkpointId, snapshotId, immutableFiles: [file.file], immutableFileChecksums: [file] }));
  const target = createDb({ databaseUrl: targetUrl });
  try { rows = (await readPostgresCanonical(target)).rows; } finally { await target.destroy(); }
});

afterAll(async () => {
  await resetDatabase(sourceUrl);
  await resetDatabase(targetUrl);
  await rm(root, { recursive: true, force: true });
});

/** 匯入產出的真複製（objects 內的檔案不得是連結）。 */
async function copyImported(): Promise<string> {
  copies += 1;
  const directory = join(root, `copy-${copies}`);
  await cp(imported, directory, { recursive: true });
  return directory;
}

async function recordCanonicalChecksum(directory: string): Promise<void> {
  const path = join(directory, "import-report.json");
  const report = JSON.parse(await readFile(path, "utf8")) as ImportReport;
  const bytes = await readFile(join(directory, "canonical.sqlite"));
  report.sqlite = { ...report.sqlite!, sha256: createHash("sha256").update(bytes).digest("hex"), byteSize: bytes.byteLength };
  await writeFile(path, JSON.stringify(report));
}

async function withCanonical(change: (rows: LegacyRows) => LegacyRows): Promise<string> {
  const directory = await copyImported();
  await rm(join(directory, "canonical.sqlite"));
  await writeCanonical(join(directory, "canonical.sqlite"), change(structuredClone(rows) as LegacyRows));
  // 模擬「匯入本身產出了這份內容」：報告的 checksum 跟著主檔更新，差異才會走到逐項比對
  await recordCanonicalChecksum(directory);
  return directory;
}

function parity(directory: string, hooks: ParityHooks = {}, allowlistPath?: string): Promise<ParityReport> {
  return runParity({
    source: "checkpoint", imported: directory, databaseUrl: targetUrl, leaguepediaEndpoint: approvedEndpoint, reviewed: goldenReviewed, pagesManifest,
    ...(allowlistPath === undefined ? {} : { allowlistPath }),
  }, hooks);
}

const failed = (report: ParityReport) => Object.entries(report.items).filter(([, item]) => item.status !== "passed").map(([name]) => name).sort();
const differences = (report: ParityReport, name: keyof ParityReport["items"]) => report.items[name].differences.join("\n");

describe("legacy parity reports each deliberate difference", () => {
  it("passes on the untouched import", async () => {
    const report = await parity(await copyImported());
    expect(failed(report)).toEqual([]);
    expect(report.status).toBe("passed");
  });

  it("rejects a main file whose committed values live only in the WAL", async () => {
    const directory = await copyImported();
    const main = join(directory, "canonical.sqlite");
    // 另建一份：主檔留著錯值，正確值只 commit 在尚未 checkpoint 的 WAL
    const staged = join(root, "wal-staged.sqlite");
    await cp(main, staged);
    const wrong = new DatabaseSync(staged);
    wrong.exec("update source_cursors set cursor_value = 'wrong value in the main file'");
    wrong.close();
    const writer = new DatabaseSync(staged);
    try {
      writer.exec("pragma journal_mode = wal; pragma wal_autocheckpoint = 0");
      writer.prepare("update source_cursors set cursor_value = ?").run(String(rows.source_cursors[0]!.cursor_value));
      // 連線關閉會 checkpoint，因此在開啟中複製
      for (const suffix of ["", "-wal", "-shm"]) await cp(`${staged}${suffix}`, `${main}${suffix}`);
    } finally { writer.close(); }
    await expect(parity(directory)).rejects.toThrow(/has a -wal sidecar/u);
  });

  it("rejects a canonical file that changes or gains a sidecar while parity runs", async () => {
    const changed = await copyImported();
    await expect(parity(changed, {
      async afterCleanExport() {
        const writer = new DatabaseSync(join(changed, "canonical.sqlite"));
        writer.exec("update source_cursors set cursor_value = 'changed during parity'");
        writer.close();
      },
    })).rejects.toThrow(/changed while parity was running|does not match the sha256 recorded/u);

    const sidecar = await copyImported();
    await expect(parity(sidecar, {
      async afterCleanExport() { await writeFile(join(sidecar, "canonical.sqlite-journal"), ""); },
    })).rejects.toThrow(/has a -journal sidecar/u);
  });

  it("locates a changed row", async () => {
    const tournament = rows.tournaments[0]!;
    const report = await parity(await withCanonical((value) => ({ ...value, tournaments: value.tournaments.map((row) => (row.id === tournament.id ? { ...row, name: `${String(row.name)} (changed)` } : row)) })));
    expect(failed(report)).toContain("tables");
    expect(differences(report, "tables")).toContain(`tournaments {"id":"${String(tournament.id)}"}: name differ`);
  });

  it("keeps the table hashes when rows are stored in another order", async () => {
    const reversed = await withCanonical((value) => Object.fromEntries(Object.entries(value).map(([table, list]) => [table, [...list].reverse()])) as LegacyRows);
    const report = await parity(reversed);
    expect(failed(report)).toEqual([]);
    expect(report.items.tables.tables).toEqual((await parity(await copyImported())).items.tables.tables);
  });

  it("does not compare times at millisecond precision", async () => {
    const run = rows.sync_runs.find((row) => typeof row.finished_at === "string" && !String(row.finished_at).endsWith("000Z"))!;
    // 經 Date 轉換只剩毫秒
    const millisecond = new Date(String(run.finished_at)).toISOString();
    const report = await parity(await withCanonical((value) => ({ ...value, sync_runs: value.sync_runs.map((row) => (row.id === run.id ? { ...row, finished_at: millisecond } : row)) })));
    expect(failed(report)).toContain("tables");
    expect(differences(report, "tables")).toContain(`sync_runs {"id":"${String(run.id)}"}: finished_at differ`);
  });

  it("locates a changed public ID", async () => {
    const changed = rows.entity_public_ids[0]!;
    const report = await parity(await withCanonical((value) => ({ ...value, entity_public_ids: value.entity_public_ids.map((row) => (row.entity_id === changed.entity_id ? { ...row, public_id: `${String(row.public_id)}-changed` } : row)) })));
    expect(failed(report)).toEqual(expect.arrayContaining(["publicIds", "tables"]));
    expect(differences(report, "publicIds")).toContain("entity_public_ids");
  });

  it("fails link resolution when the SQLite export points an era at another team era", async () => {
    const report = await parity(await copyImported(), {
      async afterExport(engine, directory) {
        if (engine !== "sqlite") return;
        const manifest = JSON.parse(await readFile(join(directory, "data", "manifest.json"), "utf8")) as { database: { file: string } };
        const database = new DatabaseSync(join(directory, "data", manifest.database.file));
        try {
          const eras = database.prepare("SELECT entity_id, public_id FROM public_era_ids ORDER BY public_id").all() as Array<{ entity_id: string; public_id: string }>;
          const [first, second] = eras;
          // team_era_id 唯一：交換兩個 era 的 readable ID，等同把其中一個指到另一個 team_era_id
          database.prepare("UPDATE public_era_ids SET public_id = 'swap-tmp' WHERE entity_id = ? AND public_id = ?").run(first!.entity_id, first!.public_id);
          database.prepare("UPDATE public_era_ids SET public_id = ? WHERE entity_id = ? AND public_id = ?").run(first!.public_id, second!.entity_id, second!.public_id);
          database.prepare("UPDATE public_era_ids SET public_id = ? WHERE entity_id = ? AND public_id = 'swap-tmp'").run(second!.public_id, first!.entity_id);
        } finally { database.close(); }
      },
    });
    expect(failed(report)).toEqual(["publicIds"]);
    expect(differences(report, "publicIds")).toMatch(/team era \S+ by readable \S+: PostgreSQL .* != SQLite/u);
  });

  it("names a deleted object", async () => {
    const directory = await copyImported();
    const key = String(rows.source_objects[0]!.object_key);
    await rm(join(directory, "objects", ...key.split("/")), { recursive: true });
    const report = await parity(directory);
    expect(failed(report)).toContain("objects");
    expect(differences(report, "objects")).toContain(`missing object ${key}`);
  });

  it("fails the clean-directory acceptance when a media object is missing", async () => {
    const directory = await copyImported();
    const current = rows.media_assets.find((row) => row.is_current === true)!;
    const key = String(current.object_key);
    await rm(join(directory, "objects", ...key.split("/")), { recursive: true });
    const report = await parity(directory);
    expect(failed(report)).toContain("cleanDirectory");
    expect(differences(report, "cleanDirectory")).toContain(key);
  });

  it("fails the credits check when image-credits.html changes", async () => {
    const report = await parity(await copyImported(), {
      async afterCleanExport(directory) {
        await writeFile(join(directory, "presentation", "image-credits.html"), "<!doctype html><p>changed</p>", { flag: "a" });
      },
    });
    expect(failed(report)).toEqual(["cleanDirectory"]);
    expect(differences(report, "cleanDirectory")).toContain("credits: presentation/image-credits.html differs from the PostgreSQL export");
  });

  it("lists an orphan object unless the allowlist binds its key and checksum", async () => {
    const directory = await copyImported();
    const bytes = new TextEncoder().encode("orphan written after import");
    const checksum = createHash("sha256").update(bytes).digest("hex");
    const key = `media/${checksum}.png`;
    await createFilesystemObjectStore(join(directory, "objects")).putImmutable({ key, bytes, checksum, contentType: "image/png" });
    const rejected = await parity(directory);
    expect(failed(rejected)).toEqual(["objects"]);
    expect(rejected.items.objects.orphans).toEqual([{ key, checksum }]);
    expect(differences(rejected, "objects")).toContain(`orphan object ${key}`);

    const allowlist = join(root, "parity-allowlist.json");
    await writeFile(allowlist, JSON.stringify([{ key, checksum, reason: "test: known orphan" }]));
    const accepted = await parity(directory, {}, allowlist);
    expect(failed(accepted)).toEqual([]);
    expect(accepted.items.objects.allowlisted).toEqual([{ key, checksum, reason: "test: known orphan" }]);

    await writeFile(allowlist, JSON.stringify([{ key, checksum: "e".repeat(64), reason: "test: wrong checksum" }]));
    expect(failed(await parity(directory, {}, allowlist))).toEqual(["objects"]);
  });
});
