// PG catalog 盤點（pg-schema-inventory.json）到 SQLite baseline 的逐條處置。
// 盤點中的每個條目恰好一筆處置；SQLite 端的表、欄位、約束與索引也都必須出現在這裡。
// 由 sqlite-schema-equivalence.integration.test.ts 雙向比對；已知差異同步記在 ADR-0002。

import { authorizationTriggerNames, integrityTriggerNames } from "../../src/sqlite/triggers.js";

/** SQLite 接受值域與 PG 不同的項目；每個 key 都要出現在 ADR-0002。 */
export const knownDifferences = {
  "uuid-canonical-text": "PG uuid 接受大寫、大括號等寫法並正規化；SQLite 只接受小寫 8-4-4-4-12。",
  "date-canonical-text": "PG date 接受多種輸入格式、infinity 與五位數年份；SQLite 只接受 0001–9999 年的 YYYY-MM-DD。",
  "timestamp-canonical-text": "PG timestamptz 接受任意格式與 offset；SQLite 只接受 UTC、6 位小數的正規文字（0001–9999 年、00–23 時）。",
  "default-statement-time": "PG now() 是交易開始時間；SQLite DEFAULT 的 'now' 是各 statement 時間且只有毫秒精度。",
  "jsonb-text": "PG jsonb 拒絕 \\u0000 跳脫並移除重複鍵；SQLite 的 json_valid 兩者都接受，文字原樣保存。",
  "text-nul": "PG text 在型別層拒絕 U+0000；SQLite 接受，但 length() 與驅動讀取在第一個 NUL 截斷。",
  "audit-identity": "PG audit_id 是 generated always identity；SQLite 是 INTEGER PRIMARY KEY，接受明確值。",
  "fact-id-immutable": "PG 允許經授權更新 fact 主鍵 id（稽核 fact_id 為舊 id、payload 為新 id）；SQLite 的 fact UPDATE trigger 一律拒絕。",
} as const;

export type DifferenceKey = keyof typeof knownDifferences;

/** check 是型別隱含 CHECK 的後綴，名稱為 <table>_<column>_<check>。 */
export type ColumnDisposition =
  | { disposition: "ported" }
  | { disposition: "type-implied"; check: "range" }
  | { disposition: "known-difference"; differences: readonly DifferenceKey[]; check?: "uuid" | "date" | "timestamp" | "json" }
  | { disposition: "replaced"; spec: string; replacement: string; check?: "range" };

const PORTED: ColumnDisposition = { disposition: "ported" };
const RANGE: ColumnDisposition = { disposition: "type-implied", check: "range" };
const TEXT: ColumnDisposition = { disposition: "known-difference", differences: ["text-nul"] };
const UUID: ColumnDisposition = { disposition: "known-difference", differences: ["uuid-canonical-text"], check: "uuid" };
const DATE: ColumnDisposition = { disposition: "known-difference", differences: ["date-canonical-text"], check: "date" };
const TIME: ColumnDisposition = { disposition: "known-difference", differences: ["timestamp-canonical-text"], check: "timestamp" };
const TIME_NOW: ColumnDisposition = { disposition: "known-difference", differences: ["timestamp-canonical-text", "default-statement-time"], check: "timestamp" };
const JSONB: ColumnDisposition = { disposition: "known-difference", differences: ["jsonb-text"], check: "json" };
const FACT_ID: ColumnDisposition = { disposition: "known-difference", differences: ["uuid-canonical-text", "fact-id-immutable"], check: "uuid" };

const factSideColumns = {
  side_a_team_id: UUID, side_a_era_id: UUID, side_a_region_id: UUID,
  side_b_team_id: UUID, side_b_era_id: UUID, side_b_region_id: UUID,
} as const;

export const columnDispositions: Record<string, Record<string, ColumnDisposition>> = {
  coverage_status: {
    id: UUID, dataset_version_id: UUID, provider: TEXT, competition: TEXT, season_year: RANGE,
    earliest_date: DATE, latest_date: DATE, status: TEXT, detail: TEXT,
  },
  dataset_versions: { id: UUID, version: TEXT, published_at: TIME_NOW, sync_run_id: UUID, generation: PORTED },
  entities: { id: UUID, kind: TEXT, canonical_name: PORTED, slug: TEXT, created_at: TIME_NOW, updated_at: TIME_NOW, player_id: TEXT },
  entity_aliases: {
    id: UUID, entity_id: UUID, provider: TEXT, source_key: TEXT, display_name: TEXT, valid_from: DATE, valid_to: DATE, searchable: RANGE,
  },
  entity_public_ids: { entity_id: UUID, kind: TEXT, public_id: TEXT },
  fact_mutation_audits: {
    audit_id: { disposition: "known-difference", differences: ["audit-identity"] },
    fact_table: TEXT, fact_id: UUID, source_object_id: UUID, override_application_id: UUID, changed_at: TIME_NOW,
    old_payload: JSONB, new_payload: JSONB,
  },
  fact_mutation_authorizations: {
    transaction_id: { disposition: "replaced", spec: "R-DATA-13、R-DATA-42 欄位映射表", replacement: "legacy_transaction_id" },
    backend_pid: { disposition: "replaced", spec: "R-DATA-13、R-DATA-42 欄位映射表", replacement: "legacy_backend_pid", check: "range" },
    fact_table: TEXT, fact_id: UUID, provenance_kind: TEXT, provenance_id: UUID, created_at: TIME_NOW,
  },
  game_facts: {
    id: FACT_ID, provider: TEXT, source_key: TEXT, series_id: UUID, game_number: RANGE, played_at: TIME, ...factSideColumns,
    winner_team_id: UUID, publication_generation: PORTED, retired_generation: PORTED,
  },
  game_players: { game_id: UUID, player_entity_id: UUID, side: TEXT, team_entity_id: UUID },
  media_assets: {
    id: UUID, entity_id: UUID, team_era_id: UUID, kind: TEXT, source_url: TEXT, object_key: TEXT, attribution: TEXT, license: TEXT,
    is_current: RANGE, provider: TEXT, rights_basis: JSONB,
  },
  media_objects: { object_key: TEXT, checksum: TEXT, content_type: TEXT, byte_size: PORTED },
  override_application_runs: { override_application_id: UUID, sync_run_id: UUID },
  override_applications: { id: UUID, override_file: TEXT, checksum: TEXT, applied_at: TIME_NOW },
  series_facts: {
    id: FACT_ID, provider: TEXT, source_key: TEXT, tournament_id: UUID, played_at: TIME, best_of: RANGE, completed: RANGE, ...factSideColumns,
    side_a_score: RANGE, side_b_score: RANGE, winner_team_id: UUID, publication_generation: PORTED, retired_generation: PORTED,
  },
  source_cursors: { provider: TEXT, cursor_key: TEXT, cursor_value: TEXT, updated_at: TIME_NOW },
  source_objects: {
    id: UUID, provider: TEXT, source_key: TEXT, source_url: TEXT, object_key: TEXT, checksum: TEXT, content_type: TEXT,
    byte_size: PORTED, retrieved_at: TIME_NOW, parser_version: TEXT,
  },
  sync_runs: {
    id: UUID, provider: TEXT, mode: TEXT, status: TEXT, parser_version: TEXT, started_at: TIME_NOW, finished_at: TIME,
    source_count: RANGE, inserted_count: RANGE, updated_count: RANGE, warning_count: RANGE, error: TEXT, reused_dataset_version_id: UUID,
  },
  team_era_public_ids: { team_era_id: UUID, entity_id: UUID, public_id: TEXT },
  team_eras: { id: UUID, team_entity_id: UUID, display_name: TEXT, slug: TEXT, valid_from: DATE, valid_to: DATE },
  team_region_history: { team_entity_id: UUID, region_entity_id: UUID, valid_from: DATE, valid_to: DATE, provider: TEXT, source_key: TEXT },
  tournaments: {
    id: UUID, provider: TEXT, source_key: TEXT, name: TEXT, league_slug: TEXT, category: TEXT, tier: TEXT, start_date: DATE, end_date: DATE,
  },
};

/** 以 `CONSTRAINT <PG 名稱>` 同名宣告的約束（p／u／f／c）。 */
export const portedConstraints: Record<string, readonly string[]> = {
  coverage_status: [
    "coverage_status_pkey", "coverage_status_version_competition_unique", "coverage_status_dataset_version_id_fkey",
    "coverage_status_date_range", "coverage_status_season_year_check", "coverage_status_status_check",
  ],
  dataset_versions: [
    "dataset_versions_pkey", "dataset_versions_generation_unique", "dataset_versions_version_key", "dataset_versions_sync_run_id_fkey",
  ],
  entities: ["entities_pkey", "entities_slug_key", "entities_canonical_name_bounded", "entities_kind_check", "entities_player_id_owner"],
  entity_aliases: [
    "entity_aliases_pkey", "entity_aliases_provider_source_key_unique", "entity_aliases_entity_id_fkey", "entity_aliases_valid_range",
  ],
  entity_public_ids: [
    "entity_public_ids_pkey", "entity_public_ids_entity_id_key", "entity_public_ids_entity_id_fkey",
    "entity_public_ids_kind_check", "entity_public_ids_public_id_check",
  ],
  fact_mutation_audits: [
    "fact_mutation_audits_pkey", "fact_mutation_audits_override_application_id_fkey", "fact_mutation_audits_source_object_id_fkey",
    "fact_mutation_audits_fact_table_check", "fact_mutation_audits_one_provenance",
  ],
  fact_mutation_authorizations: [
    "fact_mutation_authorizations_fact_table_check", "fact_mutation_authorizations_provenance_kind_check",
  ],
  game_facts: [
    "game_facts_pkey", "game_facts_provider_source_key_unique", "game_facts_series_game_number_unique", "game_facts_series_id_fkey",
    "game_facts_side_a_era_id_fkey", "game_facts_side_a_region_id_fkey", "game_facts_side_a_team_id_fkey",
    "game_facts_side_b_era_id_fkey", "game_facts_side_b_region_id_fkey", "game_facts_side_b_team_id_fkey", "game_facts_winner_team_id_fkey",
    "game_facts_distinct_sides", "game_facts_game_number_check", "game_facts_publication_generation_check",
    "game_facts_retired_generation_check", "game_facts_winner_is_participant",
  ],
  game_players: [
    "game_players_pkey", "game_players_game_id_fkey", "game_players_player_entity_id_fkey", "game_players_team_entity_id_fkey",
    "game_players_side_check",
  ],
  media_assets: [
    "media_assets_pkey", "media_assets_entity_id_fkey", "media_assets_object_key_fk", "media_assets_team_era_id_fkey",
    "media_assets_owner_present",
  ],
  media_objects: ["media_objects_pkey", "media_objects_byte_size_check"],
  override_application_runs: [
    "override_application_runs_pkey", "override_application_runs_override_application_id_fkey", "override_application_runs_sync_run_id_fkey",
  ],
  override_applications: ["override_applications_pkey", "override_applications_file_checksum_unique"],
  series_facts: [
    "series_facts_pkey", "series_facts_provider_source_key_unique", "series_facts_tournament_id_fkey",
    "series_facts_side_a_era_id_fkey", "series_facts_side_a_region_id_fkey", "series_facts_side_a_team_id_fkey",
    "series_facts_side_b_era_id_fkey", "series_facts_side_b_region_id_fkey", "series_facts_side_b_team_id_fkey",
    "series_facts_winner_team_id_fkey", "series_facts_best_of_check", "series_facts_completed_result", "series_facts_distinct_sides",
    "series_facts_publication_generation_check", "series_facts_retired_generation_check", "series_facts_side_a_score_check",
    "series_facts_side_b_score_check", "series_facts_winner_is_participant", "series_facts_winner_matches_score",
  ],
  source_cursors: ["source_cursors_pkey"],
  source_objects: [
    "source_objects_pkey", "source_objects_object_key_key", "source_objects_provider_source_key_unique", "source_objects_byte_size_check",
  ],
  sync_runs: [
    "sync_runs_pkey", "sync_runs_reused_dataset_version_id_fkey", "sync_runs_completion_state", "sync_runs_inserted_count_check",
    "sync_runs_mode_check", "sync_runs_source_count_check", "sync_runs_status_check", "sync_runs_updated_count_check",
    "sync_runs_warning_count_check",
  ],
  team_era_public_ids: [
    "team_era_public_ids_pkey", "team_era_public_ids_team_era_id_key", "team_era_public_ids_entity_id_fkey",
    "team_era_public_ids_team_era_id_fkey", "team_era_public_ids_public_id_check",
  ],
  team_eras: ["team_eras_pkey", "team_eras_team_slug_unique", "team_eras_team_entity_id_fkey", "team_eras_valid_range"],
  team_region_history: [
    "team_region_history_pkey", "team_region_history_region_entity_id_fkey", "team_region_history_team_entity_id_fkey",
    "team_region_history_valid_range",
  ],
  tournaments: ["tournaments_pkey", "tournaments_provider_source_key_unique", "tournaments_category_check", "tournaments_date_range"],
};

export interface ReplacedConstraint { disposition: "replaced"; spec: string; replacement: string }

export const replacedConstraints: Record<string, Record<string, ReplacedConstraint>> = {
  fact_mutation_authorizations: {
    fact_mutation_authorizations_pkey: {
      disposition: "replaced", spec: "R-DATA-10",
      replacement: "id 主鍵，加部分唯一索引 fact_mutation_authorizations_active_unique",
    },
  },
};

export interface SqliteIndex { table: string; columns: readonly string[]; unique: boolean; predicate: string | null }

export type IndexDisposition =
  /** 同名、同欄位移植；由 PK／UNIQUE 支撐的索引由同名約束比對。predicate 是部分索引的 SQLite 述詞 */
  | { disposition: "ported"; predicate?: string }
  /** sqlite 是取代它的索引；null 表示不移植 */
  | { disposition: "replaced"; spec: string; reason: string; sqlite: SqliteIndex | null };

const indexPorted: IndexDisposition = { disposition: "ported" };
const trigramNotPorted: IndexDisposition = {
  disposition: "replaced", spec: "§7.2 pg_trgm", reason: "不移植 trigram 索引；任務 1 量測顯示 fold 欄位 LIKE 已足夠（ADR-0002）。", sqlite: null,
};
const foldIndex = (table: string, column: string, predicate: string | null): IndexDisposition => ({
  disposition: "replaced", spec: "§7.2 ilike", reason: "lower() 表達式索引改建在 fold 欄位上。",
  sqlite: { table, columns: [column], unique: false, predicate },
});

/** 盤點中的每個索引（含支撐 PK／UNIQUE 者）。 */
export const indexDispositions: Record<string, IndexDisposition> = {
  coverage_status_pkey: indexPorted,
  coverage_status_version_competition_unique: indexPorted,
  dataset_versions_generation_unique: indexPorted,
  dataset_versions_pkey: indexPorted,
  dataset_versions_version_key: indexPorted,
  entities_canonical_name_search: foldIndex("entities", "canonical_name_fold", null),
  entities_canonical_name_trgm: trigramNotPorted,
  entities_pkey: indexPorted,
  entities_player_id_trgm: trigramNotPorted,
  entities_slug_key: indexPorted,
  entities_slug_trgm: trigramNotPorted,
  entity_aliases_display_name_search: foldIndex("entity_aliases", "display_name_fold", "searchable"),
  entity_aliases_display_name_trgm: trigramNotPorted,
  entity_aliases_pkey: indexPorted,
  entity_aliases_provider_source_key_unique: indexPorted,
  entity_public_ids_entity_id_key: indexPorted,
  entity_public_ids_pkey: indexPorted,
  fact_mutation_audits_fact_lookup: indexPorted,
  fact_mutation_audits_pkey: indexPorted,
  fact_mutation_authorizations_pkey: {
    disposition: "replaced", spec: "R-DATA-10", reason: "主鍵改為 id；有效授權的唯一性由部分唯一索引承擔。",
    sqlite: { table: "fact_mutation_authorizations", columns: ["fact_table", "fact_id"], unique: true, predicate: "state = 'active'" },
  },
  game_facts_comparison_lookup: indexPorted,
  game_facts_pkey: indexPorted,
  game_facts_provider_source_key_unique: indexPorted,
  game_facts_publication_generation_lookup: indexPorted,
  game_facts_retirement_visibility: indexPorted,
  game_facts_series_game_number_unique: indexPorted,
  game_players_game_player_lookup: indexPorted,
  game_players_pkey: indexPorted,
  game_players_player_game_lookup: indexPorted,
  media_assets_current_entity_kind_unique: { disposition: "ported", predicate: "is_current AND entity_id IS NOT NULL" },
  media_assets_current_era_kind_unique: { disposition: "ported", predicate: "is_current AND team_era_id IS NOT NULL" },
  media_assets_object_owners: indexPorted,
  media_assets_pkey: indexPorted,
  media_objects_pkey: indexPorted,
  override_application_runs_pkey: indexPorted,
  override_applications_file_checksum_unique: indexPorted,
  override_applications_pkey: indexPorted,
  series_facts_comparison_lookup: indexPorted,
  series_facts_pkey: indexPorted,
  series_facts_provider_source_key_unique: indexPorted,
  series_facts_publication_generation_lookup: indexPorted,
  series_facts_retirement_visibility: indexPorted,
  source_cursors_pkey: indexPorted,
  source_objects_object_key_key: indexPorted,
  source_objects_pkey: indexPorted,
  source_objects_provider_source_key_unique: indexPorted,
  sync_runs_pkey: indexPorted,
  team_era_public_ids_pkey: indexPorted,
  team_era_public_ids_team_era_id_key: indexPorted,
  team_eras_pkey: indexPorted,
  team_eras_team_slug_unique: indexPorted,
  team_region_history_lookup: indexPorted,
  team_region_history_pkey: indexPorted,
  tournaments_category_lookup: indexPorted,
  tournaments_pkey: indexPorted,
  tournaments_provider_source_key_unique: indexPorted,
};

/** PL/pgSQL trigger 由 SQLite trigger 取代；task 是建立並驗收取代物的 P1 任務。 */
export interface TriggerDisposition { disposition: "replaced"; spec: string; task: "4a" | "4b" }

const entityKindTrigger: TriggerDisposition = { disposition: "replaced", spec: "R-DATA-12", task: "4b" };
const appendOnlyTrigger: TriggerDisposition = { disposition: "replaced", spec: "R-DATA-11", task: "4b" };
const publicIdTrigger: TriggerDisposition = { disposition: "replaced", spec: "R-DATA-12", task: "4b" };
const provenanceTrigger: TriggerDisposition = { disposition: "replaced", spec: "R-DATA-10", task: "4a" };

export const triggerDispositions: Record<string, TriggerDisposition> = {
  dataset_versions_append_only_before_mutation: appendOnlyTrigger,
  entity_public_ids_immutable: publicIdTrigger,
  fact_mutation_audits_append_only_before_mutation: appendOnlyTrigger,
  game_facts_require_entity_kinds_before_write: entityKindTrigger,
  game_facts_require_provenance_before_update: provenanceTrigger,
  game_players_require_entity_kinds_before_write: entityKindTrigger,
  media_objects_append_only_before_mutation: appendOnlyTrigger,
  override_application_runs_append_only_before_mutation: appendOnlyTrigger,
  override_applications_append_only_before_mutation: appendOnlyTrigger,
  series_facts_require_entity_kinds_before_write: entityKindTrigger,
  series_facts_require_provenance_before_update: provenanceTrigger,
  source_objects_append_only_before_mutation: appendOnlyTrigger,
  team_era_public_ids_immutable: publicIdTrigger,
  team_eras_require_entity_kinds_before_write: entityKindTrigger,
  team_region_history_require_entity_kinds_before_write: entityKindTrigger,
};

export interface SqliteOnlyColumn { type: "TEXT" | "INTEGER"; notNull: boolean; default?: string; check?: "uuid" | "timestamp" }

const requiredText: SqliteOnlyColumn = { type: "TEXT", notNull: true };
const requiredUuid: SqliteOnlyColumn = { type: "TEXT", notNull: true, check: "uuid" };
const requiredTimestamp: SqliteOnlyColumn = { type: "TEXT", notNull: true, check: "timestamp" };

/** PG 沒有對應條目的 SQLite 表、欄位、約束與索引。replaced 條目的取代物也列在這裡。 */
export const sqliteOnly: {
  tables: Record<string, string>;
  columns: Record<string, Record<string, SqliteOnlyColumn>>;
  /** 具名約束（不含由欄位型別隱含的 CHECK） */
  checks: Record<string, readonly string[]>;
  keys: Record<string, ReadonlyArray<{ name: string; kind: "pk" | "u"; columns: readonly string[] }>>;
  indexes: Record<string, SqliteIndex & { reason: string }>;
  /** 由任務 4a／4b 登記 */
  triggers: readonly string[];
} = {
  tables: {
    entity_public_id_reservations: "R-DATA-16、R-DATA-42 欄位映射表：不參與 parity，不對 entities 建 FK。",
    team_era_public_id_reservations: "R-DATA-16、R-DATA-42 欄位映射表：不參與 parity，不對 team_eras 建 FK。",
  },
  columns: {
    entities: {
      canonical_name_fold: requiredText,
      slug_fold: requiredText,
      player_id_fold: { type: "TEXT", notNull: false },
    },
    entity_aliases: { display_name_fold: requiredText },
    fact_mutation_authorizations: {
      id: requiredUuid,
      state: requiredText,
      legacy_transaction_id: { type: "INTEGER", notNull: false },
      legacy_backend_pid: { type: "INTEGER", notNull: false },
    },
    entity_public_id_reservations: {
      public_id: requiredText, kind: requiredText, entity_id: requiredUuid, reserved_at: requiredTimestamp, source: requiredText,
    },
    team_era_public_id_reservations: {
      team_era_id: requiredUuid, entity_id: requiredUuid, public_id: requiredText, reserved_at: requiredTimestamp, source: requiredText,
    },
  },
  checks: {
    fact_mutation_authorizations: ["fact_mutation_authorizations_legacy_state", "fact_mutation_authorizations_state_check"],
    entity_public_id_reservations: [
      "entity_public_id_reservations_kind_check", "entity_public_id_reservations_public_id_check",
      "entity_public_id_reservations_source_check",
    ],
    team_era_public_id_reservations: [
      "team_era_public_id_reservations_public_id_check", "team_era_public_id_reservations_source_check",
    ],
  },
  keys: {
    fact_mutation_authorizations: [{ name: "fact_mutation_authorizations_pkey", kind: "pk", columns: ["id"] }],
    entity_public_id_reservations: [
      { name: "entity_public_id_reservations_pkey", kind: "pk", columns: ["kind", "public_id"] },
      { name: "entity_public_id_reservations_entity_id_key", kind: "u", columns: ["entity_id"] },
    ],
    team_era_public_id_reservations: [
      { name: "team_era_public_id_reservations_pkey", kind: "pk", columns: ["entity_id", "public_id"] },
      { name: "team_era_public_id_reservations_team_era_id_key", kind: "u", columns: ["team_era_id"] },
    ],
  },
  // 四個非唯一索引不改變約束語意；PG 沒有以這些欄位為前導欄位的索引
  indexes: Object.fromEntries((["side_a_team", "side_b_team", "side_a_region", "side_b_region"] as const).map((side) => [
    `series_facts_${side}_lookup`,
    {
      table: "series_facts", columns: [`${side}_id`], unique: false, predicate: null,
      reason: "任務 1 量測：公開實體可見性改為逐欄 EXISTS 時需要各欄索引（ADR-0002 pg_trgm 結論）。",
    },
  ])),
  // 任務 4a：取代 *_require_provenance_before_update（fact 表沿用 PG 名稱）與授權表的狀態 trigger；
  // fact 表的 *_reject_delete 是 PG 沒有的刪除拒絕（封住 REPLACE／DELETE 加 INSERT 繞過稽核，ADR-0002）
  // 任務 4b：PG 的合併事件 trigger 拆成兩個（UPDATE／DELETE、INSERT／UPDATE），reservation 表的四個是 SQLite 專用
  triggers: [...authorizationTriggerNames, ...integrityTriggerNames],
};
