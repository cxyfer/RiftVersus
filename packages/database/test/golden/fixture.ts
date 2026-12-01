// 方言中立的 golden fixture：PG 欄位形狀的純資料列，加上依 FK 順序插入 PG 的載入器。
// 值的表示法（沿用規格 R-DATA-42 的正規化）：
//   timestamptz -> UTC、6 位小數的文字；date -> YYYY-MM-DD；boolean -> 1/0；
//   bigint -> 十進位字串；smallint/integer -> number；jsonb -> JSON 文字。
// 本檔不得在執行期匯入 pg，SQLite 測試會直接匯入這些常數。
import { sql, type Kysely } from "kysely";

import { ensurePublicIds } from "../../src/repositories/public-ids.js";
import type { Database } from "../../src/types.js";
import { seedIds } from "../fixtures/seed.js";

export const GOLDEN_FIXTURE_VERSION = 1;

type Bool = 0 | 1;
type Side = "a" | "b";
type Kind = "player" | "team" | "region";

export interface GoldenRows {
  entities: Array<{ id: string; kind: Kind; canonical_name: string; player_id: string | null; slug: string; created_at: string; updated_at: string }>;
  entity_aliases: Array<{ id: string; entity_id: string; provider: string; source_key: string; display_name: string; valid_from: string | null; valid_to: string | null; searchable: Bool }>;
  team_eras: Array<{ id: string; team_entity_id: string; display_name: string; slug: string; valid_from: string | null; valid_to: string | null }>;
  entity_public_ids: Array<{ entity_id: string; kind: Kind; public_id: string }>;
  team_era_public_ids: Array<{ team_era_id: string; entity_id: string; public_id: string }>;
  media_objects: Array<{ object_key: string; checksum: string; content_type: string; byte_size: string }>;
  media_assets: Array<{ id: string; entity_id: string | null; team_era_id: string | null; kind: string; provider: string | null; source_url: string; object_key: string; attribution: string | null; license: string | null; rights_basis: string | null; is_current: Bool }>;
  tournaments: Array<{ id: string; provider: string; source_key: string; name: string; league_slug: string | null; category: string; tier: string | null; start_date: string | null; end_date: string | null }>;
  sync_runs: Array<{ id: string; provider: string; mode: string; status: string; parser_version: string; started_at: string; finished_at: string | null; source_count: number; inserted_count: number; updated_count: number; warning_count: number; error: string | null; reused_dataset_version_id: string | null }>;
  source_objects: Array<{ id: string; provider: string; source_key: string; source_url: string; object_key: string; checksum: string; content_type: string | null; byte_size: string | null; retrieved_at: string; parser_version: string }>;
  override_applications: Array<{ id: string; override_file: string; checksum: string; applied_at: string }>;
  series_facts: Array<{ id: string; provider: string; source_key: string; tournament_id: string; played_at: string; best_of: number; completed: Bool; side_a_team_id: string; side_a_era_id: string | null; side_a_region_id: string | null; side_b_team_id: string; side_b_era_id: string | null; side_b_region_id: string | null; side_a_score: number | null; side_b_score: number | null; winner_team_id: string | null; publication_generation: string; retired_generation: string | null }>;
  game_facts: Array<{ id: string; provider: string; source_key: string; series_id: string; game_number: number; played_at: string; side_a_team_id: string; side_a_era_id: string | null; side_a_region_id: string | null; side_b_team_id: string; side_b_era_id: string | null; side_b_region_id: string | null; winner_team_id: string | null; publication_generation: string; retired_generation: string | null }>;
  game_players: Array<{ game_id: string; player_entity_id: string; side: Side; team_entity_id: string }>;
  team_region_history: Array<{ team_entity_id: string; region_entity_id: string; valid_from: string; valid_to: string | null; provider: string; source_key: string }>;
  source_cursors: Array<{ provider: string; cursor_key: string; cursor_value: string; updated_at: string }>;
  dataset_versions: Array<{ id: string; version: string; published_at: string; sync_run_id: string; generation: string }>;
  coverage_status: Array<{ id: string; dataset_version_id: string; provider: string; competition: string; season_year: number; earliest_date: string | null; latest_date: string | null; status: string; detail: string | null }>;
  override_application_runs: Array<{ override_application_id: string; sync_run_id: string }>;
  fact_mutation_authorizations: Array<{ transaction_id: string; backend_pid: number; fact_table: string; fact_id: string; provenance_kind: string; provenance_id: string; created_at: string }>;
  fact_mutation_audits: Array<{ audit_id: string; fact_table: string; fact_id: string; source_object_id: string | null; override_application_id: string | null; changed_at: string; old_payload: string; new_payload: string }>;
}

/** canonical 的 21 張表，順序即插入順序（sync_runs 另分兩段處理互相引用）。 */
export const goldenTables = [
  "entities", "entity_aliases", "team_eras", "entity_public_ids", "team_era_public_ids", "media_objects", "media_assets",
  "tournaments", "sync_runs", "source_objects", "override_applications", "series_facts", "game_facts", "game_players",
  "team_region_history", "source_cursors", "dataset_versions", "coverage_status", "override_application_runs",
  "fact_mutation_authorizations", "fact_mutation_audits",
] as const satisfies ReadonlyArray<keyof GoldenRows>;

const numbered = (prefix: string) => (value: number) => `${prefix}-${String(value).padStart(12, "0")}`;
const gameId = numbered("77777777-7777-4777-8777");
const mediaId = numbered("88888888-8888-4888-8888");
const aliasId = numbered("99999999-9999-4999-8999");
const runId = numbered("aaaaaaaa-aaaa-4aaa-8aaa");
const versionId = numbered("bbbbbbbb-bbbb-4bbb-8bbb");
const coverageId = numbered("cccccccc-cccc-4ccc-8ccc");
const sourceId = numbered("dddddddd-dddd-4ddd-8ddd");
const overrideId = numbered("eeeeeeee-eeee-4eee-8eee");

/** seed.ts 沒有涵蓋的固定識別值。 */
export const goldenIds = {
  ...seedIds,
  reserve: "44444444-4444-4444-8444-444444444444",
  lck2013Tournament: "55555555-5555-4555-8555-555555555553",
  msiTournament: "55555555-5555-4555-8555-555555555554",
  ewcTournament: "55555555-5555-4555-8555-555555555555",
  drawSeries: "66666666-6666-4666-8666-666666666665",
  singleGameSeries: "66666666-6666-4666-8666-666666666666",
  awardedSeries: "66666666-6666-4666-8666-666666666667",
  ewcSeries: "66666666-6666-4666-8666-666666666668",
  retiringSeries: "66666666-6666-4666-8666-666666666669",
  retiredSeries: "66666666-6666-4666-8666-66666666666a",
  stagedSeries: "66666666-6666-4666-8666-66666666666b",
  historySource: sourceId(1),
  reviewedSource: sourceId(2),
} as const;

const ids = goldenIds;
const createdAt = "2026-06-01T00:00:00.000001Z";
/** publication_generation 的「尚未發布」sentinel。 */
const STAGED = "9223372036854775807";

const entity = (id: string, kind: Kind, canonical_name: string, slug: string, player_id: string | null = null) =>
  ({ id, kind, canonical_name, player_id, slug, created_at: createdAt, updated_at: createdAt });

const alias = (value: number, entity_id: string, source_key: string, display_name: string, searchable: Bool = 1) =>
  ({ id: aliasId(value), entity_id, provider: "leaguepedia", source_key, display_name, valid_from: null, valid_to: null, searchable });

const mediaObject = (checksum: string) => ({ object_key: `media/${checksum}.png`, checksum, content_type: "image/png", byte_size: "83" });
const checksums = {
  t1: "f653e9f0897d332492d152fbad7902400d7ab94d7c7101a70be8650744d1f2f0",
  t1Era: "00deefdd301a76a54ac66728ef22ba022c24bcc093c342eb8c83eaa64566ec35",
  sktEra: "ace7871dc11a02663d71a92149e2a5490787d82365c3d836bc19106ddebf599d",
  lck: "95abb3ba56ec70f88e9756a125dfa65789e95e804008bae4575bdef5fe6d55d0",
  faker: "61f17931ac1dde04a7f0e8c7d97646a941c509ca51da4f947f195f2796e2a0f2",
  t1Superseded: "d6d25662a4a1270aa4fc94eb3d60e883524059e1aef43e5416c9e2dec37734ac",
} as const;

const asset = (value: number, owner: { entity?: string; era?: string }, kind: string, checksum: string, extra: Partial<GoldenRows["media_assets"][number]> = {}) => ({
  id: mediaId(value), entity_id: owner.entity ?? null, team_era_id: owner.era ?? null, kind, provider: "leaguepedia",
  source_url: `https://static.wikia.nocookie.net/golden/${checksum.slice(0, 8)}.png`, object_key: `media/${checksum}.png`,
  attribution: "RiftVersus golden fixture contributors", license: "CC BY-SA 4.0", rights_basis: null, is_current: 1 as Bool, ...extra,
});

const tournament = (id: string, source_key: string, name: string, category: string, league_slug: string | null, start_date: string | null, end_date: string | null) =>
  ({ id, provider: "leaguepedia", source_key, name, league_slug, category, tier: null, start_date, end_date });

const run = (value: number, mode: string, status: string, finished_at: string | null, extra: Partial<GoldenRows["sync_runs"][number]> = {}) => ({
  id: runId(value), provider: "leaguepedia", mode, status, parser_version: "golden-v1",
  // 開始時間固定早於所有結束時間
  started_at: `2026-06-01T00:00:${String(value).padStart(2, "0")}.000000Z`, finished_at,
  source_count: 0, inserted_count: 0, updated_count: 0, warning_count: 0,
  error: status === "failed" ? "golden failure" : null, reused_dataset_version_id: null, ...extra,
});

interface Participant { team: string; era: string | null; region: string | null }
const sktT1: Participant = { team: ids.t1, era: ids.sktEra, region: ids.lck };
const modernT1: Participant = { team: ids.t1, era: ids.t1Era, region: ids.lck };
const lplT1: Participant = { team: ids.t1, era: ids.t1Era, region: ids.lpl };
const weibo: Participant = { team: ids.weibo, era: null, region: ids.lpl };
const genG: Participant = { team: ids.genG, era: null, region: ids.lck };

const sides = (a: Participant, b: Participant) => ({
  side_a_team_id: a.team, side_a_era_id: a.era, side_a_region_id: a.region,
  side_b_team_id: b.team, side_b_era_id: b.era, side_b_region_id: b.region,
});

interface GameSpec { id: number; number: number; winner: Side; a: string[]; b: string[]; generation?: string; retired?: string }
interface SeriesSpec {
  id: string; key: string; tournament: string; playedAt: string; bestOf: number; a: Participant; b: Participant;
  /** null 代表未完賽。 */
  score: [number, number] | null; generation: string; retired?: string; games: GameSpec[];
}

const faker = [ids.faker];
const xiaohu = [ids.xiaohu];
const substitute = [ids.substitute];
const standard = (id: number, number: number, winner: Side): GameSpec => ({ id, number, winner, a: faker, b: xiaohu });

const seriesSpecs: SeriesSpec[] = [
  // BO2 平手（歷史賽制）；Gen.G 端沒有任何選手資料
  { id: ids.drawSeries, key: "draw", tournament: ids.lck2013Tournament, playedAt: "2013-04-03T09:30:00.000000Z", bestOf: 2, a: sktT1, b: genG, score: [1, 1], generation: "1",
    games: [{ id: 11, number: 1, winner: "a", a: faker, b: [] }, { id: 12, number: 2, winner: "b", a: faker, b: [] }] },
  { id: ids.singleGameSeries, key: "single", tournament: ids.lck2013Tournament, playedAt: "2013-04-10T10:00:00.000000Z", bestOf: 1, a: sktT1, b: genG, score: [1, 0], generation: "1",
    games: [{ id: 13, number: 1, winner: "a", a: faker, b: [] }] },
  { id: ids.sktSeries, key: "skt", tournament: ids.worlds, playedAt: "2023-11-02T12:00:00.000000Z", bestOf: 5, a: sktT1, b: weibo, score: [3, 1], generation: "2",
    games: [standard(1, 1, "a"), standard(21, 2, "a"), standard(22, 3, "b"), standard(23, 4, "a")] },
  // 第 2 局 Faker 缺席，由 Substitute 出賽
  { id: ids.t1Series, key: "t1", tournament: ids.worlds, playedAt: "2024-11-02T12:00:00.000000Z", bestOf: 5, a: modernT1, b: weibo, score: [3, 1], generation: "2",
    games: [standard(2, 1, "a"), { id: 3, number: 2, winner: "b", a: substitute, b: xiaohu }, standard(24, 3, "a"), standard(25, 4, "a")] },
  { id: ids.incompleteSeries, key: "incomplete", tournament: ids.lckTournament, playedAt: "2024-07-02T12:00:00.000000Z", bestOf: 3, a: lplT1, b: genG, score: null, generation: "1", games: [] },
  // 單局明細不完整，另有已退役與尚未發布的局；比賽時間貼近 UTC 午夜
  { id: ids.changedSeries, key: "changed", tournament: ids.lckTournament, playedAt: "2024-06-02T23:59:59.000000Z", bestOf: 3, a: lplT1, b: genG, score: [2, 0], generation: "1",
    games: [{ id: 4, number: 1, winner: "a", a: faker, b: [] }, { id: 31, number: 2, winner: "b", a: faker, b: [], retired: "2" }, { id: 32, number: 3, winner: "b", a: faker, b: [], generation: STAGED }] },
  // awarded score：有比分、完全沒有單局明細
  { id: ids.awardedSeries, key: "awarded", tournament: ids.msiTournament, playedAt: "2024-05-10T08:00:00.000000Z", bestOf: 5, a: modernT1, b: weibo, score: [3, 0], generation: "1", games: [] },
  // awarded score：三分之二的局有明細
  { id: ids.ewcSeries, key: "ewc", tournament: ids.ewcTournament, playedAt: "2024-07-20T15:00:00.000000Z", bestOf: 3, a: modernT1, b: weibo, score: [2, 1], generation: "1",
    games: [standard(41, 1, "a"), { id: 43, number: 3, winner: "b", a: substitute, b: xiaohu }] },
  // 與上一筆同時間（cursor tie-breaker）；退役世代尚未發布，因此仍可見
  { id: ids.retiringSeries, key: "retiring", tournament: ids.ewcTournament, playedAt: "2024-07-20T15:00:00.000000Z", bestOf: 1, a: modernT1, b: weibo, score: [0, 1], generation: "1", retired: "3",
    games: [{ ...standard(51, 1, "b"), retired: "3" }] },
  { id: ids.retiredSeries, key: "retired", tournament: ids.worlds, playedAt: "2022-11-05T12:00:00.000000Z", bestOf: 5, a: modernT1, b: weibo, score: [3, 0], generation: "1", retired: "2",
    games: [{ ...standard(52, 1, "a"), retired: "2" }] },
  // 尚未發布；Zed Reserve 只出現在這裡，因此不可見
  { id: ids.stagedSeries, key: "staged", tournament: ids.worlds, playedAt: "2025-11-09T12:00:00.000000Z", bestOf: 5, a: modernT1, b: weibo, score: [3, 0], generation: STAGED,
    games: [{ id: 53, number: 1, winner: "a", a: [ids.reserve], b: xiaohu, generation: STAGED }] },
];

const seriesFacts: GoldenRows["series_facts"] = seriesSpecs.map((item) => ({
  id: item.id, provider: "leaguepedia", source_key: item.key, tournament_id: item.tournament, played_at: item.playedAt, best_of: item.bestOf,
  completed: item.score === null ? 0 : 1, ...sides(item.a, item.b),
  side_a_score: item.score?.[0] ?? null, side_b_score: item.score?.[1] ?? null,
  winner_team_id: item.score === null || item.score[0] === item.score[1] ? null : item.score[0] > item.score[1] ? item.a.team : item.b.team,
  publication_generation: item.generation, retired_generation: item.retired ?? null,
}));

const gameFacts: GoldenRows["game_facts"] = seriesSpecs.flatMap((item) => item.games.map((game) => ({
  id: gameId(game.id), provider: "leaguepedia", source_key: `${item.key}-${game.number}`, series_id: item.id, game_number: game.number,
  // 第 n 局比系列開始晚 n 分鐘；changed 系列的局因此跨過 UTC 午夜
  played_at: new Date(Date.parse(item.playedAt) + game.number * 60_000).toISOString().replace("Z", "000Z"),
  ...sides(item.a, item.b), winner_team_id: game.winner === "a" ? item.a.team : item.b.team,
  publication_generation: game.generation ?? item.generation, retired_generation: game.retired ?? null,
})));

const gamePlayers: GoldenRows["game_players"] = seriesSpecs.flatMap((item) => item.games.flatMap((game) => (["a", "b"] as const).flatMap((side) =>
  game[side].map((player) => ({ game_id: gameId(game.id), player_entity_id: player, side, team_entity_id: item[side].team })))));

const changedAt = "2026-07-13T01:02:04.000000Z";
const audit = (value: number, fact_table: string, fact_id: string, source_object_id: string) => ({
  audit_id: String(value), fact_table, fact_id, source_object_id, override_application_id: null, changed_at: changedAt,
  old_payload: "{}", new_payload: JSON.stringify({ id: fact_id }),
});
const auditTargets = [
  ...seriesFacts.map((fact) => ({ table: "series_facts", id: fact.id, generation: fact.publication_generation })),
  ...gameFacts.map((fact) => ({ table: "game_facts", id: fact.id, generation: fact.publication_generation })),
];
const factAudits: GoldenRows["fact_mutation_audits"] = [
  // t1Series 先由舊來源建立；後面較大的 audit_id 才指向 reviewed 來源
  audit(1, "series_facts", ids.t1Series, ids.historySource),
  ...auditTargets.map((target, index) => audit(index + 2, target.table, target.id, target.generation === "2" ? ids.reviewedSource : ids.historySource)),
];

const worldsCoverage: ReadonlyArray<readonly [number, string, string]> = [
  [2013, "2013-09-15", "2013-10-05"], [2014, "2014-09-18", "2014-10-19"], [2015, "2015-10-01", "2015-10-31"],
  [2016, "2016-09-29", "2016-10-30"], [2017, "2017-10-05", "2017-11-04"], [2018, "2018-10-10", "2018-11-03"],
  [2019, "2019-10-12", "2019-11-10"], [2020, "2020-10-03", "2020-10-31"], [2021, "2021-10-11", "2021-11-06"],
  [2022, "2022-10-07", "2022-11-06"], [2023, "2023-10-19", "2023-11-19"], [2024, "2024-10-03", "2024-11-02"],
  [2025, "2025-10-15", "2025-11-09"],
];

const coverage = (value: number, version: number, competition: string, season_year: number, earliest_date: string | null, latest_date: string | null, status = "complete", provider = "leaguepedia") =>
  ({ id: coverageId(value), dataset_version_id: versionId(version), provider, competition, season_year, earliest_date, latest_date, status, detail: null });

export const syntheticRows: GoldenRows = {
  entities: [
    entity(ids.t1, "team", "T1", "t1"),
    entity(ids.weibo, "team", "Weibo Gaming", "weibo"),
    entity(ids.genG, "team", "Gen.G", "geng"),
    entity(ids.faker, "player", "Lee Sang-hyeok", "lee-sang-hyeok", "Faker"),
    entity(ids.xiaohu, "player", "Xiaohu", "xiaohu"),
    entity(ids.substitute, "player", "Substitute", "substitute", "Substitute"),
    // public ID 與 Faker 撞名
    entity(ids.reserve, "player", "Zed Reserve", "zed-reserve", "Faker"),
    entity(ids.lpl, "region", "LPL", "lpl"),
    entity(ids.lck, "region", "LCK", "lck"),
  ],
  // 插入順序刻意與 id 字典序不同
  entity_aliases: [
    alias(3, ids.t1, "skt-t1", "SKT T1"),
    alias(1, ids.t1, "sk-telecom-t1", "SK Telecom T1"),
    alias(4, ids.t1, "t1-hidden", "T1 Hidden Alias", 0),
    alias(2, ids.t1, "t1-esports", "T1 Esports"),
    alias(7, ids.faker, "hide-on-bush", "Hide on bush"),
    alias(5, ids.faker, "hide_on_bush", "Hide_on_bush"),
    alias(6, ids.faker, "faker-ko", "이상혁"),
  ],
  team_eras: [
    { id: ids.sktEra, team_entity_id: ids.t1, display_name: "SK Telecom T1", slug: "skt", valid_from: "2013-02-01", valid_to: "2019-12-07" },
    { id: ids.t1Era, team_entity_id: ids.t1, display_name: "T1", slug: "t1", valid_from: "2019-12-08", valid_to: null },
  ],
  // 只預先配置一部分；其餘由載入器呼叫 ensurePublicIds 補齊
  entity_public_ids: [
    { entity_id: ids.t1, kind: "team", public_id: "t1" },
    { entity_id: ids.faker, kind: "player", public_id: "faker" },
    { entity_id: ids.lck, kind: "region", public_id: "lck" },
  ],
  team_era_public_ids: [{ team_era_id: ids.sktEra, entity_id: ids.t1, public_id: "sk-telecom-t1" }],
  media_objects: Object.values(checksums).map(mediaObject),
  // 同一主體最多一筆 current 媒體，避免 repository 的無序 join 選到不同列
  media_assets: [
    asset(5, { entity: ids.faker }, "portrait", checksums.faker, {
      license: null,
      rights_basis: JSON.stringify({ kind: "editorial-use", policy: "leaguepedia-editorial-v1", sourcePageUrl: "https://lol.fandom.com/wiki/File:Golden_Faker.png", revisionId: 7, fileChecksum: checksums.faker, statement: "Fixture source has no explicit license.", reviewedNote: "Fixture exact owner reviewed." }),
    }),
    asset(1, { entity: ids.t1 }, "logo", checksums.t1),
    asset(6, { entity: ids.t1 }, "logo", checksums.t1Superseded, { license: null, attribution: null, is_current: 0 }),
    asset(4, { entity: ids.lck }, "logo", checksums.lck),
    asset(2, { era: ids.t1Era }, "logo", checksums.t1Era),
    asset(3, { era: ids.sktEra }, "logo", checksums.sktEra),
  ],
  tournaments: [
    tournament(ids.worlds, "worlds", "World Championship", "worlds", null, "2024-10-01", "2024-11-02"),
    tournament(ids.lckTournament, "lck", "LCK", "league", "lck", "2024-01-01", "2024-12-31"),
    tournament(ids.lck2013Tournament, "LCK/2013/Spring", "LCK Champions 2013 Spring", "league", "lck", null, null),
    tournament(ids.msiTournament, "msi", "Mid-Season Invitational", "msi", null, "2024-05-01", "2024-05-19"),
    tournament(ids.ewcTournament, "ewc", "Esports World Cup", "ewc", null, "2024-07-17", "2024-07-21"),
  ],
  sync_runs: [
    run(4, "backfill", "failed", "2026-06-30T00:00:00.000000Z"),
    run(1, "backfill", "succeeded", "2026-07-01T00:00:00.123456Z", { source_count: 1 }),
    run(2, "backfill", "succeeded", "2026-07-10T00:00:00.000000Z", { reused_dataset_version_id: versionId(1) }),
    run(3, "backfill", "failed", "2026-07-11T00:00:00.000000Z"),
    run(5, "sync", "failed", "2026-07-12T00:00:00.000000Z"),
    // 最新版本的發布 run；微秒值用來固定「截斷而非進位」
    run(6, "sync", "succeeded", "2026-07-13T01:02:03.999999Z", { source_count: 1 }),
    run(7, "sync", "succeeded", "2026-07-14T00:00:00.500001Z", { reused_dataset_version_id: versionId(1) }),
    run(8, "sync", "failed", "2026-07-15T00:00:00.000000Z"),
    run(9, "sync", "failed", "2026-07-16T00:00:00.000000Z"),
    run(10, "sync", "running", null),
    // 非 leaguepedia 的 run 不列入 getSyncStatus
    run(11, "sync", "succeeded", "2026-07-20T00:00:00.000000Z", { provider: "fixture" }),
    run(12, "sync", "failed", "2026-07-21T00:00:00.000000Z", { provider: "fixture" }),
  ],
  source_objects: [
    { id: ids.historySource, provider: "leaguepedia", source_key: "golden-history", source_url: "https://lol.fandom.com/api.php",
      object_key: "sources/leaguepedia/1d755cb0b503e91b6adcb9bfe9f0add7bd186fecd9a72c9f0ba088cf76ac4087", checksum: "1d755cb0b503e91b6adcb9bfe9f0add7bd186fecd9a72c9f0ba088cf76ac4087",
      content_type: "application/json", byte_size: "514", retrieved_at: "2026-07-01T00:00:00.000001Z", parser_version: "golden-v1" },
    { id: ids.reviewedSource, provider: "leaguepedia", source_key: "golden-reviewed", source_url: "https://lol.fandom.com/api.php",
      object_key: "sources/leaguepedia/f2e235004fb1b58e0d5e813eb6a992a6d36c076be84798a5c53bd8e81c8ac6ee", checksum: "f2e235004fb1b58e0d5e813eb6a992a6d36c076be84798a5c53bd8e81c8ac6ee",
      content_type: "application/json", byte_size: "473", retrieved_at: "2026-07-13T01:00:00.123456Z", parser_version: "golden-v1" },
  ],
  override_applications: [{ id: overrideId(1), override_file: "data/overrides/identities.yaml", checksum: `sha256:${"a".repeat(64)}`, applied_at: "2026-07-01T00:00:00.000002Z" }],
  series_facts: seriesFacts,
  game_facts: gameFacts,
  game_players: gamePlayers,
  team_region_history: [{ team_entity_id: ids.t1, region_entity_id: ids.lck, valid_from: "2013-02-01", valid_to: null, provider: "leaguepedia", source_key: "T1" }],
  source_cursors: [{ provider: "leaguepedia", cursor_key: "golden", cursor_value: "1", updated_at: "2026-07-13T01:02:04.000000Z" }],
  dataset_versions: [
    { id: versionId(1), version: "golden-history", published_at: "2026-07-01T00:00:01.000000Z", sync_run_id: runId(1), generation: "1" },
    { id: versionId(2), version: "golden-reviewed", published_at: "2026-07-13T01:02:05.000001Z", sync_run_id: runId(6), generation: "2" },
  ],
  coverage_status: [
    coverage(1, 1, "LCK", 2013, null, null),
    coverage(2, 1, "LCK", 2024, "2024-06-02", "2024-07-02"),
    coverage(3, 1, "MSI", 2024, "2024-05-10", "2024-05-10"),
    coverage(4, 1, "EWC", 2024, "2024-07-20", "2024-07-20"),
    // 被第 2 版同 scope 的 complete 列取代
    coverage(5, 1, "Worlds", 2024, "2024-10-03", "2024-10-20", "partial"),
    coverage(6, 1, "Worlds", 2024, "2024-10-03", "2024-11-02", "complete", "fixture"),
    ...worldsCoverage.map(([year, earliest, latest], index) => coverage(index + 10, 2, "Worlds", year, earliest, latest)),
  ],
  override_application_runs: [
    { override_application_id: overrideId(1), sync_run_id: runId(1) },
    { override_application_id: overrideId(1), sync_run_id: runId(6) },
  ],
  fact_mutation_authorizations: [{ transaction_id: "1234", backend_pid: 4321, fact_table: "series_facts", fact_id: ids.t1Series, provenance_kind: "source_object", provenance_id: ids.reviewedSource, created_at: changedAt }],
  fact_mutation_audits: factAudits,
};

export interface LoadOptions {
  /** 以相反順序插入每張表的列，用來證明輸出不依賴實體插入順序。 */
  reverse?: boolean;
}

/** 把 golden 列插入剛 migrate 完的 PG schema，最後呼叫一次 ensurePublicIds。 */
export async function loadGoldenRows(db: Kysely<Database>, rows: GoldenRows, options: LoadOptions = {}): Promise<void> {
  await db.transaction().execute(async (trx) => {
    const insert = async (table: keyof GoldenRows, source: ReadonlyArray<object>) => {
      for (const row of options.reverse ? [...source].reverse() : source) {
        const entries = Object.entries(row);
        // audit_id 是 generated always identity，必須明確覆寫
        const overriding = table === "fact_mutation_audits" ? sql`overriding system value` : sql``;
        await sql`insert into ${sql.table(table)} (${sql.join(entries.map(([column]) => sql.ref(column)))}) ${overriding} values (${sql.join(entries.map(([, value]) => sql.val(value)))})`.execute(trx);
      }
    };
    for (const table of goldenTables) {
      if (table === "sync_runs") {
        // 與 dataset_versions 互相引用且 FK 不可延後：reused run 留到版本之後
        await insert(table, rows.sync_runs.filter((item) => item.reused_dataset_version_id === null));
        continue;
      }
      await insert(table, rows[table]);
      if (table === "dataset_versions") await insert("sync_runs", rows.sync_runs.filter((item) => item.reused_dataset_version_id !== null));
    }
    await ensurePublicIds(trx);
  });
}
