// successor-check 測試用的 PG 欄位形狀列（同 readPostgresCanonical 的輸出）與模擬寫入路徑的輔助。
// audit payload 依 PG 實際輸出：app 的新增 audit（generation 字串、UUID 大寫、毫秒 Z），trigger 的修改 audit（整數、+08:00）。
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { createFilesystemObjectStore } from "@riftversus/sync";

import { parityTables } from "../../src/legacy/normalize.js";

export type Row = Record<string, unknown>;
export type Rows = Record<(typeof parityTables)[number], Row[]>;
export type FactTable = "series_facts" | "game_facts";

export const digest = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

/** 固定且含十六進位字母的 UUID（大小寫差異才看得出來）。 */
export const uuid = (value: number) => `abcdef00-0000-4000-8000-${String(value).padStart(12, "0")}`;

export const ids = {
  region: uuid(1), teamA: uuid(2), teamB: uuid(3), playerOne: uuid(4), playerTwo: uuid(5), playerThree: uuid(6),
  alias: uuid(10), era: uuid(11), asset: uuid(12), oldAsset: uuid(13), tournament: uuid(14),
  publishedRun: uuid(20), runningRun: uuid(21), version: uuid(30), coverage: uuid(31),
  source: uuid(40), override: uuid(50), series: uuid(60), game: uuid(70),
} as const;

export const reviewedFile = "data/overrides/identities.yaml";
export const reviewedText = "version: 1\nrules: []\n";
export const sentinel = "9223372036854775807";

const objects = new Map<string, { bytes: Buffer; contentType: string }>();
/** 物件的中繼資料欄位；位元組記在 objects，之後由 writeObjects 寫入 store。 */
export function object(key: string, content = key, contentType = "application/json") {
  const bytes = Buffer.from(content);
  objects.set(key, { bytes, contentType });
  return { object_key: key, checksum: digest(bytes), content_type: contentType, byte_size: String(bytes.length) };
}

export async function writeObjects(root: string, keys: readonly string[] = [...objects.keys()]): Promise<void> {
  await mkdir(root, { recursive: true });
  const store = createFilesystemObjectStore(root);
  for (const key of keys) {
    // 沒有以 object() 登記的 key（例如被竄改的值）不寫入，封存中就沒有這個物件
    const stored = objects.get(key);
    if (stored !== undefined) await store.putImmutable({ key, bytes: stored.bytes, checksum: digest(stored.bytes), contentType: stored.contentType });
  }
}

export async function writeReviewed(root: string, snapshot = "current", file = reviewedFile, text = reviewedText): Promise<void> {
  const path = join(root, snapshot, file);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}

const at = "2026-07-01T00:00:00.000001Z";

export function sourceRow(id: string, key: string, provider = "leaguepedia"): Row {
  return { id, provider, source_key: key, source_url: "https://lol.fandom.com/api.php", ...object(`sources/${key}`), retrieved_at: at, parser_version: "v1" };
}

function seriesRow(id: string, sourceKey: string, extra: Row = {}): Row {
  return {
    id, provider: "leaguepedia", source_key: sourceKey, tournament_id: ids.tournament, played_at: "2026-06-01T10:00:00.000000Z", best_of: 1, completed: true,
    side_a_team_id: ids.teamA, side_a_era_id: ids.era, side_a_region_id: ids.region, side_b_team_id: ids.teamB, side_b_era_id: null, side_b_region_id: null,
    side_a_score: 1, side_b_score: 0, winner_team_id: ids.teamA, publication_generation: "1", retired_generation: null, ...extra,
  };
}

function gameRow(id: string, sourceKey: string, seriesId: string, extra: Row = {}): Row {
  return {
    id, provider: "leaguepedia", source_key: sourceKey, series_id: seriesId, game_number: 1, played_at: "2026-06-01T10:00:00.000000Z",
    side_a_team_id: ids.teamA, side_a_era_id: ids.era, side_a_region_id: ids.region, side_b_team_id: ids.teamB, side_b_era_id: null, side_b_region_id: null,
    winner_team_id: ids.teamA, publication_generation: "1", retired_generation: null, ...extra,
  };
}

export const newSeries = (extra: Row = {}) => seriesRow(uuid(61), "series-2", extra);
export const newGame = (extra: Row = {}) => gameRow(uuid(71), "game-2", uuid(61), extra);

const upperUuid = /^abcdef00-/u;
const generationColumn = /_generation$/u;

/** app 寫入的新增 audit payload（node-pg 以 JSON.stringify 序列化 values）。 */
export function insertPayload(row: Row): string {
  return JSON.stringify(Object.fromEntries(Object.entries(row).map(([column, value]) => [column,
    typeof value === "string" && upperUuid.test(value) ? value.toUpperCase()
      : column === "played_at" ? new Date(String(value)).toISOString() : value])));
}

/** trigger 寫入的 payload（to_jsonb 在 Asia/Taipei session 的輸出）；generation 是未經 Number 的 JSON 整數。 */
export function triggerPayload(row: Row): string {
  const entries = Object.entries(row).map(([column, value]) => {
    let text = JSON.stringify(value);
    if (value !== null && generationColumn.test(column)) text = String(value);
    if (column === "played_at") {
      const [whole, fraction] = String(value).slice(0, -1).split(".") as [string, string];
      const local = new Date(Date.parse(`${whole}Z`) + 8 * 3_600_000).toISOString().slice(0, 19);
      const trimmed = fraction.replace(/0+$/u, "");
      text = JSON.stringify(`${local}${trimmed === "" ? "" : `.${trimmed}`}+08:00`);
    }
    return `${JSON.stringify(column)}: ${text}`;
  });
  return `{${entries.join(", ")}}`;
}

export function baseRows(): Rows {
  const entity = (id: string, kind: string, name: string, playerId: string | null = null): Row =>
    ({ id, kind, canonical_name: name, player_id: playerId, slug: name.toLowerCase(), created_at: at, updated_at: at });
  const series = seriesRow(ids.series, "series-1");
  const game = gameRow(ids.game, "game-1", ids.series);
  const media = object("media/current.png", "current", "image/png");
  const oldMedia = object("media/old.png", "old", "image/png");
  const asset = (id: string, objectKey: string, current: boolean): Row => ({
    id, entity_id: ids.teamA, team_era_id: null, kind: "logo", provider: "leaguepedia", source_url: "https://static.wikia.nocookie.net/a.png",
    object_key: objectKey, attribution: "contributors", license: "CC BY-SA 4.0", rights_basis: null, is_current: current,
  });
  return {
    entities: [
      entity(ids.region, "region", "LCK"), entity(ids.teamA, "team", "Alpha"), entity(ids.teamB, "team", "Bravo"),
      entity(ids.playerOne, "player", "One", "One"), entity(ids.playerTwo, "player", "Two"), entity(ids.playerThree, "player", "Three", "Three"),
    ],
    entity_aliases: [{ id: ids.alias, entity_id: ids.teamA, provider: "leaguepedia", source_key: "Alpha", display_name: "Alpha", valid_from: null, valid_to: null, searchable: true }],
    team_eras: [{ id: ids.era, team_entity_id: ids.teamA, display_name: "Alpha", slug: "alpha-era", valid_from: "2020-01-01", valid_to: null }],
    entity_public_ids: [{ entity_id: ids.teamA, kind: "team", public_id: "alpha" }],
    team_era_public_ids: [{ team_era_id: ids.era, entity_id: ids.teamA, public_id: "alpha-2020" }],
    media_objects: [media, oldMedia],
    media_assets: [asset(ids.asset, media.object_key, true), asset(ids.oldAsset, oldMedia.object_key, false)],
    tournaments: [{ id: ids.tournament, provider: "leaguepedia", source_key: "T", name: "Tournament", league_slug: "lck", category: "league", tier: null, start_date: "2026-01-01", end_date: "2026-12-31" }],
    sync_runs: [
      { id: ids.publishedRun, provider: "leaguepedia", mode: "sync", status: "succeeded", parser_version: "v1", started_at: at, finished_at: at, source_count: 0, inserted_count: 0, updated_count: 0, warning_count: 0, error: null, reused_dataset_version_id: null },
      { id: ids.runningRun, provider: "leaguepedia", mode: "sync", status: "running", parser_version: "v1", started_at: at, finished_at: null, source_count: 0, inserted_count: 0, updated_count: 0, warning_count: 0, error: null, reused_dataset_version_id: null },
    ],
    source_objects: [sourceRow(ids.source, "one")],
    override_applications: [{ id: ids.override, override_file: reviewedFile, checksum: `sha256:${digest(reviewedText)}`, applied_at: at }],
    series_facts: [series],
    game_facts: [game],
    game_players: [
      { game_id: ids.game, player_entity_id: ids.playerOne, side: "a", team_entity_id: ids.teamA },
      { game_id: ids.game, player_entity_id: ids.playerTwo, side: "b", team_entity_id: ids.teamB },
    ],
    team_region_history: [{ team_entity_id: ids.teamA, region_entity_id: ids.region, valid_from: "2020-01-01", valid_to: null, provider: "leaguepedia", source_key: "Alpha" }],
    source_cursors: [{ provider: "leaguepedia", cursor_key: "page", cursor_value: "1", updated_at: at }],
    dataset_versions: [{ id: ids.version, version: "v1", published_at: at, sync_run_id: ids.publishedRun, generation: "1" }],
    coverage_status: [{ id: ids.coverage, dataset_version_id: ids.version, provider: "leaguepedia", competition: "LCK", season_year: 2026, earliest_date: null, latest_date: null, status: "partial", detail: null }],
    override_application_runs: [{ override_application_id: ids.override, sync_run_id: ids.publishedRun }],
    fact_mutation_authorizations: [{ transaction_id: "100", backend_pid: 7, fact_table: "series_facts", fact_id: ids.series, provenance_kind: "source_object", provenance_id: ids.source, created_at: at }],
    fact_mutation_audits: [
      { audit_id: "7", fact_table: "series_facts", fact_id: ids.series, source_object_id: ids.source, override_application_id: null, changed_at: at, old_payload: "{}", new_payload: insertPayload(series) },
      { audit_id: "8", fact_table: "game_facts", fact_id: ids.game, source_object_id: ids.source, override_application_id: null, changed_at: at, old_payload: "{}", new_payload: insertPayload(game) },
    ],
  };
}

export function find(rows: Rows, table: keyof Rows, id: string): Row {
  const row = rows[table].find((item) => item.id === id);
  if (row === undefined) throw new Error(`fixture ${table} ${id} is missing`);
  return row;
}

let sequence = 1000;

/** 一次發布：新的 succeeded run 與下一個 generation 的 dataset version。 */
export function publish(rows: Rows, provider = "leaguepedia", version?: string): void {
  sequence += 1;
  const generation = rows.dataset_versions.reduce((max, row) => (BigInt(String(row.generation)) > max ? BigInt(String(row.generation)) : max), 0n) + 1n;
  const run = { ...rows.sync_runs[0]!, id: uuid(sequence), provider };
  rows.sync_runs.push(run);
  rows.dataset_versions.push({ id: uuid(sequence + 100_000), version: version ?? `published-${sequence}`, published_at: at, sync_run_id: run.id, generation: generation.toString() });
}

export interface Provenance { source?: string; override?: string }

const nextAuditId = (rows: Rows) => (rows.fact_mutation_audits.reduce((max, row) => (BigInt(String(row.audit_id)) > max ? BigInt(String(row.audit_id)) : max), 0n) + 1n).toString();

function audit(rows: Rows, table: FactTable, factId: string, provenance: Provenance, oldPayload: string, newPayload: string): Row {
  const row = {
    audit_id: nextAuditId(rows), fact_table: table, fact_id: factId,
    source_object_id: provenance.override === undefined ? provenance.source ?? ids.source : null, override_application_id: provenance.override ?? null,
    changed_at: at, old_payload: oldPayload, new_payload: newPayload,
  };
  rows.fact_mutation_audits.push(row);
  return row;
}

/** 授權修正：授權列（同一 fact、同一來源只留一列）加上 trigger audit。 */
export function correct(rows: Rows, table: FactTable, id: string, changes: Row, provenance: Provenance = {}): Row {
  const row = find(rows, table, id);
  const before = triggerPayload(row);
  Object.assign(row, changes);
  const kind = provenance.override === undefined ? "source_object" : "override_application";
  const provenanceId = provenance.override ?? provenance.source ?? ids.source;
  const authorized = rows.fact_mutation_authorizations.some((item) => item.fact_id === id && item.provenance_id === provenanceId && item.transaction_id === "200");
  if (!authorized) rows.fact_mutation_authorizations.push({ transaction_id: "200", backend_pid: 8, fact_table: table, fact_id: id, provenance_kind: kind, provenance_id: provenanceId, created_at: at });
  return audit(rows, table, id, provenance, before, triggerPayload(row));
}

/** 首次插入：fact 列加上 app 寫的 audit。 */
export function insertFact(rows: Rows, table: FactTable, row: Row, provenance: Provenance = {}): Row {
  rows[table].push({ ...row });
  return audit(rows, table, String(row.id), provenance, "{}", insertPayload(row));
}
