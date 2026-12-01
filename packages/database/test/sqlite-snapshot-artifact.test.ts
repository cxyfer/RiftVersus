// snapshot.integration.test.ts 的 SQLite 對照（§9.1，計畫附錄 B）：以 SQLite canonical 匯出公開成品目錄，
// 重新開啟後的查詢結果與 canonical repository 相同。不需要 PG，P5 刪除 PG 檔後仍可重跑。
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";

import { PublicSnapshotSchema, type ComparisonQuery, type ComparisonResponse, type PublicSnapshot, type ResolvedSubject } from "@riftversus/contracts";
import { compareSqlite, searchSqlite } from "@riftversus/domain";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";

import { writeSnapshotData } from "../../../apps/data/src/export-snapshot.js";
import { openPublicSqlite } from "../../../apps/data/src/sqlite-reader.js";
import type { CanonicalReader } from "../src/port.js";
import { createSqliteCanonicalRepository } from "../src/sqlite/canonical-repository.js";
import { ensurePublicIds } from "../src/sqlite/repositories/public-ids.js";
import { beginSyncRun, publishDataset } from "../src/sqlite/repositories/sync.js";
import { withWriteTransaction } from "../src/sqlite/write-transaction.js";
import { seedIds } from "./fixtures/seed.js";
import { seedSqliteComparisonFixture } from "./fixtures/sqlite-comparison-seed.js";
import { createSqliteSandbox, type SqliteSandbox } from "./support/sqlite-database.js";
import { describeSqlite } from "./support/sqlite-suite.js";

const query = (left: ComparisonQuery["left"], right: ComparisonQuery["right"], extra: Partial<ComparisonQuery> = {}): ComparisonQuery => ({
  left, right, eventCategories: [], leagues: [], bestOf: [], tournamentIds: [], limit: 50, ...extra,
});

function comparisonShape(response: ComparisonResponse) {
  return {
    subjects: response.subjects,
    seriesSummary: response.seriesSummary,
    gameSummary: response.gameSummary,
    rows: response.rows.map(({ id, date, event, bestOf, leftName, rightName, leftScore, rightScore, winner }) => ({ id, date, event, bestOf, leftName, rightName, leftScore, rightScore, winner })),
    coverageWarnings: response.coverageWarnings,
    mediaUrls: response.mediaUrls,
    dataset: {
      version: response.dataset.version,
      lastSuccessfulSyncAt: response.dataset.lastSuccessfulSyncAt,
      coverage: response.dataset.coverage,
    },
  };
}

function subjectShape(subject: ResolvedSubject) {
  return {
    kind: subject.kind,
    id: subject.id,
    ...(subject.teamEraId === undefined ? {} : { teamEraId: subject.teamEraId }),
    displayName: subject.displayName,
    ...(subject.realName === undefined ? {} : { realName: subject.realName }),
    ...(subject.eraLabel === undefined ? {} : { eraLabel: subject.eraLabel }),
    mediaUrl: subject.mediaUrl,
  };
}

describeSqlite("sqlite public snapshot parity", () => {
  let sandbox: SqliteSandbox;
  let template: string;
  let canonical: CanonicalReader;
  let snapshot: PublicSnapshot;
  let sqlite: Awaited<ReturnType<typeof openPublicSqlite>>;

  beforeAll(async () => {
    sandbox = createSqliteSandbox("snapshot-artifact");
    template = await sandbox.build(async (db) => {
      await seedSqliteComparisonFixture(db);
      // 公開成品要求每個保留的媒體都有權利證據
      await db.updateTable("media_assets").set({ license: "CC BY-SA 4.0", attribution: "RiftVersus fixture contributors" }).execute();
      const run = await beginSyncRun({ provider: "fixture", mode: "sync", parserVersion: "test" }, db);
      await publishDataset({ syncRunId: run.id, version: "fixture-publication", coverage: [] }, db);
      await withWriteTransaction(db, (trx) => ensurePublicIds(trx));
    });
  });

  beforeEach(async () => {
    canonical = createSqliteCanonicalRepository({ path: sandbox.copy(template), mode: "readonly" });
    const directory = await mkdtemp(join(sandbox.directory, "artifact-"));
    snapshot = PublicSnapshotSchema.parse(await writeSnapshotData(directory, await canonical.exportSnapshotFacts()));
    sqlite = await openPublicSqlite(directory);
  });

  afterEach(async () => {
    sqlite.close();
    await canonical.close();
  });

  afterAll(() => sandbox?.dispose());

  it("exports a schema-valid projection and preserves the SQL dataset identity", () => {
    expect(snapshot.schemaVersion).toBe(1);
    expect(snapshot.snapshotId).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(snapshot.dataset.version).toBe("fixture-publication");
    expect(snapshot.dataset.coverage).toEqual({ from: "1970-01-01", to: "1970-01-01" });
    expect(Number.isNaN(Date.parse(snapshot.dataset.lastSuccessfulSyncAt))).toBe(false);
    expect(snapshot.series.map((item) => item.id)).toEqual([seedIds.changedSeries, seedIds.sktSeries, seedIds.t1Series].sort());
  });

  /** 成品與 canonical repository 對同一查詢的結果相同。 */
  async function expectParity(input: ComparisonQuery) {
    const [canonicalResponse, artifactResponse] = await Promise.all([
      canonical.compareHeadToHead(input),
      compareSqlite(sqlite.executor, input, snapshot.snapshotId),
    ]);
    expect(comparisonShape(artifactResponse)).toEqual(comparisonShape(canonicalResponse));
    return canonicalResponse;
  }

  it("matches SQL comparison semantics for players, regions, teams, and exact team eras", async () => {
    const subjects: ComparisonQuery["left"][] = [{ kind: "team", id: seedIds.t1 }, { kind: "player", id: seedIds.faker }, { kind: "region", id: seedIds.lck }];
    const opponents: ComparisonQuery["right"][] = [{ kind: "team", id: seedIds.weibo }, { kind: "player", id: seedIds.xiaohu }, { kind: "region", id: seedIds.lpl }];
    for (const left of subjects) for (const right of opponents) {
      expect((await expectParity(query(left, right))).rows.length).toBeGreaterThan(0);
    }
    for (const input of [
      query({ kind: "team", id: seedIds.t1, teamEraId: seedIds.sktEra }, { kind: "team", id: seedIds.weibo }),
      query({ kind: "team", id: seedIds.t1, teamEraId: seedIds.t1Era }, { kind: "team", id: seedIds.weibo }),
      query({ kind: "team", id: seedIds.weibo }, { kind: "team", id: seedIds.t1, teamEraId: seedIds.t1Era }),
    ]) {
      expect((await expectParity(input)).rows).toHaveLength(1);
    }
  });

  it("matches SQL league, date, and best-of filters", async () => {
    for (const input of [
      query({ kind: "team", id: seedIds.t1 }, { kind: "team", id: seedIds.genG }, { leagues: ["lck"], bestOf: [3] }),
      query({ kind: "team", id: seedIds.t1 }, { kind: "team", id: seedIds.weibo }, { to: "2023-12-31" }),
      query({ kind: "region", id: seedIds.lpl }, { kind: "region", id: seedIds.lck }, { from: "2024-01-01", to: "2024-12-31", tournamentIds: [seedIds.lckTournament] }),
    ]) {
      await expectParity(input);
    }
  });

  it("matches SQL entity search including player real names and historical team eras", async () => {
    const normalize = (entities: readonly ResolvedSubject[]) => entities.map(subjectShape).sort((left, right) => `${left.kind}:${left.id}:${left.teamEraId ?? ""}`.localeCompare(`${right.kind}:${right.id}:${right.teamEraId ?? ""}`));
    for (const term of ["skt", "Faker", "Lee Sang-hyeok", "Weibo", "LCK", "%", "_"]) {
      const [canonicalResponse, artifactResponse] = await Promise.all([canonical.searchEntities({ query: term }), searchSqlite(sqlite.executor, term)]);
      expect(normalize(artifactResponse)).toEqual(normalize(canonicalResponse.entities));
      expect(canonicalResponse.entities.length > 0).toBe(term !== "%" && term !== "_");
    }
  });

  it("walks SQL and snapshot cursors with equal rows and summaries but different cursor bindings", async () => {
    const base = query({ kind: "team", id: seedIds.t1 }, { kind: "team", id: seedIds.weibo }, { limit: 1 });
    let canonicalCursor: string | undefined;
    let artifactCursor: string | undefined;
    let pageCount = 0;
    for (;;) {
      const [canonicalResponse, artifactResponse] = await Promise.all([
        canonical.compareHeadToHead({ ...base, ...(canonicalCursor === undefined ? {} : { cursor: canonicalCursor }) }),
        compareSqlite(sqlite.executor, { ...base, ...(artifactCursor === undefined ? {} : { cursor: artifactCursor }) }, snapshot.snapshotId),
      ]);
      expect(comparisonShape(artifactResponse)).toEqual(comparisonShape(canonicalResponse));
      expect(Boolean(artifactResponse.nextCursor)).toBe(Boolean(canonicalResponse.nextCursor));
      if (pageCount === 0) expect(artifactResponse.nextCursor).not.toBe(canonicalResponse.nextCursor);
      pageCount += 1;
      if (canonicalResponse.nextCursor === undefined || artifactResponse.nextCursor === undefined) break;
      canonicalCursor = canonicalResponse.nextCursor;
      artifactCursor = artifactResponse.nextCursor;
      if (pageCount > 10) throw new Error("Cursor walk did not terminate.");
    }
    expect(pageCount).toBe(2);
  });
});
