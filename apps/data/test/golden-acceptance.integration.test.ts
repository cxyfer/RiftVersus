import { cp, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { compareHeadToHead, createDb, createPostgresCanonicalRepository, findAcceptanceDatasetEvidence, findMediaObjectMetadataByKey, findSourceObjectMetadataByKey, getAvatarIdentity } from "@riftversus/database";
import { createFilesystemObjectStore } from "@riftversus/sync";
import { beforeAll, describe, expect, it } from "vitest";

import type { GoldenDataset } from "../../../packages/database/test/golden/cases.js";
import { syntheticRows, type GoldenRows } from "../../../packages/database/test/golden/fixture.js";
import { assertOnlyFixtureValues, createGoldenSchema, verifyGoldenFiles, type GoldenSchema } from "../../../packages/database/test/golden/harness.js";
import { serializeGolden } from "../../../packages/database/test/golden/serialize.js";
import { verifyAcceptanceSnapshot, type AcceptanceVerificationDependencies } from "../src/acceptance.js";
import { generateCanonicalAvatar } from "../src/avatar.js";
import { verifyCurrentSnapshot } from "../src/current-snapshot-acceptance.js";
import { exportPublicSnapshot } from "../src/export-snapshot.js";
import { approvedEndpoint, archivalCases, currentCases, orderArchivalResult, type ReviewedInput } from "./golden/cases.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const describeWithDatabase = databaseUrl ? describe : describe.skip;
const directory = fileURLToPath(new URL("./golden", import.meta.url));
const databaseGolden = fileURLToPath(new URL("../../../packages/database/test/golden", import.meta.url));
const objectsDirectory = join(databaseGolden, "objects");

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8")) as T;
}

async function loadDatasets(): Promise<Record<GoldenDataset, GoldenRows>> {
  return { synthetic: syntheticRows, "leaguepedia-small": await readJson<GoldenRows>(join(databaseGolden, "leaguepedia-small.rows.json")) };
}

const readReviewed = (file: "current-reviewed.json" | "archival-reviewed.json") => readJson<ReviewedInput>(join(directory, file));

function archivalDependencies({ db }: GoldenSchema): AcceptanceVerificationDependencies {
  const store = createFilesystemObjectStore(objectsDirectory);
  // 與 acceptance-cli.ts 的 PG 組合相同
  return {
    approvedLeaguepediaEndpoint: approvedEndpoint,
    maxRawObjectBytes: 1_000_000,
    maxMediaObjectBytes: 10_000_000,
    compare: (query) => compareHeadToHead(query, db),
    getRawObject: (key) => store.get(key),
    getSourceMetadata: (key) => findSourceObjectMetadataByKey(key, db),
    getDatasetEvidence: (version, seriesIds) => findAcceptanceDatasetEvidence(version, seriesIds, db),
    getMediaMetadata: (key) => findMediaObjectMetadataByKey(key, db),
    getAvatarIdentity: (kind, id) => getAvatarIdentity(kind, id, db),
    generateAvatar: generateCanonicalAvatar,
  };
}

async function generate(url: string, reverse: boolean): Promise<Map<string, string>> {
  const root = await mkdtemp(join(tmpdir(), "riftversus-golden-acceptance-"));
  const schemas = new Map<GoldenDataset, GoldenSchema>();
  const exports = new Map<GoldenDataset, string>();
  try {
    const store = createFilesystemObjectStore(objectsDirectory);
    for (const [name, rows] of Object.entries(await loadDatasets()) as Array<[GoldenDataset, GoldenRows]>) {
      const schema = await createGoldenSchema(url, rows, { reverse });
      schemas.set(name, schema);
      const target = join(root, `export-${name}`);
      const canonical = createPostgresCanonicalRepository(createDb({ databaseUrl: schema.databaseUrl }));
      try {
        await exportPublicSnapshot({ canonical, directory: target, store });
      } finally {
        await canonical.close();
      }
      exports.set(name, target);
    }

    const current = [];
    for (const item of currentCases) {
      const caseDirectory = join(root, item.name);
      await cp(exports.get(item.dataset)!, caseDirectory, { recursive: true });
      await item.snapshot?.(caseDirectory);
      const base = await readReviewed("current-reviewed.json");
      const reviewed = item.reviewed === undefined ? base : item.reviewed(base);
      const reviewedPath = join(caseDirectory, "reviewed.json");
      if (reviewed !== null) await writeFile(reviewedPath, JSON.stringify(reviewed));
      const canonical = createPostgresCanonicalRepository(createDb({ databaseUrl: schemas.get(item.dataset)!.databaseUrl }));
      try {
        const result = await verifyCurrentSnapshot({
          canonical, directory: caseDirectory, reviewedPath,
          store: item.store?.(store) ?? store, approvedLeaguepediaEndpoint: approvedEndpoint,
        });
        current.push({ name: item.name, result });
      } finally {
        await canonical.close();
      }
    }

    const archival = [];
    for (const item of archivalCases) {
      const base = await readReviewed("archival-reviewed.json");
      const dependencies = archivalDependencies(schemas.get(item.dataset)!);
      const result = await verifyAcceptanceSnapshot(item.input?.(base) ?? base, item.dependencies?.(dependencies) ?? dependencies);
      archival.push({ name: item.name, result: orderArchivalResult(result) });
    }

    const options = { temporaryDirectories: [root] };
    return new Map([
      ["current-acceptance.json", serializeGolden(current, options)],
      ["archival-acceptance.json", serializeGolden(archival, options)],
    ]);
  } finally {
    for (const schema of schemas.values()) await schema.drop();
    await rm(root, { recursive: true, force: true });
  }
}

interface FrozenCase { name: string; result: { status: string; blockers: string[] } }

describeWithDatabase("PostgreSQL golden acceptance", () => {
  let first: Map<string, string>;
  let second: Map<string, string>;

  beforeAll(async () => {
    first = await generate(databaseUrl!, false);
    // 第二次使用新的暫存目錄與新的 schema，並以相反順序插入列
    second = await generate(databaseUrl!, true);
  }, 120_000);

  it("stores exactly the objects referenced by both datasets with matching metadata", async () => {
    const store = createFilesystemObjectStore(objectsDirectory);
    const referenced = new Set<string>();
    for (const rows of Object.values(await loadDatasets())) {
      for (const item of [...rows.source_objects, ...rows.media_objects]) {
        referenced.add(item.object_key);
        expect(await store.head(item.object_key), item.object_key)
          .toEqual({ checksum: item.checksum, contentType: item.content_type, byteSize: Number(item.byte_size) });
      }
    }
    const stored = (await readdir(objectsDirectory, { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile() && entry.name === "body")
      .map((entry) => relative(objectsDirectory, entry.parentPath).split(sep).join("/"));
    expect(stored.sort()).toEqual([...referenced].sort());
  });

  it("reproduces both verifier verdicts byte for byte from independent schemas and directories", async () => {
    await verifyGoldenFiles(directory, first, second);
    expect((await readdir(directory)).filter((file) => file.endsWith(".json")).sort())
      .toEqual([...first.keys(), "archival-reviewed.json", "current-reviewed.json"].sort());
  });

  it.each(["current-acceptance.json", "archival-acceptance.json"])("freezes one ready verdict and blocked verdicts in %s", (file) => {
    const cases = JSON.parse(first.get(file)!) as FrozenCase[];
    expect(cases.find((item) => item.name === "ready")?.result).toMatchObject({ status: "ready", blockers: [] });
    for (const item of cases.filter((entry) => entry.name !== "ready")) {
      expect(item.result.status, item.name).toBe("blocked");
      expect(item.result.blockers.length, item.name).toBeGreaterThan(0);
    }
  });

  it("only emits identifiers and times defined by the fixtures", async () => {
    const reviewed = [await readReviewed("current-reviewed.json"), await readReviewed("archival-reviewed.json")];
    assertOnlyFixtureValues(first, Object.values(await loadDatasets()), reviewed);
    expect([...first.values()].join("")).not.toContain(`${tmpdir()}${sep}`);
  });
});
