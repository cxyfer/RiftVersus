// archival acceptance 指令（P1 計畫任務 8a、R-DATA-43「PR CI」）：不需要任何 PostgreSQL 服務；PG 的 createDb 一被呼叫就失敗。
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { createDb } from "@riftversus/database";
import { createSqliteCanonicalRepository, type LegacyRows } from "@riftversus/database/sqlite";
import { createFilesystemObjectStore } from "@riftversus/sync";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type { GoldenDataset } from "../../../packages/database/test/golden/cases.js";
import { syntheticRows, type GoldenRows } from "../../../packages/database/test/golden/fixture.js";
import { serializeGolden } from "../../../packages/database/test/golden/serialize.js";
import { describeSqlite } from "../../../packages/database/test/support/sqlite-suite.js";
import { archivalVerificationDependencies, runDataAcceptanceCheck } from "../src/acceptance-cli.js";
import { verifyAcceptanceSnapshot } from "../src/acceptance.js";
import { syntheticFixtureDirectory } from "../src/archival-acceptance-config.js";
import { verifyCurrentSnapshot } from "../src/current-snapshot-acceptance.js";
import { exportPublicSnapshot } from "../src/export-snapshot.js";
import { approvedEndpoint, archivalCases, orderArchivalResult, type ReviewedInput } from "./golden/cases.js";
import { fileSha256, writeSqliteCanonical } from "./support/sqlite-canonical.js";

vi.mock("@riftversus/database", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@riftversus/database")>();
  return { ...actual, createDb: vi.fn(() => { throw new Error("PostgreSQL must not be used."); }) };
});

const goldenDirectory = fileURLToPath(new URL("./golden", import.meta.url));
const databaseGolden = fileURLToPath(new URL("../../../packages/database/test/golden", import.meta.url));
const pinnedSnapshot = fileURLToPath(new URL("../../../data/acceptance/leaguepedia-t1-lpl-worlds-bo5.json", import.meta.url));
const fixtureFile = (...segments: string[]) => join(syntheticFixtureDirectory, ...segments);
const sha256 = (value: Uint8Array) => createHash("sha256").update(value).digest("hex");

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8")) as T;
}

async function editJson<T>(path: string, edit: (value: T) => void): Promise<void> {
  const value = await readJson<T>(path);
  edit(value);
  await writeFile(path, JSON.stringify(value));
}

interface Reviewed {
  datasetVersion: string;
  sources: Array<{ objectKey: string }>;
  expected: { media: { left: { retainedPreference: { checksum: string } } } };
}

const reviewed = await readJson<Reviewed>(fixtureFile("reviewed-snapshot.json"));
const sourceKey = reviewed.sources[0]!.objectKey;
const logoKey = `media/${reviewed.expected.media.left.retainedPreference.checksum}.png`;

/** 改寫來源物件的位元組（長度不變）。 */
async function tamperSourceBody(directory: string): Promise<Buffer> {
  const path = join(directory, "objects", sourceKey, "body");
  const body = Buffer.from((await readFile(path, "utf8")).replace("query:mediawiki:0:synthetic-reviewed", "query:mediawiki:0:synthetic-tampered"));
  await writeFile(path, body);
  return body;
}

const tamperings: Array<{ name: string; tamper(directory: string): Promise<unknown>; blockers: string[] }> = [
  {
    name: "source object bytes",
    // metadata 一起改，讓物件庫的自我檢查通過，由驗收規則發現 checksum 不符
    tamper: async (directory) => {
      const body = await tamperSourceBody(directory);
      await editJson<{ checksum: string }>(join(directory, "objects", sourceKey, "metadata.json"), (metadata) => { metadata.checksum = sha256(body); });
    },
    blockers: [`Immutable raw object checksum mismatch for ${sourceKey}.`],
  },
  {
    name: "source object bytes with stale object metadata",
    tamper: tamperSourceBody,
    blockers: [expect.stringContaining(`Immutable raw object verification failed for ${sourceKey}: `) as string],
  },
  {
    name: "source_objects checksum",
    tamper: (directory) => editJson<{ source_objects: Array<{ object_key: string; checksum: string }> }>(join(directory, "canonical-rows.json"), (rows) => {
      rows.source_objects.find((item) => item.object_key === sourceKey)!.checksum = "0".repeat(64);
    }),
    blockers: [`Immutable raw object lacks registered PostgreSQL source provenance for ${sourceKey}.`],
  },
  {
    name: "a missing media object",
    tamper: (directory) => rm(join(directory, "objects", logoKey), { recursive: true }),
    blockers: ["Canonical media object is missing for left."],
  },
  {
    name: "the reviewed dataset version",
    tamper: (directory) => editJson<Reviewed>(join(directory, "reviewed-snapshot.json"), (value) => { value.datasetVersion = "synthetic-gen-5"; }),
    blockers: ["Canonical dataset version does not match the reviewed snapshot.", "Canonical dataset version has no PostgreSQL publication evidence."],
  },
];

const convertedArguments = (canonical: string) =>
  ["--canonical", canonical, "--objects", fixtureFile("objects"), "--snapshot", fixtureFile("reviewed-snapshot.json")];
const convertedEnvironment = { LEAGUEPEDIA_ENDPOINT: approvedEndpoint };

// 在開啟 canonical 之前就結束的案例，所有 Node 版本都執行；canonical 只是占位檔
describe("archival acceptance CLI configuration", () => {
  let root: string;
  let sequence = 0;
  let canonicalPath: string;
  const nextPath = (suffix: string) => join(root, `${(sequence += 1)}-${suffix}`);

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "riftversus-acceptance-cli-config-"));
    canonicalPath = nextPath("placeholder.sqlite");
    await writeFile(canonicalPath, "not a database");
  });
  afterEach(() => expect(createDb).not.toHaveBeenCalled());
  afterAll(() => rm(root, { recursive: true, force: true }));

  it("keeps every committed fixture file bound to its checksum", async () => {
    const files = (await readdir(syntheticFixtureDirectory, { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => relative(syntheticFixtureDirectory, join(entry.parentPath, entry.name)).split(sep).join("/"))
      .filter((file) => file !== "README.md").sort();
    const manifest = await readJson<{ files: Record<string, string> }>(fixtureFile("fixture.json"));
    expect(manifest.files).toEqual(Object.fromEntries(files.filter((file) => file !== "fixture.json").map((file) => [file, fileSha256(fixtureFile(file))])));
    const readme = await readFile(fixtureFile("README.md"), "utf8");
    for (const file of files) expect(readme).toContain(`| \`${file}\` | \`${fileSha256(fixtureFile(file))}\` |`);
  });

  it.each<{ name: string; argv(canonical: string, missing: string): string[]; env?: Record<string, string>; reason: string }>([
    { name: "--canonical without --objects", argv: (canonical) => ["--canonical", canonical], reason: "requires both --canonical and --objects" },
    { name: "--objects without --canonical", argv: () => ["--objects", fixtureFile("objects")], reason: "requires both --canonical and --objects" },
    { name: "a positional argument", argv: () => [fixtureFile("reviewed-snapshot.json")], reason: "Unknown acceptance argument" },
    { name: "a repeated argument", argv: (canonical) => [...convertedArguments(canonical), "--canonical", canonical], reason: "Duplicate acceptance argument" },
    { name: "a missing endpoint", argv: convertedArguments, env: {}, reason: "LEAGUEPEDIA_ENDPOINT is required" },
    { name: "an invalid endpoint", argv: convertedArguments, env: { LEAGUEPEDIA_ENDPOINT: "http://lol.fandom.com/api.php" }, reason: "clean HTTPS MediaWiki API URL" },
    { name: "an invalid byte ceiling", argv: convertedArguments, env: { ...convertedEnvironment, LEAGUEPEDIA_MAX_BYTES: "0" }, reason: "Too small" },
    { name: "a canonical file that does not exist", argv: (_canonical, missing) => convertedArguments(missing), reason: "ENOENT" },
    { name: "an objects directory that does not exist", argv: (canonical, missing) => ["--canonical", canonical, "--objects", missing, "--snapshot", fixtureFile("reviewed-snapshot.json")], reason: "ENOENT" },
  ])("reports $name as blocked runtime configuration", async ({ argv, env, reason }) => {
    const missing = nextPath("missing");

    const result = await runDataAcceptanceCheck(argv(canonicalPath, missing), env ?? convertedEnvironment);

    expect(result).toEqual({ status: "blocked", blockers: [expect.stringMatching(/runtime configuration/iu)] });
    expect(result.blockers[0]).toContain(reason);
    expect(existsSync(missing)).toBe(false);
  });

  it("refuses a canonical file that still has a write-ahead log", async () => {
    const copy = nextPath("unfinalized.sqlite");
    await cp(canonicalPath, copy);
    await writeFile(`${copy}-wal`, "pending");

    const result = await runDataAcceptanceCheck(convertedArguments(copy), convertedEnvironment);

    expect(result).toEqual({ status: "blocked", blockers: [expect.stringMatching(/runtime configuration.*-wal/iu)] });
  });
});

describeSqlite("archival acceptance CLI", () => {
  let root: string;
  let sequence = 0;
  let canonicalPath: string;
  const nextPath = (suffix: string) => join(root, `${(sequence += 1)}-${suffix}`);
  const fixtureRows = () => readJson<LegacyRows>(fixtureFile("canonical-rows.json"));

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "riftversus-acceptance-cli-"));
    canonicalPath = await writeSqliteCanonical(nextPath("canonical.sqlite"), await fixtureRows(), { allocatePublicIds: false });
  });
  afterEach(() => expect(createDb).not.toHaveBeenCalled());
  afterAll(() => rm(root, { recursive: true, force: true }));

  it("returns ready from the synthetic fixture without any PostgreSQL or sync setting", async () => {
    const result = await runDataAcceptanceCheck([], {});

    expect(result).toMatchObject({ status: "ready", blockers: [], observed: { datasetVersion: reviewed.datasetVersion } });
    expect(result.input).toEqual({
      kind: "synthetic",
      canonicalSha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
      snapshotSha256: fileSha256(fixtureFile("reviewed-snapshot.json")),
    });
  });

  it("ships public IDs for every subject so a read-only export succeeds", async () => {
    const rows = await fixtureRows();
    const canonical = createSqliteCanonicalRepository({ path: canonicalPath, mode: "readonly" });
    try {
      const projection = await canonical.exportSnapshotFacts();
      expect(projection.entities.length).toBeGreaterThan(0);
    } finally {
      await canonical.close();
    }
    expect(rows.entity_public_ids).toHaveLength(rows.entities.length);
    expect(rows.team_era_public_ids).toHaveLength(rows.team_eras.length);
  });

  it("passes the current snapshot acceptance with the same reviewed file", async () => {
    const store = createFilesystemObjectStore(fixtureFile("objects"));
    const directory = nextPath("artifact");
    const canonical = createSqliteCanonicalRepository({ path: canonicalPath, mode: "readonly" });
    try {
      await exportPublicSnapshot({ canonical, directory, store });
      await expect(verifyCurrentSnapshot({ canonical, directory, store, reviewedPath: fixtureFile("reviewed-snapshot.json"), approvedLeaguepediaEndpoint: approvedEndpoint }))
        .resolves.toEqual({ status: "ready", blockers: [] });
    } finally {
      await canonical.close();
    }
  });

  it.each(tamperings)("blocks tampered $name", async ({ tamper, blockers }) => {
    const directory = nextPath("fixture");
    await cp(syntheticFixtureDirectory, directory, { recursive: true });
    await tamper(directory);

    const result = await runDataAcceptanceCheck([], {}, directory);

    expect(result.status).toBe("blocked");
    expect(result.blockers).toEqual(expect.arrayContaining(blockers));
    expect(result.input?.kind).toBe("synthetic");
  });

  it("accepts a converted checkpoint file without creating or changing it", async () => {
    const checksum = fileSha256(canonicalPath);

    const result = await runDataAcceptanceCheck(convertedArguments(canonicalPath), convertedEnvironment);

    expect(result).toMatchObject({ status: "ready", blockers: [] });
    expect(result.input).toEqual({ kind: "gen-4", canonicalSha256: checksum, snapshotSha256: fileSha256(fixtureFile("reviewed-snapshot.json")) });
    expect(fileSha256(canonicalPath)).toBe(checksum);
    expect(existsSync(`${canonicalPath}-wal`)).toBe(false);
    expect(existsSync(`${canonicalPath}-shm`)).toBe(false);
  });

  it("defaults to the pinned reviewed snapshot for a converted checkpoint", async () => {
    const result = await runDataAcceptanceCheck(["--canonical", canonicalPath, "--objects", fixtureFile("objects")], convertedEnvironment);

    // synthetic 資料不可能通過真實 checkpoint 的 reviewed 檔
    expect(result.status).toBe("blocked");
    expect(result.input?.snapshotSha256).toBe(fileSha256(pinnedSnapshot));
  });

  it("applies LEAGUEPEDIA_MAX_BYTES to a converted checkpoint", async () => {
    const result = await runDataAcceptanceCheck(convertedArguments(canonicalPath), { ...convertedEnvironment, LEAGUEPEDIA_MAX_BYTES: "10" });

    expect(result.blockers).toContain(`Immutable raw object verification failed for ${sourceKey}: Immutable raw object exceeds 10 bytes.`);
  });

  it("reproduces the frozen archival acceptance verdicts byte for byte", async () => {
    const store = createFilesystemObjectStore(join(databaseGolden, "objects"));
    const datasets: Record<GoldenDataset, GoldenRows> = {
      synthetic: syntheticRows,
      "leaguepedia-small": await readJson<GoldenRows>(join(databaseGolden, "leaguepedia-small.rows.json")),
    };
    const canonicals = new Map<GoldenDataset, string>();
    for (const [name, rows] of Object.entries(datasets) as Array<[GoldenDataset, GoldenRows]>) {
      canonicals.set(name, await writeSqliteCanonical(nextPath(`${name}.sqlite`), rows, { allocatePublicIds: true }));
    }

    const verdicts = [];
    for (const item of archivalCases) {
      const base = await readJson<ReviewedInput>(join(goldenDirectory, "archival-reviewed.json"));
      const canonical = createSqliteCanonicalRepository({ path: canonicals.get(item.dataset)!, mode: "readonly" });
      try {
        // 與指令相同的組合；上限同 PG golden
        const dependencies = archivalVerificationDependencies(canonical, store, { approvedLeaguepediaEndpoint: approvedEndpoint, maxRawObjectBytes: 1_000_000 });
        const result = await verifyAcceptanceSnapshot(item.input?.(base) ?? base, item.dependencies?.(dependencies) ?? dependencies);
        verdicts.push({ name: item.name, result: orderArchivalResult(result) });
      } finally {
        await canonical.close();
      }
    }

    expect(serializeGolden(verdicts)).toBe(await readFile(join(goldenDirectory, "archival-acceptance.json"), "utf8"));
  }, 60_000);
});
