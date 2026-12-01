// SQLite 專用 seed：沿用 seed.ts 的 seedIds，以直接 INSERT 寫入符合 STRICT 型別的值（0/1 boolean、
// UTC 6 位小數時間、BigInt generation）。不呼叫任何 SQLite repository 函式；在任何寫入範圍之外以 autocommit 執行。
import type { Kysely } from "kysely";

import { fold } from "../../src/sqlite/fold.js";
import type { SqliteSchema } from "../../src/sqlite/types.js";
import { seedIds } from "./seed.js";

export { seedIds };

const at = (date: string) => `${date}T12:00:00.000000Z`;
const entity = (id: string, kind: "player" | "team" | "region", canonical_name: string, slug: string) =>
  ({ id, kind, canonical_name, slug, canonical_name_fold: fold(canonical_name), slug_fold: fold(slug), created_at: at("2024-01-01"), updated_at: at("2024-01-01") });

/** 一場有一局（t1Game）的完賽 BO5、一場沒有局的未完賽 BO3（incompleteSeries），以及兩種 provenance。 */
export async function seedSqliteFacts(db: Kysely<SqliteSchema>): Promise<void> {
  await db.insertInto("entities").values([
    entity(seedIds.t1, "team", "T1", "t1"),
    entity(seedIds.weibo, "team", "Weibo Gaming", "weibo"),
    entity(seedIds.genG, "team", "Gen.G", "geng"),
    entity(seedIds.lck, "region", "LCK", "lck"),
    entity(seedIds.lpl, "region", "LPL", "lpl"),
  ]).execute();
  await db.insertInto("team_eras").values({ id: seedIds.t1Era, team_entity_id: seedIds.t1, display_name: "T1", slug: "t1" }).execute();
  await db.insertInto("tournaments").values([
    { id: seedIds.worlds, provider: "fixture", source_key: "worlds", name: "World Championship", category: "worlds", start_date: "2024-10-01", end_date: "2024-11-02" },
    { id: seedIds.lckTournament, provider: "fixture", source_key: "lck", name: "LCK", league_slug: "lck", category: "league", start_date: "2024-01-01", end_date: "2024-12-31" },
  ]).execute();
  await db.insertInto("source_objects").values([
    { id: seedIds.sourceObject, provider: "fixture", source_key: "source-1", source_url: "https://example.test/1", object_key: "sources/1", checksum: "c1", retrieved_at: at("2024-01-01"), parser_version: "1" },
    { id: seedIds.sourceObjectTwo, provider: "fixture", source_key: "source-2", source_url: "https://example.test/2", object_key: "sources/2", checksum: "c2", retrieved_at: at("2024-01-01"), parser_version: "1" },
  ]).execute();
  await db.insertInto("override_applications").values({ id: seedIds.overrideApplication, override_file: "corrections.json", checksum: "o1", applied_at: at("2024-01-01") }).execute();
  await db.insertInto("series_facts").values([
    {
      id: seedIds.t1Series, provider: "fixture", source_key: "t1", tournament_id: seedIds.worlds, played_at: at("2024-11-02"), best_of: 5, completed: 1,
      side_a_team_id: seedIds.t1, side_a_era_id: seedIds.t1Era, side_a_region_id: seedIds.lck, side_b_team_id: seedIds.weibo, side_b_era_id: null, side_b_region_id: seedIds.lpl,
      side_a_score: 3, side_b_score: 1, winner_team_id: seedIds.t1, publication_generation: 1n, retired_generation: null,
    },
    {
      id: seedIds.incompleteSeries, provider: "fixture", source_key: "incomplete", tournament_id: seedIds.lckTournament, played_at: at("2024-07-02"), best_of: 3, completed: 0,
      side_a_team_id: seedIds.t1, side_a_era_id: null, side_a_region_id: null, side_b_team_id: seedIds.genG, side_b_era_id: null, side_b_region_id: null,
      side_a_score: null, side_b_score: null, winner_team_id: null, publication_generation: 1n, retired_generation: null,
    },
  ]).execute();
  await db.insertInto("game_facts").values({
    id: seedIds.t1Game, provider: "fixture", source_key: "t1-1", series_id: seedIds.t1Series, game_number: 1, played_at: at("2024-11-02"),
    side_a_team_id: seedIds.t1, side_a_era_id: seedIds.t1Era, side_a_region_id: seedIds.lck, side_b_team_id: seedIds.weibo, side_b_era_id: null, side_b_region_id: seedIds.lpl,
    winner_team_id: seedIds.t1, publication_generation: 1n, retired_generation: null,
  }).execute();
}

export const publicationIds = {
  run: "99999999-0000-4000-8000-000000000001",
  datasetVersion: "99999999-0000-4000-8000-000000000002",
  appliedOverride: "99999999-0000-4000-8000-000000000003",
  reservedEntity: "99999999-0000-4000-8000-000000000004",
  reservedEra: "99999999-0000-4000-8000-000000000005",
} as const;

/**
 * 任務 4b：在 seedSqliteFacts 之上補兩名選手、第二個 T1 era（沒有 public ID）與各受保護表的一列（發布紀錄、媒體、public ID、reservation、稽核），
 * 以及一列 game_players 與 team_region_history。seedIds 的 sourceObjectTwo 與 overrideApplication 維持沒有被參照。
 */
export async function seedSqlitePublication(db: Kysely<SqliteSchema>): Promise<void> {
  await db.insertInto("entities").values([
    entity(seedIds.faker, "player", "Faker", "faker"),
    entity(seedIds.xiaohu, "player", "Xiaohu", "xiaohu"),
  ]).execute();
  await db.insertInto("team_eras").values({ id: seedIds.sktEra, team_entity_id: seedIds.t1, display_name: "SK Telecom T1", slug: "skt" }).execute();
  await db.insertInto("game_players").values({ game_id: seedIds.t1Game, player_entity_id: seedIds.faker, side: "a", team_entity_id: seedIds.t1 }).execute();
  await db.insertInto("team_region_history").values({ team_entity_id: seedIds.t1, region_entity_id: seedIds.lck, valid_from: "2024-01-01", provider: "fixture", source_key: "t1-lck" }).execute();
  await db.insertInto("sync_runs").values({ id: publicationIds.run, provider: "fixture", mode: "sync", status: "succeeded", parser_version: "1", started_at: at("2024-11-03"), finished_at: at("2024-11-03") }).execute();
  await db.insertInto("dataset_versions").values({ id: publicationIds.datasetVersion, version: "seed-v1", published_at: at("2024-11-03"), sync_run_id: publicationIds.run, generation: 1n }).execute();
  await db.insertInto("override_applications").values({ id: publicationIds.appliedOverride, override_file: "applied.json", checksum: "o2", applied_at: at("2024-11-03") }).execute();
  await db.insertInto("override_application_runs").values({ override_application_id: publicationIds.appliedOverride, sync_run_id: publicationIds.run }).execute();
  await db.insertInto("fact_mutation_audits").values({
    audit_id: 1, fact_table: "series_facts", fact_id: seedIds.t1Series, source_object_id: seedIds.sourceObject, override_application_id: null,
    changed_at: at("2024-11-03"), old_payload: "{}", new_payload: "{}",
  }).execute();
  await db.insertInto("media_objects").values({ object_key: "media/shared.png", checksum: "sha256:shared", content_type: "image/png", byte_size: 42 }).execute();
  await db.insertInto("entity_public_ids").values([
    { entity_id: seedIds.t1, kind: "team", public_id: "t1" },
    { entity_id: seedIds.faker, kind: "player", public_id: "faker" },
  ]).execute();
  await db.insertInto("team_era_public_ids").values({ team_era_id: seedIds.t1Era, entity_id: seedIds.t1, public_id: "t1" }).execute();
  await db.insertInto("entity_public_id_reservations").values({ kind: "team", public_id: "reserved", entity_id: publicationIds.reservedEntity, reserved_at: at("2024-11-03"), source: "restore" }).execute();
  await db.insertInto("team_era_public_id_reservations").values({ team_era_id: publicationIds.reservedEra, entity_id: seedIds.t1, public_id: "reserved", reserved_at: at("2024-11-03"), source: "restore" }).execute();
}
