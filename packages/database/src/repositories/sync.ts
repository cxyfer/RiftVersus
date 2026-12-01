import { randomUUID } from "node:crypto";
import { MediaRightsBasisSchema, validMediaRights } from "@riftversus/contracts";

import { sql } from "kysely";
import type { Kysely } from "kysely";

import type { Database } from "../types.js";
import { ensurePublicIds } from "./public-ids.js";
import type {
  AcceptanceDatasetEvidence, AcceptanceMediaObjectMetadata, AcceptanceSourceObjectMetadata, BeginSyncRunInput, CanonicalFacts,
  CompleteUnchangedSyncRunInput, DatasetVersion, FailSyncRunInput, GameFactInput, PublishDatasetInput,
  SeriesFactInput, SourceObjectInput, SyncRun,
} from "./types.js";

function toSyncRun(row: { id: string; provider: string; mode: string; status: string; parser_version: string; started_at: Date; finished_at: Date | null; error: string | null }): SyncRun {
  return {
    id: row.id, provider: row.provider, mode: row.mode as SyncRun["mode"], status: row.status as SyncRun["status"],
    parserVersion: row.parser_version, startedAt: row.started_at.toISOString(),
    finishedAt: row.finished_at?.toISOString() ?? null, error: row.error,
  };
}

export async function beginSyncRun(input: BeginSyncRunInput, db: Kysely<Database>): Promise<SyncRun> {
  const row = await db.insertInto("sync_runs").values({
    id: randomUUID(), provider: input.provider, mode: input.mode, status: "running", parser_version: input.parserVersion,
  }).returning(["id", "provider", "mode", "status", "parser_version", "started_at", "finished_at", "error"]).executeTakeFirstOrThrow();
  return toSyncRun(row);
}

export async function recordSourceObject(input: SourceObjectInput, db: Kysely<Database>): Promise<"inserted" | "existing"> {
  return (await recordSourceObjectWithId(input, db)).status;
}

export async function findSourceObjectMetadataByKey(objectKey: string, db: Kysely<Database>): Promise<AcceptanceSourceObjectMetadata[]> {
  const rows = await db.selectFrom("source_objects").select(["id", "provider", "source_url", "object_key", "checksum", "content_type", "byte_size", "retrieved_at", "parser_version"]).where("object_key", "=", objectKey).execute();
  return rows.map((row) => ({
    id: row.id, provider: row.provider, sourceUrl: row.source_url, objectKey: row.object_key, checksum: row.checksum,
    contentType: row.content_type, byteSize: row.byte_size, retrievedAt: row.retrieved_at.toISOString(), parserVersion: row.parser_version,
  }));
}

export async function findMediaObjectMetadataByKey(objectKey: string, db: Kysely<Database>): Promise<AcceptanceMediaObjectMetadata | null> {
  const row = await db.selectFrom("media_objects").select(["object_key", "checksum", "content_type", "byte_size"]).where("object_key", "=", objectKey).executeTakeFirst();
  return row === undefined ? null : { objectKey: row.object_key, checksum: row.checksum, contentType: row.content_type, byteSize: row.byte_size };
}

export async function findAcceptanceDatasetEvidence(version: string, seriesIds: readonly string[], db: Kysely<Database>): Promise<AcceptanceDatasetEvidence> {
  const dataset = await db.selectFrom("dataset_versions").select(["id", "generation", "published_at"]).where("version", "=", version).executeTakeFirst();
  if (dataset === undefined) return { dataset: null, facts: [], coverage: [] };
  const series = seriesIds.length === 0 ? [] : await db.selectFrom("series_facts").select(["id", "provider", "publication_generation", "retired_generation"]).where("id", "in", [...seriesIds]).execute();
  const games = seriesIds.length === 0 ? [] : await db.selectFrom("game_facts").select(["id", "series_id", "provider", "publication_generation", "retired_generation"]).where("series_id", "in", [...seriesIds]).execute();
  const coverage = await db.selectFrom("coverage_status")
    .select(["provider", "competition", "season_year", "earliest_date", "latest_date", "status"])
    .where("dataset_version_id", "=", dataset.id)
    .orderBy("provider").orderBy("competition").orderBy("season_year")
    .execute();
  const identities = [...series.map((item) => ({ kind: "series" as const, id: item.id })), ...games.map((item) => ({ kind: "game" as const, id: item.id }))];
  const factIds = identities.map((item) => item.id);
  const audits = factIds.length === 0 ? [] : await db.selectFrom("fact_mutation_audits").select(["audit_id", "fact_table", "fact_id", "source_object_id"])
    .where("fact_id", "in", factIds).orderBy("audit_id", "desc").execute();
  const latestAudit = new Map<string, string | null>();
  for (const audit of audits) {
    const kind = audit.fact_table === "series_facts" ? "series" : "game";
    const key = `${kind}:${audit.fact_id}`;
    if (!latestAudit.has(key)) latestAudit.set(key, audit.source_object_id);
  }
  return {
    dataset: { generation: dataset.generation, publishedAt: dataset.published_at.toISOString() },
    coverage: coverage.map((row) => ({
      provider: row.provider, competition: row.competition, seasonYear: row.season_year,
      earliestDate: row.earliest_date, latestDate: row.latest_date, status: row.status,
    })),
    facts: [
      ...series.map((item) => ({ kind: "series" as const, id: item.id, provider: item.provider, publicationGeneration: item.publication_generation, retiredGeneration: item.retired_generation, sourceObjectId: latestAudit.get(`series:${item.id}`) ?? null })),
      ...games.map((item) => ({ kind: "game" as const, id: item.id, seriesId: item.series_id, provider: item.provider, publicationGeneration: item.publication_generation, retiredGeneration: item.retired_generation, sourceObjectId: latestAudit.get(`game:${item.id}`) ?? null })),
    ],
  };
}

export async function recordSourceObjectWithId(input: SourceObjectInput, db: Kysely<Database>): Promise<{ id: string; status: "inserted" | "existing" }> {
  const id = randomUUID();
  const inserted = await db.insertInto("source_objects").values({
    id, provider: input.provider, source_key: input.sourceKey, source_url: input.sourceUrl,
    object_key: input.objectKey, checksum: input.checksum, content_type: input.contentType ?? null,
    byte_size: input.byteSize ?? null, parser_version: input.parserVersion,
  }).onConflict((conflict) => conflict.doNothing()).returning("id").executeTakeFirst();
  if (inserted !== undefined) return { id, status: "inserted" };
  const existingBySource = await db.selectFrom("source_objects").select(["id", "provider", "source_url", "object_key", "checksum", "content_type", "byte_size", "parser_version"])
    .where("provider", "=", input.provider).where("source_key", "=", input.sourceKey).executeTakeFirst();
  const existingByObject = await db.selectFrom("source_objects").select(["id", "provider", "source_url", "object_key", "checksum", "content_type", "byte_size", "parser_version"])
    .where("object_key", "=", input.objectKey).executeTakeFirst();
  if (existingBySource !== undefined && existingByObject !== undefined && existingBySource.id !== existingByObject.id) throw new Error("Immutable source object metadata conflicts across source and object identities.");
  if (existingBySource !== undefined) {
    if (existingBySource.source_url !== input.sourceUrl || existingBySource.object_key !== input.objectKey || existingBySource.checksum !== input.checksum || existingBySource.content_type !== (input.contentType ?? null) || existingBySource.byte_size !== (input.byteSize ?? null) || existingBySource.parser_version !== input.parserVersion) throw new Error("Immutable source object metadata conflicts with an existing source key.");
    return { id: existingBySource.id, status: "existing" };
  }
  const existing = existingByObject;
  if (existing === undefined || existing.provider !== input.provider || existing.checksum !== input.checksum || existing.content_type !== (input.contentType ?? null) || existing.byte_size !== (input.byteSize ?? null) || existing.parser_version !== input.parserVersion) throw new Error("Immutable source object metadata conflicts with an existing object key.");
  return { id: existing.id, status: "existing" };
}

export async function findDatasetVersion(version: string, db: Kysely<Database>): Promise<DatasetVersion | null> {
  const row = await db.selectFrom("dataset_versions").select(["id", "version", "published_at", "sync_run_id", "generation"]).where("version", "=", version).executeTakeFirst();
  return row === undefined ? null : { id: row.id, version: row.version, publishedAt: row.published_at.toISOString(), syncRunId: row.sync_run_id, generation: row.generation };
}

export async function completeUnchangedSyncRun(input: CompleteUnchangedSyncRunInput, db: Kysely<Database>): Promise<void> {
  const version = await db.selectFrom("dataset_versions").select("id").where("version", "=", input.version).executeTakeFirst();
  if (version === undefined) throw new Error("An unchanged sync run must reference an existing dataset version.");
  const result = await db.updateTable("sync_runs").set({ status: "succeeded", finished_at: new Date(), reused_dataset_version_id: version.id }).where("id", "=", input.syncRunId).where("status", "=", "running").executeTakeFirst();
  if (result.numUpdatedRows !== 1n) throw new Error("Only a running sync run may complete unchanged.");
}

export async function publishDataset(input: PublishDatasetInput, db: Kysely<Database>): Promise<DatasetVersion> {
  return db.transaction().execute(async (trx) => {
    // Version generations are global visibility state, so providers serialize only this allocation.
    await sql`select pg_advisory_xact_lock(817242991)`.execute(trx);
    const run = await trx.selectFrom("sync_runs").select(["id", "status", "provider"])
      .where("id", "=", input.syncRunId).executeTakeFirst();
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
    const generation = (BigInt(latest?.generation ?? "0") + 1n).toString();
    await publishDimensions(input, trx);
    await validateFactTeamEraOwnership(facts, trx);
    await publishOverrideApplications(input, trx);
    await publishMedia(input, trx);
    for (const item of facts?.series ?? []) await upsertSeries(item, generation, input.sourceObjectId!, trx);
    for (const item of facts?.games ?? []) await upsertGame(item, generation, input.sourceObjectId!, trx);
    await retireMissingFacts(input, facts, generation, trx);
    if (rosterGameIds.length > 0) {
      const source = await trx.selectFrom("source_objects").select("provider").where("id", "=", input.sourceObjectId!).executeTakeFirstOrThrow();
      const games = await trx.selectFrom("game_facts").select(["id", "provider"]).where("id", "in", rosterGameIds).execute();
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
      if (gamePlayers.length > 0) {
        await trx.insertInto("game_players").values(gamePlayers.map((item) => ({
          game_id: item.gameId, player_entity_id: item.playerEntityId, side: item.side, team_entity_id: item.teamEntityId,
        }))).onConflict((conflict) => conflict.columns(["game_id", "player_entity_id"]).doUpdateSet((eb) => ({ side: eb.ref("excluded.side"), team_entity_id: eb.ref("excluded.team_entity_id") }))).execute();
      }
    }
    const finishedAt = new Date();
    const version = await trx.insertInto("dataset_versions").values({ id: randomUUID(), version: input.version, sync_run_id: input.syncRunId, generation })
      .returning(["id", "version", "published_at", "sync_run_id", "generation"]).executeTakeFirstOrThrow();
    if (input.coverage.length) await trx.insertInto("coverage_status").values(input.coverage.map((coverage) => ({
      id: randomUUID(), dataset_version_id: version.id, provider: coverage.provider, competition: coverage.competition,
      season_year: coverage.seasonYear, earliest_date: coverage.earliestDate ?? null, latest_date: coverage.latestDate ?? null,
      status: coverage.status, detail: coverage.detail ?? null,
    }))).execute();
    await trx.updateTable("sync_runs").set({ status: "succeeded", finished_at: finishedAt }).where("id", "=", input.syncRunId).execute();
    return { id: version.id, version: version.version, publishedAt: version.published_at.toISOString(), syncRunId: version.sync_run_id, generation: version.generation };
  });
}

export function validateProviderBinding(input: PublishDatasetInput, provider: string): void {
  const values = [
    ...(input.dimensions?.entities ?? []).map((item) => item.provider), ...(input.dimensions?.regions ?? []).map((item) => item.provider),
    ...(input.dimensions?.teamEras ?? []).map((item) => item.provider), ...(input.dimensions?.tournaments ?? []).map((item) => item.provider),
    ...(input.media ?? []).map((item) => item.provider), ...input.coverage.map((item) => item.provider),
    ...(input.facts?.series ?? []).map((item) => item.provider), ...(input.facts?.games ?? []).map((item) => item.provider),
    ...(input.publicationScopes ?? []).map((item) => item.provider),
  ];
  if (values.some((value) => value !== provider)) throw new Error(`Published dataset provider must match sync run provider ${provider}.`);
}

async function validateFactTeamEraOwnership(facts: CanonicalFacts | undefined, trx: Kysely<Database>): Promise<void> {
  const factRows = [...(facts?.series ?? []), ...(facts?.games ?? [])];
  const eraIds = [...new Set(factRows.flatMap((fact) => [fact.sideAEraId, fact.sideBEraId]).filter((id): id is string => id !== null && id !== undefined))];
  if (eraIds.length === 0) return;
  const eras = await trx.selectFrom("team_eras").select(["id", "team_entity_id"]).where("id", "in", eraIds).execute();
  const teamByEra = new Map(eras.map((era) => [era.id, era.team_entity_id]));
  for (const fact of factRows) {
    for (const [side, eraId, teamId] of [["A", fact.sideAEraId, fact.sideATeamId], ["B", fact.sideBEraId, fact.sideBTeamId]] as const) {
      if (eraId !== null && eraId !== undefined && teamByEra.get(eraId) !== teamId) {
        throw new Error(`Canonical fact ${fact.id} side ${side} team era ${eraId} does not belong to team ${teamId}.`);
      }
    }
  }
}

async function reconcileExistingGameIdentities(
  facts: CanonicalFacts | undefined,
  rosterGameIds: readonly string[],
  trx: Kysely<Database>,
): Promise<{ facts: CanonicalFacts | undefined; rosterGameIds: readonly string[] }> {
  const games = facts?.games ?? [];
  if (games.length === 0) return { facts, rosterGameIds };
  assertDistinctGameSlots(games);
  const provider = games[0]!.provider;
  const existing = await trx.selectFrom("game_facts").select(["id", "series_id", "game_number", "side_a_team_id", "side_b_team_id", "winner_team_id"])
    .where("provider", "=", provider).where("series_id", "in", [...new Set(games.map((game) => game.seriesId))]).execute();
  return remapExistingGameIdentities(facts, rosterGameIds, existing);
}

/** 同一批中兩個 game 不可佔用同一個 series／局號。 */
export function assertDistinctGameSlots(games: readonly GameFactInput[]): void {
  const stagedSlots = new Map<string, string>();
  for (const game of games) {
    const slot = `${game.seriesId}:${game.gameNumber}`;
    const previous = stagedSlots.get(slot);
    if (previous !== undefined && previous !== game.id) {
      throw new Error(`Canonical games ${previous} and ${game.id} claim the same series/game number ${slot}.`);
    }
    stagedSlots.set(slot, game.id);
  }
}

export interface ExistingGameIdentity { id: string; series_id: string; game_number: number; side_a_team_id: string; side_b_team_id: string; winner_team_id: string | null }

/** 上游換 source key 時沿用既有 game 的識別值（純函式；既有列由呼叫端以同一 provider 與 series 查出）。 */
export function remapExistingGameIdentities(
  facts: CanonicalFacts | undefined,
  rosterGameIds: readonly string[],
  existing: readonly ExistingGameIdentity[],
): { facts: CanonicalFacts | undefined; rosterGameIds: readonly string[] } {
  const games = facts?.games ?? [];
  const existingBySlot = new Map(existing.map((game) => [`${game.series_id}:${game.game_number}`, game.id]));
  const existingById = new Map(existing.map((game) => [game.id, game]));
  const idMap = new Map<string, string>();
  for (const game of games) {
    const existingId = existingBySlot.get(`${game.seriesId}:${game.gameNumber}`);
    if (existingId !== undefined && existingId !== game.id) {
      const prior = existingById.get(existingId)!;
      if (prior.side_a_team_id !== game.sideATeamId || prior.side_b_team_id !== game.sideBTeamId || prior.winner_team_id !== (game.winnerTeamId ?? null)) {
        throw new Error(`Canonical game ${game.id} conflicts with existing game ${existingId} at ${game.seriesId}:${game.gameNumber}.`);
      }
      idMap.set(game.id, existingId);
    }
  }
  if (idMap.size === 0) return { facts, rosterGameIds };
  const remap = (id: string): string => idMap.get(id) ?? id;
  return {
    facts: facts === undefined ? facts : {
      ...facts,
      ...(facts.games === undefined ? {} : { games: facts.games.map((game) => ({ ...game, id: remap(game.id) })) }),
      ...(facts.gamePlayers === undefined ? {} : { gamePlayers: facts.gamePlayers.map((player) => ({ ...player, gameId: remap(player.gameId) })) }),
    },
    rosterGameIds: rosterGameIds.map(remap),
  };
}

async function retireMissingFacts(input: PublishDatasetInput, facts: CanonicalFacts | undefined, generation: string, trx: Kysely<Database>): Promise<void> {
  const scopes = (input.publicationScopes ?? []).filter((scope) => scope.status === "complete" && scope.unresolvedRows === 0);
  if (scopes.length === 0) return;
  if (input.sourceObjectId === undefined) throw new Error("Fact retirement requires source object provenance.");
  const stagedSeries = new Set((facts?.series ?? []).map((item) => item.id)); const stagedGames = new Set((facts?.games ?? []).map((item) => item.id));
  for (const scope of scopes) {
    const from = new Date(`${scope.from}T00:00:00Z`); const to = new Date(`${scope.to}T00:00:00Z`);
    if (!Number.isFinite(from.valueOf()) || !Number.isFinite(to.valueOf()) || from >= to) throw new Error("Publication scope requires a valid UTC [from,to) range.");
    const series = await trx.selectFrom("series_facts as fact").innerJoin("tournaments as tournament", "tournament.id", "fact.tournament_id").select("fact.id")
      .where("fact.provider", "=", scope.provider).where("tournament.provider", "=", scope.provider).where("tournament.source_key", "=", scope.tournamentSourceKey)
      .where("fact.played_at", ">=", from).where("fact.played_at", "<", to).execute();
    for (const row of series) if (!stagedSeries.has(row.id)) {
      await authorizeExistingFact("series_facts", row.id, input.sourceObjectId, trx);
      await trx.updateTable("series_facts").set({ retired_generation: generation }).where("id", "=", row.id).execute();
    }
    const games = await trx.selectFrom("game_facts as fact").innerJoin("series_facts as series", "series.id", "fact.series_id").innerJoin("tournaments as tournament", "tournament.id", "series.tournament_id").select("fact.id")
      .where("fact.provider", "=", scope.provider).where("tournament.provider", "=", scope.provider).where("tournament.source_key", "=", scope.tournamentSourceKey)
      .where("fact.played_at", ">=", from).where("fact.played_at", "<", to).execute();
    for (const row of games) if (!stagedGames.has(row.id)) {
      await authorizeExistingFact("game_facts", row.id, input.sourceObjectId, trx);
      await trx.updateTable("game_facts").set({ retired_generation: generation }).where("id", "=", row.id).execute();
    }
  }
}

/** `slug`, but nullable so a caller can fall back instead of failing the publication. */
function slugifiable(value: string): string | null {
  const result = value.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return result || null;
}

export function slug(value: string): string {
  const result = slugifiable(value);
  if (result === null) throw new Error(`Cannot derive a canonical slug from ${value}.`);
  return result;
}

export interface StagedEntityRow {
  id: string;
  provider: string;
  sourceKeys: readonly string[];
  kind: "team" | "player" | "region";
  canonicalName: string;
  playerId: string | null;
}

interface PublicationEntityRow extends StagedEntityRow {
  slug: string;
}

export interface PublishedEntityIdentity {
  kind: "team" | "player" | "region";
  playerId: string | null;
}

/** Generous bound: no legitimate team, region, or player name approaches it. */
const MAX_ENTITY_NAME_LENGTH = 120;

/**
 * Refuse a canonical name that cannot be published safely. Only emptiness, control
 * characters, and absurd lengths are rejected, so legitimate names in any script still
 * publish — including scripts `slug` cannot romanize.
 */
export function assertPublishableEntityName(name: string, id: string): void {
  if (name.trim() === "") throw new Error(`Staged entity ${id} canonical name is empty.`);
  if (/\p{Cc}/u.test(name)) throw new Error(`Staged entity ${id} canonical name contains control characters.`);
  if (name.length > MAX_ENTITY_NAME_LENGTH) throw new Error(`Staged entity ${id} canonical name exceeds ${MAX_ENTITY_NAME_LENGTH} characters.`);
}

/**
 * A player's immutable identity is the public ID, not the real name held by
 * `canonical_name`: Leaguepedia editors legitimately correct real names, and refusing the
 * correction wedges every later publication behind a fail-closed guard. Adopt the value —
 * an upstream `Players.Name`, or a reviewed override `canonicalName` that `normalize` also
 * resolves into this field — only while a public ID anchors the identity on both sides, so
 * legacy rows (whose `canonical_name` is still the public label) and every non-player kind
 * stay fail-closed. The superseded name survives as an append-only alias.
 */
export function canAdoptUpstreamPlayerRealName(published: PublishedEntityIdentity, incoming: PublishedEntityIdentity): boolean {
  return published.kind === "player" && incoming.kind === "player" && published.playerId !== null && incoming.playerId !== null;
}

/**
 * Resolve the slug of every staged entity. A slug that is already published is fixed
 * published data — a search surface and a snapshot field — and is never re-derived, so a
 * corrected name cannot move it. Only an entity that has never been published needs one
 * derived, and that derivation is lazy so a corrected name `slug` cannot romanize (for
 * example a CJK real name) does not abort the publication. A name with no ASCII
 * alphanumerics falls back to an opaque slug keyed by the canonical ID; `slug` is only a
 * search surface, and names, aliases, and public IDs stay searchable regardless. A derived
 * slug that another entity already owns gains the canonical ID suffix.
 */
export function resolveEntitySlugs<T extends { id: string; canonicalName: string }>(
  staged: readonly T[],
  published: readonly { id: string; slug: string }[],
): (T & { slug: string })[] {
  const slugOwners = new Map(published.map((row) => [row.slug, row.id]));
  const existingSlugs = new Map(published.map((row) => [row.id, row.slug]));
  const resolved = new Map<string, string>();
  // Conflict detection is order-sensitive, so resolve in a stable canonical order.
  for (const item of [...staged].sort((a, b) => a.id.localeCompare(b.id))) {
    const publishedSlug = existingSlugs.get(item.id);
    let resolvedSlug = publishedSlug ?? slugifiable(item.canonicalName) ?? `entity-${item.id}`;
    if (publishedSlug === undefined && slugOwners.has(resolvedSlug) && slugOwners.get(resolvedSlug) !== item.id) resolvedSlug = `${resolvedSlug}-${item.id}`;
    const owner = slugOwners.get(resolvedSlug);
    if (owner !== undefined && owner !== item.id) throw new Error(`Canonical slug ${resolvedSlug} conflicts with published entity ${owner}.`);
    slugOwners.set(resolvedSlug, item.id);
    resolved.set(item.id, resolvedSlug);
  }
  return staged.map((item) => ({ ...item, slug: resolved.get(item.id)! }));
}

async function assertImmutableEntity(id: string, expected: PublicationEntityRow, trx: Kysely<Database>): Promise<void> {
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
  // Unreachable while resolveEntitySlugs pins every already published entity to its own
  // published slug; retained as a drift detector should that ever stop being true.
  if (row.slug !== expected.slug) {
    throw new Error(`Published entity ${id} slug conflicts for source keys [${(await sourceRows()).join(", ")}] and [${expected.sourceKeys.join(", ")}]: existing "${row.slug}", incoming "${expected.slug}".`);
  }
  if (row.player_id !== null && expected.playerId !== null && row.player_id !== expected.playerId) {
    throw new Error(`Published entity ${id} player ID conflicts for source keys [${(await sourceRows()).join(", ")}] and [${expected.sourceKeys.join(", ")}]: existing "${row.player_id}", incoming "${expected.playerId}".`);
  }
}

export function mergeConsistentStagedEntities(rows: readonly StagedEntityRow[]): StagedEntityRow[] {
  const entities = new Map<string, StagedEntityRow>();
  for (const row of rows) {
    // PostgreSQL compares uuid case-insensitively, so key this merge the same way; otherwise
    // ids differing only in case bypass the merge and reach the same published row twice.
    const key = row.id.toLowerCase();
    const previous = entities.get(key);
    if (previous === undefined) {
      entities.set(key, row);
      continue;
    }
    const sources = `source keys [${previous.sourceKeys.join(", ")}] and [${row.sourceKeys.join(", ")}]`;
    if (previous.kind !== row.kind) throw new Error(`Staged entity ${row.id} kind conflicts for ${sources}: existing "${previous.kind}", incoming "${row.kind}".`);
    if (previous.canonicalName !== row.canonicalName) throw new Error(`Staged entity ${row.id} canonical name conflicts for ${sources}: existing "${previous.canonicalName}", incoming "${row.canonicalName}".`);
    if (previous.playerId !== null && row.playerId !== null && previous.playerId !== row.playerId) {
      throw new Error(`Staged entity ${row.id} player ID conflicts for ${sources}: existing "${previous.playerId}", incoming "${row.playerId}".`);
    }
    entities.set(key, {
      ...previous,
      sourceKeys: [...new Set([...previous.sourceKeys, ...row.sourceKeys])],
      playerId: previous.playerId ?? row.playerId,
    });
  }
  return [...entities.values()];
}

async function publishDimensions(input: PublishDatasetInput, trx: Kysely<Database>): Promise<void> {
  const dimensions = input.dimensions;
  if (dimensions === undefined) return;
  const entityRows: StagedEntityRow[] = [
    ...dimensions.regions.map((item) => ({ id: item.id, provider: item.provider, sourceKeys: [item.sourceKey], kind: "region" as const, canonicalName: item.name, playerId: null })),
    ...dimensions.entities.map((item) => ({ id: item.id, provider: item.provider, sourceKeys: item.sourceKeys, kind: item.kind, canonicalName: item.canonicalName, playerId: item.playerId ?? null })),
  ];
  const canonicalEntityRows = mergeConsistentStagedEntities(entityRows);
  for (const item of canonicalEntityRows) assertPublishableEntityName(item.canonicalName, item.id);
  // 不同選手可能同名；以 canonical ID 區分。已發佈的 slug 是既成的已發佈資料（搜尋面與
  // snapshot 欄位；公開路由由 entity_public_ids 擁有），即使上游更正真名也不再重新推導。
  const publishedSlugs = await trx.selectFrom("entities").select(["id", "slug"]).execute();
  const resolvedEntityRows = resolveEntitySlugs(canonicalEntityRows, publishedSlugs);
  for (const item of resolvedEntityRows) await assertImmutableEntity(item.id, item, trx);
  for (const item of resolvedEntityRows) await trx.insertInto("entities").values({
    id: item.id, kind: item.kind, canonical_name: item.canonicalName, slug: item.slug, player_id: item.playerId,
  }).onConflict((conflict) => conflict.column("id").doUpdateSet((eb) => ({
    // Only an adopted player real name can differ here; every other drift already failed
    // closed in assertImmutableEntity. The slug is deliberately left untouched so a
    // published slug never moves.
    canonical_name: eb.ref("excluded.canonical_name"),
    player_id: eb.fn.coalesce(eb.ref("entities.player_id"), eb.ref("excluded.player_id")),
  }))).execute();
  for (const entity of dimensions.entities) {
    const aliases = [...new Set([...entity.sourceKeys, ...entity.aliases, entity.canonicalName])];
    for (const [index, displayName] of aliases.entries()) {
      const sourceKey = entity.sourceKeys[index] ?? `${entity.sourceKeys[0] ?? entity.id}:alias:${displayName}`;
      const existing = await trx.selectFrom("entity_aliases").select(["entity_id", "display_name"]).where("provider", "=", entity.provider).where("source_key", "=", sourceKey).executeTakeFirst();
      if (existing !== undefined && (existing.entity_id !== entity.id || existing.display_name !== displayName)) throw new Error(`Immutable alias ${entity.provider}:${sourceKey} conflicts with staged identity.`);
      await trx.insertInto("entity_aliases").values({ id: randomUUID(), entity_id: entity.id, provider: entity.provider, source_key: sourceKey, display_name: displayName }).onConflict((conflict) => conflict.columns(["provider", "source_key"]).doNothing()).execute();
    }
  }
  for (const region of dimensions.regions) {
    const existing = await trx.selectFrom("entity_aliases").select(["entity_id", "display_name"]).where("provider", "=", region.provider).where("source_key", "=", region.sourceKey).executeTakeFirst();
    if (existing !== undefined && (existing.entity_id !== region.id || existing.display_name !== region.name)) throw new Error(`Immutable region alias ${region.provider}:${region.sourceKey} conflicts with staged identity.`);
    await trx.insertInto("entity_aliases").values({ id: randomUUID(), entity_id: region.id, provider: region.provider, source_key: region.sourceKey, display_name: region.name }).onConflict((conflict) => conflict.columns(["provider", "source_key"]).doNothing()).execute();
  }
  for (const era of dimensions.teamEras) {
    const eraSlug = `${slug(era.displayName)}-${era.id.slice(0, 8)}`;
    const existing = await trx.selectFrom("team_eras").select(["team_entity_id", "display_name", "slug", "valid_from", "valid_to"]).where("id", "=", era.id).executeTakeFirst();
    if (existing !== undefined && (existing.team_entity_id !== era.teamEntityId || existing.display_name !== era.displayName || existing.slug !== eraSlug || existing.valid_from !== (era.validFrom ?? null) || existing.valid_to !== (era.validTo ?? null))) throw new Error(`Immutable team era ${era.id} conflicts with staged data.`);
    await trx.insertInto("team_eras").values({ id: era.id, team_entity_id: era.teamEntityId, display_name: era.displayName, slug: eraSlug, valid_from: era.validFrom ?? null, valid_to: era.validTo ?? null }).onConflict((conflict) => conflict.column("id").doNothing()).execute();
    if (era.regionId && era.validFrom) {
      const regionId = era.regionId; const validFrom = era.validFrom; const validTo = era.validTo ?? null;
      const existingRegion = await trx.selectFrom("team_region_history").select(["team_entity_id", "region_entity_id", "valid_from", "valid_to"]).where("provider", "=", era.provider).where("source_key", "=", era.sourceKey).executeTakeFirst();
      if (existingRegion !== undefined && (existingRegion.team_entity_id !== era.teamEntityId || existingRegion.region_entity_id !== regionId || existingRegion.valid_from !== validFrom || existingRegion.valid_to !== validTo)) throw new Error(`Immutable team region history ${era.provider}:${era.sourceKey} conflicts with staged data.`);
      await trx.insertInto("team_region_history").values({ team_entity_id: era.teamEntityId, region_entity_id: regionId, valid_from: validFrom, valid_to: validTo, provider: era.provider, source_key: era.sourceKey }).onConflict((conflict) => conflict.columns(["provider", "source_key"]).doNothing()).execute();
    }
  }
  await ensurePublicIds(trx);
  for (const tournament of dimensions.tournaments) {
    const existing = await trx.selectFrom("tournaments").select(["id", "provider", "source_key", "name", "category", "league_slug", "start_date", "end_date"]).where((eb) => eb.or([eb("id", "=", tournament.id), eb.and([eb("provider", "=", tournament.provider), eb("source_key", "=", tournament.sourceKey)])])).executeTakeFirst();
    if (existing !== undefined && (existing.id !== tournament.id || existing.provider !== tournament.provider || existing.source_key !== tournament.sourceKey || existing.name !== tournament.name || existing.category !== tournament.category || existing.league_slug !== (tournament.leagueSlug ?? null) || existing.start_date !== (tournament.validFrom ?? null) || existing.end_date !== (tournament.validTo ?? null))) throw new Error(`Immutable tournament identity ${tournament.provider}:${tournament.sourceKey} conflicts with staged data.`);
    await trx.insertInto("tournaments").values({ id: tournament.id, provider: tournament.provider, source_key: tournament.sourceKey, name: tournament.name, category: tournament.category, league_slug: tournament.leagueSlug ?? null, start_date: tournament.validFrom ?? null, end_date: tournament.validTo ?? null }).onConflict((conflict) => conflict.column("id").doNothing()).execute();
  }
}

async function publishOverrideApplications(input: PublishDatasetInput, trx: Kysely<Database>): Promise<void> {
  const files = (input.overrideApplications ?? []).map((item) => item.overrideFile);
  if (new Set(files).size !== files.length) throw new Error("A published run may associate each reviewed override file only once.");
  for (const item of input.overrideApplications ?? []) {
    await trx.insertInto("override_applications").values({ id: randomUUID(), override_file: item.overrideFile, checksum: item.checksum }).onConflict((conflict) => conflict.columns(["override_file", "checksum"]).doNothing()).execute();
    const application = await trx.selectFrom("override_applications").select("id").where("override_file", "=", item.overrideFile).where("checksum", "=", item.checksum).executeTakeFirstOrThrow();
    await trx.insertInto("override_application_runs").values({ override_application_id: application.id, sync_run_id: input.syncRunId }).onConflict((conflict) => conflict.columns(["override_application_id", "sync_run_id"]).doNothing()).execute();
  }
}

async function publishMedia(input: PublishDatasetInput, trx: Kysely<Database>): Promise<void> {
  for (const item of input.media ?? []) {
    if (!item.entityId && !item.teamEraId) throw new Error("Published media requires a canonical entity or team era owner.");
    if (item.rightsBasis !== undefined && (!validMediaRights(item) || Boolean(item.entityId) === Boolean(item.teamEraId))) throw new Error("Editorial media requires verified rights and exactly one owner.");
    const entity = item.entityId ? await trx.selectFrom("entities").select("kind").where("id", "=", item.entityId).executeTakeFirstOrThrow() : null;
    const kind = item.teamEraId || entity?.kind === "team" || entity?.kind === "region" ? "logo" : "portrait";
    const object = await trx.selectFrom("media_objects").select(["checksum", "content_type", "byte_size"]).where("object_key", "=", item.objectKey).executeTakeFirst();
    if (object !== undefined && (object.checksum !== item.checksum || object.content_type !== item.contentType || object.byte_size !== item.byteSize)) throw new Error(`Immutable media object ${item.objectKey} conflicts with staged metadata.`);
    if (object === undefined) await trx.insertInto("media_objects").values({ object_key: item.objectKey, checksum: item.checksum, content_type: item.contentType, byte_size: item.byteSize }).execute();
    if (item.rightsBasis !== undefined && entity?.kind === "region") throw new Error("Editorial media is limited to players and teams.");
    const existing = await trx.selectFrom("media_assets").select(["id", "provider", "source_url", "attribution", "license", "rights_basis"]).where("object_key", "=", item.objectKey)
      .where(item.entityId ? "entity_id" : "team_era_id", "=", item.entityId ?? item.teamEraId!).executeTakeFirst();
    if (existing !== undefined && (existing.provider !== item.provider || existing.source_url !== item.sourceUrl || existing.attribution !== item.attribution || existing.license !== (item.license ?? null))) throw new Error(`Immutable media owner metadata conflicts for ${item.objectKey}.`);
    if (existing !== undefined && JSON.stringify(existing.rights_basis === null ? null : MediaRightsBasisSchema.parse(existing.rights_basis)) !== JSON.stringify(item.rightsBasis ?? null)) throw new Error(`Immutable media rights basis conflicts for ${item.objectKey}.`);
    if (item.entityId) await trx.updateTable("media_assets").set({ is_current: false }).where("entity_id", "=", item.entityId).where("kind", "=", kind).execute();
    else await trx.updateTable("media_assets").set({ is_current: false }).where("team_era_id", "=", item.teamEraId!).where("kind", "=", kind).execute();
    if (existing === undefined) {
      await trx.insertInto("media_assets").values({ id: randomUUID(), entity_id: item.entityId ?? null, team_era_id: item.teamEraId ?? null, kind, provider: item.provider, source_url: item.sourceUrl, object_key: item.objectKey, attribution: item.attribution, license: item.license ?? null, rights_basis: item.rightsBasis ?? null, is_current: true }).execute();
    } else await trx.updateTable("media_assets").set({ is_current: true }).where("id", "=", existing.id).execute();
  }
}

async function authorizeExistingFact(table: "series_facts" | "game_facts", id: string, sourceObjectId: string, trx: Kysely<Database>): Promise<boolean> {
  const existing = await trx.selectFrom(table).select("id").where("id", "=", id).executeTakeFirst();
  if (existing !== undefined) await sql`select riftversus_authorize_fact_update(${sql.lit(table)}::regclass, ${id}::uuid, 'source_object', ${sourceObjectId}::uuid)`.execute(trx);
  return existing !== undefined;
}

async function upsertSeries(item: SeriesFactInput, generation: string, sourceObjectId: string, trx: Kysely<Database>) {
  const existing = await authorizeExistingFact("series_facts", item.id, sourceObjectId, trx);
  const values = { id: item.id, provider: item.provider, source_key: item.sourceKey, tournament_id: item.tournamentId, played_at: item.playedAt, best_of: item.bestOf, completed: item.completed, side_a_team_id: item.sideATeamId, side_a_era_id: item.sideAEraId ?? null, side_a_region_id: item.sideARegionId ?? null, side_b_team_id: item.sideBTeamId, side_b_era_id: item.sideBEraId ?? null, side_b_region_id: item.sideBRegionId ?? null, side_a_score: item.sideAScore ?? null, side_b_score: item.sideBScore ?? null, winner_team_id: item.winnerTeamId ?? null, publication_generation: generation, retired_generation: null };
  await trx.insertInto("series_facts").values(values).onConflict((conflict) => conflict.column("id").doUpdateSet(values)).execute();
  if (!existing) await trx.insertInto("fact_mutation_audits").values({ fact_table: "series_facts", fact_id: item.id, source_object_id: sourceObjectId, override_application_id: null, old_payload: {}, new_payload: values }).execute();
}

async function upsertGame(item: GameFactInput, generation: string, sourceObjectId: string, trx: Kysely<Database>) {
  const existing = await authorizeExistingFact("game_facts", item.id, sourceObjectId, trx);
  const values = { id: item.id, provider: item.provider, source_key: item.sourceKey, series_id: item.seriesId, game_number: item.gameNumber, played_at: item.playedAt, side_a_team_id: item.sideATeamId, side_a_era_id: item.sideAEraId ?? null, side_a_region_id: item.sideARegionId ?? null, side_b_team_id: item.sideBTeamId, side_b_era_id: item.sideBEraId ?? null, side_b_region_id: item.sideBRegionId ?? null, winner_team_id: item.winnerTeamId ?? null, publication_generation: generation, retired_generation: null };
  await trx.insertInto("game_facts").values(values).onConflict((conflict) => conflict.column("id").doUpdateSet(values)).execute();
  if (!existing) await trx.insertInto("fact_mutation_audits").values({ fact_table: "game_facts", fact_id: item.id, source_object_id: sourceObjectId, override_application_id: null, old_payload: {}, new_payload: values }).execute();
}

export async function failSyncRun(input: FailSyncRunInput, db: Kysely<Database>): Promise<void> {
  await db.updateTable("sync_runs").set({ status: "failed", finished_at: new Date(), error: input.error })
    .where("id", "=", input.syncRunId).where("status", "=", "running").execute();
}

function advisoryLockKey(provider: string): bigint {
  let hash = 0xcbf29ce484222325n;
  for (const character of provider) {
    hash ^= BigInt(character.codePointAt(0) ?? 0);
    hash = BigInt.asIntN(64, hash * 0x100000001b3n);
  }
  return hash;
}

export async function withSyncAdvisoryLock<T>(provider: string, callback: () => Promise<T>, db: Kysely<Database>): Promise<"ran" | "locked"> {
  return db.connection().execute(async (connection) => {
    const key = advisoryLockKey(provider).toString();
    const lock = await sql<{ acquired: boolean }>`select pg_try_advisory_lock(${key}::bigint) as acquired`.execute(connection);
    if (!lock.rows[0]?.acquired) return "locked";
    let operationFailed = false;
    let operationError: unknown;
    try { await callback(); }
    catch (error) { operationFailed = true; operationError = error; }
    let releaseFailed = false;
    let releaseError: unknown;
    try { await sql`select pg_advisory_unlock(${key}::bigint)`.execute(connection); }
    catch (error) { releaseFailed = true; releaseError = error; }
    if (releaseFailed && operationFailed) throw new AggregateError([operationError, releaseError], "Sync operation and advisory lock release both failed.", { cause: operationError });
    if (releaseFailed) throw releaseError;
    if (operationFailed) throw operationError;
    return "ran";
  });
}
