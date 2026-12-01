// 兩個引擎共用的約束案例。sqlite-schema-equivalence.integration.test.ts 以 PG 驗證預期，
// sqlite-constraints.test.ts 以同一份預期驗證 SQLite；兩者合起來就是約束語意等價。
// 列值使用引擎中立的形式：boolean、UTC 6 位小數時間文字、bigint 十進位文字、JSON 文字。

export type Value = string | number | boolean | null;
export type Row = Record<string, Value>;

export type Expectation =
  | "ok"
  | { kind: "check"; constraint: string }
  | { kind: "unique" | "foreign-key"; constraint: string; columns: readonly string[] };

export interface ConstraintCase {
  name: string;
  table: string;
  row: Row;
  expect: Expectation;
  /** PG 無法執行（SQLite 專用的欄位、約束或型別層差異） */
  sqliteOnly?: true;
  /** 這個合法案例用來涵蓋哪些 CHECK */
  legalFor?: readonly string[];
}

const parentId = (value: number) => `c1000000-0000-4000-8000-${String(value).padStart(12, "0")}`;
const rowId = (value: number) => `c2000000-0000-4000-8000-${String(value).padStart(12, "0")}`;
/** 任何表都不存在的 UUID，用於 FK 案例 */
export const missingId = "c3000000-0000-4000-8000-000000000001";
export const sentinel = "9223372036854775807";
const time = "2024-01-01T12:00:00.000000Z";

export const parentIds = {
  teamA: parentId(1), teamB: parentId(2), teamC: parentId(3), player: parentId(4), playerTwo: parentId(5), region: parentId(6),
  era: parentId(7), eraTwo: parentId(8), tournament: parentId(9), run: parentId(10), runTwo: parentId(11), datasetVersion: parentId(12),
  sourceObject: parentId(13), override: parentId(14), series: parentId(15), game: parentId(16), mediaEntity: parentId(17),
  mediaEra: parentId(18), alias: parentId(19), coverage: parentId(20), authorization: parentId(21), seriesTwo: parentId(22),
  activeAuthorization: parentId(23),
} as const;
const p = parentIds;

const entity = (id: string, kind: string, slug: string): Row => ({ id, kind, canonical_name: slug, slug });
const sides = { side_a_team_id: p.teamA, side_a_era_id: null, side_a_region_id: null, side_b_team_id: p.teamB, side_b_era_id: null, side_b_region_id: null };

/** 兩個引擎都先寫入的父列（依 FK 與 PG entity kind trigger 的順序）；唯一與 FK 案例的撞擊目標。 */
export const constraintParents: ReadonlyArray<{ table: string; row: Row }> = [
  { table: "entities", row: entity(p.teamA, "team", "case-team-a") },
  { table: "entities", row: entity(p.teamB, "team", "case-team-b") },
  { table: "entities", row: entity(p.teamC, "team", "case-team-c") },
  { table: "entities", row: entity(p.player, "player", "case-player") },
  { table: "entities", row: entity(p.playerTwo, "player", "case-player-two") },
  { table: "entities", row: entity(p.region, "region", "case-region") },
  { table: "team_eras", row: { id: p.era, team_entity_id: p.teamA, display_name: "Era", slug: "case-era" } },
  { table: "team_eras", row: { id: p.eraTwo, team_entity_id: p.teamA, display_name: "Era Two", slug: "case-era-two" } },
  { table: "tournaments", row: { id: p.tournament, provider: "case", source_key: "parent-tournament", name: "Parent", category: "league" } },
  { table: "sync_runs", row: { id: p.run, provider: "case", mode: "sync", status: "succeeded", parser_version: "1", finished_at: time } },
  { table: "sync_runs", row: { id: p.runTwo, provider: "case", mode: "sync", status: "running", parser_version: "1" } },
  { table: "dataset_versions", row: { id: p.datasetVersion, version: "case-parent", sync_run_id: p.run, generation: "1" } },
  {
    table: "source_objects",
    row: { id: p.sourceObject, provider: "case", source_key: "parent-source", source_url: "https://example.test/s", object_key: "case/source", checksum: "c", parser_version: "1" },
  },
  { table: "override_applications", row: { id: p.override, override_file: "case.json", checksum: "parent" } },
  { table: "override_application_runs", row: { override_application_id: p.override, sync_run_id: p.run } },
  {
    table: "series_facts",
    row: { id: p.series, provider: "case", source_key: "parent-series", tournament_id: p.tournament, played_at: time, best_of: 3, completed: false, ...sides },
  },
  {
    table: "series_facts",
    row: { id: p.seriesTwo, provider: "case", source_key: "parent-series-without-games", tournament_id: p.tournament, played_at: time, best_of: 3, completed: false, ...sides },
  },
  { table: "game_facts", row: { id: p.game, provider: "case", source_key: "parent-game", series_id: p.series, game_number: 1, played_at: time, ...sides } },
  { table: "game_players", row: { game_id: p.game, player_entity_id: p.player, side: "a", team_entity_id: p.teamA } },
  { table: "media_objects", row: { object_key: "case/object", checksum: "c", content_type: "image/png", byte_size: "1" } },
  {
    table: "media_assets",
    row: { id: p.mediaEntity, entity_id: p.teamA, kind: "logo", source_url: "https://example.test/e.png", object_key: "case/object", is_current: true },
  },
  {
    table: "media_assets",
    row: { id: p.mediaEra, team_era_id: p.era, kind: "logo", source_url: "https://example.test/a.png", object_key: "case/object", is_current: true },
  },
  { table: "entity_aliases", row: { id: p.alias, entity_id: p.teamA, provider: "case", source_key: "parent-alias", display_name: "Alias" } },
  {
    table: "coverage_status",
    row: { id: p.coverage, dataset_version_id: p.datasetVersion, provider: "case", competition: "PARENT", season_year: 2024, status: "complete" },
  },
  {
    table: "team_region_history",
    row: { team_entity_id: p.teamA, region_entity_id: p.region, valid_from: "2024-01-01", provider: "case", source_key: "parent-history" },
  },
  { table: "source_cursors", row: { provider: "case", cursor_key: "parent", cursor_value: "v" } },
  { table: "entity_public_ids", row: { entity_id: p.teamA, kind: "team", public_id: "case-team-a" } },
  { table: "team_era_public_ids", row: { team_era_id: p.era, entity_id: p.teamA, public_id: "case-era" } },
  {
    table: "fact_mutation_audits",
    row: { fact_table: "series_facts", fact_id: p.series, source_object_id: p.sourceObject, old_payload: "{}", new_payload: "{}" },
  },
];

const reservationTime = "2024-01-01T00:00:00.000000Z";

/** 只寫入 SQLite 的父列。授權表只能 commit historical 列（已 commit 的 active 是殘留，任務 4a）。 */
export const sqliteOnlyParents: ReadonlyArray<{ table: string; row: Row }> = [
  {
    table: "fact_mutation_authorizations",
    row: { id: p.authorization, fact_table: "series_facts", fact_id: p.series, provenance_kind: "source_object", provenance_id: p.sourceObject, state: "historical", legacy_transaction_id: 1, legacy_backend_pid: 2 },
  },
  { table: "entity_public_id_reservations", row: { public_id: "reserved", kind: "team", entity_id: p.teamC, reserved_at: reservationTime, source: "case" } },
  { table: "team_era_public_id_reservations", row: { team_era_id: p.eraTwo, entity_id: p.teamA, public_id: "reserved-era", reserved_at: reservationTime, source: "case" } },
];

/**
 * SQLite 專用、只存在於案例交易內的 active 授權父列：active 列的案例在 withWriteTransaction 內，
 * 先經 ticket 路徑插入這一列，再插入案例列；交易一律回滾。
 */
export const sqliteActiveAuthorizationParent: Row = {
  id: p.activeAuthorization, fact_table: "series_facts", fact_id: p.seriesTwo, provenance_kind: "source_object", provenance_id: p.sourceObject,
  state: "active", legacy_transaction_id: null, legacy_backend_pid: null,
};

/** 每張表一個合法的新列，與父列沒有任何唯一鍵衝突。 */
export const baseRows: Record<string, Row> = {
  entities: { id: rowId(1), kind: "team", canonical_name: "Case Entity", player_id: null, slug: "case-new-entity" },
  entity_aliases: { id: rowId(2), entity_id: p.teamA, provider: "case", source_key: "new-alias", display_name: "New Alias", valid_from: null, valid_to: null, searchable: true },
  team_eras: { id: rowId(3), team_entity_id: p.teamB, display_name: "New Era", slug: "case-new-era", valid_from: null, valid_to: null },
  media_objects: { object_key: "case/new-object", checksum: "c", content_type: "image/png", byte_size: "1" },
  media_assets: {
    id: rowId(4), entity_id: p.teamB, team_era_id: null, kind: "logo", source_url: "https://example.test/n.png", object_key: "case/object",
    attribution: null, license: null, is_current: false, provider: null, rights_basis: null,
  },
  tournaments: {
    id: rowId(5), provider: "case", source_key: "new-tournament", name: "New", league_slug: null, category: "league", tier: null,
    start_date: null, end_date: null,
  },
  sync_runs: {
    id: rowId(6), provider: "case", mode: "sync", status: "running", parser_version: "1", finished_at: null,
    source_count: 0, inserted_count: 0, updated_count: 0, warning_count: 0, error: null, reused_dataset_version_id: null,
  },
  source_objects: {
    id: rowId(7), provider: "case", source_key: "new-source", source_url: "https://example.test/new", object_key: "case/new-source",
    checksum: "c", content_type: null, byte_size: null, parser_version: "1",
  },
  fact_mutation_authorizations: { fact_table: "game_facts", fact_id: p.game, provenance_kind: "source_object", provenance_id: p.sourceObject },
  series_facts: {
    id: rowId(8), provider: "case", source_key: "new-series", tournament_id: p.tournament, played_at: time, best_of: 5, completed: false, ...sides,
    side_a_score: null, side_b_score: null, winner_team_id: null, publication_generation: "0", retired_generation: null,
  },
  game_facts: {
    id: rowId(9), provider: "case", source_key: "new-game", series_id: p.series, game_number: 2, played_at: time, ...sides,
    winner_team_id: null, publication_generation: "0", retired_generation: null,
  },
  game_players: { game_id: p.game, player_entity_id: p.playerTwo, side: "b", team_entity_id: p.teamB },
  team_region_history: {
    team_entity_id: p.teamB, region_entity_id: p.region, valid_from: "2024-01-01", valid_to: null, provider: "case", source_key: "new-history",
  },
  source_cursors: { provider: "case", cursor_key: "new", cursor_value: "v" },
  dataset_versions: { id: rowId(10), version: "case-new", sync_run_id: p.run, generation: "2" },
  coverage_status: {
    id: rowId(11), dataset_version_id: p.datasetVersion, provider: "case", competition: "NEW", season_year: 2024,
    earliest_date: null, latest_date: null, status: "complete", detail: null,
  },
  override_applications: { id: rowId(12), override_file: "case.json", checksum: "new" },
  override_application_runs: { override_application_id: p.override, sync_run_id: p.runTwo },
  fact_mutation_audits: {
    fact_table: "series_facts", fact_id: p.series, source_object_id: p.sourceObject, override_application_id: null, old_payload: "{}", new_payload: "{}",
  },
  entity_public_ids: { entity_id: p.teamB, kind: "team", public_id: "case-team-b" },
  team_era_public_ids: { team_era_id: p.eraTwo, entity_id: p.teamA, public_id: "case-era-two" },
  entity_public_id_reservations: { public_id: "new-reserved", kind: "player", entity_id: rowId(13), reserved_at: reservationTime, source: "case" },
  team_era_public_id_reservations: { team_era_id: rowId(14), entity_id: p.teamB, public_id: "new-reserved-era", reserved_at: reservationTime, source: "case" },
};

export const constraintCases: ConstraintCase[] = [];

const add = (entry: ConstraintCase) => { constraintCases.push(entry); };
const build = (table: string, overrides: Row): Row => ({ ...baseRows[table]!, ...overrides });
const label = (table: string, overrides: Row) => `${table} ${JSON.stringify(overrides)}`;

function legal(table: string, legalFor: readonly string[], overrides: Row, name = label(table, overrides)) {
  add({ name: `legal: ${name}`, table, row: build(table, overrides), expect: "ok", legalFor });
}
function check(table: string, constraint: string, overrides: Row, name = label(table, overrides)) {
  add({ name: `illegal ${constraint}: ${name}`, table, row: build(table, overrides), expect: { kind: "check", constraint } });
}
function keyViolation(kind: "unique" | "foreign-key", table: string, constraint: string, columns: string, overrides: Row) {
  add({ name: `${kind} ${constraint}`, table, row: build(table, overrides), expect: { kind, constraint, columns: columns.split(", ") } });
}

// 每張表的基準列本身必須合法
for (const table of Object.keys(baseRows)) {
  if (table === "fact_mutation_authorizations" || table.endsWith("_reservations")) continue;
  legal(table, [], {}, `${table} base row`);
}

// entities
legal("entities", ["entities_player_id_owner"], { kind: "player", player_id: "Faker" });
for (const kind of ["player", "team", "region"]) legal("entities", ["entities_player_id_owner", "entities_kind_check"], { kind, player_id: null });
legal("entities", ["entities_player_id_owner"], { kind: "player", player_id: "\tFaker" });
check("entities", "entities_player_id_owner", { kind: "team", player_id: "Faker" });
for (const player_id of [" Faker", "Faker ", ""]) check("entities", "entities_player_id_owner", { kind: "player", player_id });
check("entities", "entities_kind_check", { kind: "coach" });

const boundedName = "entities_canonical_name_bounded";
for (const [description, canonical_name] of [
  ["1 character", "T"], ["120 Hangul", "한".repeat(120)], ["120 code points with U+1F600", `${"한".repeat(119)}\u{1F600}`],
  ["U+0020 and U+00A0", "a  b"],
] as const) legal("entities", [boundedName], { canonical_name }, description);
check("entities", boundedName, { canonical_name: "" }, "empty name");
check("entities", boundedName, { canonical_name: "한".repeat(121) }, "121 characters");

/** PG [[:cntrl:]]（libc en_US.utf8）的 code point 範圍，不含無法存入 text 的 U+0000；由 equivalence test 比對 PG 實測值。 */
export const controlCodePointRanges: ReadonlyArray<readonly [number, number]> = [[0x01, 0x1f], [0x7f, 0x9f]];
const controlSamples = [0x01, 0x1f, 0x7f, ...Array.from({ length: 0x9f - 0x80 + 1 }, (_, index) => 0x80 + index)];
for (const codePoint of controlSamples) {
  check("entities", boundedName, { canonical_name: `a${String.fromCodePoint(codePoint)}b` }, `U+${codePoint.toString(16).padStart(4, "0")}`);
}
for (const [description, canonical_name] of [["U+0000", "ab\u0000cd"], ["leading U+0000", "\u0000"]] as const) {
  add({ name: `illegal ${boundedName}: ${description}`, table: "entities", row: build("entities", { canonical_name }), expect: { kind: "check", constraint: boundedName }, sqliteOnly: true });
}

// 有效期間
for (const [table, from, to] of [
  ["entity_aliases", "valid_from", "valid_to"], ["team_eras", "valid_from", "valid_to"],
  ["tournaments", "start_date", "end_date"], ["coverage_status", "earliest_date", "latest_date"],
] as const) {
  const constraint = table === "tournaments" ? "tournaments_date_range" : table === "coverage_status" ? "coverage_status_date_range" : `${table}_valid_range`;
  for (const [start, end] of [[null, null], ["2024-01-01", null], [null, "2024-01-01"], ["2024-01-01", "2024-01-01"], ["2024-01-01", "2024-01-02"]] as const) {
    legal(table, [constraint], { [from]: start, [to]: end });
  }
  check(table, constraint, { [from]: "2024-01-02", [to]: "2024-01-01" });
}
legal("team_region_history", ["team_region_history_valid_range"], { valid_to: null });
legal("team_region_history", ["team_region_history_valid_range"], { valid_to: "2024-01-01" });
legal("team_region_history", ["team_region_history_valid_range"], { valid_to: "2024-01-02" });
check("team_region_history", "team_region_history_valid_range", { valid_to: "2023-12-31" });

// media
for (const [entity_id, team_era_id] of [[p.teamB, null], [null, p.eraTwo], [p.teamB, p.eraTwo]] as const) {
  legal("media_assets", ["media_assets_owner_present"], { entity_id, team_era_id });
}
check("media_assets", "media_assets_owner_present", { entity_id: null, team_era_id: null });
for (const [table, constraint] of [["media_objects", "media_objects_byte_size_check"], ["source_objects", "source_objects_byte_size_check"]] as const) {
  legal(table, [constraint], { byte_size: "0" });
  check(table, constraint, { byte_size: "-1" });
}
legal("source_objects", ["source_objects_byte_size_check"], { byte_size: null });

// sync_runs
const completion = "sync_runs_completion_state";
legal("sync_runs", [completion, "sync_runs_status_check"], { status: "running", finished_at: null });
for (const status of ["succeeded", "failed"]) {
  legal("sync_runs", [completion, "sync_runs_status_check"], { status, finished_at: time });
  check("sync_runs", completion, { status, finished_at: null });
}
check("sync_runs", completion, { status: "running", finished_at: time });
// 字母序：不合法的 status 同時違反兩條約束，兩個引擎都回報 completion_state
for (const finished_at of [null, time]) check("sync_runs", completion, { status: "cancelled", finished_at }, `unknown status, finished_at ${finished_at}`);
for (const mode of ["sync", "backfill", "media"]) legal("sync_runs", ["sync_runs_mode_check"], { mode });
check("sync_runs", "sync_runs_mode_check", { mode: "full" });
for (const count of ["source_count", "inserted_count", "updated_count", "warning_count"]) {
  legal("sync_runs", [`sync_runs_${count}_check`], { [count]: 0 });
  check("sync_runs", `sync_runs_${count}_check`, { [count]: -1 });
}

// series_facts
const best = "series_facts_best_of_check";
for (const best_of of [1, 2, 3, 5]) legal("series_facts", [best], { best_of });
for (const best_of of [0, 4]) check("series_facts", best, { best_of });

for (const [best_of, upper] of [[1, 1], [2, 2], [3, 2], [5, 3]] as const) {
  for (const column of ["side_a_score", "side_b_score"]) {
    const constraint = `series_facts_${column}_check`;
    for (const score of [null, 0, upper]) legal("series_facts", [constraint], { best_of, [column]: score });
    for (const score of [upper + 1, -1]) check("series_facts", constraint, { best_of, [column]: score });
  }
}

const result = "series_facts_completed_result";
const winner = "series_facts_winner_matches_score";
const participant = "series_facts_winner_is_participant";
const finished = (best_of: number, a: number | null, b: number | null, winner_team_id: string | null): Row =>
  ({ best_of, completed: true, side_a_score: a, side_b_score: b, winner_team_id });
legal("series_facts", [result, winner, participant], { completed: false, winner_team_id: null }, "incomplete without winner");
legal("series_facts", [result, winner, participant], finished(2, 1, 1, null), "BO2 draw");
legal("series_facts", [result, winner, participant], finished(2, 2, 0, p.teamA), "BO2 2-0 winner a");
legal("series_facts", [result, winner, participant], finished(3, 2, 1, p.teamA), "BO3 winner a 2-1");
legal("series_facts", [result, winner, participant], finished(5, 2, 3, p.teamB), "BO5 winner b 3-2");
legal("series_facts", [result, winner, participant], finished(1, 1, 0, p.teamA), "BO1 winner a 1-0");
check("series_facts", result, { completed: false, winner_team_id: p.teamA }, "incomplete with winner");
check("series_facts", result, finished(2, 2, 1, p.teamA), "BO2 2-1 with winner");
check("series_facts", result, finished(3, 1, 1, null), "BO3 1-1 without winner");
// 分數為 NULL 時本約束求值為 false；winner_matches_score 求值為 NULL 而放行
check("series_facts", result, finished(3, 2, null, p.teamA), "completed with winner and NULL side_b_score");
check("series_facts", winner, finished(3, 1, 2, p.teamA), "BO3 winner a 1-2");
check("series_facts", winner, finished(2, 1, 1, p.teamA), "BO2 1-1 with winner");
check("series_facts", participant, finished(3, 2, 1, p.teamC), "winner is a third team (also violates winner_matches_score)");
check("series_facts", "series_facts_distinct_sides", { side_b_team_id: p.teamA });

// game_facts
legal("game_facts", ["game_facts_winner_is_participant"], { winner_team_id: null });
legal("game_facts", ["game_facts_winner_is_participant", "game_facts_distinct_sides"], { winner_team_id: p.teamA });
legal("game_facts", ["game_facts_winner_is_participant"], { winner_team_id: p.teamB });
check("game_facts", "game_facts_winner_is_participant", { winner_team_id: p.teamC });
check("game_facts", "game_facts_distinct_sides", { side_b_team_id: p.teamA });
legal("series_facts", ["series_facts_distinct_sides"], {}, "distinct sides");
legal("game_facts", ["game_facts_game_number_check"], { series_id: p.seriesTwo, game_number: 1 });
check("game_facts", "game_facts_game_number_check", { game_number: 0 });

// generation 欄位
for (const table of ["series_facts", "game_facts"]) {
  for (const column of ["publication_generation", "retired_generation"]) {
    const constraint = `${table}_${column}_check`;
    for (const value of ["0", sentinel]) legal(table, [constraint], { [column]: value });
    check(table, constraint, { [column]: "-1" });
  }
  legal(table, [`${table}_retired_generation_check`], { retired_generation: null });
}

// coverage 與其他單欄 CHECK
legal("coverage_status", ["coverage_status_season_year_check"], { season_year: 2011 });
check("coverage_status", "coverage_status_season_year_check", { season_year: 2010 });
for (const status of ["complete", "partial", "missing"]) legal("coverage_status", ["coverage_status_status_check"], { status });
check("coverage_status", "coverage_status_status_check", { status: "unknown" });
for (const category of ["league", "fst", "msi", "worlds", "ewc", "other"]) legal("tournaments", ["tournaments_category_check"], { category });
check("tournaments", "tournaments_category_check", { category: "friendly" });
for (const side of ["a", "b"]) legal("game_players", ["game_players_side_check"], { side });
check("game_players", "game_players_side_check", { side: "c" });

const provenance = "fact_mutation_audits_one_provenance";
legal("fact_mutation_audits", [provenance], { source_object_id: p.sourceObject, override_application_id: null });
legal("fact_mutation_audits", [provenance], { source_object_id: null, override_application_id: p.override });
check("fact_mutation_audits", provenance, { source_object_id: null, override_application_id: null });
check("fact_mutation_audits", provenance, { source_object_id: p.sourceObject, override_application_id: p.override });
for (const fact_table of ["series_facts", "game_facts"]) {
  legal("fact_mutation_audits", ["fact_mutation_audits_fact_table_check"], { fact_table });
  legal("fact_mutation_authorizations", ["fact_mutation_authorizations_fact_table_check"], { fact_table });
}
check("fact_mutation_audits", "fact_mutation_audits_fact_table_check", { fact_table: "game_players" });
check("fact_mutation_authorizations", "fact_mutation_authorizations_fact_table_check", { fact_table: "game_players" });
for (const provenance_kind of ["source_object", "override_application"]) {
  legal("fact_mutation_authorizations", ["fact_mutation_authorizations_provenance_kind_check"], { provenance_kind });
}
check("fact_mutation_authorizations", "fact_mutation_authorizations_provenance_kind_check", { provenance_kind: "manual" });

for (const kind of ["player", "team", "region"]) legal("entity_public_ids", ["entity_public_ids_kind_check"], { kind });
check("entity_public_ids", "entity_public_ids_kind_check", { kind: "coach" });
for (const table of ["entity_public_ids", "team_era_public_ids"]) {
  legal(table, [`${table}_public_id_check`], { public_id: "x" });
  check(table, `${table}_public_id_check`, { public_id: "" });
}

// PK、UNIQUE 與部分唯一索引
keyViolation("unique", "coverage_status", "coverage_status_pkey", "id", { id: p.coverage });
keyViolation("unique", "coverage_status", "coverage_status_version_competition_unique", "dataset_version_id, provider, competition, season_year", { competition: "PARENT" });
keyViolation("unique", "dataset_versions", "dataset_versions_pkey", "id", { id: p.datasetVersion });
keyViolation("unique", "dataset_versions", "dataset_versions_generation_unique", "generation", { generation: "1" });
keyViolation("unique", "dataset_versions", "dataset_versions_version_key", "version", { version: "case-parent" });
keyViolation("unique", "entities", "entities_pkey", "id", { id: p.teamA });
keyViolation("unique", "entities", "entities_slug_key", "slug", { slug: "case-team-a" });
keyViolation("unique", "entity_aliases", "entity_aliases_pkey", "id", { id: p.alias });
keyViolation("unique", "entity_aliases", "entity_aliases_provider_source_key_unique", "provider, source_key", { source_key: "parent-alias" });
keyViolation("unique", "entity_public_ids", "entity_public_ids_pkey", "kind, public_id", { public_id: "case-team-a" });
keyViolation("unique", "entity_public_ids", "entity_public_ids_entity_id_key", "entity_id", { entity_id: p.teamA });
keyViolation("unique", "game_facts", "game_facts_pkey", "id", { id: p.game });
keyViolation("unique", "game_facts", "game_facts_provider_source_key_unique", "provider, source_key", { source_key: "parent-game" });
keyViolation("unique", "game_facts", "game_facts_series_game_number_unique", "series_id, game_number", { game_number: 1 });
keyViolation("unique", "game_players", "game_players_pkey", "game_id, player_entity_id", { player_entity_id: p.player });
keyViolation("unique", "media_assets", "media_assets_pkey", "id", { id: p.mediaEntity });
keyViolation("unique", "media_objects", "media_objects_pkey", "object_key", { object_key: "case/object" });
keyViolation("unique", "override_application_runs", "override_application_runs_pkey", "override_application_id, sync_run_id", { sync_run_id: p.run });
keyViolation("unique", "override_applications", "override_applications_pkey", "id", { id: p.override });
keyViolation("unique", "override_applications", "override_applications_file_checksum_unique", "override_file, checksum", { checksum: "parent" });
keyViolation("unique", "series_facts", "series_facts_pkey", "id", { id: p.series });
keyViolation("unique", "series_facts", "series_facts_provider_source_key_unique", "provider, source_key", { source_key: "parent-series" });
keyViolation("unique", "source_cursors", "source_cursors_pkey", "provider, cursor_key", { cursor_key: "parent" });
keyViolation("unique", "source_objects", "source_objects_pkey", "id", { id: p.sourceObject });
keyViolation("unique", "source_objects", "source_objects_object_key_key", "object_key", { object_key: "case/source" });
keyViolation("unique", "source_objects", "source_objects_provider_source_key_unique", "provider, source_key", { source_key: "parent-source" });
keyViolation("unique", "sync_runs", "sync_runs_pkey", "id", { id: p.run });
keyViolation("unique", "team_era_public_ids", "team_era_public_ids_pkey", "entity_id, public_id", { public_id: "case-era" });
keyViolation("unique", "team_era_public_ids", "team_era_public_ids_team_era_id_key", "team_era_id", { team_era_id: p.era });
keyViolation("unique", "team_eras", "team_eras_pkey", "id", { id: p.era });
keyViolation("unique", "team_eras", "team_eras_team_slug_unique", "team_entity_id, slug", { team_entity_id: p.teamA, slug: "case-era" });
keyViolation("unique", "team_region_history", "team_region_history_pkey", "provider, source_key", { source_key: "parent-history" });
keyViolation("unique", "tournaments", "tournaments_pkey", "id", { id: p.tournament });
keyViolation("unique", "tournaments", "tournaments_provider_source_key_unique", "provider, source_key", { source_key: "parent-tournament" });
keyViolation("unique", "media_assets", "media_assets_current_entity_kind_unique", "entity_id, kind", { entity_id: p.teamA, is_current: true });
keyViolation("unique", "media_assets", "media_assets_current_era_kind_unique", "team_era_id, kind", { entity_id: null, team_era_id: p.era, is_current: true });
legal("media_assets", [], { entity_id: p.teamA, is_current: false }, "second non-current entity asset");
legal("media_assets", [], { entity_id: null, team_era_id: p.era, is_current: false }, "second non-current era asset");

// FK。entity kind trigger 會搶先拒絕的欄位列在 kindGuardedForeignKeys
const foreignKeys: ReadonlyArray<readonly [table: string, column: string, constraint?: string, overrides?: Row]> = [
  ["coverage_status", "dataset_version_id"],
  ["dataset_versions", "sync_run_id"],
  ["entity_aliases", "entity_id"],
  ["entity_public_ids", "entity_id"],
  ["fact_mutation_audits", "source_object_id"],
  ["fact_mutation_audits", "override_application_id", undefined, { source_object_id: null }],
  ["game_facts", "series_id"],
  ["game_facts", "side_a_era_id"],
  ["game_facts", "side_b_era_id"],
  ["game_players", "game_id"],
  ["media_assets", "entity_id"],
  ["media_assets", "team_era_id"],
  ["media_assets", "object_key", "media_assets_object_key_fk"],
  ["override_application_runs", "override_application_id"],
  ["override_application_runs", "sync_run_id"],
  ["series_facts", "tournament_id"],
  ["series_facts", "side_a_era_id"],
  ["series_facts", "side_b_era_id"],
  ["sync_runs", "reused_dataset_version_id"],
  ["team_era_public_ids", "entity_id"],
  ["team_era_public_ids", "team_era_id"],
];
for (const [table, column, constraint = `${table}_${column}_fkey`, overrides = {}] of foreignKeys) {
  keyViolation("foreign-key", table, constraint, column, { ...overrides, [column]: column === "object_key" ? "case/missing" : missingId });
}

/** 缺少父列時，PG 的 entity kind trigger（SQLite 由任務 4b 建立）先於 FK 拒絕；FK 本身由結構比對驗證。 */
export const kindGuardedForeignKeys: readonly string[] = [
  ...["series_facts", "game_facts"].flatMap((table) =>
    ["side_a_team_id", "side_a_region_id", "side_b_team_id", "side_b_region_id", "winner_team_id"].map((column) => `${table}_${column}_fkey`)),
  "game_players_player_entity_id_fkey", "game_players_team_entity_id_fkey",
  "team_eras_team_entity_id_fkey",
  "team_region_history_team_entity_id_fkey", "team_region_history_region_entity_id_fkey",
];

// SQLite 專用：授權表的 legacy 欄位、部分唯一索引、audit identity 差異與 reservation 表
function sqliteOnly(table: string, name: string, overrides: Row, expect: Expectation, legalFor?: readonly string[]) {
  add({ name, table, row: build(table, overrides), expect, sqliteOnly: true, ...(legalFor === undefined ? {} : { legalFor }) });
}
const legacyState = "fact_mutation_authorizations_legacy_state";
const legacy = (state: string, legacy_transaction_id: number | null, legacy_backend_pid: number | null): Row =>
  ({ state, legacy_transaction_id, legacy_backend_pid });
const stateCheck = "fact_mutation_authorizations_state_check";
// consumed 只能由 active 轉入，由 sqlite-write-guarantees.test.ts 的 trigger 測試涵蓋。
// historical 列在 withHistoricalImport 內插入；active 列經與 authorizeFactMutation 相同的 ticket 路徑插入（sqlite-cases.ts）
sqliteOnly("fact_mutation_authorizations", "legal: historical with both legacy columns", legacy("historical", 1, 2), "ok", [legacyState, stateCheck]);
sqliteOnly("fact_mutation_authorizations", "legal: active without legacy columns", legacy("active", null, null), "ok", [legacyState, stateCheck]);
for (const [state, transaction, backend] of [
  ["historical", 1, null], ["historical", null, 2], ["historical", null, null], ["active", 1, null], ["active", null, 2], ["active", 1, 2],
] as const) {
  sqliteOnly("fact_mutation_authorizations", `illegal ${legacyState}: ${state} ${transaction}/${backend}`, legacy(state, transaction, backend), { kind: "check", constraint: legacyState });
}
sqliteOnly("fact_mutation_authorizations", "illegal state", { state: "pending", legacy_transaction_id: null, legacy_backend_pid: null }, { kind: "check", constraint: stateCheck });
sqliteOnly("fact_mutation_authorizations", "unique second active authorization", { fact_table: "series_facts", fact_id: p.seriesTwo, ...legacy("active", null, null) },
  { kind: "unique", constraint: "fact_mutation_authorizations_active_unique", columns: ["fact_table", "fact_id"] });
// historical 只能在 withHistoricalImport、active 只能在 withWriteTransaction 插入，兩者不可同交易；
// 改以「已 commit 的 historical 旁插入 active」驗證部分唯一索引不計入 historical
sqliteOnly("fact_mutation_authorizations", "legal: active beside a historical authorization", { fact_table: "series_facts", fact_id: p.series, ...legacy("active", null, null) }, "ok");
sqliteOnly("fact_mutation_authorizations", "unique authorization id", { id: p.authorization }, { kind: "unique", constraint: "fact_mutation_authorizations_pkey", columns: ["id"] });
sqliteOnly("fact_mutation_audits", "legal: explicit audit_id", { audit_id: 1000 }, "ok");
sqliteOnly("fact_mutation_audits", "unique audit_id", { audit_id: 1 }, { kind: "unique", constraint: "fact_mutation_audits_pkey", columns: ["audit_id"] });

for (const table of ["entity_public_id_reservations", "team_era_public_id_reservations"]) {
  sqliteOnly(table, `legal: ${table} base row`, {}, "ok", [`${table}_public_id_check`, `${table}_source_check`]);
  for (const column of ["public_id", "source"]) {
    sqliteOnly(table, `illegal ${table} empty ${column}`, { [column]: "" }, { kind: "check", constraint: `${table}_${column}_check` });
  }
}
for (const kind of ["player", "team", "region"]) {
  sqliteOnly("entity_public_id_reservations", `legal: reservation kind ${kind}`, { kind }, "ok", ["entity_public_id_reservations_kind_check"]);
}
sqliteOnly("entity_public_id_reservations", "illegal reservation kind", { kind: "coach" }, { kind: "check", constraint: "entity_public_id_reservations_kind_check" });
sqliteOnly("entity_public_id_reservations", "unique reserved key", { kind: "team", public_id: "reserved" },
  { kind: "unique", constraint: "entity_public_id_reservations_pkey", columns: ["kind", "public_id"] });
sqliteOnly("entity_public_id_reservations", "unique reserved entity", { entity_id: p.teamC },
  { kind: "unique", constraint: "entity_public_id_reservations_entity_id_key", columns: ["entity_id"] });
sqliteOnly("team_era_public_id_reservations", "unique reserved era key", { entity_id: p.teamA, public_id: "reserved-era" },
  { kind: "unique", constraint: "team_era_public_id_reservations_pkey", columns: ["entity_id", "public_id"] });
sqliteOnly("team_era_public_id_reservations", "unique reserved era", { team_era_id: p.eraTwo },
  { kind: "unique", constraint: "team_era_public_id_reservations_team_era_id_key", columns: ["team_era_id"] });

const allNotNull = "運算式只引用 NOT NULL 欄位，不會求值為 NULL。";
const guarded = "運算式先以 IS NULL 分支處理可空欄位，結果只會是 true 或 false。";

const nullPassReasons: Record<string, string> = {
  coverage_status_date_range: guarded,
  coverage_status_season_year_check: allNotNull,
  coverage_status_status_check: allNotNull,
  entities_canonical_name_bounded: allNotNull,
  entities_kind_check: allNotNull,
  entities_player_id_owner: "player_id 為 NULL 時第一個分支為 true；非 NULL 時其餘比較都不含 NULL。",
  entity_aliases_valid_range: guarded,
  entity_public_ids_kind_check: allNotNull,
  entity_public_ids_public_id_check: allNotNull,
  fact_mutation_audits_fact_table_check: allNotNull,
  fact_mutation_audits_one_provenance: "IS NOT NULL 的結果不會是 NULL。",
  fact_mutation_authorizations_fact_table_check: allNotNull,
  fact_mutation_authorizations_provenance_kind_check: allNotNull,
  game_facts_distinct_sides: allNotNull,
  game_facts_game_number_check: allNotNull,
  game_facts_publication_generation_check: allNotNull,
  game_facts_retired_generation_check: guarded,
  game_facts_winner_is_participant: "winner 為 NULL 時第一個分支為 true；兩個 side 欄位皆 NOT NULL。",
  game_players_side_check: allNotNull,
  media_assets_owner_present: "IS NOT NULL 的結果不會是 NULL。",
  media_objects_byte_size_check: allNotNull,
  series_facts_best_of_check: allNotNull,
  series_facts_completed_result: "分數只在 IS NOT NULL 之後比較，winner 為 NULL 的分支以 IS NULL 判斷，結果只會是 true 或 false。",
  series_facts_distinct_sides: allNotNull,
  series_facts_publication_generation_check: allNotNull,
  series_facts_retired_generation_check: guarded,
  series_facts_side_a_score_check: guarded,
  series_facts_side_b_score_check: guarded,
  series_facts_winner_is_participant: "winner 為 NULL 時第一個分支為 true；兩個 side 欄位皆 NOT NULL。",
  series_facts_winner_matches_score:
    "分數為 NULL 且有 winner 時可求值為 NULL，但有 winner 的列必須完賽且兩邊都有比分（series_facts_completed_result），該列無法插入。",
  source_objects_byte_size_check: guarded,
  sync_runs_completion_state: "status NOT NULL，finished_at 只以 IS NULL 判斷。",
  sync_runs_inserted_count_check: allNotNull,
  sync_runs_mode_check: allNotNull,
  sync_runs_source_count_check: allNotNull,
  sync_runs_status_check: allNotNull,
  sync_runs_updated_count_check: allNotNull,
  sync_runs_warning_count_check: allNotNull,
  team_era_public_ids_public_id_check: allNotNull,
  team_eras_valid_range: guarded,
  team_region_history_valid_range: "valid_from NOT NULL，valid_to 以 IS NULL 分支處理。",
  tournaments_category_check: allNotNull,
  tournaments_date_range: guarded,
};

/**
 * 每個 ported CHECK 的「求值為 NULL 而放行」案例標記。目前沒有任何一條能求值為 NULL 且讓該列插入，全部不可達。
 */
export const checkNullPass: Record<string, { nullPass: "unreachable"; reason: string }> = Object.fromEntries(
  Object.entries(nullPassReasons).map(([name, reason]) => [name, { nullPass: "unreachable", reason }]));

/** 無法單獨違反的 CHECK：任何違反它的列也違反字母序較前的約束。 */
export const unreachableViolations: Record<string, { reportedAs: string; reason: string }> = {
  sync_runs_status_check: {
    reportedAs: "sync_runs_completion_state",
    reason: "completion_state 的兩個分支都限定了 status 值域，不合法的 status 一定先違反它。",
  },
};
