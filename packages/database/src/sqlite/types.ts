// SQLite canonical 的 Kysely 型別：欄位是儲存形式（文字時間、0/1 boolean、JSON 文字、BigInt generation）。
import type { ColumnType, Generated } from "kysely";

import type { CompetitiveSide, EntityKind, TournamentCategory } from "../types.js";

export type SqliteBoolean = 0 | 1;
/** 有 DEFAULT 的時間欄位；寫入端仍應明確提供交易時間 */
export type SqliteDefaultTimestamp = ColumnType<string, string | undefined, string>;
/** 一律以 BigInt 讀寫 */
export type SqliteGeneration = ColumnType<bigint, bigint, bigint>;
export type SqliteDefaultGeneration = ColumnType<bigint, bigint | undefined, bigint>;
type Nullable<T> = ColumnType<T | null, T | null | undefined, T | null>;

export interface SqliteEntitiesTable {
  id: string;
  kind: EntityKind;
  canonical_name: string;
  slug: string;
  created_at: SqliteDefaultTimestamp;
  updated_at: SqliteDefaultTimestamp;
  player_id: Nullable<string>;
  canonical_name_fold: string;
  slug_fold: string;
  player_id_fold: Nullable<string>;
}

export interface SqliteEntityAliasesTable {
  id: string;
  entity_id: string;
  provider: string;
  source_key: string;
  display_name: string;
  valid_from: Nullable<string>;
  valid_to: Nullable<string>;
  searchable: Generated<SqliteBoolean>;
  display_name_fold: string;
}

export interface SqliteTeamErasTable {
  id: string;
  team_entity_id: string;
  display_name: string;
  slug: string;
  valid_from: Nullable<string>;
  valid_to: Nullable<string>;
}

export interface SqliteMediaObjectsTable { object_key: string; checksum: string; content_type: string; byte_size: number }

export interface SqliteMediaAssetsTable {
  id: string;
  entity_id: Nullable<string>;
  team_era_id: Nullable<string>;
  kind: string;
  source_url: string;
  object_key: string;
  attribution: Nullable<string>;
  license: Nullable<string>;
  is_current: Generated<SqliteBoolean>;
  provider: Nullable<string>;
  rights_basis: Nullable<string>;
}

export interface SqliteTournamentsTable {
  id: string;
  provider: string;
  source_key: string;
  name: string;
  league_slug: Nullable<string>;
  category: TournamentCategory;
  tier: Nullable<string>;
  start_date: Nullable<string>;
  end_date: Nullable<string>;
}

export interface SqliteSyncRunsTable {
  id: string;
  provider: string;
  mode: string;
  status: string;
  parser_version: string;
  started_at: SqliteDefaultTimestamp;
  finished_at: Nullable<string>;
  source_count: Generated<number>;
  inserted_count: Generated<number>;
  updated_count: Generated<number>;
  warning_count: Generated<number>;
  error: Nullable<string>;
  reused_dataset_version_id: Nullable<string>;
}

export interface SqliteSourceObjectsTable {
  id: string;
  provider: string;
  source_key: string;
  source_url: string;
  object_key: string;
  checksum: string;
  content_type: Nullable<string>;
  byte_size: Nullable<number>;
  retrieved_at: SqliteDefaultTimestamp;
  parser_version: string;
}

export interface SqliteFactMutationAuthorizationsTable {
  id: string;
  fact_table: "series_facts" | "game_facts";
  fact_id: string;
  provenance_kind: "source_object" | "override_application";
  provenance_id: string;
  state: "active" | "consumed" | "historical";
  created_at: SqliteDefaultTimestamp;
  legacy_transaction_id: Nullable<number>;
  legacy_backend_pid: Nullable<number>;
}

interface SqliteFactSides {
  side_a_team_id: string;
  side_a_era_id: Nullable<string>;
  side_a_region_id: Nullable<string>;
  side_b_team_id: string;
  side_b_era_id: Nullable<string>;
  side_b_region_id: Nullable<string>;
  winner_team_id: Nullable<string>;
  publication_generation: SqliteDefaultGeneration;
  retired_generation: Nullable<bigint>;
}

export interface SqliteSeriesFactsTable extends SqliteFactSides {
  id: string;
  provider: string;
  source_key: string;
  tournament_id: string;
  played_at: string;
  best_of: 1 | 2 | 3 | 5;
  completed: SqliteBoolean;
  side_a_score: Nullable<number>;
  side_b_score: Nullable<number>;
}

export interface SqliteGameFactsTable extends SqliteFactSides {
  id: string;
  provider: string;
  source_key: string;
  series_id: string;
  game_number: number;
  played_at: string;
}

export interface SqliteGamePlayersTable {
  game_id: string;
  player_entity_id: string;
  side: CompetitiveSide;
  team_entity_id: string;
}

export interface SqliteTeamRegionHistoryTable {
  team_entity_id: string;
  region_entity_id: string;
  valid_from: string;
  valid_to: Nullable<string>;
  provider: string;
  source_key: string;
}

export interface SqliteSourceCursorsTable {
  provider: string;
  cursor_key: string;
  cursor_value: string;
  updated_at: SqliteDefaultTimestamp;
}

export interface SqliteDatasetVersionsTable {
  id: string;
  version: string;
  published_at: SqliteDefaultTimestamp;
  sync_run_id: string;
  generation: SqliteGeneration;
}

export interface SqliteCoverageStatusTable {
  id: string;
  dataset_version_id: string;
  provider: string;
  competition: string;
  season_year: number;
  earliest_date: Nullable<string>;
  latest_date: Nullable<string>;
  status: string;
  detail: Nullable<string>;
}

export interface SqliteOverrideApplicationsTable {
  id: string;
  override_file: string;
  checksum: string;
  applied_at: SqliteDefaultTimestamp;
}

export interface SqliteOverrideApplicationRunsTable {
  override_application_id: string;
  sync_run_id: string;
}

export interface SqliteFactMutationAuditsTable {
  audit_id: Generated<number>;
  fact_table: "series_facts" | "game_facts";
  fact_id: string;
  source_object_id: Nullable<string>;
  override_application_id: Nullable<string>;
  changed_at: SqliteDefaultTimestamp;
  old_payload: string;
  new_payload: string;
}

export interface SqliteEntityPublicIdReservationsTable {
  public_id: string;
  kind: EntityKind;
  entity_id: string;
  reserved_at: string;
  source: string;
}

export interface SqliteTeamEraPublicIdReservationsTable {
  team_era_id: string;
  entity_id: string;
  public_id: string;
  reserved_at: string;
  source: string;
}

export interface SqliteSchema {
  entity_public_ids: { entity_id: string; kind: EntityKind; public_id: string };
  team_era_public_ids: { team_era_id: string; entity_id: string; public_id: string };
  entity_public_id_reservations: SqliteEntityPublicIdReservationsTable;
  team_era_public_id_reservations: SqliteTeamEraPublicIdReservationsTable;
  entities: SqliteEntitiesTable;
  entity_aliases: SqliteEntityAliasesTable;
  team_eras: SqliteTeamErasTable;
  media_assets: SqliteMediaAssetsTable;
  media_objects: SqliteMediaObjectsTable;
  tournaments: SqliteTournamentsTable;
  series_facts: SqliteSeriesFactsTable;
  game_facts: SqliteGameFactsTable;
  game_players: SqliteGamePlayersTable;
  team_region_history: SqliteTeamRegionHistoryTable;
  sync_runs: SqliteSyncRunsTable;
  source_objects: SqliteSourceObjectsTable;
  source_cursors: SqliteSourceCursorsTable;
  dataset_versions: SqliteDatasetVersionsTable;
  coverage_status: SqliteCoverageStatusTable;
  override_applications: SqliteOverrideApplicationsTable;
  override_application_runs: SqliteOverrideApplicationRunsTable;
  fact_mutation_authorizations: SqliteFactMutationAuthorizationsTable;
  fact_mutation_audits: SqliteFactMutationAuditsTable;
}
