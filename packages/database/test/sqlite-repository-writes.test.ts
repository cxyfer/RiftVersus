// 任務 6：SQLite repositories 的寫入路徑（R-DATA-10、R-DATA-14 的 repository 層案例）與搜尋（§7.2 fold）。
// 不需要 PG；每個測試使用獨立的暫存 DB 檔，前置資料以 legacy-row-map 匯入 golden synthetic rows。
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { sql, type Kysely } from "kysely";
import { afterEach, beforeEach, expect, it } from "vitest";

import type { GameFactInput, SeriesFactInput } from "../src/repositories/types.js";
import { authorizeFactMutation } from "../src/sqlite/authorize.js";
import { encodeTimestamp, maxGeneration } from "../src/sqlite/codec.js";
import { createSqliteDb, SqliteScopeError } from "../src/sqlite/db.js";
import { loadLegacyRows, type LegacyRows } from "../src/sqlite/legacy-row-map.js";
import { baselineTables } from "../src/sqlite/migrations/001_baseline.js";
import { migrateSqliteToLatest } from "../src/sqlite/migrator.js";
import { searchEntities } from "../src/sqlite/repositories/entities.js";
import {
  beginSyncRun, completeUnchangedSyncRun, findDatasetVersion, publishDataset, recordInsertAudit, recordSourceObject, recordSourceObjectWithId,
} from "../src/sqlite/repositories/sync.js";
import type { SqliteSchema } from "../src/sqlite/types.js";
import { withWriteTransaction } from "../src/sqlite/write-transaction.js";
import { goldenIds, syntheticRows } from "./golden/fixture.js";
import { describeSqlite } from "./support/sqlite-suite.js";

const provider = "leaguepedia";
const seriesColumns = baselineTables.series_facts.columns.map((column) => column.name);

describeSqlite("sqlite repository writes", () => {
  let directory: string;
  let db: Kysely<SqliteSchema>;
  let sourceObjectId: string;

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), "riftversus-sqlite-writes-"));
    db = createSqliteDb({ path: join(directory, "canonical.sqlite"), mode: "writer" });
    await migrateSqliteToLatest(db);
    await loadLegacyRows(db, syntheticRows as unknown as LegacyRows);
    sourceObjectId = (await recordSourceObjectWithId({
      provider, sourceKey: "r-data-14", sourceUrl: "https://example.test/r-data-14", objectKey: "sources/r-data-14", checksum: "r-data-14", parserVersion: "test",
    }, db)).id;
  });

  afterEach(async () => {
    await db.destroy();
    rmSync(directory, { recursive: true, force: true });
  });

  const publish = async (version: string, extra: Omit<Parameters<typeof publishDataset>[0], "syncRunId" | "version" | "coverage" | "sourceObjectId"> = {}) => {
    const run = await beginSyncRun({ provider, mode: "sync", parserVersion: "test" }, db);
    return publishDataset({ syncRunId: run.id, version, coverage: [], sourceObjectId, ...extra }, db);
  };
  const series = (id: string, overrides: Partial<SeriesFactInput> = {}): SeriesFactInput => ({
    id, provider, sourceKey: `series-${id}`, tournamentId: goldenIds.worlds, playedAt: new Date("2025-01-01T00:00:00Z"), bestOf: 1, completed: true,
    sideATeamId: goldenIds.t1, sideBTeamId: goldenIds.weibo, sideAScore: 1, sideBScore: 0, winnerTeamId: goldenIds.t1, ...overrides,
  });
  const game = (id: string, seriesId: string): GameFactInput => ({
    id, provider, sourceKey: `game-${id}`, seriesId, gameNumber: 1, playedAt: new Date("2025-01-01T00:00:00Z"),
    sideATeamId: goldenIds.t1, sideBTeamId: goldenIds.weibo, winnerTeamId: goldenIds.t1,
  });
  const audits = (factId: string) => db.selectFrom("fact_mutation_audits")
    .select(["fact_table", "source_object_id", "override_application_id", "changed_at", "old_payload", "new_payload"])
    .where("fact_id", "=", factId).orderBy("audit_id").execute();
  const authorizations = (factId: string) => db.selectFrom("fact_mutation_authorizations").select(["state", "provenance_kind", "provenance_id"]).where("fact_id", "=", factId).execute();
  const tableCount = async (table: string) => Number((await sql<{ count: number }>`select count(*) as count from ${sql.table(table)}`.execute(db)).rows[0]!.count);
  const activeAuthorizations = () => db.selectFrom("fact_mutation_authorizations").select("id").where("state", "=", "active").execute();
  const storedPublishedAt = async (version: string) => (await db.selectFrom("dataset_versions").select("published_at").where("version", "=", version).executeTakeFirstOrThrow()).published_at;

  it("records a first-insert audit with an empty old payload and the written columns in trigger encoding", async () => {
    const seriesId = randomUUID();
    const published = await publish("first-insert", { facts: { series: [series(seriesId)] } });
    // 回傳值沿用 PG 形狀
    expect(published.generation).toMatch(/^\d+$/u);
    expect(published.publishedAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u);
    const [audit, ...rest] = await audits(seriesId);
    expect(rest).toEqual([]);
    expect(audit).toMatchObject({ fact_table: "series_facts", source_object_id: sourceObjectId, override_application_id: null, old_payload: "{}" });
    expect(audit!.changed_at).toBe(await storedPublishedAt("first-insert"));
    // 寫入的欄位就是 series_facts 的全部欄位；鍵依欄名排序，值為 SQLite 儲存形式
    const payload = JSON.parse(audit!.new_payload) as Record<string, unknown>;
    expect(Object.keys(payload)).toEqual([...seriesColumns].sort());
    expect(audit!.new_payload).toContain(`"completed":1,`);
    expect(audit!.new_payload).toContain(`"played_at":"2025-01-01T00:00:00.000000Z",`);
    expect(audit!.new_payload).toContain(`"publication_generation":${published.generation},`);
    expect(audit!.new_payload).toContain(`"retired_generation":null,`);
    expect(await authorizations(seriesId)).toEqual([]);
  });

  it("consumes one authorization and leaves one trigger audit per fact when identical facts are published twice", async () => {
    const seriesId = randomUUID(); const gameId = randomUUID();
    const facts = {
      series: [series(seriesId)], games: [game(gameId, seriesId)],
      gamePlayers: [{ gameId, playerEntityId: goldenIds.faker, side: "a" as const, teamEntityId: goldenIds.t1 }],
    };
    const first = await publish("twice-v1", { facts });
    const countsAfterFirst = await Promise.all(["series_facts", "game_facts", "game_players"].map(tableCount));
    const second = await publish("twice-v2", { facts });
    expect(await Promise.all(["series_facts", "game_facts", "game_players"].map(tableCount))).toEqual(countsAfterFirst);
    expect(BigInt(second.generation)).toBe(BigInt(first.generation) + 1n);
    const txNow = await storedPublishedAt("twice-v2");
    for (const factId of [seriesId, gameId]) {
      expect(await authorizations(factId)).toEqual([{ state: "consumed", provenance_kind: "source_object", provenance_id: sourceObjectId }]);
      const [insert, update, ...rest] = await audits(factId);
      expect(rest).toEqual([]);
      expect(insert!.old_payload).toBe("{}");
      // trigger 的 old_payload 與首次插入的 new_payload 逐位元組相同（同一個 json_object 編碼）
      expect(update!.old_payload).toBe(insert!.new_payload);
      expect(update!.changed_at).toBe(txNow);
      const before = JSON.parse(update!.old_payload) as Record<string, unknown>;
      const after = JSON.parse(update!.new_payload) as Record<string, unknown>;
      expect(after).toEqual({ ...before, publication_generation: Number(second.generation) });
    }
    expect(await activeAuthorizations()).toEqual([]);
  });

  it("leaves no authorization for an unchanged repeat in the same batch or for an unchanged sync run", async () => {
    const seriesId = randomUUID();
    await publish("repeat-v1", { facts: { series: [series(seriesId), series(seriesId)] } });
    expect(await authorizations(seriesId)).toEqual([]);
    expect(await audits(seriesId)).toHaveLength(1);
    const before = await Promise.all(["fact_mutation_authorizations", "fact_mutation_audits", "series_facts", "dataset_versions"].map(tableCount));
    const run = await beginSyncRun({ provider, mode: "sync", parserVersion: "test" }, db);
    await completeUnchangedSyncRun({ syncRunId: run.id, version: "repeat-v1" }, db);
    expect(await Promise.all(["fact_mutation_authorizations", "fact_mutation_audits", "series_facts", "dataset_versions"].map(tableCount))).toEqual(before);
    const stored = await db.selectFrom("sync_runs").select(["status", "reused_dataset_version_id", "finished_at"]).where("id", "=", run.id).executeTakeFirstOrThrow();
    expect(stored).toMatchObject({ status: "succeeded", reused_dataset_version_id: (await findDatasetVersion("repeat-v1", db))!.id });
    expect(stored.finished_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/u);
    expect(await activeAuthorizations()).toEqual([]);
  });

  it("keeps the generation sentinel exact between the insert audit and the next trigger audit", async () => {
    const seriesId = randomUUID();
    const values = {
      id: seriesId, provider, source_key: `sentinel-${seriesId}`, tournament_id: goldenIds.worlds, played_at: encodeTimestamp("2025-01-02T00:00:00.000001Z"),
      best_of: 3, completed: 0, side_a_team_id: goldenIds.t1, side_a_era_id: null, side_a_region_id: null, side_b_team_id: goldenIds.weibo,
      side_b_era_id: null, side_b_region_id: null, side_a_score: null, side_b_score: null, winner_team_id: null,
      publication_generation: maxGeneration, retired_generation: null,
    };
    await withWriteTransaction(db, async (trx, { txNow }) => {
      await trx.insertInto("series_facts").values(values).execute();
      await recordInsertAudit(trx, "series_facts", seriesId, Object.keys(values), sourceObjectId, txNow);
    });
    await withWriteTransaction(db, (trx) => authorizeFactMutation(trx, {
      factTable: "series_facts", factId: seriesId, provenanceKind: "source_object", provenanceId: sourceObjectId, values: { publication_generation: 7n },
    }));
    const [insert, update] = await audits(seriesId);
    // 9223372036854775807 經 Number() 會變成 9223372036854775808；payload 必須保留原文
    expect(insert!.new_payload).toContain(`"publication_generation":${maxGeneration},`);
    expect(insert!.new_payload).toContain(`"played_at":"2025-01-02T00:00:00.000001Z",`);
    expect(update!.old_payload).toBe(insert!.new_payload);
    expect(update!.new_payload).toBe(insert!.new_payload.replace(`"publication_generation":${maxGeneration},`, `"publication_generation":7,`));
    const extracted = await sql<{ generation: bigint }>`select json_extract(old_payload, '$.publication_generation') as generation from fact_mutation_audits where fact_id = ${seriesId} and old_payload <> '{}'`.execute(db);
    expect(extracted.rows).toEqual([{ generation: maxGeneration }]);
    // 欄名白名單
    await expect(withWriteTransaction(db, (trx, { txNow }) => recordInsertAudit(trx, "series_facts", seriesId, ["id", "id) from x; --"], sourceObjectId, txNow)))
      .rejects.toThrow(/Unknown series_facts audit columns/u);
  });

  it("audits each retirement in complete scopes and restores a reappearing fact", async () => {
    const scope = { provider, tournamentSourceKey: "worlds", from: "2024-01-01", to: "2025-01-01", status: "complete" as const, unresolvedRows: 0 };
    const inScope = async (table: "series_facts" | "game_facts") => (await sql<{ id: string }>`select fact.id from ${sql.table(table)} as fact
      join ${sql.raw(table === "series_facts" ? "tournaments tournament on tournament.id = fact.tournament_id" : "series_facts series on series.id = fact.series_id join tournaments tournament on tournament.id = series.tournament_id")}
      where fact.provider = ${provider} and tournament.source_key = 'worlds' and fact.played_at >= '2024-01-01' and fact.played_at < '2025-01-01' order by fact.id`.execute(db)).rows.map((row) => row.id);
    const retiredSeries = await inScope("series_facts"); const retiredGames = await inScope("game_facts");
    expect(retiredSeries).toContain(goldenIds.t1Series);
    expect(retiredGames.length).toBeGreaterThan(0);
    const auditsBefore = await tableCount("fact_mutation_audits");
    const partial = await publish("retire-partial", { publicationScopes: [{ ...scope, status: "partial", unresolvedRows: 1 }] });
    expect(await tableCount("fact_mutation_audits")).toBe(auditsBefore);
    const complete = await publish("retire-complete", { publicationScopes: [scope] });
    expect(BigInt(complete.generation)).toBe(BigInt(partial.generation) + 1n);
    // 每個範圍內的 fact 各一筆授權與一筆稽核；範圍外不動
    expect(await tableCount("fact_mutation_audits")).toBe(auditsBefore + retiredSeries.length + retiredGames.length);
    for (const [table, ids] of [["series_facts", retiredSeries], ["game_facts", retiredGames]] as const) {
      const rows = await db.selectFrom(table).select(["id", "retired_generation"]).where("id", "in", ids).execute();
      expect(rows.map((row) => row.retired_generation)).toEqual(ids.map(() => BigInt(complete.generation)));
      for (const id of ids) {
        expect(await authorizations(id)).toContainEqual({ state: "consumed", provenance_kind: "source_object", provenance_id: sourceObjectId });
        const last = (await audits(id)).at(-1)!;
        expect(JSON.parse(last.new_payload)).toMatchObject({ retired_generation: Number(complete.generation) });
        expect(last.changed_at).toBe(await storedPublishedAt("retire-complete"));
      }
    }
    const outside = await db.selectFrom("series_facts").select("retired_generation").where("id", "=", goldenIds.stagedSeries).executeTakeFirstOrThrow();
    expect(outside.retired_generation).toBeNull();
    // 重新出現的 fact 復原
    const original = await db.selectFrom("series_facts").selectAll().where("id", "=", goldenIds.t1Series).executeTakeFirstOrThrow();
    await publish("retire-reappear", { publicationScopes: [scope], facts: { series: [{
      id: original.id, provider: original.provider, sourceKey: original.source_key, tournamentId: original.tournament_id, playedAt: new Date(original.played_at),
      bestOf: original.best_of as 1 | 2 | 3 | 5, completed: original.completed === 1, sideATeamId: original.side_a_team_id, sideAEraId: original.side_a_era_id,
      sideARegionId: original.side_a_region_id, sideBTeamId: original.side_b_team_id, sideBEraId: original.side_b_era_id, sideBRegionId: original.side_b_region_id,
      sideAScore: original.side_a_score, sideBScore: original.side_b_score, winnerTeamId: original.winner_team_id,
    }] } });
    expect((await db.selectFrom("series_facts").select("retired_generation").where("id", "=", goldenIds.t1Series).executeTakeFirstOrThrow()).retired_generation).toBeNull();
    expect(await activeAuthorizations()).toEqual([]);
  });

  it("rejects a repository call that fn left behind with the root db once the scope has rolled back", async () => {
    const input = { provider, sourceKey: "left-behind", sourceUrl: "https://example.test/left-behind", objectKey: "sources/left-behind", checksum: "left-behind", parserVersion: "test" };
    const before = await tableCount("source_objects");
    const release = { resolve: () => undefined as void };
    const arrived = new Promise<void>((resolve) => { release.resolve = resolve; });
    let leaked: Promise<unknown> | undefined;
    await expect(withWriteTransaction(db, () => {
      leaked = arrived.then(() => recordSourceObject(input, db));
      throw new Error("rollback");
    })).rejects.toThrow("rollback");
    release.resolve();
    await expect(leaked).rejects.toThrow(SqliteScopeError);
    expect(await tableCount("source_objects")).toBe(before);
    // 同一個呼叫在範圍外正常執行
    expect(await recordSourceObject(input, db)).toBe("inserted");
  });

  it("rejects U+0000 before writing", async () => {
    const run = await beginSyncRun({ provider, mode: "sync", parserVersion: "test" }, db);
    const before = await tableCount("series_facts");
    await expect(publishDataset({ syncRunId: run.id, version: "nul", coverage: [], sourceObjectId, facts: { series: [series(randomUUID(), { sourceKey: "a\u0000b" })] } }, db))
      .rejects.toThrow(/U\+0000/u);
    await expect(beginSyncRun({ provider, mode: "sync", parserVersion: "a\u0000" }, db)).rejects.toThrow(/U\+0000/u);
    expect(await tableCount("series_facts")).toBe(before);
    expect(await findDatasetVersion("nul", db)).toBeNull();
  });

  it("matches Korean, Chinese, full-width and literal %/_ queries on fold columns", async () => {
    const team = (canonicalName: string) => ({ id: randomUUID(), provider, sourceKeys: [canonicalName], kind: "team" as const, canonicalName, aliases: [] as string[] });
    const korean = team("한화생명e스포츠"); const chinese = team("皇族電子競技俱樂部"); const fullWidth = team("ＦＵＬＬＷＩＤＴＨ Gaming");
    const percent = team("100% Thieves"); const underscore = team("Team_Under"); const plain = team("Percentless Underless");
    const versus = (a: { id: string }, b: { id: string }) => series(randomUUID(), { sideATeamId: a.id, sideBTeamId: b.id, winnerTeamId: a.id });
    await publish("search", {
      dimensions: { entities: [korean, chinese, fullWidth, percent, underscore, plain], regions: [], teamEras: [], tournaments: [] },
      facts: { series: [versus(korean, chinese), versus(fullWidth, percent), versus(underscore, plain)] },
    });
    const found = async (query: string) => (await searchEntities({ query, kinds: ["team"] }, db)).entities.map((entity) => entity.id);
    expect(await found("한화")).toEqual([korean.id]);
    expect(await found("E스포츠")).toEqual([korean.id]);
    expect(await found("電子競技")).toEqual([chinese.id]);
    // NFKC：半形查詢找到全形名稱，全形查詢找到半形名稱
    expect(await found("fullwidth")).toEqual([fullWidth.id]);
    expect(await found("ｔｈｉｅｖｅｓ")).toEqual([percent.id]);
    // % 與 _ 是字面字元，不是萬用字元
    expect(await found("%")).toEqual([percent.id]);
    expect(await found("0% t")).toEqual([percent.id]);
    expect(await found("_")).toEqual([underscore.id]);
    expect(await found("m_u")).toEqual([underscore.id]);
    expect(await found("\\")).toEqual([]);
  });
});
