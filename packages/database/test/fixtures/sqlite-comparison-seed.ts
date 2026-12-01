// seed.ts `seedComparisonFixture` 的 SQLite 版：同樣的列，以直接 INSERT 寫成 SQLite 儲存形式
// （fold 欄位、0/1 boolean、UTC 6 位小數時間、BigInt generation）。不呼叫任何 repository，也不配置 public ID。
import { randomUUID } from "node:crypto";

import type { Kysely } from "kysely";

import { fold } from "../../src/sqlite/fold.js";
import type { SqliteSchema } from "../../src/sqlite/types.js";
import { seedIds } from "./seed.js";

const gameId = (value: number) => `77777777-7777-4777-8777-${String(value).padStart(12, "0")}`;
const mediaId = (value: number) => `88888888-8888-4888-8888-${String(value).padStart(12, "0")}`;
const noon = (date: string) => `${date}T12:00:00.000000Z`;

export async function seedSqliteComparisonFixture(db: Kysely<SqliteSchema>): Promise<void> {
  const entity = (id: string, kind: "player" | "team" | "region", canonical_name: string, slug: string, player_id: string | null = null) =>
    ({ id, kind, canonical_name, slug, player_id, canonical_name_fold: fold(canonical_name), slug_fold: fold(slug), player_id_fold: player_id === null ? null : fold(player_id) });
  await db.insertInto("entities").values([
    entity(seedIds.t1, "team", "T1", "t1"),
    entity(seedIds.weibo, "team", "Weibo Gaming", "weibo"),
    entity(seedIds.genG, "team", "Gen.G", "geng"),
    entity(seedIds.faker, "player", "Lee Sang-hyeok", "lee-sang-hyeok", "Faker"),
    entity(seedIds.xiaohu, "player", "Xiaohu", "xiaohu"),
    entity(seedIds.substitute, "player", "Substitute", "substitute", "Substitute"),
    entity(seedIds.lpl, "region", "LPL", "lpl"),
    entity(seedIds.lck, "region", "LCK", "lck"),
  ]).execute();
  await db.insertInto("team_eras").values([
    { id: seedIds.sktEra, team_entity_id: seedIds.t1, display_name: "SK Telecom T1", slug: "skt" },
    { id: seedIds.t1Era, team_entity_id: seedIds.t1, display_name: "T1", slug: "t1" },
  ]).execute();
  const alias = (entity_id: string, source_key: string, display_name: string) =>
    ({ id: randomUUID(), entity_id, provider: "fixture", source_key, display_name, display_name_fold: fold(display_name) });
  await db.insertInto("entity_aliases").values([alias(seedIds.t1, "skt", "SKT T1"), alias(seedIds.faker, "hide-on-bush", "Hide on bush")]).execute();
  await db.insertInto("media_objects").values(["t1", "lpl", "faker", "t1-era"].map((name) =>
    ({ object_key: `media/${name}.png`, checksum: `fixture-${name}`, content_type: "image/png", byte_size: 1 }))).execute();
  const media = (id: number, kind: string, name: string, owner: { entity_id: string } | { team_era_id: string }) =>
    ({ id: mediaId(id), kind, source_url: `https://example.test/${name}.png`, object_key: `media/${name}.png`, is_current: 1 as const, entity_id: null, team_era_id: null, ...owner });
  await db.insertInto("media_assets").values([
    media(1, "logo", "t1", { entity_id: seedIds.t1 }),
    media(2, "logo", "lpl", { entity_id: seedIds.lpl }),
    media(3, "portrait", "faker", { entity_id: seedIds.faker }),
    media(4, "logo", "t1-era", { team_era_id: seedIds.t1Era }),
  ]).execute();
  await db.insertInto("tournaments").values([
    { id: seedIds.worlds, provider: "fixture", source_key: "worlds", name: "World Championship", category: "worlds", start_date: "2024-10-01", end_date: "2024-11-02" },
    { id: seedIds.lckTournament, provider: "fixture", source_key: "lck", name: "LCK", league_slug: "lck", category: "league", start_date: "2024-01-01", end_date: "2024-12-31" },
  ]).execute();
  const series = [
    { id: seedIds.sktSeries, source_key: "skt", tournament_id: seedIds.worlds, played_at: noon("2023-11-02"), best_of: 5, completed: 1 as const, side_a_team_id: seedIds.t1, side_a_era_id: seedIds.sktEra, side_a_region_id: seedIds.lck, side_b_team_id: seedIds.weibo, side_b_region_id: seedIds.lpl, side_a_score: 3, side_b_score: 1, winner_team_id: seedIds.t1 },
    { id: seedIds.t1Series, source_key: "t1", tournament_id: seedIds.worlds, played_at: noon("2024-11-02"), best_of: 5, completed: 1 as const, side_a_team_id: seedIds.t1, side_a_era_id: seedIds.t1Era, side_a_region_id: seedIds.lck, side_b_team_id: seedIds.weibo, side_b_region_id: seedIds.lpl, side_a_score: 3, side_b_score: 1, winner_team_id: seedIds.t1 },
    { id: seedIds.incompleteSeries, source_key: "incomplete", tournament_id: seedIds.lckTournament, played_at: noon("2024-07-02"), best_of: 3, completed: 0 as const, side_a_team_id: seedIds.t1, side_a_era_id: seedIds.t1Era, side_a_region_id: seedIds.lpl, side_b_team_id: seedIds.genG, side_b_region_id: seedIds.lck },
    { id: seedIds.changedSeries, source_key: "changed", tournament_id: seedIds.lckTournament, played_at: noon("2024-06-02"), best_of: 3, completed: 1 as const, side_a_team_id: seedIds.t1, side_a_era_id: seedIds.t1Era, side_a_region_id: seedIds.lpl, side_b_team_id: seedIds.genG, side_b_region_id: seedIds.lck, side_a_score: 2, side_b_score: 0, winner_team_id: seedIds.t1 },
  ];
  // 逐列插入：各列省略的欄位不同
  for (const row of series) await db.insertInto("series_facts").values({ provider: "fixture", publication_generation: 0n, ...row }).execute();
  const games = [
    { id: gameId(1), series_id: seedIds.sktSeries, source_key: "skt-1", played_at: noon("2023-11-02"), side_a_team_id: seedIds.t1, side_a_era_id: seedIds.sktEra, side_a_region_id: seedIds.lck, side_b_team_id: seedIds.weibo, side_b_region_id: seedIds.lpl, winner_team_id: seedIds.t1 },
    { id: gameId(2), series_id: seedIds.t1Series, source_key: "t1-1", played_at: noon("2024-11-02"), side_a_team_id: seedIds.t1, side_a_era_id: seedIds.t1Era, side_a_region_id: seedIds.lck, side_b_team_id: seedIds.weibo, side_b_region_id: seedIds.lpl, winner_team_id: seedIds.t1 },
    { id: gameId(3), series_id: seedIds.t1Series, source_key: "t1-2", played_at: "2024-11-02T13:00:00.000000Z", side_a_team_id: seedIds.t1, side_a_era_id: seedIds.t1Era, side_a_region_id: seedIds.lck, side_b_team_id: seedIds.weibo, side_b_region_id: seedIds.lpl, winner_team_id: seedIds.weibo },
    { id: gameId(4), series_id: seedIds.changedSeries, source_key: "changed-1", played_at: noon("2024-06-02"), side_a_team_id: seedIds.t1, side_a_era_id: seedIds.t1Era, side_a_region_id: seedIds.lpl, side_b_team_id: seedIds.genG, side_b_region_id: seedIds.lck, winner_team_id: seedIds.t1 },
  ];
  await db.insertInto("game_facts").values(games.map((row, index) => ({ provider: "fixture", publication_generation: 0n, game_number: index === 2 ? 2 : 1, ...row }))).execute();
  await db.insertInto("game_players").values([
    { game_id: gameId(1), player_entity_id: seedIds.faker, side: "a", team_entity_id: seedIds.t1 },
    { game_id: gameId(1), player_entity_id: seedIds.xiaohu, side: "b", team_entity_id: seedIds.weibo },
    { game_id: gameId(2), player_entity_id: seedIds.faker, side: "a", team_entity_id: seedIds.t1 },
    { game_id: gameId(2), player_entity_id: seedIds.xiaohu, side: "b", team_entity_id: seedIds.weibo },
    { game_id: gameId(3), player_entity_id: seedIds.substitute, side: "a", team_entity_id: seedIds.t1 },
    { game_id: gameId(3), player_entity_id: seedIds.xiaohu, side: "b", team_entity_id: seedIds.weibo },
    { game_id: gameId(4), player_entity_id: seedIds.faker, side: "a", team_entity_id: seedIds.t1 },
  ]).execute();
}
