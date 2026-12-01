// 併入 001_baseline 的 trigger，取代 PG 的 PL/pgSQL trigger。
// 任務 4a（R-DATA-10、R-DATA-13）：事實修改授權。交易綁定由 writer 連線本地函式（db.ts）檢查；
// 函式不寫進 DB 檔，其他連線呼叫時 no such function。
// 任務 4b（R-DATA-11、R-DATA-12、R-DATA-16）：append-only、public ID 不可變與實體類型；只用 SQLite 內建功能。
import type { BaselineTable } from "./migrations/001_baseline.js";

export const factTables = ["series_facts", "game_facts"] as const;

/** fact 與授權列的 RAISE 訊息；拒絕測試以訊息比對。 */
export const authorizationMessages = {
  unauthorizedFactUpdate: "Canonical fact update is not authorized by current transaction provenance",
  missingFact: "Fact update authorization target does not exist",
  missingProvenance: "Fact update provenance does not exist",
  consumedInsert: "Consumed fact mutation authorizations cannot be inserted",
  invalidTransition: "Fact mutation authorizations may only change from active to consumed",
  deleted: "Fact mutation authorizations cannot be deleted",
  factDeleted: "Canonical facts cannot be deleted; retire them with an authorized update",
  factIdImmutable: "Canonical fact id cannot be changed",
} as const;

/** 依 kind 在對應的表中查找 provenance（source_object → source_objects，override_application → override_applications）。 */
const provenanceExists = (row: string) => `((${row}.provenance_kind = 'source_object' AND EXISTS (SELECT 1 FROM source_objects WHERE id = ${row}.provenance_id))`
  + ` OR (${row}.provenance_kind = 'override_application' AND EXISTS (SELECT 1 FROM override_applications WHERE id = ${row}.provenance_id)))`;

const factExists = (row: string) => `(${factTables.map((table) => `(${row}.fact_table = '${table}' AND EXISTS (SELECT 1 FROM ${table} WHERE id = ${row}.fact_id))`).join(" OR ")})`;

/**
 * 稽核 payload 的 SQL：欄位依名稱排序，鍵序與 codec.ts 的 JSON 相同；值取自已儲存的列（儲存形式）。
 * trigger 與 repository 的首次插入稽核共用，兩者的編碼因此一致（generation 為精確的 JSON 整數）。
 * 不可改用綁定參數產生：JS number 以 REAL 綁定，json_object 會輸出 1.0。
 */
export const factPayloadJson = (row: string, columns: readonly string[]) =>
  `json_object(${[...columns].sort().map((name) => `'${name}', ${row}.${name}`).join(", ")})`;
const payload = (row: "OLD" | "NEW", columns: readonly string[]) => factPayloadJson(row, columns);

function authorizationTableTriggers(columns: readonly string[]): string[] {
  const table = "fact_mutation_authorizations";
  const unchanged = columns.filter((name) => name !== "state").map((name) => `NEW.${name} IS OLD.${name}`).join(" AND ");
  return [
    // 唯一建立途徑：active 只能由持有本交易 ticket 的 authorizeFactMutation 插入
    `CREATE TRIGGER ${table}_active_before_insert BEFORE INSERT ON ${table} FOR EACH ROW WHEN NEW.state = 'active' BEGIN
  SELECT riftversus_claim_authorization(NEW.id, NEW.fact_table, NEW.fact_id, NEW.provenance_kind, NEW.provenance_id);
  SELECT RAISE(ABORT, '${authorizationMessages.missingFact}') WHERE NOT ${factExists("NEW")};
  SELECT RAISE(ABORT, '${authorizationMessages.missingProvenance}') WHERE NOT ${provenanceExists("NEW")};
END`,
    `CREATE TRIGGER ${table}_consumed_before_insert BEFORE INSERT ON ${table} FOR EACH ROW WHEN NEW.state = 'consumed' BEGIN
  SELECT RAISE(ABORT, '${authorizationMessages.consumedInsert}');
END`,
    // R-DATA-13：匯入的歷史列只能在 withHistoricalImport 內插入
    `CREATE TRIGGER ${table}_historical_before_insert BEFORE INSERT ON ${table} FOR EACH ROW WHEN NEW.state = 'historical' BEGIN
  SELECT riftversus_assert_historical_import();
END`,
    `CREATE TRIGGER ${table}_before_update BEFORE UPDATE ON ${table} FOR EACH ROW BEGIN
  SELECT RAISE(ABORT, '${authorizationMessages.invalidTransition}') WHERE NOT (OLD.state = 'active' AND NEW.state = 'consumed' AND ${unchanged});
END`,
    // 放棄的授權由交易回滾移除，不靠 DELETE
    `CREATE TRIGGER ${table}_before_delete BEFORE DELETE ON ${table} FOR EACH ROW BEGIN
  SELECT RAISE(ABORT, '${authorizationMessages.deleted}');
END`,
  ];
}

/**
 * fact 表的 BEFORE UPDATE：內容有變時，消費恰好一筆本交易發出的 active 授權並寫入稽核。
 * 主鍵 id 一律不可改（SQLite 專用）：否則稽核的 fact_id 與 payload 的 id 會斷裂。
 */
function factUpdateTrigger(table: (typeof factTables)[number], columns: readonly string[]): string {
  // 對應 PG row(new.*) is not distinct from row(old.*)：內容未變的 UPDATE 不觸發，不消費、不寫稽核
  const changed = columns.map((name) => `OLD.${name} IS NOT NEW.${name}`).join(" OR ");
  const active = `a.state = 'active' AND a.fact_table = '${table}' AND a.fact_id = OLD.id`;
  return `CREATE TRIGGER ${table}_require_provenance_before_update BEFORE UPDATE ON ${table} FOR EACH ROW WHEN ${changed} BEGIN
  SELECT RAISE(ABORT, '${authorizationMessages.factIdImmutable}') WHERE NEW.id IS NOT OLD.id;
  SELECT riftversus_assert_write_transaction();
  SELECT RAISE(ABORT, '${authorizationMessages.unauthorizedFactUpdate}')
    WHERE (SELECT count(*) FROM fact_mutation_authorizations AS a WHERE ${active} AND ${provenanceExists("a")}) <> 1;
  SELECT riftversus_assert_current_authorization(a.id) FROM fact_mutation_authorizations AS a WHERE ${active};
  INSERT INTO fact_mutation_audits (fact_table, fact_id, source_object_id, override_application_id, changed_at, old_payload, new_payload)
    SELECT '${table}', OLD.id,
      CASE WHEN a.provenance_kind = 'source_object' THEN a.provenance_id END,
      CASE WHEN a.provenance_kind = 'override_application' THEN a.provenance_id END,
      a.created_at, ${payload("OLD", columns)}, ${payload("NEW", columns)}
    FROM fact_mutation_authorizations AS a WHERE ${active};
  UPDATE fact_mutation_authorizations SET state = 'consumed' WHERE state = 'active' AND fact_table = '${table}' AND fact_id = OLD.id;
END`;
}

/**
 * SQLite 專用：fact 不可刪除。REPLACE（writer 的 recursive_triggers=ON 會觸發 DELETE trigger）、
 * UPDATE OR REPLACE 撞到他列的唯一鍵，以及 DELETE 加 INSERT，都能在不觸發 BEFORE UPDATE 的情況下改寫 fact、不留稽核。
 * 現行寫入路徑只以 UPDATE 修改與退役 fact（retired_generation），沒有刪除。
 */
function factDeleteTrigger(table: (typeof factTables)[number]): string {
  return `CREATE TRIGGER ${table}_reject_delete BEFORE DELETE ON ${table} FOR EACH ROW BEGIN
  SELECT RAISE(ABORT, '${authorizationMessages.factDeleted}');
END`;
}

/** 授權表與兩張 fact 表的 trigger；欄位清單取自 baseline 的欄位定義，不手寫。 */
export function authorizationTriggers(tables: Readonly<Record<string, BaselineTable>>): string[] {
  const columnsOf = (table: string) => tables[table]!.columns.map((column) => column.name);
  return [
    ...authorizationTableTriggers(columnsOf("fact_mutation_authorizations")),
    ...factTables.map((table) => factUpdateTrigger(table, columnsOf(table))),
    ...factTables.map((table) => factDeleteTrigger(table)),
  ];
}

/** baseline 建立的 trigger 名稱（schema 對照表引用）。 */
export const authorizationTriggerNames = [
  "fact_mutation_authorizations_active_before_insert",
  "fact_mutation_authorizations_consumed_before_insert",
  "fact_mutation_authorizations_historical_before_insert",
  "fact_mutation_authorizations_before_update",
  "fact_mutation_authorizations_before_delete",
  ...factTables.map((table) => `${table}_require_provenance_before_update`),
  ...factTables.map((table) => `${table}_reject_delete`),
] as const;

// ---- 任務 4b ----

const publicIdImmutable = "Published public ID ownership is immutable";
const appendOnly = (table: string) => `${table} is append-only`;

/** 無條件拒絕 UPDATE／DELETE 的表與 RAISE 訊息（訊息沿用 PG；reservation 表是 SQLite 專用）。 */
export const immutableTableMessages = {
  // R-DATA-11
  source_objects: appendOnly("source_objects"),
  override_applications: appendOnly("override_applications"),
  override_application_runs: appendOnly("override_application_runs"),
  fact_mutation_audits: appendOnly("fact_mutation_audits"),
  media_objects: appendOnly("media_objects"),
  dataset_versions: appendOnly("dataset_versions"),
  // R-DATA-12
  entity_public_ids: publicIdImmutable,
  team_era_public_ids: publicIdImmutable,
  // R-DATA-16
  entity_public_id_reservations: appendOnly("entity_public_id_reservations"),
  team_era_public_id_reservations: appendOnly("team_era_public_id_reservations"),
} as const;

export type EntityKind = "player" | "team" | "region";

export interface EntityKindReference {
  column: string;
  kind: EntityKind;
  /** NULL 時不檢查；其他欄位的 NULL 與 PG 相同，由本 trigger 以 missing 拒絕 */
  optional?: boolean;
}

const factReferences: readonly EntityKindReference[] = [
  { column: "side_a_team_id", kind: "team" },
  { column: "side_b_team_id", kind: "team" },
  { column: "side_a_region_id", kind: "region", optional: true },
  { column: "side_b_region_id", kind: "region", optional: true },
  { column: "winner_team_id", kind: "team", optional: true },
];

/** 逐欄對應 PG 001_initial.ts 的 riftversus_enforce_entity_kinds（檢查順序相同）。 */
export const entityKindReferences: Readonly<Record<string, readonly EntityKindReference[]>> = {
  team_eras: [{ column: "team_entity_id", kind: "team" }],
  series_facts: factReferences,
  game_facts: factReferences,
  game_players: [{ column: "player_entity_id", kind: "player" }, { column: "team_entity_id", kind: "team" }],
  team_region_history: [{ column: "team_entity_id", kind: "team" }, { column: "region_entity_id", kind: "region" }],
};

/** 與 PG riftversus_require_entity_kind 相同的訊息開頭；之後接實際的 kind 或 missing。 */
export const entityKindMessage = (table: string, column: string, kind: EntityKind) => `${table}.${column} must reference an entity of kind ${kind}, got `;

// 無條件拒絕：writer 的 recursive_triggers=ON 讓 REPLACE 的刪除也觸發 DELETE trigger
function immutableTriggers(table: string, message: string): string[] {
  return (["UPDATE", "DELETE"] as const).map((event) => `CREATE TRIGGER ${table}_reject_${event.toLowerCase()} BEFORE ${event} ON ${table} FOR EACH ROW BEGIN
  SELECT RAISE(ABORT, '${message}');
END`);
}

// 不加 UPDATE OF 與 WHEN：PG 在每次 UPDATE 檢查全部欄位
function entityKindTriggers(table: string, references: readonly EntityKindReference[]): string[] {
  const checks = references.map(({ column, kind, optional }) => {
    const actual = `(SELECT kind FROM entities WHERE id = NEW.${column})`;
    return `  SELECT RAISE(ABORT, '${entityKindMessage(table, column, kind)}' || coalesce(${actual}, 'missing'))
    WHERE ${optional === true ? `NEW.${column} IS NOT NULL AND ` : ""}${actual} IS NOT '${kind}';`;
  }).join("\n");
  return (["INSERT", "UPDATE"] as const).map((event) => `CREATE TRIGGER ${table}_require_entity_kinds_before_${event.toLowerCase()} BEFORE ${event} ON ${table} FOR EACH ROW BEGIN
${checks}
END`);
}

export function integrityTriggers(): string[] {
  return [
    ...Object.entries(immutableTableMessages).flatMap(([table, message]) => immutableTriggers(table, message)),
    ...Object.entries(entityKindReferences).flatMap(([table, references]) => entityKindTriggers(table, references)),
  ];
}

/** 任務 4b 建立的 trigger 名稱（schema 對照表引用）。 */
export const integrityTriggerNames: readonly string[] = [
  ...Object.keys(immutableTableMessages).flatMap((table) => [`${table}_reject_update`, `${table}_reject_delete`]),
  ...Object.keys(entityKindReferences).flatMap((table) => [`${table}_require_entity_kinds_before_insert`, `${table}_require_entity_kinds_before_update`]),
];
