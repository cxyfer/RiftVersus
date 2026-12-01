// legacy 工具的 CLI、fetch-checkpoint、gen-4 輸入檢查與 site-download（P1 計畫任務 9）。不需要 PG；ReleaseStore 一律 fake。
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type { PublicSnapshot } from "@riftversus/contracts";
import type { LegacyRows } from "@riftversus/database/sqlite";
import { createFilesystemObjectStore } from "@riftversus/sync";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { describeSqlite } from "../../../packages/database/test/support/sqlite-suite.js";
import { createCheckpoint } from "../src/checkpoint.js";
import { publishCheckpoint } from "../src/checkpoint-release.js";
import { writeSnapshotData } from "../src/export-snapshot.js";
import { fetchCheckpoint } from "../src/legacy/checkpoint-fetch.js";
import { parseLegacyCommand, runLegacyCli } from "../src/legacy/cli.js";
import { assertGen4DatasetVersion, pinnedReviewedSnapshot } from "../src/legacy/gen4-input.js";
import { downloadArchivedSite, verifyArchivedSite } from "../src/legacy/site-archive.js";
import { buildSiteBundle, publishSiteBundle } from "../src/site-bundle.js";
import { FakeReleaseStore } from "./support/fake-release-store.js";
import { writeSqliteCanonical } from "./support/sqlite-canonical.js";

const fixture = fileURLToPath(new URL("../../../data/fixtures/archival-gen4-synthetic", import.meta.url));
const digest = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

let root: string;
const createRoot = async () => { root = await mkdtemp(join(tmpdir(), "riftversus-legacy-cli-")); };
const removeRoot = async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
};

describeSqlite("legacy CLI arguments", () => {
  // hook 必須寫在 gate 之內
  beforeEach(createRoot);
  afterEach(removeRoot);
  it("parses the four commands named in the specification", () => {
    expect(parseLegacyCommand(["fetch-checkpoint", "--out", "c"])).toEqual({ kind: "fetch-checkpoint", out: "c" });
    expect(parseLegacyCommand(["fetch-checkpoint", "--out", "c", "--id", "checkpoint-2"])).toEqual({ kind: "fetch-checkpoint", out: "c", id: "checkpoint-2" });
    expect(parseLegacyCommand(["import-postgres", "--source", "local", "--input", "i", "--out", "o"])).toEqual({ kind: "import-postgres", source: "local", input: "i", out: "o" });
    expect(parseLegacyCommand(["import-postgres", "--source", "checkpoint", "--input", "i", "--out", "o", "--gen-4"])).toEqual({ kind: "import-postgres", source: "checkpoint", input: "i", out: "o", archivalSnapshot: pinnedReviewedSnapshot });
    expect(parseLegacyCommand(["parity", "--source", "checkpoint", "--imported", "o", "--pages-manifest", "p", "--reviewed", "r", "--report", "x"]))
      .toEqual({ kind: "parity", source: "checkpoint", imported: "o", pagesManifest: "p", reviewed: "r", report: "x" });
    expect(parseLegacyCommand(["site-download", "--id", "site-1", "--out", "s"])).toEqual({ kind: "site-download", id: "site-1", out: "s" });
    expect(parseLegacyCommand(["site-download", "--verify", "s"])).toEqual({ kind: "site-verify", directory: "s" });
    expect(parseLegacyCommand(["--help"])).toEqual({ kind: "help" });
  });

  it("parses successor-check and requires two staging databases before reading any input", async () => {
    expect(parseLegacyCommand(["successor-check", "--checkpoint", "c", "--archive", "a"])).toEqual({ kind: "successor-check", checkpoint: "c", archive: "a" });
    expect(parseLegacyCommand(["successor-check", "--checkpoint", "c", "--archive", "a", "--report", "r"])).toEqual({ kind: "successor-check", checkpoint: "c", archive: "a", report: "r" });
    expect(() => parseLegacyCommand(["successor-check", "--checkpoint", "c"])).toThrow(/requires --archive/u);
    expect(() => parseLegacyCommand(["successor-check", "--archive", "a"])).toThrow(/requires --checkpoint/u);
    const args = ["successor-check", "--checkpoint", join(root, "c"), "--archive", join(root, "a")];
    await expect(runLegacyCli(args, {})).rejects.toThrow(/DATABASE_URL is required/u);
    await expect(runLegacyCli(args, { DATABASE_URL: "postgresql://example.test/a" })).rejects.toThrow(/SUCCESSOR_DATABASE_URL is required/u);
  });

  it("resolves the pinned reviewed snapshot from the built location", () => {
    expect(JSON.parse(readFileSync(pinnedReviewedSnapshot, "utf8"))).toMatchObject({ schemaVersion: 2, datasetVersion: expect.any(String) });
  });

  it.each([
    [["import-postgres", "--source", "other", "--input", "i", "--out", "o"], /--source must be checkpoint or local/u],
    [["import-postgres", "--input", "i", "--out", "o"], /requires --source/u],
    [["import-postgres", "--source", "local", "--input", "i", "--out", "o", "--gen-4", "--archival-snapshot", "s"], /not both/u],
    [["parity", "--source", "checkpoint", "--imported", "o"], /requires --pages-manifest/u],
    [["parity", "--source", "local", "--imported", "o", "--pages-manifest", "p"], /not Pages/u],
    [["fetch-checkpoint", "--out", "c", "--token", "secret"], /Unknown option --token/u],
    [["fetch-checkpoint", "--out"], /Missing value for --out/u],
    [["site-download", "--verify", "s", "--id", "x"], /does not accept other options/u],
    [["publish"], /Unknown legacy command/u],
  ])("rejects %j", (argv, message) => {
    expect(() => parseLegacyCommand(argv)).toThrow(message);
  });

  it("reads the token only from the environment of the current run", async () => {
    vi.stubEnv("RIFTVERSUS_DATA_TOKEN", "from-the-parent-process");
    await expect(runLegacyCli(["fetch-checkpoint", "--out", join(root, "c")], { DATA_REPOSITORY: "owner/archive" })).rejects.toThrow(/RIFTVERSUS_DATA_TOKEN is required to fetch a checkpoint/u);
    await expect(runLegacyCli(["site-download", "--id", "site-1", "--out", join(root, "s")], { RIFTVERSUS_DATA_TOKEN: "t" })).rejects.toThrow(/DATA_REPOSITORY is required/u);
    await expect(runLegacyCli(["import-postgres", "--source", "local", "--input", "i", "--out", "o"], { RIFTVERSUS_DATA_TOKEN: "t" })).rejects.toThrow(/DATABASE_URL is required/u);
  });
});

/** 歷史（sequence 1）與最新（sequence 2）兩份已發布的 checkpoint。 */
async function publishedCheckpoints(): Promise<FakeReleaseStore> {
  const releaseStore = new FakeReleaseStore();
  const store = createFilesystemObjectStore(join(root, "store"));
  const bytes = new TextEncoder().encode("checkpoint object");
  await store.putImmutable({ key: "sources/fixture/object", bytes, checksum: digest(bytes), contentType: "application/json" });
  for (const sequence of [1, 2]) {
    const directory = join(root, `local-${sequence}`);
    await createCheckpoint({
      directory, databaseDump: new TextEncoder().encode(`dump ${sequence}`), store, id: `checkpoint-${sequence}`, parentId: sequence === 1 ? null : "checkpoint-1",
      sequence, codeSha: "a".repeat(40), objects: [{ key: "sources/fixture/object", checksum: digest(bytes), contentType: "application/json", byteSize: bytes.byteLength }],
    });
    await publishCheckpoint({ directory, releaseStore, targetCommitish: "main", validateRestore: async () => undefined });
  }
  return releaseStore;
}

describeSqlite("legacy fetch-checkpoint", () => {
  // hook 必須寫在 gate 之內
  beforeEach(createRoot);
  afterEach(removeRoot);
  it("selects the latest checkpoint by default and the historical one by --id, verifying both", async () => {
    const releaseStore = await publishedCheckpoints();
    const latest = await fetchCheckpoint({ releaseStore, directory: join(root, "latest") });
    expect(latest).toMatchObject({ status: "fetched", checkpointId: "checkpoint-2", sequence: 2, parent: "checkpoint-1", selection: "latest", objects: 1 });
    expect(latest.manifestSha256).toBe(digest(await readFile(join(root, "latest", "manifest.json"))));
    const historical = await fetchCheckpoint({ releaseStore, id: "checkpoint-1", directory: join(root, "historical") });
    expect(historical).toMatchObject({ checkpointId: "checkpoint-1", sequence: 1, parent: null, selection: "id" });
    expect(await readFile(join(root, "historical", "database.dump"), "utf8")).toBe("dump 1");
  });

  it("fails on an unknown --id or a broken lineage before the requested sequence", async () => {
    const releaseStore = await publishedCheckpoints();
    await expect(fetchCheckpoint({ releaseStore, id: "checkpoint-9", directory: join(root, "missing") })).rejects.toThrow("Published checkpoint does not exist: checkpoint-9");
    releaseStore.remove("checkpoint-1");
    await expect(fetchCheckpoint({ releaseStore, id: "checkpoint-2", directory: join(root, "broken") })).rejects.toThrow("Checkpoint lineage is broken before sequence 1.");
    await expect(fetchCheckpoint({ releaseStore, directory: join(root, "broken-latest") })).rejects.toThrow(/lineage/u);
  });
});

describeSqlite("legacy gen-4 input check", () => {
  // hook 必須寫在 gate 之內
  beforeEach(createRoot);
  afterEach(removeRoot);
  it("fails before archival acceptance when the converted dataset version differs from the snapshot", async () => {
    const rows = JSON.parse(readFileSync(join(fixture, "canonical-rows.json"), "utf8")) as LegacyRows;
    const canonical = await writeSqliteCanonical(join(root, "canonical.sqlite"), rows, { allocatePublicIds: false });
    await expect(assertGen4DatasetVersion(canonical, join(fixture, "reviewed-snapshot.json"))).resolves.toEqual({ datasetVersion: "synthetic-gen-4" });
    const snapshot = JSON.parse(readFileSync(join(fixture, "reviewed-snapshot.json"), "utf8")) as Record<string, unknown>;
    const other = join(root, "other-snapshot.json");
    await writeFile(other, JSON.stringify({ ...snapshot, datasetVersion: "leaguepedia-other" }));
    await expect(assertGen4DatasetVersion(canonical, other)).rejects.toThrow(/gen-4 input check failed: .* synthetic-gen-4 does not match .* leaguepedia-other; do not run acceptance:archival/u);
  });
});

const projection: Omit<PublicSnapshot, "snapshotId"> = {
  schemaVersion: 1,
  dataset: { version: "legacy-site", lastSuccessfulSyncAt: "2026-01-01T00:00:00.000Z", coverage: { from: "2024-01-01", to: "2025-12-31" } },
  coverageWarnings: [],
  entities: [{ id: "00000000-0000-4000-8000-000000000001", kind: "player", displayName: "Fixture Player", mediaUrl: `presentation/${digest("<svg></svg>")}.svg`,
    canonicalName: "fixture-player", slug: "fixture-player", aliases: [], avatarLabel: "FP", retainedObjectKey: null }],
  series: [], freshness: [], attribution: [],
};

describeSqlite("legacy site-download", () => {
  // hook 必須寫在 gate 之內
  beforeEach(createRoot);
  afterEach(removeRoot);
  it("downloads and verifies an archived site, then rejects a tampered file", async () => {
    const site = join(root, "built");
    await mkdir(join(site, "presentation"), { recursive: true });
    await writeFile(join(site, "index.html"), "<!doctype html><title>RiftVersus</title>");
    await writeFile(join(site, "presentation", `${digest("<svg></svg>")}.svg`), "<svg></svg>");
    const snapshot = await writeSnapshotData(site, projection);
    const bundle = await buildSiteBundle({ directory: site, siteId: "site-legacy-1", codeSha: "a".repeat(40), checkpointId: "checkpoint-1", snapshotId: snapshot.snapshotId });
    const releaseStore = new FakeReleaseStore();
    await publishSiteBundle({ bundle, releaseStore, targetCommitish: "main" });

    const out = join(root, "archive");
    await expect(downloadArchivedSite({ releaseStore, tag: "site-legacy-1", directory: out })).resolves.toMatchObject({ status: "verified", siteId: "site-legacy-1", checkpointId: "checkpoint-1", snapshotId: snapshot.snapshotId });
    await expect(verifyArchivedSite(out)).resolves.toMatchObject({ status: "verified" });

    await appendFile(join(out, "site", "index.html"), "<!-- tampered -->");
    await expect(verifyArchivedSite(out)).rejects.toThrow("Archived site file checksum mismatch: index.html");
  });
});
