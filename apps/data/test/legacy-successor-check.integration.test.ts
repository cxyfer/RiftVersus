// successor-check 對真實 PG repository 與 trigger 產生的資料（§9.1「同源後繼判定」；P1 計畫任務 10；需要 PG 17）。
// 由 vitest.legacy.config.ts 收錄。流程：發布初始狀態 → 打包成正式 checkpoint → 同一個 DB 繼續寫入 → 打包成本機封存 →
// 清空兩個 DB → 以 CLI 還原兩邊並判定。
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  beginSyncRun, completeUnchangedSyncRun, createDb, failSyncRun, migrateToLatest, publishDataset, recordSourceObjectWithId,
  type PublishDatasetInput,
} from "@riftversus/database";
import { successorRulesIdentity } from "@riftversus/database/sqlite";
import { createFilesystemObjectStore } from "@riftversus/sync";
import { sql } from "kysely";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import type { SuccessorReport } from "../src/legacy/successor-input.js";
import { packCheckpoint, resetDatabase, runLegacy } from "./support/legacy-postgres.js";

const checkpointUrl = process.env.CHECKPOINT_TEST_SOURCE_DATABASE_URL!;
const localUrl = process.env.CHECKPOINT_TEST_TARGET_DATABASE_URL!;
// trigger 的 to_jsonb 依 session 時區輸出 timestamptz
const offsetUrl = `${checkpointUrl}?options=${encodeURIComponent("-c TimeZone=Asia/Taipei")}`;

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "riftversus-successor-"));
  await resetDatabase(checkpointUrl);
  await resetDatabase(localUrl);
});
afterAll(async () => {
  await resetDatabase(checkpointUrl);
  await resetDatabase(localUrl);
});

type Db = ReturnType<typeof createDb>;

async function withDb<T>(url: string, work: (db: Db) => Promise<T>): Promise<T> {
  const db = createDb({ databaseUrl: url });
  try { return await work(db); } finally { await db.destroy(); }
}

const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");

const regionId = randomUUID(), alpha = randomUUID(), bravo = randomUUID(), one = randomUUID(), two = randomUUID(), three = randomUUID();
const era = randomUUID(), tournamentId = randomUUID();
// 大寫的輸入 UUID 會原樣留在 app 寫的新增 audit
const seriesId = randomUUID(), gameId = randomUUID(), newSeriesId = randomUUID().toUpperCase(), newGameId = randomUUID().toUpperCase();
const identities = "version: 1\nrules: []\n";
const overrideApplications = [{ overrideFile: "data/overrides/identities.yaml", checksum: `sha256:${sha256(identities)}` }];

async function put(key: string, content: string, contentType = "application/json") {
  const bytes = Buffer.from(content);
  await createFilesystemObjectStore(join(root, "objects")).putImmutable({ key, bytes, checksum: sha256(bytes), contentType });
  return { objectKey: key, checksum: sha256(bytes), contentType, byteSize: String(bytes.length) };
}

async function publication(db: Db, version: string, input: Partial<PublishDatasetInput> = {}): Promise<string> {
  const run = await beginSyncRun({ provider: "leaguepedia", mode: "sync", parserVersion: "test" }, db);
  const stored = await put(`sources/${version}`, version);
  const source = await recordSourceObjectWithId({ provider: "leaguepedia", sourceKey: version, sourceUrl: "https://lol.fandom.com/api.php", parserVersion: "test", ...stored }, db);
  await publishDataset({ syncRunId: run.id, version, sourceObjectId: source.id, coverage: [], overrideApplications, ...input }, db);
  return source.id;
}

const entity = (id: string, kind: "team" | "player", name: string, playerId: string | null = null) =>
  ({ id, provider: "leaguepedia", sourceKeys: [name], kind, canonicalName: name, playerId, aliases: [] });
const dimensions = (players = [entity(one, "player", "One", "One"), entity(two, "player", "Two"), entity(three, "player", "Three", "Three")]) => ({
  entities: [entity(alpha, "team", "Alpha"), entity(bravo, "team", "Bravo"), ...players],
  regions: [{ id: regionId, provider: "leaguepedia", sourceKey: "region:LCK", name: "LCK" }],
  teamEras: [{ id: era, provider: "leaguepedia", sourceKey: "Alpha era", teamEntityId: alpha, displayName: "Alpha", regionId, validFrom: "2020-01-01" }],
  tournaments: [{ id: tournamentId, provider: "leaguepedia", sourceKey: "T", name: "Tournament", aliases: [], category: "other" as const }],
});

const series = (id: string, sourceKey: string, playedAt: string) => ({
  id, provider: "leaguepedia", sourceKey, tournamentId, playedAt: new Date(playedAt), bestOf: 1 as const, completed: true,
  sideATeamId: alpha, sideAEraId: era, sideARegionId: regionId, sideBTeamId: bravo, sideAScore: 1, sideBScore: 0, winnerTeamId: alpha,
});
const game = (id: string, sourceKey: string, parent: string, playedAt: string) => ({
  id, provider: "leaguepedia", sourceKey, seriesId: parent, gameNumber: 1, playedAt: new Date(playedAt),
  sideATeamId: alpha, sideAEraId: era, sideARegionId: regionId, sideBTeamId: bravo, winnerTeamId: alpha,
});

async function logo(name: string) {
  const stored = await put(`media/${name}.png`, name, "image/png");
  return { provider: "leaguepedia", sourceUrl: `https://static.wikia.nocookie.net/${name}.png`, attribution: "contributors", license: "CC BY-SA 4.0", entityId: alpha, ...stored };
}

/** 正式 checkpoint 的狀態：含一個稍後完成的 running run。 */
async function publishBase(db: Db): Promise<{ running: string[] }> {
  await migrateToLatest(db);
  await publication(db, "v1", {
    dimensions: dimensions(), media: [await logo("first")],
    facts: {
      series: [series(seriesId, "s1", "2026-06-01T10:00:00Z")], games: [game(gameId, "g1", seriesId, "2026-06-01T10:00:00Z")],
      gamePlayers: [{ gameId, playerEntityId: one, side: "a", teamEntityId: alpha }, { gameId, playerEntityId: two, side: "b", teamEntityId: bravo }],
    },
  });
  const running = [];
  for (let index = 0; index < 2; index += 1) running.push((await beginSyncRun({ provider: "leaguepedia", mode: "sync", parserVersion: "test" }, db)).id);
  return { running };
}

/** 授權修正：generation 不變，只改 played_at（見 migrations.integration.test.ts）。 */
async function authorizedCorrection(db: Db, sourceId: string): Promise<void> {
  const override = (await db.selectFrom("override_applications").select("id").executeTakeFirstOrThrow()).id;
  await db.transaction().execute(async (trx) => {
    await sql`select riftversus_authorize_fact_update('series_facts'::regclass, ${seriesId}::uuid, 'override_application', ${override}::uuid)`.execute(trx);
    await sql`update series_facts set played_at = '2026-06-01 10:00:00.123456+00' where id = ${seriesId}::uuid`.execute(trx);
  });
  // 新增後再修正的 fact，provenance 為 source object
  await db.transaction().execute(async (trx) => {
    await sql`select riftversus_authorize_fact_update('game_facts'::regclass, ${newGameId}::uuid, 'source_object', ${sourceId}::uuid)`.execute(trx);
    await sql`update game_facts set winner_team_id = ${bravo}::uuid where id = ${newGameId}::uuid`.execute(trx);
  });
}

/** checkpoint 之後的合法寫入。 */
async function evolve(db: Db, running: string[]): Promise<void> {
  await failSyncRun({ syncRunId: running[0]!, error: "upstream failed" }, db);
  await completeUnchangedSyncRun({ syncRunId: running[1]!, version: "v1" }, db);
  // 切換 is_current、player_id 補齊、新增 series／game、roster 替換
  await publication(db, "v2", {
    dimensions: dimensions([entity(one, "player", "One", "One"), entity(two, "player", "Two", "Two"), entity(three, "player", "Three", "Three")]),
    media: [await logo("second")],
    facts: {
      series: [series(seriesId, "s1", "2026-06-01T10:00:00Z"), series(newSeriesId, "s2", "2026-06-02T10:00:00.500Z")],
      games: [game(gameId, "g1", seriesId, "2026-06-01T10:00:00Z"), game(newGameId, "g2", newSeriesId, "2026-06-02T10:00:00.500Z")],
      gamePlayers: [{ gameId, playerEntityId: one, side: "a", teamEntityId: alpha }, { gameId, playerEntityId: three, side: "b", teamEntityId: bravo }],
    },
  });
  // 真名採納、再次修改同一 fact、清空 roster、退役範圍內未重新發布的 fact
  const third = await publication(db, "v3", {
    dimensions: dimensions([entity(one, "player", "Real One", "One"), entity(two, "player", "Two", "Two"), entity(three, "player", "Three", "Three")]),
    facts: { series: [series(newSeriesId.toLowerCase(), "s2", "2026-06-03T10:00:00Z")], games: [game(newGameId.toLowerCase(), "g2", newSeriesId.toLowerCase(), "2026-06-03T10:00:00Z")] },
    rosterGameIds: [gameId],
    publicationScopes: [{ provider: "leaguepedia", tournamentSourceKey: "T", from: "2026-01-01", to: "2027-01-01", status: "complete", unresolvedRows: 0 }],
  });
  await authorizedCorrection(db, third);
}

async function archive(): Promise<string> {
  const directory = join(root, "pre-cutover-local-20261201");
  await mkdir(join(directory, "reviewed-inputs/current/data/overrides"), { recursive: true });
  await writeFile(join(directory, "reviewed-inputs/current/data/overrides/identities.yaml"), identities);
  await packCheckpoint({ databaseUrl: checkpointUrl, objects: join(root, "objects"), directory: join(directory, "database"), id: "local-pre-cutover" });
  return directory;
}

async function successorCheck(checkpoint: string, archived: string) {
  await resetDatabase(checkpointUrl);
  await resetDatabase(localUrl);
  const report = join(root, `report-${randomUUID()}.json`);
  const result = await runLegacy(["successor-check", "--checkpoint", checkpoint, "--archive", archived, "--report", report],
    { DATABASE_URL: checkpointUrl, SUCCESSOR_DATABASE_URL: localUrl });
  expect(result.json, result.stderr).not.toBeNull();
  expect(JSON.parse(await readFile(report, "utf8"))).toEqual(result.json);
  return { code: result.code, report: result.json as SuccessorReport };
}

const failures = (report: SuccessorReport) => Object.fromEntries(report.checks.filter((item) => item.status !== "passed").map((item) => [item.id, item.findings]));

describe("legacy successor-check on PostgreSQL", () => {
  it("accepts the database that continued from the checkpoint through the real writers", async () => {
    const checkpoint = join(root, "checkpoint");
    const { running } = await withDb(checkpointUrl, publishBase);
    await packCheckpoint({ databaseUrl: checkpointUrl, objects: join(root, "objects"), directory: checkpoint, id: "checkpoint-successor" });
    await withDb(offsetUrl, (db) => evolve(db, running));
    // 兩種 PG payload 形狀都確實出現
    await withDb(checkpointUrl, async (db) => {
      const payloads = (await sql<{ old: string; new: string }>`select old_payload::text as old, new_payload::text as new from fact_mutation_audits`.execute(db)).rows;
      expect(payloads.some((row) => row.old === "{}" && /"publication_generation": "\d+"/u.test(row.new) && row.new.includes(newSeriesId))).toBe(true);
      expect(payloads.some((row) => /"publication_generation": \d+/u.test(row.old) && row.new.includes("+08:00"))).toBe(true);
    });
    const { code, report } = await successorCheck(checkpoint, await archive());
    expect(failures(report)).toEqual({});
    expect(report).toMatchObject({
      verdict: "successor", label: "同源後繼",
      binding: { checkpoint: { id: "checkpoint-successor", sequence: 1 }, local: { packId: "local-pre-cutover" }, rules: successorRulesIdentity() },
    });
    expect(code).toBe(0);
    const chains = Object.fromEntries(report.facts.map((fact) => [fact.factId, fact.audits.map((audit) => audit.kind)]));
    expect(chains[newSeriesId.toLowerCase()]!.slice(0, 2)).toEqual(["insert", "update"]);
    expect(chains[seriesId]!.length).toBeGreaterThan(1);
    expect(report.facts.every((fact) => fact.status === "proven")).toBe(true);
    expect(report.tables.game_players!.removed.length).toBeGreaterThan(0);
    for (const table of ["sync_runs", "media_assets", "entities"]) expect(report.tables[table]!.changed.length, table).toBeGreaterThan(0);
  });

  it("reports divergence when the official checkpoint published the same generation separately", async () => {
    const official = join(root, "official");
    const branch = join(root, "branch.dump");
    await withDb(checkpointUrl, publishBase);
    // 分支點：之後正式端與本機各自發布一次
    await packCheckpoint({ databaseUrl: checkpointUrl, objects: join(root, "objects"), directory: branch, id: "branch-point" });
    await withDb(checkpointUrl, (db) => publication(db, "official-v2"));
    await packCheckpoint({ databaseUrl: checkpointUrl, objects: join(root, "objects"), directory: official, id: "checkpoint-official" });
    await resetDatabase(checkpointUrl);
    const restored = await runLegacy(["import-postgres", "--source", "local", "--input", branch, "--out", join(root, "unused")], { DATABASE_URL: checkpointUrl });
    expect(restored.code, restored.stderr).toBe(0);
    await withDb(checkpointUrl, (db) => publication(db, "local-v2"));
    const { code, report } = await successorCheck(official, await archive());
    expect(code).toBe(1);
    expect(report).toMatchObject({ verdict: "diverged", label: "分岔" });
    expect(failures(report)["dataset-generations"]).toEqual([
      expect.stringContaining("generation 2 has a different version in the local database: local-v2 != official-v2"),
      expect.stringContaining("new generation 2 does not continue the checkpoint (expected 3)"),
    ]);
    expect(failures(report)["append-only"]!.length).toBeGreaterThan(0);
  });

  it("reports divergence for edits that bypass the writers and for extra tables", async () => {
    const checkpoint = join(root, "checkpoint");
    await withDb(checkpointUrl, publishBase);
    await packCheckpoint({ databaseUrl: checkpointUrl, objects: join(root, "objects"), directory: checkpoint, id: "checkpoint-tampered" });
    await withDb(checkpointUrl, async (db) => {
      await sql`alter table series_facts disable trigger series_facts_require_provenance_before_update`.execute(db);
      await sql`update series_facts set played_at = played_at + interval '1 microsecond'`.execute(db);
      await sql`alter table series_facts enable trigger series_facts_require_provenance_before_update`.execute(db);
      await sql`update media_assets set attribution = 'someone else'`.execute(db);
      await sql`create table extra_facts (id integer)`.execute(db);
    });
    const { code, report } = await successorCheck(checkpoint, await archive());
    expect(code).toBe(1);
    expect(Object.keys(failures(report)).sort()).toEqual(["fact-audit-chain", "mutable-columns", "unexpected-tables"]);
    expect(failures(report)["fact-audit-chain"]).toEqual([expect.stringContaining("without any new audit (played_at)")]);
    expect(failures(report)["unexpected-tables"]).toEqual([expect.stringContaining("local: public.extra_facts")]);
  });
});
