// current snapshot acceptance 的 SQLite 路徑（P1 計畫任務 7、R-DATA-42「acceptance 移植」）。
// env 以參數傳入，不含任何 PostgreSQL 連線設定；PG 的 createDb 一被呼叫就失敗。
import { existsSync } from "node:fs";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { createDb } from "@riftversus/database";
import { createSqliteCanonicalRepository } from "@riftversus/database/sqlite";
import { createFilesystemObjectStore } from "@riftversus/sync";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";

import type { GoldenDataset } from "../../../packages/database/test/golden/cases.js";
import { goldenIds as ids, syntheticRows, type GoldenRows } from "../../../packages/database/test/golden/fixture.js";
import { serializeGolden } from "../../../packages/database/test/golden/serialize.js";
import { describeSqlite } from "../../../packages/database/test/support/sqlite-suite.js";
import { runDataCli } from "../src/cli.js";
import { verifyCurrentSnapshot } from "../src/current-snapshot-acceptance.js";
import { exportPublicSnapshot } from "../src/export-snapshot.js";
import { approvedEndpoint, currentCases, type ReviewedInput } from "./golden/cases.js";
import { fileSha256, writeSqliteCanonical } from "./support/sqlite-canonical.js";

vi.mock("@riftversus/database", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@riftversus/database")>();
  return { ...actual, createDb: vi.fn(() => { throw new Error("PostgreSQL must not be used."); }) };
});

const goldenDirectory = fileURLToPath(new URL("./golden", import.meta.url));
const databaseGolden = fileURLToPath(new URL("../../../packages/database/test/golden", import.meta.url));
const objectsDirectory = join(databaseGolden, "objects");
const reviewedPath = join(goldenDirectory, "current-reviewed.json");

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8")) as T;
}

const retainedLogo = syntheticRows.media_assets.find((item) => item.entity_id === ids.t1 && item.is_current === 1)!.object_key;

describeSqlite("current snapshot acceptance on SQLite canonical", () => {
  const store = createFilesystemObjectStore(objectsDirectory);
  let root: string;
  let canonicalPath: string;
  let artifact: string;
  let sequence = 0;

  const build = (rows: GoldenRows, allocatePublicIds = true) =>
    writeSqliteCanonical(join(root, `canonical-${(sequence += 1)}.sqlite`), rows, { allocatePublicIds });

  async function exportArtifact(path: string, directory: string): Promise<string> {
    const canonical = createSqliteCanonicalRepository({ path, mode: "readonly" });
    try {
      await exportPublicSnapshot({ canonical, directory, store });
    } finally {
      await canonical.close();
    }
    return directory;
  }

  const environment = (canonical: string) => ({
    CANONICAL_SQLITE_PATH: canonical,
    OBJECT_STORE_DIR: objectsDirectory,
    PUBLIC_SNAPSHOT_DIR: artifact,
    REVIEWED_ACCEPTANCE_PATH: reviewedPath,
    LEAGUEPEDIA_ENDPOINT: approvedEndpoint,
  });

  /** 從 CLI 執行 acceptance，確認 canonical 檔沒有被改寫，回傳輸出的判定。 */
  async function acceptance(canonical: string): Promise<{ status: string; blockers: string[] }> {
    const checksum = fileSha256(canonical);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const outcome = await runDataCli(["acceptance"], environment(canonical)).then(() => null, (error: unknown) => error);
    expect(log).toHaveBeenCalledOnce();
    const result = JSON.parse(log.mock.calls[0]![0] as string) as { status: string; blockers: string[] };
    log.mockRestore();
    if (result.status === "ready") expect(outcome).toBeNull();
    else expect(outcome).toMatchObject({ message: "Current SQLite acceptance failed; do not publish." });
    expect(fileSha256(canonical)).toBe(checksum);
    expect(existsSync(`${canonical}-wal`)).toBe(false);
    return result;
  }

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "riftversus-current-acceptance-sqlite-"));
    canonicalPath = await build(syntheticRows);
    artifact = await exportArtifact(canonicalPath, join(root, "artifact"));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    expect(createDb).not.toHaveBeenCalled();
  });
  afterAll(() => rm(root, { recursive: true, force: true }));

  it("accepts the reviewed snapshot from a read-only canonical file", async () => {
    await expect(acceptance(canonicalPath)).resolves.toEqual({ status: "ready", blockers: [] });
  });

  it("rejects an artifact that is behind the latest generation", async () => {
    const newerRun = "aaaaaaaa-aaaa-4aaa-8aaa-000000000099";
    const newer = await build({
      ...syntheticRows,
      sync_runs: [...syntheticRows.sync_runs, { ...syntheticRows.sync_runs.find((item) => item.status === "succeeded")!, id: newerRun, reused_dataset_version_id: null }],
      dataset_versions: [...syntheticRows.dataset_versions,
        { id: "bbbbbbbb-bbbb-4bbb-8bbb-000000000099", version: "golden-newer", published_at: "2026-07-20T00:00:00.000000Z", sync_run_id: newerRun, generation: "3" }],
    });

    const result = await acceptance(newer);

    expect(result.status).toBe("blocked");
    expect(result.blockers).toContain("Public snapshot dataset identity is not the latest PostgreSQL publication.");
    // 這個 series 在 generation 3 退役
    expect(result.blockers).toContain(`Series fact ${ids.retiringSeries} is not active at the latest generation.`);
  });

  it("rejects a public fact without source provenance", async () => {
    const unaudited = await build({ ...syntheticRows, fact_mutation_audits: syntheticRows.fact_mutation_audits.filter((item) => item.fact_id !== ids.t1Series) });

    await expect(acceptance(unaudited)).resolves.toEqual({ status: "blocked", blockers: [`Series fact ${ids.t1Series} has no source-object audit.`] });
  });

  it("rejects retained media that differs from the canonical metadata", async () => {
    const mismatched = await build({
      ...syntheticRows,
      media_objects: syntheticRows.media_objects.map((item) => (item.object_key === retainedLogo ? { ...item, byte_size: "84" } : item)),
    });

    await expect(acceptance(mismatched)).resolves.toEqual({ status: "blocked", blockers: [
      `Public retained media ${retainedLogo} does not match PostgreSQL media metadata.`,
      `Retained media ${retainedLogo} does not match the immutable object store bytes.`,
    ] });
  });

  it("fails closed from the CLI when a public ID is missing", async () => {
    // 不呼叫 ensurePublicIds：fixture 原本就有主體沒有 public ID
    const incomplete = await build(syntheticRows, false);
    const checksum = fileSha256(incomplete);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);

    await expect(runDataCli(["acceptance"], environment(incomplete))).rejects.toThrow("public ID missing");

    expect(log).not.toHaveBeenCalled();
    expect(fileSha256(incomplete)).toBe(checksum);
    expect(existsSync(`${incomplete}-wal`)).toBe(false);
  });

  it("validates only the settings the SQLite path uses", async () => {
    await expect(runDataCli(["acceptance"], { ...environment(canonicalPath), LEAGUEPEDIA_ENDPOINT: "http://lol.fandom.com/api.php" }))
      .rejects.toThrow(/LEAGUEPEDIA_ENDPOINT/u);
    await expect(runDataCli(["acceptance"], { ...environment(canonicalPath), PUBLIC_SNAPSHOT_DIR: " " }))
      .rejects.toThrow("SQLite acceptance requires OBJECT_STORE_DIR and PUBLIC_SNAPSHOT_DIR.");
  });

  it("orders fact audits by audit_id across id batches", async () => {
    // 超過單批上限的 id 清單，讓兩個有稽核的 fact 落在不同批次
    const padding = Array.from({ length: 1500 }, (_, index) => `12121212-1212-4121-8121-${String(index).padStart(12, "0")}`);
    const canonical = createSqliteCanonicalRepository({ path: canonicalPath, mode: "readonly" });
    try {
      const audits = await canonical.listFactAudits([ids.t1Series, ...padding, ids.sktSeries]);
      const expected = syntheticRows.fact_mutation_audits.filter((item) => item.fact_id === ids.t1Series || item.fact_id === ids.sktSeries)
        .sort((left, right) => Number(right.audit_id) - Number(left.audit_id));
      expect(audits).toEqual(expected.map((item) => ({ factTable: item.fact_table, factId: item.fact_id, sourceObjectId: item.source_object_id })));
    } finally {
      await canonical.close();
    }
  });

  it("reproduces the frozen current acceptance verdicts byte for byte", async () => {
    const goldenRoot = await mkdtemp(join(root, "golden-"));
    const datasets: Record<GoldenDataset, GoldenRows> = {
      synthetic: syntheticRows,
      "leaguepedia-small": await readJson<GoldenRows>(join(databaseGolden, "leaguepedia-small.rows.json")),
    };
    const canonicals = new Map<GoldenDataset, string>();
    for (const [name, rows] of Object.entries(datasets) as Array<[GoldenDataset, GoldenRows]>) {
      canonicals.set(name, await build(rows));
      await exportArtifact(canonicals.get(name)!, join(goldenRoot, `export-${name}`));
    }

    const verdicts = [];
    for (const item of currentCases) {
      const caseDirectory = join(goldenRoot, item.name);
      await cp(join(goldenRoot, `export-${item.dataset}`), caseDirectory, { recursive: true });
      await item.snapshot?.(caseDirectory);
      const base = await readJson<ReviewedInput>(reviewedPath);
      const reviewed = item.reviewed === undefined ? base : item.reviewed(base);
      const caseReviewedPath = join(caseDirectory, "reviewed.json");
      if (reviewed !== null) await writeFile(caseReviewedPath, JSON.stringify(reviewed));
      const canonical = createSqliteCanonicalRepository({ path: canonicals.get(item.dataset)!, mode: "readonly" });
      try {
        const result = await verifyCurrentSnapshot({
          canonical, directory: caseDirectory, reviewedPath: caseReviewedPath,
          store: item.store?.(store) ?? store, approvedLeaguepediaEndpoint: approvedEndpoint,
        });
        verdicts.push({ name: item.name, result });
      } finally {
        await canonical.close();
      }
    }

    expect(serializeGolden(verdicts, { temporaryDirectories: [goldenRoot] }))
      .toBe(await readFile(join(goldenDirectory, "current-acceptance.json"), "utf8"));
  }, 60_000);
});
