// R-DATA-46 第 1 步在 P1 定義的兩份清單（P1 計畫任務 10）：合法變更清單與 audit payload 比較欄位清單。
// 純資料，由 legacy 工具的 successor-check 讀取；人工審閱版本在 docs/sqlite-successor-rules.md。
// 預設拒絕：沒有歸類的表一律不可變；沒有列在 mutableColumns 的欄位不可改變；只有 deletable 的表可以刪除既有列。
// 修改本清單的任何內容（含行號）都必須提高 version；P5 的核准綁定 version 與 hash。
import { createHash } from "node:crypto";

import { encodeJson } from "./codec.js";
import type { LegacyTable } from "./legacy-row-map.js";

/** A：append-only 與 public ID；B：只插入；C：可變欄位；D：fact（audit 鏈）；E：roster 替換。 */
export type SuccessorCategory = "A" | "B" | "C" | "D" | "E";

/** repo 相對路徑加行號；contains 是該行必須出現的文字（由測試核對）。 */
export interface SuccessorSource {
  readonly at: `${string}:${number}`;
  readonly contains: string;
}

export interface SuccessorTableRule {
  readonly category: SuccessorCategory;
  /** checkpoint 既有列允許改變的欄位；D 類的改變另由 audit 鏈逐筆證明 */
  readonly mutableColumns: readonly string[];
  /** checkpoint 既有列是否允許刪除 */
  readonly deletable: boolean;
  /** 現行的 INSERT、UPDATE、DELETE 與 upsert；空陣列必須以 note 說明 */
  readonly writes: readonly SuccessorSource[];
  /** 限制寫入範圍的檢查、定義或呼叫端 */
  readonly guards: readonly SuccessorSource[];
  /** mutableColumns 之外的附加條件（successor-check 實作，這裡是清單的一部分並納入 hash） */
  readonly conditions?: readonly string[];
  /** 只用於狀態機：status 由 running 轉到鍵名狀態時可以改變的欄位 */
  readonly transitions?: Readonly<Record<string, readonly string[]>>;
  readonly note?: string;
}

export type SuccessorFieldType = "uuid" | "text" | "timestamp" | "boolean" | "smallint" | "generation";

export interface SuccessorField {
  readonly name: string;
  readonly type: SuccessorFieldType;
  readonly nullable: boolean;
}

export interface SuccessorAuditRule {
  /** 新增時的 audit：app 寫入，old_payload 為 {}，new_payload 只含寫入的欄位 */
  readonly insert: { readonly source: SuccessorSource; readonly fields: readonly string[] };
  /** 修改時的 audit：trigger 寫入，old_payload／new_payload 含完整列 */
  readonly update: { readonly sources: readonly SuccessorSource[]; readonly fields: readonly string[] };
  /** 正規化後的比較欄位；每個非空 payload 的鍵必須恰好是這些欄位 */
  readonly compare: readonly SuccessorField[];
}

const database = "packages/database/src";
const sync = (line: number, contains: string): SuccessorSource => ({ at: `${database}/repositories/sync.ts:${line}`, contains });
const publicIds = (line: number, contains: string): SuccessorSource => ({ at: `${database}/repositories/public-ids.ts:${line}`, contains });
const initial = (line: number, contains: string): SuccessorSource => ({ at: `${database}/migrations/001_initial.ts:${line}`, contains });
const file = (path: string, line: number, contains: string): SuccessorSource => ({ at: `${database}/${path}:${line}`, contains });

const insertOnly = (category: "A" | "B", writes: readonly SuccessorSource[], guards: readonly SuccessorSource[], note?: string): SuccessorTableRule =>
  ({ category, mutableColumns: [], deletable: false, writes, guards, ...(note === undefined ? {} : { note }) });

const publicIdCallers = [sync(474, "ensurePublicIds(trx)"), file("repositories/snapshot.ts", 16, "ensurePublicIds(db)")];

const field = (name: string, type: SuccessorFieldType, nullable = false): SuccessorField => ({ name, type, nullable });
const sides = [
  field("side_a_team_id", "uuid"), field("side_a_era_id", "uuid", true), field("side_a_region_id", "uuid", true),
  field("side_b_team_id", "uuid"), field("side_b_era_id", "uuid", true), field("side_b_region_id", "uuid", true),
];
const generations = [field("publication_generation", "generation"), field("retired_generation", "generation", true)];

const seriesFields: readonly SuccessorField[] = [
  field("id", "uuid"), field("provider", "text"), field("source_key", "text"), field("tournament_id", "uuid"), field("played_at", "timestamp"),
  field("best_of", "smallint"), field("completed", "boolean"), ...sides,
  field("side_a_score", "smallint", true), field("side_b_score", "smallint", true), field("winner_team_id", "uuid", true), ...generations,
];
const gameFields: readonly SuccessorField[] = [
  field("id", "uuid"), field("provider", "text"), field("source_key", "text"), field("series_id", "uuid"), field("game_number", "smallint"),
  field("played_at", "timestamp"), ...sides, field("winner_team_id", "uuid", true), ...generations,
];

function auditRule(fields: readonly SuccessorField[], insertSource: SuccessorSource): SuccessorAuditRule {
  const names = fields.map((item) => item.name);
  return {
    insert: { source: insertSource, fields: names },
    update: {
      sources: [
        initial(368, "old_payload := to_jsonb(old)"), initial(369, "new_payload := to_jsonb(new)"),
        initial(372, "insert into %I.fact_mutation_audits"), initial(377, "insert into %I.fact_mutation_audits"),
      ],
      fields: names,
    },
    compare: fields,
  };
}

export const successorRules = {
  version: 1,
  tables: {
    // ---- (A) append-only 與 public ID：只能多出新列 ----
    source_objects: insertOnly("A", [sync(82, 'insertInto("source_objects")')], [initial(463, "before update or delete on source_objects")]),
    override_applications: insertOnly("A", [sync(486, 'insertInto("override_applications")')], [initial(466, "before update or delete on override_applications")]),
    override_application_runs: insertOnly("A", [sync(488, 'insertInto("override_application_runs")')], [file("migrations/005_override_run_provenance.ts", 15, "before update or delete on override_application_runs")]),
    fact_mutation_audits: insertOnly("A",
      [sync(524, 'insertInto("fact_mutation_audits")'), sync(531, 'insertInto("fact_mutation_audits")'), initial(372, "insert into %I.fact_mutation_audits"), initial(377, "insert into %I.fact_mutation_audits")],
      [initial(469, "before update or delete on fact_mutation_audits")]),
    media_objects: insertOnly("A", [sync(500, 'insertInto("media_objects")')], [sync(499, "Immutable media object"), file("migrations/007_shared_media_objects.ts", 23, "before update or delete on media_objects")]),
    dataset_versions: {
      ...insertOnly("A", [sync(167, 'insertInto("dataset_versions")')], [sync(136, 'BigInt(latest?.generation ?? "0") + 1n'), file("migrations/003_dataset_versions_append_only.ts", 5, "before update or delete on dataset_versions")]),
      conditions: ["新列的 generation 從 checkpoint 最大值加 1 起連續遞增；checkpoint 的 generation 在本機只能對應到同一列。"],
    },
    entity_public_ids: insertOnly("A", [publicIds(14, 'insertInto("entity_public_ids")')], [...publicIdCallers, file("migrations/010_public_route_ids.ts", 25, "before update or delete on entity_public_ids")]),
    team_era_public_ids: insertOnly("A", [publicIds(24, 'insertInto("team_era_public_ids")')], [...publicIdCallers, file("migrations/010_public_route_ids.ts", 27, "before update or delete on team_era_public_ids")]),

    // ---- (B) 只插入、既有列不可變 ----
    entity_aliases: insertOnly("B", [sync(454, 'insertInto("entity_aliases")'), sync(460, 'insertInto("entity_aliases")')], [sync(453, "Immutable alias"), sync(459, "Immutable region alias")]),
    team_eras: insertOnly("B", [sync(466, 'insertInto("team_eras")')], [sync(465, "Immutable team era")]),
    team_region_history: insertOnly("B", [sync(471, 'insertInto("team_region_history")')], [sync(470, "Immutable team region history")]),
    tournaments: insertOnly("B", [sync(478, 'insertInto("tournaments")')], [sync(477, "Immutable tournament identity")]),
    coverage_status: insertOnly("B", [sync(169, 'insertInto("coverage_status")')], []),
    fact_mutation_authorizations: insertOnly("B", [initial(300, "insert into %I.fact_mutation_authorizations")], [sync(516, "riftversus_authorize_fact_update")],
      "每次合法授權修正都會新增列；同一交易、同一來源對同一 fact 的多次修改只留一列。"),

    // ---- (C) 可變欄位 ----
    sync_runs: {
      category: "C", deletable: false, mutableColumns: ["status", "finished_at", "reused_dataset_version_id", "error"],
      writes: [sync(24, 'insertInto("sync_runs")'), sync(110, 'updateTable("sync_runs")'), sync(174, 'updateTable("sync_runs")'), sync(535, 'updateTable("sync_runs")')],
      guards: [sync(120, 'run.status !== "running"')],
      transitions: { succeeded: ["status", "finished_at", "reused_dataset_version_id"], failed: ["status", "finished_at", "error"] },
      conditions: ["只有 checkpoint 中 status 為 running 的列可以改變，且必須轉為 succeeded 或 failed 並寫入 finished_at。"],
    },
    media_assets: {
      category: "C", deletable: false, mutableColumns: ["is_current"],
      writes: [sync(506, 'updateTable("media_assets")'), sync(507, 'updateTable("media_assets")'), sync(509, 'insertInto("media_assets")'), sync(510, 'updateTable("media_assets")')],
      guards: [sync(504, "Immutable media owner metadata"), sync(505, "Immutable media rights basis")],
    },
    entities: {
      category: "C", deletable: false, mutableColumns: ["canonical_name", "player_id"],
      writes: [sync(439, 'insertInto("entities")')],
      guards: [
        sync(344, "export function canAdoptUpstreamPlayerRealName"), sync(382, "row.kind !== expected.kind"), sync(386, "canAdoptUpstreamPlayerRealName"),
        sync(391, "row.slug !== expected.slug"), sync(394, "row.player_id !== expected.playerId"), sync(446, 'eb.fn.coalesce(eb.ref("entities.player_id")'),
      ],
      conditions: [
        "player_id 只能在 kind 為 player 時由 null 補為非 null。",
        "canonical_name 只在 kind 為 player 且本機 player_id 非 null 時可以改變（真名採納）。",
      ],
    },
    source_cursors: {
      category: "C", deletable: false, mutableColumns: ["cursor_value", "updated_at"], writes: [],
      guards: [initial(192, "create table source_cursors"), file("types.ts", 221, "source_cursors: SourceCursorsTable")],
      note: "無現行寫入點；R-DATA-46 第 1 步點名為合法可變。",
    },

    // ---- (D) fact：只能由 audit 鏈證明 ----
    series_facts: {
      category: "D", deletable: false, mutableColumns: seriesFields.map((item) => item.name).filter((name) => name !== "id"),
      writes: [sync(279, 'updateTable("series_facts")'), sync(523, 'insertInto("series_facts")')],
      guards: [sync(516, "riftversus_authorize_fact_update"), initial(456, "series_facts_require_provenance_before_update")],
    },
    game_facts: {
      category: "D", deletable: false, mutableColumns: gameFields.map((item) => item.name).filter((name) => name !== "id"),
      writes: [sync(286, 'updateTable("game_facts")'), sync(530, 'insertInto("game_facts")')],
      guards: [sync(516, "riftversus_authorize_fact_update"), initial(459, "game_facts_require_provenance_before_update")],
    },

    // ---- (E) roster 替換，沒有 audit ----
    game_players: {
      category: "E", deletable: true, mutableColumns: ["side", "team_entity_id"],
      writes: [sync(157, 'deleteFrom("game_players")'), sync(158, 'deleteFrom("game_players")'), sync(161, 'insertInto("game_players")')],
      guards: [sync(147, "games.length !== rosterGameIds.length"), sync(156, "Game player roster does not match")],
      conditions: [
        "roster 有差異的每個 game_id 存在於本機 game_facts。",
        "本機有 checkpoint 之後的新 dataset_versions，其 sync_run 的 provider 等於該 game 的 provider。",
        "該 game 在本機的每一列：team_entity_id 等於 side 對應的 side_a_team_id／side_b_team_id，player_entity_id 的實體類型為 player。",
        "刪除只能以整份 roster 替換的形式出現（全部刪除，或刪除不在新 roster 內的 player）。",
      ],
      note: "只做結構一致性檢查，不是 provenance 證明。",
    },
  } satisfies Record<LegacyTable, SuccessorTableRule>,
  audits: {
    series_facts: auditRule(seriesFields, sync(524, "old_payload: {}, new_payload: values")),
    game_facts: auditRule(gameFields, sync(531, "old_payload: {}, new_payload: values")),
  },
  /**
   * migration 內的資料寫入：不是 checkpoint 之後的合法變更。successor-check 先把兩邊都 migrate 到最新狀態再比較，
   * 因此這些回填同時作用在兩邊；回填結果不同時仍依上述規則判定。
   */
  migrationWrites: [
    file("migrations/002_publication_generation.ts", 15, "update dataset_versions version_row set generation"),
    file("migrations/002_publication_generation.ts", 21, "update series_facts set publication_generation = 0"),
    file("migrations/002_publication_generation.ts", 22, "update game_facts set publication_generation = 0"),
    file("migrations/005_override_run_provenance.ts", 17, "insert into override_application_runs"),
    file("migrations/007_shared_media_objects.ts", 13, "insert into media_objects"),
    file("migrations/010_public_route_ids.ts", 30, "ensurePublicIds(db"),
  ] as readonly SuccessorSource[],
  /** downgrade 內的資料寫入：successor-check 只向上 migrate，不執行。 */
  downgradeWrites: [
    file("migrations/005_override_run_provenance.ts", 40, "update override_applications application set sync_run_id"),
    file("migrations/007_shared_media_objects.ts", 38, "update media_assets owner set checksum"),
  ] as readonly SuccessorSource[],
};

export type SuccessorRules = typeof successorRules;

/** 清單的版本與 hash（穩定鍵序 JSON 的 sha256）；寫入 successor-check 報告供 P5 比對。 */
export function successorRulesIdentity(rules: SuccessorRules = successorRules): { version: number; sha256: string } {
  return { version: rules.version, sha256: createHash("sha256").update(encodeJson(rules)).digest("hex") };
}
