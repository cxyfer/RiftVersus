import { sql } from "kysely";
import type { Migration } from "kysely/migration";

import { authorizationTriggers, integrityTriggers } from "../triggers.js";

/**
 * SQLite canonical 的單一 baseline：PG migration 001–014 最終狀態的 21 張表，
 * 加上 2 張 SQLite 專用的 reservation 表（R-DATA-01、R-DATA-02、R-DATA-16）。
 *
 * 約束名稱沿用 PG catalog。逐條處置見 test/fixtures/sqlite-constraint-map.ts。
 * CHECK 只使用 SQLite 內建函式：integrity_check 會重新驗證 CHECK，自訂函式只存在於註冊過的連線。
 */

export type BaselineColumnType = "text" | "uuid" | "date" | "timestamp" | "json" | "boolean" | "smallint" | "integer" | "bigint";

export interface BaselineColumn {
  readonly name: string;
  readonly type: BaselineColumnType;
  readonly nullable: boolean;
  readonly default?: string;
}

export interface BaselineTable {
  readonly columns: readonly BaselineColumn[];
  /** PRIMARY KEY、UNIQUE、FOREIGN KEY 子句 */
  readonly keys: readonly string[];
  /** 語意 CHECK（名稱 → 運算式）；型別 CHECK 依欄位型別自動產生 */
  readonly checks: Readonly<Record<string, string>>;
}

const column = (name: string, type: BaselineColumnType, defaultValue?: string): BaselineColumn =>
  ({ name, type, nullable: false, ...(defaultValue === undefined ? {} : { default: defaultValue }) });
const optional = (name: string, type: BaselineColumnType): BaselineColumn => ({ name, type, nullable: true });

// SQLite 的 %f 只有毫秒，補 000 成為 6 位小數；只作為安全網，交易時間由寫入端提供
const now = "(strftime('%Y-%m-%dT%H:%M:%f', 'now') || '000Z')";
const sentinel = "9223372036854775807";

const primaryKey = (table: string, columns: string, name = `${table}_pkey`) => `CONSTRAINT ${name} PRIMARY KEY (${columns})`;
const unique = (name: string, columns: string) => `CONSTRAINT ${name} UNIQUE (${columns})`;
const foreignKey = (name: string, columnName: string, target: string, targetColumn = "id") =>
  `CONSTRAINT ${name} FOREIGN KEY (${columnName}) REFERENCES ${target} (${targetColumn})`;
/** PG 自動命名的 FK：<table>_<column>_fkey */
const references = (table: string, columnName: string, target: string) => foreignKey(`${table}_${columnName}_fkey`, columnName, target);
const oneOf = (columnName: string, values: readonly string[]) => `${columnName} IN (${values.map((value) => `'${value}'`).join(", ")})`;

const factSides = (): BaselineColumn[] => [
  column("side_a_team_id", "uuid"), optional("side_a_era_id", "uuid"), optional("side_a_region_id", "uuid"),
  column("side_b_team_id", "uuid"), optional("side_b_era_id", "uuid"), optional("side_b_region_id", "uuid"),
];
const factSideKeys = (table: string): string[] => [
  references(table, "side_a_team_id", "entities"), references(table, "side_a_era_id", "team_eras"), references(table, "side_a_region_id", "entities"),
  references(table, "side_b_team_id", "entities"), references(table, "side_b_era_id", "team_eras"), references(table, "side_b_region_id", "entities"),
  references(table, "winner_team_id", "entities"),
];
const factGenerationChecks = (table: string): Record<string, string> => ({
  [`${table}_distinct_sides`]: "side_a_team_id <> side_b_team_id",
  [`${table}_publication_generation_check`]: "publication_generation >= 0",
  [`${table}_retired_generation_check`]: "retired_generation IS NULL OR retired_generation >= 0",
  [`${table}_winner_is_participant`]: "winner_team_id IS NULL OR winner_team_id IN (side_a_team_id, side_b_team_id)",
});

const entityKinds = ["player", "team", "region"] as const;
const factTables = ["series_facts", "game_facts"] as const;

export const baselineTables = {
  entities: {
    columns: [
      column("id", "uuid"), column("kind", "text"), column("canonical_name", "text"), column("slug", "text"),
      column("created_at", "timestamp", now), column("updated_at", "timestamp", now), optional("player_id", "text"),
      column("canonical_name_fold", "text"), column("slug_fold", "text"), optional("player_id_fold", "text"),
    ],
    keys: [primaryKey("entities", "id"), unique("entities_slug_key", "slug")],
    checks: {
      // length() 遇到 NUL 就停止，另以 BLOB instr 拒絕；GLOB 的字元範圍是 PG [[:cntrl:]] 的集合（由 equivalence test 比對）
      entities_canonical_name_bounded: "length(canonical_name) BETWEEN 1 AND 120 AND instr(CAST(canonical_name AS BLOB), X'00') = 0"
        + " AND canonical_name NOT GLOB ('*[' || char(1) || '-' || char(31) || char(127) || '-' || char(159) || ']*')",
      entities_kind_check: oneOf("kind", entityKinds),
      // 單一參數的 trim() 與 PG btrim() 相同，只去除 U+0020
      entities_player_id_owner: "player_id IS NULL OR (kind = 'player' AND trim(player_id) = player_id AND player_id <> '')",
    },
  },
  entity_aliases: {
    columns: [
      column("id", "uuid"), column("entity_id", "uuid"), column("provider", "text"), column("source_key", "text"), column("display_name", "text"),
      optional("valid_from", "date"), optional("valid_to", "date"), column("searchable", "boolean", "1"), column("display_name_fold", "text"),
    ],
    keys: [
      primaryKey("entity_aliases", "id"), unique("entity_aliases_provider_source_key_unique", "provider, source_key"),
      references("entity_aliases", "entity_id", "entities"),
    ],
    checks: { entity_aliases_valid_range: "valid_to IS NULL OR valid_from IS NULL OR valid_to >= valid_from" },
  },
  team_eras: {
    columns: [
      column("id", "uuid"), column("team_entity_id", "uuid"), column("display_name", "text"), column("slug", "text"),
      optional("valid_from", "date"), optional("valid_to", "date"),
    ],
    keys: [
      primaryKey("team_eras", "id"), unique("team_eras_team_slug_unique", "team_entity_id, slug"),
      references("team_eras", "team_entity_id", "entities"),
    ],
    checks: { team_eras_valid_range: "valid_to IS NULL OR valid_from IS NULL OR valid_to >= valid_from" },
  },
  media_objects: {
    columns: [column("object_key", "text"), column("checksum", "text"), column("content_type", "text"), column("byte_size", "bigint")],
    keys: [primaryKey("media_objects", "object_key")],
    checks: { media_objects_byte_size_check: "byte_size >= 0" },
  },
  media_assets: {
    columns: [
      column("id", "uuid"), optional("entity_id", "uuid"), optional("team_era_id", "uuid"), column("kind", "text"), column("source_url", "text"),
      column("object_key", "text"), optional("attribution", "text"), optional("license", "text"), column("is_current", "boolean", "0"),
      optional("provider", "text"), optional("rights_basis", "json"),
    ],
    keys: [
      primaryKey("media_assets", "id"), references("media_assets", "entity_id", "entities"), references("media_assets", "team_era_id", "team_eras"),
      foreignKey("media_assets_object_key_fk", "object_key", "media_objects", "object_key"),
    ],
    checks: { media_assets_owner_present: "entity_id IS NOT NULL OR team_era_id IS NOT NULL" },
  },
  tournaments: {
    columns: [
      column("id", "uuid"), column("provider", "text"), column("source_key", "text"), column("name", "text"), optional("league_slug", "text"),
      column("category", "text"), optional("tier", "text"), optional("start_date", "date"), optional("end_date", "date"),
    ],
    keys: [primaryKey("tournaments", "id"), unique("tournaments_provider_source_key_unique", "provider, source_key")],
    checks: {
      tournaments_category_check: oneOf("category", ["league", "fst", "msi", "worlds", "ewc", "other"]),
      tournaments_date_range: "end_date IS NULL OR start_date IS NULL OR end_date >= start_date",
    },
  },
  sync_runs: {
    columns: [
      column("id", "uuid"), column("provider", "text"), column("mode", "text"), column("status", "text"), column("parser_version", "text"),
      column("started_at", "timestamp", now), optional("finished_at", "timestamp"),
      column("source_count", "integer", "0"), column("inserted_count", "integer", "0"), column("updated_count", "integer", "0"), column("warning_count", "integer", "0"),
      optional("error", "text"), optional("reused_dataset_version_id", "uuid"),
    ],
    keys: [primaryKey("sync_runs", "id"), references("sync_runs", "reused_dataset_version_id", "dataset_versions")],
    checks: {
      sync_runs_completion_state: "(status = 'running' AND finished_at IS NULL) OR (status IN ('succeeded', 'failed') AND finished_at IS NOT NULL)",
      sync_runs_inserted_count_check: "inserted_count >= 0",
      sync_runs_mode_check: oneOf("mode", ["sync", "backfill", "media"]),
      sync_runs_source_count_check: "source_count >= 0",
      sync_runs_status_check: oneOf("status", ["running", "succeeded", "failed"]),
      sync_runs_updated_count_check: "updated_count >= 0",
      sync_runs_warning_count_check: "warning_count >= 0",
    },
  },
  source_objects: {
    columns: [
      column("id", "uuid"), column("provider", "text"), column("source_key", "text"), column("source_url", "text"), column("object_key", "text"),
      column("checksum", "text"), optional("content_type", "text"), optional("byte_size", "bigint"),
      column("retrieved_at", "timestamp", now), column("parser_version", "text"),
    ],
    keys: [
      primaryKey("source_objects", "id"), unique("source_objects_object_key_key", "object_key"),
      unique("source_objects_provider_source_key_unique", "provider, source_key"),
    ],
    checks: { source_objects_byte_size_check: "byte_size IS NULL OR byte_size >= 0" },
  },
  fact_mutation_authorizations: {
    // 欄位恰好是 R-DATA-10 清單；PG 的 transaction_id／backend_pid 只保留為匯入歷史（R-DATA-13）
    columns: [
      column("id", "uuid"), column("fact_table", "text"), column("fact_id", "uuid"), column("provenance_kind", "text"), column("provenance_id", "uuid"),
      column("state", "text"), column("created_at", "timestamp", now),
      optional("legacy_transaction_id", "bigint"), optional("legacy_backend_pid", "integer"),
    ],
    keys: [primaryKey("fact_mutation_authorizations", "id")],
    checks: {
      fact_mutation_authorizations_fact_table_check: oneOf("fact_table", factTables),
      fact_mutation_authorizations_legacy_state: "(state = 'historical' AND legacy_transaction_id IS NOT NULL AND legacy_backend_pid IS NOT NULL)"
        + " OR (state <> 'historical' AND legacy_transaction_id IS NULL AND legacy_backend_pid IS NULL)",
      fact_mutation_authorizations_provenance_kind_check: oneOf("provenance_kind", ["source_object", "override_application"]),
      fact_mutation_authorizations_state_check: oneOf("state", ["active", "consumed", "historical"]),
    },
  },
  series_facts: {
    columns: [
      column("id", "uuid"), column("provider", "text"), column("source_key", "text"), column("tournament_id", "uuid"), column("played_at", "timestamp"),
      column("best_of", "smallint"), column("completed", "boolean"), ...factSides(),
      optional("side_a_score", "smallint"), optional("side_b_score", "smallint"), optional("winner_team_id", "uuid"),
      column("publication_generation", "bigint", sentinel), optional("retired_generation", "bigint"),
    ],
    keys: [
      primaryKey("series_facts", "id"), unique("series_facts_provider_source_key_unique", "provider, source_key"),
      references("series_facts", "tournament_id", "tournaments"), ...factSideKeys("series_facts"),
    ],
    checks: {
      ...factGenerationChecks("series_facts"),
      series_facts_best_of_check: "best_of IN (1, 2, 3, 5)",
      series_facts_completed_result: "(NOT completed AND winner_team_id IS NULL) OR"
        + " (completed AND side_a_score IS NOT NULL AND side_b_score IS NOT NULL AND ("
        + "(best_of = 2 AND side_a_score = 1 AND side_b_score = 1 AND winner_team_id IS NULL) OR"
        + " (winner_team_id IS NOT NULL AND (best_of <> 2 OR side_a_score + side_b_score = 2))))",
      // STRICT 的 INTEGER 欄位保證 best_of / 2 是整數除法
      series_facts_side_a_score_check: "side_a_score IS NULL OR side_a_score BETWEEN 0 AND best_of / 2 + 1",
      series_facts_side_b_score_check: "side_b_score IS NULL OR side_b_score BETWEEN 0 AND best_of / 2 + 1",
      series_facts_winner_matches_score: "winner_team_id IS NULL OR"
        + " (winner_team_id = side_a_team_id AND side_a_score = best_of / 2 + 1 AND side_b_score < best_of / 2 + 1) OR"
        + " (winner_team_id = side_b_team_id AND side_b_score = best_of / 2 + 1 AND side_a_score < best_of / 2 + 1)",
    },
  },
  game_facts: {
    columns: [
      column("id", "uuid"), column("provider", "text"), column("source_key", "text"), column("series_id", "uuid"),
      column("game_number", "smallint"), column("played_at", "timestamp"), ...factSides(), optional("winner_team_id", "uuid"),
      column("publication_generation", "bigint", sentinel), optional("retired_generation", "bigint"),
    ],
    keys: [
      primaryKey("game_facts", "id"), unique("game_facts_provider_source_key_unique", "provider, source_key"),
      unique("game_facts_series_game_number_unique", "series_id, game_number"),
      references("game_facts", "series_id", "series_facts"), ...factSideKeys("game_facts"),
    ],
    checks: { ...factGenerationChecks("game_facts"), game_facts_game_number_check: "game_number > 0" },
  },
  game_players: {
    columns: [column("game_id", "uuid"), column("player_entity_id", "uuid"), column("side", "text"), column("team_entity_id", "uuid")],
    keys: [
      primaryKey("game_players", "game_id, player_entity_id"), references("game_players", "game_id", "game_facts"),
      references("game_players", "player_entity_id", "entities"), references("game_players", "team_entity_id", "entities"),
    ],
    checks: { game_players_side_check: oneOf("side", ["a", "b"]) },
  },
  team_region_history: {
    columns: [
      column("team_entity_id", "uuid"), column("region_entity_id", "uuid"), column("valid_from", "date"), optional("valid_to", "date"),
      column("provider", "text"), column("source_key", "text"),
    ],
    keys: [
      primaryKey("team_region_history", "provider, source_key"), references("team_region_history", "team_entity_id", "entities"),
      references("team_region_history", "region_entity_id", "entities"),
    ],
    checks: { team_region_history_valid_range: "valid_to IS NULL OR valid_to >= valid_from" },
  },
  source_cursors: {
    columns: [column("provider", "text"), column("cursor_key", "text"), column("cursor_value", "text"), column("updated_at", "timestamp", now)],
    keys: [primaryKey("source_cursors", "provider, cursor_key")],
    checks: {},
  },
  dataset_versions: {
    columns: [
      column("id", "uuid"), column("version", "text"), column("published_at", "timestamp", now), column("sync_run_id", "uuid"),
      column("generation", "bigint"),
    ],
    keys: [
      primaryKey("dataset_versions", "id"), unique("dataset_versions_generation_unique", "generation"),
      unique("dataset_versions_version_key", "version"), references("dataset_versions", "sync_run_id", "sync_runs"),
    ],
    checks: {},
  },
  coverage_status: {
    columns: [
      column("id", "uuid"), column("dataset_version_id", "uuid"), column("provider", "text"), column("competition", "text"),
      column("season_year", "integer"), optional("earliest_date", "date"), optional("latest_date", "date"), column("status", "text"), optional("detail", "text"),
    ],
    keys: [
      primaryKey("coverage_status", "id"),
      unique("coverage_status_version_competition_unique", "dataset_version_id, provider, competition, season_year"),
      references("coverage_status", "dataset_version_id", "dataset_versions"),
    ],
    checks: {
      coverage_status_date_range: "latest_date IS NULL OR earliest_date IS NULL OR latest_date >= earliest_date",
      coverage_status_season_year_check: "season_year >= 2011",
      coverage_status_status_check: oneOf("status", ["complete", "partial", "missing"]),
    },
  },
  override_applications: {
    columns: [column("id", "uuid"), column("override_file", "text"), column("checksum", "text"), column("applied_at", "timestamp", now)],
    keys: [primaryKey("override_applications", "id"), unique("override_applications_file_checksum_unique", "override_file, checksum")],
    checks: {},
  },
  override_application_runs: {
    columns: [column("override_application_id", "uuid"), column("sync_run_id", "uuid")],
    keys: [
      primaryKey("override_application_runs", "override_application_id, sync_run_id"),
      references("override_application_runs", "override_application_id", "override_applications"),
      references("override_application_runs", "sync_run_id", "sync_runs"),
    ],
    checks: {},
  },
  fact_mutation_audits: {
    columns: [
      // rowid 主鍵；接受明確值，匯入時保留原 audit_id（已知差異 audit-identity）
      column("audit_id", "bigint"), column("fact_table", "text"), column("fact_id", "uuid"),
      optional("source_object_id", "uuid"), optional("override_application_id", "uuid"), column("changed_at", "timestamp", now),
      column("old_payload", "json"), column("new_payload", "json"),
    ],
    keys: [
      primaryKey("fact_mutation_audits", "audit_id"), references("fact_mutation_audits", "source_object_id", "source_objects"),
      references("fact_mutation_audits", "override_application_id", "override_applications"),
    ],
    checks: {
      fact_mutation_audits_fact_table_check: oneOf("fact_table", factTables),
      fact_mutation_audits_one_provenance: "(source_object_id IS NOT NULL) + (override_application_id IS NOT NULL) = 1",
    },
  },
  entity_public_ids: {
    columns: [column("entity_id", "uuid"), column("kind", "text"), column("public_id", "text")],
    keys: [
      primaryKey("entity_public_ids", "kind, public_id"), unique("entity_public_ids_entity_id_key", "entity_id"),
      references("entity_public_ids", "entity_id", "entities"),
    ],
    checks: { entity_public_ids_kind_check: oneOf("kind", entityKinds), entity_public_ids_public_id_check: "public_id <> ''" },
  },
  team_era_public_ids: {
    columns: [column("team_era_id", "uuid"), column("entity_id", "uuid"), column("public_id", "text")],
    keys: [
      primaryKey("team_era_public_ids", "entity_id, public_id"), unique("team_era_public_ids_team_era_id_key", "team_era_id"),
      references("team_era_public_ids", "team_era_id", "team_eras"), references("team_era_public_ids", "entity_id", "entities"),
    ],
    checks: { team_era_public_ids_public_id_check: "public_id <> ''" },
  },
  // reservation 刻意不對 entities／team_eras 建 FK，才能保留目前 DB 中不存在的主體；source 的值域由還原流程定義
  entity_public_id_reservations: {
    columns: [column("public_id", "text"), column("kind", "text"), column("entity_id", "uuid"), column("reserved_at", "timestamp"), column("source", "text")],
    keys: [
      primaryKey("entity_public_id_reservations", "kind, public_id"),
      unique("entity_public_id_reservations_entity_id_key", "entity_id"),
    ],
    checks: {
      entity_public_id_reservations_kind_check: oneOf("kind", entityKinds),
      entity_public_id_reservations_public_id_check: "public_id <> ''",
      entity_public_id_reservations_source_check: "source <> ''",
    },
  },
  team_era_public_id_reservations: {
    columns: [column("team_era_id", "uuid"), column("entity_id", "uuid"), column("public_id", "text"), column("reserved_at", "timestamp"), column("source", "text")],
    keys: [
      primaryKey("team_era_public_id_reservations", "entity_id, public_id"),
      unique("team_era_public_id_reservations_team_era_id_key", "team_era_id"),
    ],
    checks: {
      team_era_public_id_reservations_public_id_check: "public_id <> ''",
      team_era_public_id_reservations_source_check: "source <> ''",
    },
  },
} satisfies Record<string, BaselineTable>;

// fold 欄位索引取代 PG 的 lower() 索引；trigram GIN 索引不移植（§7.2）
const indexes: readonly string[] = [
  "CREATE INDEX entities_canonical_name_search ON entities (canonical_name_fold)",
  "CREATE INDEX entity_aliases_display_name_search ON entity_aliases (display_name_fold) WHERE searchable",
  "CREATE UNIQUE INDEX media_assets_current_entity_kind_unique ON media_assets (entity_id, kind) WHERE is_current AND entity_id IS NOT NULL",
  "CREATE UNIQUE INDEX media_assets_current_era_kind_unique ON media_assets (team_era_id, kind) WHERE is_current AND team_era_id IS NOT NULL",
  "CREATE INDEX media_assets_object_owners ON media_assets (object_key)",
  "CREATE INDEX tournaments_category_lookup ON tournaments (category, league_slug, start_date)",
  "CREATE UNIQUE INDEX fact_mutation_authorizations_active_unique ON fact_mutation_authorizations (fact_table, fact_id) WHERE state = 'active'",
  "CREATE INDEX series_facts_comparison_lookup ON series_facts (played_at, best_of, side_a_team_id, side_b_team_id, side_a_region_id, side_b_region_id)",
  "CREATE INDEX series_facts_publication_generation_lookup ON series_facts (publication_generation, played_at, id)",
  "CREATE INDEX series_facts_retirement_visibility ON series_facts (publication_generation, retired_generation, played_at)",
  // SQLite 專用：公開實體可見性查詢逐欄 EXISTS，沒有這四個索引會對每個候選實體掃描整張表（ADR-0002）
  "CREATE INDEX series_facts_side_a_team_lookup ON series_facts (side_a_team_id)",
  "CREATE INDEX series_facts_side_b_team_lookup ON series_facts (side_b_team_id)",
  "CREATE INDEX series_facts_side_a_region_lookup ON series_facts (side_a_region_id)",
  "CREATE INDEX series_facts_side_b_region_lookup ON series_facts (side_b_region_id)",
  "CREATE INDEX game_facts_comparison_lookup ON game_facts (played_at, side_a_team_id, side_b_team_id, side_a_region_id, side_b_region_id)",
  "CREATE INDEX game_facts_publication_generation_lookup ON game_facts (publication_generation, series_id, played_at, id)",
  "CREATE INDEX game_facts_retirement_visibility ON game_facts (publication_generation, retired_generation, played_at)",
  "CREATE INDEX game_players_player_game_lookup ON game_players (player_entity_id, game_id)",
  "CREATE INDEX game_players_game_player_lookup ON game_players (game_id, player_entity_id)",
  "CREATE INDEX team_region_history_lookup ON team_region_history (team_entity_id, valid_from, valid_to)",
  "CREATE INDEX fact_mutation_audits_fact_lookup ON fact_mutation_audits (fact_table, fact_id, changed_at)",
];

const uuidGlob = [8, 4, 4, 4, 12].map((length) => "[0-9a-f]".repeat(length)).join("-");
const dateGlob = "[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]";
const timestampGlob = `${dateGlob}T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].${"[0-9]".repeat(6)}Z`;

/** 型別隱含的 CHECK（PG 在型別層拒絕的值）；NULL 一律求值為 NULL 或真，可空性由 NOT NULL 決定。 */
function typeCheck({ name, type }: BaselineColumn): readonly [suffix: string, expression: string] | null {
  switch (type) {
    case "uuid": return ["uuid", `${name} GLOB '${uuidGlob}'`];
    // GLOB 單獨使用會接受 2026-13-01；date() 會把 2026-02-30 正規化，以 IS 做 round-trip。PG 沒有西元 0 年
    case "date": return ["date", `${name} GLOB '${dateGlob}' AND ${name} >= '0001' AND date(${name}) IS ${name}`];
    // strftime 會原樣接受 24 時，另行排除
    case "timestamp": return ["timestamp", `${name} GLOB '${timestampGlob}' AND ${name} >= '0001' AND substr(${name}, 12, 2) < '24'`
      + ` AND strftime('%Y-%m-%dT%H:%M:%S', substr(${name}, 1, 19)) IS substr(${name}, 1, 19)`];
    case "json": return ["json", `json_valid(${name})`];
    case "boolean": return ["range", `${name} IN (0, 1)`];
    case "smallint": return ["range", `${name} BETWEEN -32768 AND 32767`];
    case "integer": return ["range", `${name} BETWEEN -2147483648 AND 2147483647`];
    default: return null;
  }
}

const sqlTypes: Record<BaselineColumnType, "TEXT" | "INTEGER"> = {
  text: "TEXT", uuid: "TEXT", date: "TEXT", timestamp: "TEXT", json: "TEXT",
  boolean: "INTEGER", smallint: "INTEGER", integer: "INTEGER", bigint: "INTEGER",
};

const byName = (a: readonly [string, string], b: readonly [string, string]) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);

function createTable(table: string, definition: BaselineTable): string {
  const columns = definition.columns.map((item) =>
    `${item.name} ${sqlTypes[item.type]}${item.nullable ? "" : " NOT NULL"}${item.default === undefined ? "" : ` DEFAULT ${item.default}`}`);
  const typeChecks = definition.columns.flatMap((item) => {
    const check = typeCheck(item);
    return check === null ? [] : [[`${table}_${item.name}_${check[0]}`, check[1]] as const];
  });
  // SQLite 依宣告順序回報第一個違反的 CHECK：型別 CHECK 在前（對應 PG 型別層先拒絕），語意 CHECK 依名稱字母序（與 PG 檢查順序一致）
  const checks = [...typeChecks.sort(byName), ...Object.entries(definition.checks).sort(byName)]
    .map(([name, expression]) => `CONSTRAINT ${name} CHECK (${expression})`);
  return `CREATE TABLE ${table} (\n  ${[...columns, ...definition.keys, ...checks].join(",\n  ")}\n) STRICT`;
}

export const baselineMigration: Migration = {
  async up(db) {
    const statements = [
      ...Object.entries(baselineTables).map(([table, definition]) => createTable(table, definition)),
      ...indexes,
      // 任務 4a：授權表狀態與 fact 表的 BEFORE UPDATE trigger（R-DATA-10、R-DATA-13）
      ...authorizationTriggers(baselineTables),
      // 任務 4b：append-only、public ID 不可變與實體類型（R-DATA-11、R-DATA-12、R-DATA-16）
      ...integrityTriggers(),
    ];
    // 逐句執行：驅動一次只編譯一個 statement
    for (const statement of statements) await sql.raw(statement).execute(db);
  },
};
