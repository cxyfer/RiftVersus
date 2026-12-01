// SQLite repositories 共用的查詢片段與型別轉換。輸出一律轉回 PG repository 的形狀：
// generation 與 bigint 為十進位字串、時間為毫秒精度的 ISO 文字（node-pg 的 Date 會截斷微秒）。
import { sql, type Expression, type RawBuilder } from "kysely";

/** 最新已發布的 generation；沒有任何版本時為 -1，staged fact 一律不可見。 */
export const latestPublicationGeneration = sql`coalesce((select max(generation) from dataset_versions), -1)`;

/** fact 在最新 generation 可見：已發布且尚未退役（或退役世代尚未發布）。 */
export function visibleFact(alias: string): RawBuilder<boolean> {
  const publication = sql.ref(`${alias}.publication_generation`);
  const retired = sql.ref(`${alias}.retired_generation`);
  return sql<boolean>`(${publication} <= ${latestPublicationGeneration} and (${retired} is null or ${retired} > ${latestPublicationGeneration}))`;
}

const sideEntityColumns = ["side_a_team_id", "side_b_team_id", "side_a_region_id", "side_b_region_id"] as const;

/**
 * 對應 PG publishedEntityVisibility。逐欄 EXISTS 才用得到 series_facts 的四個 side 索引；
 * 照抄 PG 的 `id in (四個欄位)` 會對每個候選實體掃描整張表（ADR-0002 任務 1 量測）。
 */
export function publishedEntityVisibility(entityId: Expression<unknown>): RawBuilder<boolean> {
  const bySide = sideEntityColumns.map((column) =>
    sql`exists (select 1 from series_facts series where ${sql.ref(`series.${column}`)} = ${entityId} and ${visibleFact("series")})`);
  const byRoster = sql`exists (select 1 from game_players player join game_facts game on game.id = player.game_id where player.player_entity_id = ${entityId} and ${visibleFact("game")})`;
  return sql<boolean>`(${sql.join([...bySide, byRoster], sql` or `)})`;
}

/** 對應 PG publishedMediaVisibility：主體可見，或 team era 出現在可見的 series。 */
export function publishedMediaVisibility(entityId: Expression<unknown>, teamEraId: Expression<unknown>): RawBuilder<boolean> {
  const byEra = (["side_a_era_id", "side_b_era_id"] as const).map((column) =>
    sql`exists (select 1 from series_facts series where ${sql.ref(`series.${column}`)} = ${teamEraId} and ${visibleFact("series")})`);
  return sql<boolean>`(${publishedEntityVisibility(entityId)} or ${sql.join(byEra, sql` or `)})`;
}

/** 儲存形式（UTC、6 位小數）轉成 PG 路徑的輸出：毫秒精度、截斷而非進位。 */
export function isoMillis(stored: string): string {
  return `${stored.slice(0, 23)}Z`;
}

/** 儲存形式的時間轉成 Date（與 node-pg 讀 timestamptz 相同，微秒截斷）。 */
export function storedDate(stored: string): Date {
  return new Date(isoMillis(stored));
}

export function nullableIsoMillis(stored: string | null): string | null {
  return stored === null ? null : isoMillis(stored);
}

/** generation 讀回為 BigInt（db.ts），PG 路徑以十進位字串回傳。 */
export function generationText(value: bigint): string {
  if (typeof value !== "bigint") throw new TypeError("SQLite generation columns must be read as BigInt.");
  return value.toString(10);
}

export function nullableGenerationText(value: bigint | null): string | null {
  return value === null ? null : generationText(value);
}

/** PG bigint（非 generation）以十進位字串回傳。 */
export function bigintText(value: number | null): string | null {
  return value === null ? null : String(value);
}

// SQLite 預設最多 32766 個綁定變數；多列 INSERT 與長 IN 清單分批
export const maxRowsPerStatement = 500;
export const maxInListSize = 1000;

export function chunks<T>(items: readonly T[], size: number): T[][] {
  const output: T[][] = [];
  for (let index = 0; index < items.length; index += size) output.push(items.slice(index, index + size));
  return output;
}
