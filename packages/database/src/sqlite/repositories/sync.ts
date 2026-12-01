// 對應 PG repositories/sync.ts。寫入規則（任務 6）：
// - 每個寫入都在 withWriteTransaction 內（已在範圍內的 trx 直接沿用）；值經 codec.ts 編碼；
//   PG 依賴 default now() 的欄位明確寫入 txNow；PG 以 new Date() 寫入的 finished_at 同樣取當下時間。
// - fact 的每一次 UPDATE（upsert 與退役）都經 authorizeFactMutation；內容相同時不授權、不寫稽核。
// - 首次插入的稽核由 repository 寫入（old_payload 為 {}，new_payload 只含寫入的欄位），payload 以 trigger 相同的
//   json_object 從已儲存的列產生，編碼與 trigger 一致。
// - 不使用 REPLACE；advisory lock 不移植（BEGIN IMMEDIATE 已序列化 generation 配置，provider 鎖由呼叫端注入）。
// - UUID 輸入一律正規化為小寫（PG uuid 不分大小寫）。
import { randomUUID } from "node:crypto";

import { MediaRightsBasisSchema, validMediaRights } from "@riftversus/contracts";
import { sql, type Kysely } from "kysely";

import {
  assertDistinctGameSlots, assertPublishableEntityName, canAdoptUpstreamPlayerRealName, mergeConsistentStagedEntities,
  remapExistingGameIdentities, resolveEntitySlugs, slug, validateProviderBinding, type StagedEntityRow,
} from "../../repositories/sync.js";
import type {
  AcceptanceDatasetEvidence, AcceptanceMediaObjectMetadata, AcceptanceSourceObjectMetadata, BeginSyncRunInput, CanonicalFacts,
  CompleteUnchangedSyncRunInput, DatasetVersion, FailSyncRunInput, GameFactInput, PublishDatasetInput, SeriesFactInput,
  SourceObjectInput, SyncRun,
} from "../../repositories/types.js";
import { authorizeFactMutation } from "../authorize.js";
import { assertNoNulText, decodeJson, encodeBigintText, encodeBoolean, encodeDate, encodeJson, encodeTimestamp, encodeUuid } from "../codec.js";
import { sqliteSessionOf } from "../db.js";
import { fold } from "../fold.js";
import { baselineTables } from "../migrations/001_baseline.js";
import { factPayloadJson } from "../triggers.js";
import type { SqliteSchema } from "../types.js";
import { requireWriteScope, withWriteTransaction, type WriteScopeContext } from "../write-transaction.js";
import { ensurePublicIds } from "./public-ids.js";
import { bigintText, chunks, generationText, isoMillis, maxInListSize, maxRowsPerStatement, nullableGenerationText, nullableIsoMillis } from "./shared.js";

type Trx = Kysely<SqliteSchema>;

/** 已在 withWriteTransaction 內就沿用該 trx，否則開一個新的寫入交易。 */
function inWriteScope<T>(db: Trx, work: (trx: Trx, context: WriteScopeContext) => Promise<T>): Promise<T> {
  if (sqliteSessionOf(db).binding !== undefined) return work(db, requireWriteScope(db));
  return withWriteTransaction(db, work);
}

/** PG 的 finished_at 以 new Date() 寫入（不是交易時間）。 */
const wallClock = () => encodeTimestamp(new Date());

function toSyncRun(row: { id: string; provider: string; mode: string; status: string; parser_version: string; started_at: string; finished_at: string | null; error: string | null }): SyncRun {
  return {
    id: row.id, provider: row.provider, mode: row.mode as SyncRun["mode"], status: row.status as SyncRun["status"],
    parserVersion: row.parser_version, startedAt: isoMillis(row.started_at),
    finishedAt: nullableIsoMillis(row.finished_at), error: row.error,
  };
}

export async function beginSyncRun(input: BeginSyncRunInput, db: Trx): Promise<SyncRun> {
  assertNoNulText(input);
  return inWriteScope(db, async (trx, { txNow }) => {
    const row = await trx.insertInto("sync_runs").values({
      id: randomUUID(), provider: input.provider, mode: input.mode, status: "running", parser_version: input.parserVersion, started_at: txNow,
    }).returning(["id", "provider", "mode", "status", "parser_version", "started_at", "finished_at", "error"]).executeTakeFirstOrThrow();
    return toSyncRun(row);
  });
}

export async function recordSourceObject(input: SourceObjectInput, db: Trx): Promise<"inserted" | "existing"> {
  return (await recordSourceObjectWithId(input, db)).status;
}

export async function findSourceObjectMetadataByKey(objectKey: string, db: Trx): Promise<AcceptanceSourceObjectMetadata[]> {
  const rows = await db.selectFrom("source_objects").select(["id", "provider", "source_url", "object_key", "checksum", "content_type", "byte_size", "retrieved_at", "parser_version"]).where("object_key", "=", objectKey).execute();
  return rows.map((row) => ({
    id: row.id, provider: row.provider, sourceUrl: row.source_url, objectKey: row.object_key, checksum: row.checksum,
    contentType: row.content_type, byteSize: bigintText(row.byte_size), retrievedAt: isoMillis(row.retrieved_at), parserVersion: row.parser_version,
  }));
}

export async function findMediaObjectMetadataByKey(objectKey: string, db: Trx): Promise<AcceptanceMediaObjectMetadata | null> {
  const row = await db.selectFrom("media_objects").select(["object_key", "checksum", "content_type", "byte_size"]).where("object_key", "=", objectKey).executeTakeFirst();
  return row === undefined ? null : { objectKey: row.object_key, checksum: row.checksum, contentType: row.content_type, byteSize: String(row.byte_size) };
}

async function selectIn<T>(ids: readonly string[], query: (batch: string[]) => Promise<T[]>): Promise<T[]> {
  const output: T[] = [];
  for (const batch of chunks(ids, maxInListSize)) output.push(...await query(batch));
  return output;
}

export async function findAcceptanceDatasetEvidence(version: string, seriesIds: readonly string[], db: Trx): Promise<AcceptanceDatasetEvidence> {
  const dataset = await db.selectFrom("dataset_versions").select(["id", "generation", "published_at"]).where("version", "=", version).executeTakeFirst();
  if (dataset === undefined) return { dataset: null, facts: [], coverage: [] };
  const ids = seriesIds.map(encodeUuid);
  const series = await selectIn(ids, (batch) => db.selectFrom("series_facts").select(["id", "provider", "publication_generation", "retired_generation"]).where("id", "in", batch).execute());
  const games = await selectIn(ids, (batch) => db.selectFrom("game_facts").select(["id", "series_id", "provider", "publication_generation", "retired_generation"]).where("series_id", "in", batch).execute());
  const coverage = await db.selectFrom("coverage_status")
    .select(["provider", "competition", "season_year", "earliest_date", "latest_date", "status"])
    .where("dataset_version_id", "=", dataset.id)
    .orderBy("provider").orderBy("competition").orderBy("season_year")
    .execute();
  const factIds = [...series.map((item) => item.id), ...games.map((item) => item.id)];
  const audits = (await selectIn(factIds, (batch) => db.selectFrom("fact_mutation_audits").select(["audit_id", "fact_table", "fact_id", "source_object_id"])
    .where("fact_id", "in", batch).execute())).sort((left, right) => right.audit_id - left.audit_id);
  const latestAudit = new Map<string, string | null>();
  for (const audit of audits) {
    const key = `${audit.fact_table === "series_facts" ? "series" : "game"}:${audit.fact_id}`;
    if (!latestAudit.has(key)) latestAudit.set(key, audit.source_object_id);
  }
  return {
    dataset: { generation: generationText(dataset.generation), publishedAt: isoMillis(dataset.published_at) },
    coverage: coverage.map((row) => ({
      provider: row.provider, competition: row.competition, seasonYear: row.season_year,
      earliestDate: row.earliest_date, latestDate: row.latest_date, status: row.status,
    })),
    facts: [
      ...series.map((item) => ({ kind: "series" as const, id: item.id, provider: item.provider, publicationGeneration: generationText(item.publication_generation), retiredGeneration: nullableGenerationText(item.retired_generation), sourceObjectId: latestAudit.get(`series:${item.id}`) ?? null })),
      ...games.map((item) => ({ kind: "game" as const, id: item.id, seriesId: item.series_id, provider: item.provider, publicationGeneration: generationText(item.publication_generation), retiredGeneration: nullableGenerationText(item.retired_generation), sourceObjectId: latestAudit.get(`game:${item.id}`) ?? null })),
    ],
  };
}

export async function recordSourceObjectWithId(input: SourceObjectInput, db: Trx): Promise<{ id: string; status: "inserted" | "existing" }> {
  assertNoNulText(input);
  const byteSize = input.byteSize === undefined || input.byteSize === null ? null : encodeBigintText(input.byteSize);
  return inWriteScope(db, async (trx, { txNow }) => {
    const id = randomUUID();
    const inserted = await trx.insertInto("source_objects").values({
      id, provider: input.provider, source_key: input.sourceKey, source_url: input.sourceUrl,
      object_key: input.objectKey, checksum: input.checksum, content_type: input.contentType ?? null,
      byte_size: byteSize, retrieved_at: txNow, parser_version: input.parserVersion,
    }).onConflict((conflict) => conflict.doNothing()).returning("id").executeTakeFirst();
    if (inserted !== undefined) return { id, status: "inserted" as const };
    const columns = ["id", "provider", "source_url", "object_key", "checksum", "content_type", "byte_size", "parser_version"] as const;
    const existingBySource = await trx.selectFrom("source_objects").select(columns).where("provider", "=", input.provider).where("source_key", "=", input.sourceKey).executeTakeFirst();
    const existingByObject = await trx.selectFrom("source_objects").select(columns).where("object_key", "=", input.objectKey).executeTakeFirst();
    if (existingBySource !== undefined && existingByObject !== undefined && existingBySource.id !== existingByObject.id) throw new Error("Immutable source object metadata conflicts across source and object identities.");
    if (existingBySource !== undefined) {
      if (existingBySource.source_url !== input.sourceUrl || existingBySource.object_key !== input.objectKey || existingBySource.checksum !== input.checksum || existingBySource.content_type !== (input.contentType ?? null) || existingBySource.byte_size !== byteSize || existingBySource.parser_version !== input.parserVersion) throw new Error("Immutable source object metadata conflicts with an existing source key.");
      return { id: existingBySource.id, status: "existing" as const };
    }
    const existing = existingByObject;
    if (existing === undefined || existing.provider !== input.provider || existing.checksum !== input.checksum || existing.content_type !== (input.contentType ?? null) || existing.byte_size !== byteSize || existing.parser_version !== input.parserVersion) throw new Error("Immutable source object metadata conflicts with an existing object key.");
    return { id: existing.id, status: "existing" as const };
  });
}

export async function findDatasetVersion(version: string, db: Trx): Promise<DatasetVersion | null> {
  const row = await db.selectFrom("dataset_versions").select(["id", "version", "published_at", "sync_run_id", "generation"]).where("version", "=", version).executeTakeFirst();
  return row === undefined ? null : { id: row.id, version: row.version, publishedAt: isoMillis(row.published_at), syncRunId: row.sync_run_id, generation: generationText(row.generation) };
}

export async function completeUnchangedSyncRun(input: CompleteUnchangedSyncRunInput, db: Trx): Promise<void> {
  assertNoNulText(input);
  const syncRunId = encodeUuid(input.syncRunId);
  await inWriteScope(db, async (trx) => {
    const version = await trx.selectFrom("dataset_versions").select("id").where("version", "=", input.version).executeTakeFirst();
    if (version === undefined) throw new Error("An unchanged sync run must reference an existing dataset version.");
    const result = await trx.updateTable("sync_runs").set({ status: "succeeded", finished_at: wallClock(), reused_dataset_version_id: version.id }).where("id", "=", syncRunId).where("status", "=", "running").executeTakeFirst();
    if (result.numUpdatedRows !== 1n) throw new Error("Only a running sync run may complete unchanged.");
  });
}

export async function failSyncRun(input: FailSyncRunInput, db: Trx): Promise<void> {
  assertNoNulText(input);
  const syncRunId = encodeUuid(input.syncRunId);
  await inWriteScope(db, async (trx) => {
    await trx.updateTable("sync_runs").set({ status: "failed", finished_at: wallClock(), error: input.error })
      .where("id", "=", syncRunId).where("status", "=", "running").execute();
  });
}

// ---- publishDataset ----

/** 只改寫存在且為字串的欄位（不新增鍵，保留 exactOptionalPropertyTypes 的形狀）。 */
function withCanonicalUuids<T extends object>(value: T, keys: ReadonlyArray<keyof T & string>): T {
  const copy = { ...value } as Record<string, unknown>;
  for (const key of keys) if (typeof copy[key] === "string") copy[key] = encodeUuid(copy[key]);
  return copy as T;
}

const sideKeys = ["sideATeamId", "sideAEraId", "sideARegionId", "sideBTeamId", "sideBEraId", "sideBRegionId", "winnerTeamId"] as const;

/** 輸入中所有 UUID 正規化為小寫（PG uuid 型別不分大小寫）；之後的比對與寫入都用正規形式。 */
function canonicalPublishInput(input: PublishDatasetInput): PublishDatasetInput {
  const { facts, dimensions } = input;
  return {
    ...withCanonicalUuids(input, ["syncRunId", "sourceObjectId"]),
    ...(input.rosterGameIds === undefined ? {} : { rosterGameIds: input.rosterGameIds.map((id) => encodeUuid(id)) }),
    ...(facts === undefined ? {} : { facts: {
      ...(facts.series === undefined ? {} : { series: facts.series.map((item) => withCanonicalUuids(item, ["id", "tournamentId", ...sideKeys])) }),
      ...(facts.games === undefined ? {} : { games: facts.games.map((item) => withCanonicalUuids(item, ["id", "seriesId", ...sideKeys])) }),
      ...(facts.gamePlayers === undefined ? {} : { gamePlayers: facts.gamePlayers.map((item) => withCanonicalUuids(item, ["gameId", "playerEntityId", "teamEntityId"])) }),
    } }),
    ...(dimensions === undefined ? {} : { dimensions: {
      entities: dimensions.entities.map((item) => withCanonicalUuids(item, ["id"])),
      regions: dimensions.regions.map((item) => withCanonicalUuids(item, ["id"])),
      teamEras: dimensions.teamEras.map((item) => withCanonicalUuids(item, ["id", "teamEntityId", "regionId"])),
      tournaments: dimensions.tournaments.map((item) => withCanonicalUuids(item, ["id"])),
    } }),
    ...(input.media === undefined ? {} : { media: input.media.map((item) => withCanonicalUuids(item, ["entityId", "teamEraId"])) }),
  };
}

export async function publishDataset(rawInput: PublishDatasetInput, db: Trx): Promise<DatasetVersion> {
  assertNoNulText(rawInput);
  const input = canonicalPublishInput(rawInput);
  return inWriteScope(db, async (trx, { txNow }) => {
    const run = await trx.selectFrom("sync_runs").select(["id", "status", "provider"]).where("id", "=", input.syncRunId).executeTakeFirst();
    if (run === undefined || run.status !== "running") throw new Error("Only a running sync run may publish a dataset.");
    validateProviderBinding(input, run.provider);
    const inputFacts = input.facts;
    const inputRosterGameIds = input.rosterGameIds ?? [...new Set((inputFacts?.gamePlayers ?? []).map((player) => player.gameId))];
    if ((inputFacts?.gamePlayers ?? []).some((player) => !inputRosterGameIds.includes(player.gameId))) throw new Error("Every game player must be included in rosterGameIds.");
    if ((inputFacts !== undefined || inputRosterGameIds.length > 0) && input.sourceObjectId === undefined) throw new Error("Canonical fact publication requires sourceObjectId provenance.");
    if (input.sourceObjectId !== undefined) {
      const source = await trx.selectFrom("source_objects").select(["id", "provider", "source_key"]).where("id", "=", input.sourceObjectId).executeTakeFirst();
      if (source === undefined) throw new Error("Canonical fact publication source object does not exist.");
      if (source.provider !== run.provider) throw new Error("Source object provider must match the publishing sync run.");
      for (const fact of [...(inputFacts?.series ?? []), ...(inputFacts?.games ?? [])]) if (fact.provider !== source.provider) throw new Error("Source object does not match canonical fact provenance.");
    }
    const reconciled = await reconcileExistingGameIdentities(inputFacts, inputRosterGameIds, trx);
    const facts = reconciled.facts;
    const rosterGameIds = reconciled.rosterGameIds;
    const latest = await trx.selectFrom("dataset_versions").select("generation").orderBy("generation", "desc").executeTakeFirst();
    const generation = (latest?.generation ?? 0n) + 1n;
    await publishDimensions(input, trx, txNow);
    await validateFactTeamEraOwnership(facts, trx);
    await publishOverrideApplications(input, trx, txNow);
    await publishMedia(input, trx);
    for (const item of facts?.series ?? []) await upsertSeries(item, generation, input.sourceObjectId!, trx, txNow);
    for (const item of facts?.games ?? []) await upsertGame(item, generation, input.sourceObjectId!, trx, txNow);
    await retireMissingFacts(input, facts, generation, trx);
    if (rosterGameIds.length > 0) {
      const source = await trx.selectFrom("source_objects").select("provider").where("id", "=", input.sourceObjectId!).executeTakeFirstOrThrow();
      const games = await selectIn([...rosterGameIds], (batch) => trx.selectFrom("game_facts").select(["id", "provider"]).where("id", "in", batch).execute());
      if (games.length !== rosterGameIds.length || games.some((game) => game.provider !== source.provider)) throw new Error("Source object does not match canonical roster provenance.");
    }
    const gamePlayers = facts?.gamePlayers ?? [];
    if (rosterGameIds.length > 0) {
      const rosterByGame = new Map<string, typeof gamePlayers>();
      for (const player of gamePlayers) rosterByGame.set(player.gameId, [...(rosterByGame.get(player.gameId) ?? []), player]);
      for (const gameId of rosterGameIds) {
        const roster = rosterByGame.get(gameId) ?? [];
        const game = await trx.selectFrom("game_facts").select(["side_a_team_id", "side_b_team_id"]).where("id", "=", gameId).executeTakeFirst();
        if (game === undefined || roster.some((player) => player.teamEntityId !== (player.side === "a" ? game.side_a_team_id : game.side_b_team_id))) throw new Error("Game player roster does not match the canonical game side.");
        if (roster.length === 0) await trx.deleteFrom("game_players").where("game_id", "=", gameId).execute();
        else await trx.deleteFrom("game_players").where("game_id", "=", gameId).where("player_entity_id", "not in", roster.map((player) => player.playerEntityId)).execute();
      }
      assertDistinctRosterPlayers(gamePlayers);
      for (const batch of chunks(gamePlayers, maxRowsPerStatement)) {
        await trx.insertInto("game_players").values(batch.map((item) => ({
          game_id: item.gameId, player_entity_id: item.playerEntityId, side: item.side, team_entity_id: item.teamEntityId,
        }))).onConflict((conflict) => conflict.columns(["game_id", "player_entity_id"]).doUpdateSet((eb) => ({ side: eb.ref("excluded.side"), team_entity_id: eb.ref("excluded.team_entity_id") }))).execute();
      }
    }
    const finishedAt = wallClock();
    const version = await trx.insertInto("dataset_versions").values({ id: randomUUID(), version: input.version, sync_run_id: input.syncRunId, generation, published_at: txNow })
      .returning(["id", "version", "published_at", "sync_run_id", "generation"]).executeTakeFirstOrThrow();
    for (const batch of chunks(input.coverage, maxRowsPerStatement)) {
      await trx.insertInto("coverage_status").values(batch.map((coverage) => ({
        id: randomUUID(), dataset_version_id: version.id, provider: coverage.provider, competition: coverage.competition,
        season_year: coverage.seasonYear, earliest_date: coverage.earliestDate == null ? null : encodeDate(coverage.earliestDate),
        latest_date: coverage.latestDate == null ? null : encodeDate(coverage.latestDate), status: coverage.status, detail: coverage.detail ?? null,
      }))).execute();
    }
    await trx.updateTable("sync_runs").set({ status: "succeeded", finished_at: finishedAt }).where("id", "=", input.syncRunId).execute();
    return { id: version.id, version: version.version, publishedAt: isoMillis(version.published_at), syncRunId: version.sync_run_id, generation: generationText(version.generation) };
  });
}

/**
 * PG 以單一 INSERT … ON CONFLICT DO UPDATE 寫入整份 roster，同一 (game_id, player_entity_id) 出現兩次
 * （含完全相同的兩列）時以 21000 拒絕整筆。SQLite 分批 upsert 會讓後一列覆寫前一列，因此在 upsert 前整份檢查。
 * 輸入已正規化為小寫 UUID，且已完成 game ID 重映射。
 */
function assertDistinctRosterPlayers(gamePlayers: NonNullable<CanonicalFacts["gamePlayers"]>): void {
  const seen = new Set<string>();
  for (const player of gamePlayers) {
    const key = `${player.gameId}:${player.playerEntityId}`;
    if (seen.has(key)) throw new Error(`Game player roster lists player ${player.playerEntityId} more than once in game ${player.gameId}.`);
    seen.add(key);
  }
}

async function validateFactTeamEraOwnership(facts: CanonicalFacts | undefined, trx: Trx): Promise<void> {
  const factRows = [...(facts?.series ?? []), ...(facts?.games ?? [])];
  const eraIds = [...new Set(factRows.flatMap((fact) => [fact.sideAEraId, fact.sideBEraId]).filter((id): id is string => id !== null && id !== undefined))];
  if (eraIds.length === 0) return;
  const eras = await selectIn(eraIds, (batch) => trx.selectFrom("team_eras").select(["id", "team_entity_id"]).where("id", "in", batch).execute());
  const teamByEra = new Map(eras.map((era) => [era.id, era.team_entity_id]));
  for (const fact of factRows) {
    for (const [side, eraId, teamId] of [["A", fact.sideAEraId, fact.sideATeamId], ["B", fact.sideBEraId, fact.sideBTeamId]] as const) {
      if (eraId !== null && eraId !== undefined && teamByEra.get(eraId) !== teamId) {
        throw new Error(`Canonical fact ${fact.id} side ${side} team era ${eraId} does not belong to team ${teamId}.`);
      }
    }
  }
}

async function reconcileExistingGameIdentities(facts: CanonicalFacts | undefined, rosterGameIds: readonly string[], trx: Trx) {
  const games = facts?.games ?? [];
  if (games.length === 0) return { facts, rosterGameIds };
  assertDistinctGameSlots(games);
  const provider = games[0]!.provider;
  const existing = await selectIn([...new Set(games.map((game) => game.seriesId))], (batch) => trx.selectFrom("game_facts")
    .select(["id", "series_id", "game_number", "side_a_team_id", "side_b_team_id", "winner_team_id"])
    .where("provider", "=", provider).where("series_id", "in", batch).execute());
  return remapExistingGameIdentities(facts, rosterGameIds, existing);
}

async function retireMissingFacts(input: PublishDatasetInput, facts: CanonicalFacts | undefined, generation: bigint, trx: Trx): Promise<void> {
  const scopes = (input.publicationScopes ?? []).filter((scope) => scope.status === "complete" && scope.unresolvedRows === 0);
  if (scopes.length === 0) return;
  if (input.sourceObjectId === undefined) throw new Error("Fact retirement requires source object provenance.");
  const stagedSeries = new Set((facts?.series ?? []).map((item) => item.id)); const stagedGames = new Set((facts?.games ?? []).map((item) => item.id));
  for (const scope of scopes) {
    const from = new Date(`${scope.from}T00:00:00Z`); const to = new Date(`${scope.to}T00:00:00Z`);
    if (!Number.isFinite(from.valueOf()) || !Number.isFinite(to.valueOf()) || from >= to) throw new Error("Publication scope requires a valid UTC [from,to) range.");
    // 儲存形式是固定格式的 UTC 文字，字典序等於時間先後
    const lower = encodeTimestamp(from); const upper = encodeTimestamp(to);
    const series = await trx.selectFrom("series_facts as fact").innerJoin("tournaments as tournament", "tournament.id", "fact.tournament_id").select("fact.id")
      .where("fact.provider", "=", scope.provider).where("tournament.provider", "=", scope.provider).where("tournament.source_key", "=", scope.tournamentSourceKey)
      .where("fact.played_at", ">=", lower).where("fact.played_at", "<", upper).execute();
    for (const row of series) if (!stagedSeries.has(row.id)) {
      await authorizeFactMutation(trx, { factTable: "series_facts", factId: row.id, provenanceKind: "source_object", provenanceId: input.sourceObjectId, values: { retired_generation: generation } });
    }
    const games = await trx.selectFrom("game_facts as fact").innerJoin("series_facts as series", "series.id", "fact.series_id").innerJoin("tournaments as tournament", "tournament.id", "series.tournament_id").select("fact.id")
      .where("fact.provider", "=", scope.provider).where("tournament.provider", "=", scope.provider).where("tournament.source_key", "=", scope.tournamentSourceKey)
      .where("fact.played_at", ">=", lower).where("fact.played_at", "<", upper).execute();
    for (const row of games) if (!stagedGames.has(row.id)) {
      await authorizeFactMutation(trx, { factTable: "game_facts", factId: row.id, provenanceKind: "source_object", provenanceId: input.sourceObjectId, values: { retired_generation: generation } });
    }
  }
}

interface PublicationEntityRow extends StagedEntityRow { slug: string }

async function assertImmutableEntity(id: string, expected: PublicationEntityRow, trx: Trx): Promise<void> {
  const row = await trx.selectFrom("entities").select(["kind", "canonical_name", "slug", "player_id"]).where("id", "=", id).executeTakeFirst();
  if (row === undefined) return;
  const sourceRows = async () => (await trx.selectFrom("entity_aliases").select("source_key").where("entity_id", "=", id).orderBy("source_key").execute()).map((item) => item.source_key);
  if (row.kind !== expected.kind) {
    throw new Error(`Published entity ${id} kind conflicts for source keys [${(await sourceRows()).join(", ")}] and [${expected.sourceKeys.join(", ")}]: existing "${row.kind}", incoming "${expected.kind}".`);
  }
  if (row.canonical_name !== expected.canonicalName
    && !canAdoptUpstreamPlayerRealName({ kind: row.kind, playerId: row.player_id }, { kind: expected.kind, playerId: expected.playerId })) {
    throw new Error(`Published entity ${id} canonical name conflicts for source keys [${(await sourceRows()).join(", ")}] and [${expected.sourceKeys.join(", ")}]: existing "${row.canonical_name}", incoming "${expected.canonicalName}".`);
  }
  if (row.slug !== expected.slug) {
    throw new Error(`Published entity ${id} slug conflicts for source keys [${(await sourceRows()).join(", ")}] and [${expected.sourceKeys.join(", ")}]: existing "${row.slug}", incoming "${expected.slug}".`);
  }
  if (row.player_id !== null && expected.playerId !== null && row.player_id !== expected.playerId) {
    throw new Error(`Published entity ${id} player ID conflicts for source keys [${(await sourceRows()).join(", ")}] and [${expected.sourceKeys.join(", ")}]: existing "${row.player_id}", incoming "${expected.playerId}".`);
  }
}

async function publishDimensions(input: PublishDatasetInput, trx: Trx, txNow: string): Promise<void> {
  const dimensions = input.dimensions;
  if (dimensions === undefined) return;
  const entityRows: StagedEntityRow[] = [
    ...dimensions.regions.map((item) => ({ id: item.id, provider: item.provider, sourceKeys: [item.sourceKey], kind: "region" as const, canonicalName: item.name, playerId: null })),
    ...dimensions.entities.map((item) => ({ id: item.id, provider: item.provider, sourceKeys: item.sourceKeys, kind: item.kind, canonicalName: item.canonicalName, playerId: item.playerId ?? null })),
  ];
  const canonicalEntityRows = mergeConsistentStagedEntities(entityRows);
  for (const item of canonicalEntityRows) assertPublishableEntityName(item.canonicalName, item.id);
  const publishedSlugs = await trx.selectFrom("entities").select(["id", "slug"]).execute();
  const resolvedEntityRows = resolveEntitySlugs(canonicalEntityRows, publishedSlugs);
  for (const item of resolvedEntityRows) await assertImmutableEntity(item.id, item, trx);
  for (const item of resolvedEntityRows) await trx.insertInto("entities").values({
    id: item.id, kind: item.kind, canonical_name: item.canonicalName, slug: item.slug, player_id: item.playerId,
    canonical_name_fold: fold(item.canonicalName), slug_fold: fold(item.slug), player_id_fold: item.playerId === null ? null : fold(item.playerId),
    created_at: txNow, updated_at: txNow,
  }).onConflict((conflict) => conflict.column("id").doUpdateSet((eb) => ({
    // 只有被採納的選手真名可能不同；slug 刻意不動。fold 欄位隨原始欄位一起更新
    canonical_name: eb.ref("excluded.canonical_name"),
    canonical_name_fold: eb.ref("excluded.canonical_name_fold"),
    player_id: eb.fn.coalesce(eb.ref("entities.player_id"), eb.ref("excluded.player_id")),
    player_id_fold: eb.fn.coalesce(eb.ref("entities.player_id_fold"), eb.ref("excluded.player_id_fold")),
  }))).execute();
  const insertAlias = (entityId: string, provider: string, sourceKey: string, displayName: string) => trx.insertInto("entity_aliases")
    .values({ id: randomUUID(), entity_id: entityId, provider, source_key: sourceKey, display_name: displayName, display_name_fold: fold(displayName) })
    .onConflict((conflict) => conflict.columns(["provider", "source_key"]).doNothing()).execute();
  for (const entity of dimensions.entities) {
    const aliases = [...new Set([...entity.sourceKeys, ...entity.aliases, entity.canonicalName])];
    for (const [index, displayName] of aliases.entries()) {
      const sourceKey = entity.sourceKeys[index] ?? `${entity.sourceKeys[0] ?? entity.id}:alias:${displayName}`;
      const existing = await trx.selectFrom("entity_aliases").select(["entity_id", "display_name"]).where("provider", "=", entity.provider).where("source_key", "=", sourceKey).executeTakeFirst();
      if (existing !== undefined && (existing.entity_id !== entity.id || existing.display_name !== displayName)) throw new Error(`Immutable alias ${entity.provider}:${sourceKey} conflicts with staged identity.`);
      await insertAlias(entity.id, entity.provider, sourceKey, displayName);
    }
  }
  for (const region of dimensions.regions) {
    const existing = await trx.selectFrom("entity_aliases").select(["entity_id", "display_name"]).where("provider", "=", region.provider).where("source_key", "=", region.sourceKey).executeTakeFirst();
    if (existing !== undefined && (existing.entity_id !== region.id || existing.display_name !== region.name)) throw new Error(`Immutable region alias ${region.provider}:${region.sourceKey} conflicts with staged identity.`);
    await insertAlias(region.id, region.provider, region.sourceKey, region.name);
  }
  for (const era of dimensions.teamEras) {
    const eraSlug = `${slug(era.displayName)}-${era.id.slice(0, 8)}`;
    const validFrom = era.validFrom == null ? null : encodeDate(era.validFrom);
    const validTo = era.validTo == null ? null : encodeDate(era.validTo);
    const existing = await trx.selectFrom("team_eras").select(["team_entity_id", "display_name", "slug", "valid_from", "valid_to"]).where("id", "=", era.id).executeTakeFirst();
    if (existing !== undefined && (existing.team_entity_id !== era.teamEntityId || existing.display_name !== era.displayName || existing.slug !== eraSlug || existing.valid_from !== validFrom || existing.valid_to !== validTo)) throw new Error(`Immutable team era ${era.id} conflicts with staged data.`);
    await trx.insertInto("team_eras").values({ id: era.id, team_entity_id: era.teamEntityId, display_name: era.displayName, slug: eraSlug, valid_from: validFrom, valid_to: validTo }).onConflict((conflict) => conflict.column("id").doNothing()).execute();
    if (era.regionId && validFrom !== null) {
      const regionId = era.regionId;
      const existingRegion = await trx.selectFrom("team_region_history").select(["team_entity_id", "region_entity_id", "valid_from", "valid_to"]).where("provider", "=", era.provider).where("source_key", "=", era.sourceKey).executeTakeFirst();
      if (existingRegion !== undefined && (existingRegion.team_entity_id !== era.teamEntityId || existingRegion.region_entity_id !== regionId || existingRegion.valid_from !== validFrom || existingRegion.valid_to !== validTo)) throw new Error(`Immutable team region history ${era.provider}:${era.sourceKey} conflicts with staged data.`);
      await trx.insertInto("team_region_history").values({ team_entity_id: era.teamEntityId, region_entity_id: regionId, valid_from: validFrom, valid_to: validTo, provider: era.provider, source_key: era.sourceKey }).onConflict((conflict) => conflict.columns(["provider", "source_key"]).doNothing()).execute();
    }
  }
  // public ID 的第一個配置入口（與 PG sync.ts 相同位置）
  await ensurePublicIds(trx);
  for (const tournament of dimensions.tournaments) {
    const startDate = tournament.validFrom == null ? null : encodeDate(tournament.validFrom);
    const endDate = tournament.validTo == null ? null : encodeDate(tournament.validTo);
    const existing = await trx.selectFrom("tournaments").select(["id", "provider", "source_key", "name", "category", "league_slug", "start_date", "end_date"]).where((eb) => eb.or([eb("id", "=", tournament.id), eb.and([eb("provider", "=", tournament.provider), eb("source_key", "=", tournament.sourceKey)])])).executeTakeFirst();
    if (existing !== undefined && (existing.id !== tournament.id || existing.provider !== tournament.provider || existing.source_key !== tournament.sourceKey || existing.name !== tournament.name || existing.category !== tournament.category || existing.league_slug !== (tournament.leagueSlug ?? null) || existing.start_date !== startDate || existing.end_date !== endDate)) throw new Error(`Immutable tournament identity ${tournament.provider}:${tournament.sourceKey} conflicts with staged data.`);
    await trx.insertInto("tournaments").values({ id: tournament.id, provider: tournament.provider, source_key: tournament.sourceKey, name: tournament.name, category: tournament.category, league_slug: tournament.leagueSlug ?? null, start_date: startDate, end_date: endDate }).onConflict((conflict) => conflict.column("id").doNothing()).execute();
  }
}

async function publishOverrideApplications(input: PublishDatasetInput, trx: Trx, txNow: string): Promise<void> {
  const files = (input.overrideApplications ?? []).map((item) => item.overrideFile);
  if (new Set(files).size !== files.length) throw new Error("A published run may associate each reviewed override file only once.");
  for (const item of input.overrideApplications ?? []) {
    await trx.insertInto("override_applications").values({ id: randomUUID(), override_file: item.overrideFile, checksum: item.checksum, applied_at: txNow }).onConflict((conflict) => conflict.columns(["override_file", "checksum"]).doNothing()).execute();
    const application = await trx.selectFrom("override_applications").select("id").where("override_file", "=", item.overrideFile).where("checksum", "=", item.checksum).executeTakeFirstOrThrow();
    await trx.insertInto("override_application_runs").values({ override_application_id: application.id, sync_run_id: input.syncRunId }).onConflict((conflict) => conflict.columns(["override_application_id", "sync_run_id"]).doNothing()).execute();
  }
}

async function publishMedia(input: PublishDatasetInput, trx: Trx): Promise<void> {
  for (const item of input.media ?? []) {
    if (!item.entityId && !item.teamEraId) throw new Error("Published media requires a canonical entity or team era owner.");
    if (item.rightsBasis !== undefined && (!validMediaRights(item) || Boolean(item.entityId) === Boolean(item.teamEraId))) throw new Error("Editorial media requires verified rights and exactly one owner.");
    const entity = item.entityId ? await trx.selectFrom("entities").select("kind").where("id", "=", item.entityId).executeTakeFirstOrThrow() : null;
    const kind = item.teamEraId || entity?.kind === "team" || entity?.kind === "region" ? "logo" : "portrait";
    const object = await trx.selectFrom("media_objects").select(["checksum", "content_type", "byte_size"]).where("object_key", "=", item.objectKey).executeTakeFirst();
    if (object !== undefined && (object.checksum !== item.checksum || object.content_type !== item.contentType || String(object.byte_size) !== item.byteSize)) throw new Error(`Immutable media object ${item.objectKey} conflicts with staged metadata.`);
    if (object === undefined) await trx.insertInto("media_objects").values({ object_key: item.objectKey, checksum: item.checksum, content_type: item.contentType, byte_size: encodeBigintText(item.byteSize) }).execute();
    if (item.rightsBasis !== undefined && entity?.kind === "region") throw new Error("Editorial media is limited to players and teams.");
    const existing = await trx.selectFrom("media_assets").select(["id", "provider", "source_url", "attribution", "license", "rights_basis"]).where("object_key", "=", item.objectKey)
      .where(item.entityId ? "entity_id" : "team_era_id", "=", item.entityId ?? item.teamEraId!).executeTakeFirst();
    if (existing !== undefined && (existing.provider !== item.provider || existing.source_url !== item.sourceUrl || existing.attribution !== item.attribution || existing.license !== (item.license ?? null))) throw new Error(`Immutable media owner metadata conflicts for ${item.objectKey}.`);
    if (existing !== undefined && JSON.stringify(existing.rights_basis === null ? null : MediaRightsBasisSchema.parse(decodeJson(existing.rights_basis))) !== JSON.stringify(item.rightsBasis ?? null)) throw new Error(`Immutable media rights basis conflicts for ${item.objectKey}.`);
    if (item.entityId) await trx.updateTable("media_assets").set({ is_current: 0 }).where("entity_id", "=", item.entityId).where("kind", "=", kind).execute();
    else await trx.updateTable("media_assets").set({ is_current: 0 }).where("team_era_id", "=", item.teamEraId!).where("kind", "=", kind).execute();
    if (existing === undefined) {
      await trx.insertInto("media_assets").values({ id: randomUUID(), entity_id: item.entityId ?? null, team_era_id: item.teamEraId ?? null, kind, provider: item.provider, source_url: item.sourceUrl, object_key: item.objectKey, attribution: item.attribution, license: item.license ?? null, rights_basis: item.rightsBasis === undefined ? null : encodeJson(item.rightsBasis), is_current: 1 }).execute();
    } else await trx.updateTable("media_assets").set({ is_current: 1 }).where("id", "=", existing.id).execute();
  }
}

type FactTable = "series_facts" | "game_facts";

/**
 * 首次插入的稽核（PG sync.ts upsertSeries／upsertGame 的 `old_payload = {}`）。new_payload 只含寫入的欄位，
 * 以 trigger 相同的 json_object 從剛插入的列產生；changed_at 明確寫入 txNow（PG 為交易時間 now()）。
 */
export async function recordInsertAudit(trx: Trx, table: FactTable, factId: string, columns: readonly string[], sourceObjectId: string, txNow: string): Promise<void> {
  const known = new Set(baselineTables[table].columns.map((column) => column.name));
  const unknown = columns.filter((column) => !known.has(column));
  if (unknown.length > 0) throw new Error(`Unknown ${table} audit columns: ${unknown.join(", ")}`);
  const result = await sql`insert into fact_mutation_audits (fact_table, fact_id, source_object_id, override_application_id, changed_at, old_payload, new_payload)
    select ${table}, f.id, ${sourceObjectId}, null, ${txNow}, '{}', ${sql.raw(factPayloadJson("f", columns))} from ${sql.table(table)} as f where f.id = ${factId}`.execute(trx);
  if (result.numAffectedRows !== 1n) throw new Error(`Insert audit did not find the inserted fact: ${table}.${factId}`);
}

async function upsertFact(table: FactTable, id: string, values: Record<string, unknown>, sourceObjectId: string, trx: Trx, txNow: string): Promise<void> {
  const existing = await trx.selectFrom(table).select("id").where("id", "=", id).executeTakeFirst();
  if (existing !== undefined) {
    // 內容相同時不授權、不 UPDATE、不寫稽核（R-DATA-10 no-op）
    await authorizeFactMutation(trx, { factTable: table, factId: id, provenanceKind: "source_object", provenanceId: sourceObjectId, values });
    return;
  }
  const row = { id, ...values };
  await sql`insert into ${sql.table(table)} (${sql.join(Object.keys(row).map((column) => sql.ref(column)))}) values (${sql.join(Object.values(row).map((value) => sql`${value}`))})`.execute(trx);
  await recordInsertAudit(trx, table, id, Object.keys(row), sourceObjectId, txNow);
}

function sideValues(item: SeriesFactInput | GameFactInput) {
  return {
    side_a_team_id: item.sideATeamId, side_a_era_id: item.sideAEraId ?? null, side_a_region_id: item.sideARegionId ?? null,
    side_b_team_id: item.sideBTeamId, side_b_era_id: item.sideBEraId ?? null, side_b_region_id: item.sideBRegionId ?? null,
  };
}

async function upsertSeries(item: SeriesFactInput, generation: bigint, sourceObjectId: string, trx: Trx, txNow: string): Promise<void> {
  // 欄位與 PG upsertSeries 的 values 相同（id 之外）
  await upsertFact("series_facts", item.id, {
    provider: item.provider, source_key: item.sourceKey, tournament_id: item.tournamentId, played_at: encodeTimestamp(item.playedAt),
    best_of: item.bestOf, completed: encodeBoolean(item.completed), ...sideValues(item),
    side_a_score: item.sideAScore ?? null, side_b_score: item.sideBScore ?? null, winner_team_id: item.winnerTeamId ?? null,
    publication_generation: generation, retired_generation: null,
  }, sourceObjectId, trx, txNow);
}

async function upsertGame(item: GameFactInput, generation: bigint, sourceObjectId: string, trx: Trx, txNow: string): Promise<void> {
  await upsertFact("game_facts", item.id, {
    provider: item.provider, source_key: item.sourceKey, series_id: item.seriesId, game_number: item.gameNumber, played_at: encodeTimestamp(item.playedAt),
    ...sideValues(item), winner_team_id: item.winnerTeamId ?? null, publication_generation: generation, retired_generation: null,
  }, sourceObjectId, trx, txNow);
}

// ---- 鎖 ----

export type WithLock = <T>(key: string, operation: () => Promise<T>) => Promise<"ran" | "locked">;

/**
 * R-DEP-20 的 P1 實作（§0.1）：行程內、以 key 區分、不排隊的鎖。持有期間同一個 key 再取得回傳 locked，
 * 與 PG withSyncAdvisoryLock 的 pg_try_advisory_lock 語意相同。P3 換成 /data/locks/writer.lock 的 flock。
 */
export function createInProcessLock(): WithLock {
  const held = new Set<string>();
  return async (key, operation) => {
    if (held.has(key)) return "locked";
    held.add(key);
    try {
      await operation();
      return "ran";
    } finally {
      held.delete(key);
    }
  };
}
