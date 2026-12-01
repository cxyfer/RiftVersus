// 對應 PG repositories/entities.ts。PG 以 ilike 比對原始欄位；SQLite 的 LIKE 只對 ASCII 不分大小寫，
// 因此改為比對 fold 欄位（NFKC 加 Unicode lowercase，§7.2），查詢詞以同一個 fold() 處理。
import { sql, type Kysely } from "kysely";

import { escapeLikePattern } from "../../repositories/entities.js";
import { entityPresentation, presentationImageUrl } from "../../repositories/presentation.js";
import type { EntitySearchQuery, EntitySearchResponse } from "../../repositories/types.js";
import { fold } from "../fold.js";
import type { SqliteSchema } from "../types.js";
import { publishedEntityVisibility } from "./shared.js";

export async function searchEntities(query: EntitySearchQuery, db: Kysely<SqliteSchema>): Promise<EntitySearchResponse> {
  const rows = await buildEntitySearchQuery(query, db).execute();
  const seen = new Set<string>();
  return { entities: rows.flatMap((row) => {
    const key = `${row.id}:${row.era_id ?? ""}`;
    if (seen.has(key)) return [];
    seen.add(key);
    const presentation = entityPresentation({ kind: row.kind, canonicalName: row.canonical_name, playerId: row.player_id });
    return [{
      kind: row.kind, id: row.id, ...presentation, displayName: row.era_label ?? presentation.displayName,
      ...(row.era_id === null ? {} : { teamEraId: row.era_id, ...(row.era_label === null ? {} : { eraLabel: row.era_label }) }),
      mediaUrl: presentationImageUrl({ kind: row.kind, entityId: row.id, retainedObjectKey: row.media_key }),
    }];
  }) };
}

/** fold 後的子字串樣式；`%`、`_`、`\` 以 `\` 跳脫，查詢一律寫明 ESCAPE '\'。 */
export function foldedContainsPattern(value: string): string {
  return `%${escapeLikePattern(fold(value.trim()))}%`;
}

/** 搜尋的 SQL（query plan 測試與 repository 共用）。 */
export function buildEntitySearchQuery(query: EntitySearchQuery, db: Kysely<SqliteSchema>) {
  const term = foldedContainsPattern(query.query);
  const limit = query.limit ?? 20;
  const like = (column: string) => sql<boolean>`${sql.ref(column)} like ${term} escape '\\'`;
  let statement = db
    .with((cte) => cte("matched_entities").materialized(), (builder) => builder
      .selectFrom("entities as name_candidate")
      .select("name_candidate.id")
      .where(like("name_candidate.canonical_name_fold"))
      .union(builder.selectFrom("entities as slug_candidate").select("slug_candidate.id").where(like("slug_candidate.slug_fold")))
      .union(builder.selectFrom("entities as player_id_candidate").select("player_id_candidate.id").where("player_id_candidate.kind", "=", "player").where(like("player_id_candidate.player_id_fold")))
      .union(builder.selectFrom("entity_aliases as alias_candidate").select("alias_candidate.entity_id as id").where("alias_candidate.searchable", "=", 1).where(like("alias_candidate.display_name_fold"))))
    .selectFrom("entities as entity")
    .innerJoin("matched_entities as matched", "matched.id", "entity.id")
    .leftJoin("team_eras as era", "era.team_entity_id", "entity.id")
    .leftJoin("media_assets as media", (join) => join
      .on("media.is_current", "=", 1)
      .on(sql<boolean>`(
        (era.id is not null and media.team_era_id = era.id)
        or (era.id is null and media.entity_id = entity.id)
      )`))
    .select(["entity.id", "entity.kind", "entity.canonical_name", "entity.player_id", "era.id as era_id", "era.display_name as era_label", "media.object_key as media_key"]);
  statement = statement.where(publishedEntityVisibility(sql.ref("entity.id")));
  if (query.kinds?.length) statement = statement.where("entity.kind", "in", query.kinds);
  // 排序依原始名稱（與 PG 相同），不是 fold 欄位
  return statement.orderBy("entity.canonical_name").limit(limit);
}
