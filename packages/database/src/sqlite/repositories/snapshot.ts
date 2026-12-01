// 對應 PG repositories/snapshot.ts。與 PG 版的差異（任務 6「public ID 的配置入口」）：
// 只在 readonly 連線以讀取交易（BEGIN DEFERRED）執行，不呼叫 ensurePublicIds、不寫入；
// 任何 entity 或 team era 缺少 public ID 時 fail closed，不產生成品。
// 列先轉成 PG repository 的形狀，再交給兩個引擎共用的 projectSnapshot。
import type { MediaRightsBasis } from "@riftversus/contracts";
import { sql, type Kysely, type Selectable } from "kysely";

import { projectSnapshot, type SnapshotProjection } from "../../repositories/snapshot.js";
import type { Database } from "../../types.js";
import { decodeJson } from "../codec.js";
import { sqliteSessionOf } from "../db.js";
import type { SqliteSchema } from "../types.js";
import { getDatasetStatus } from "./dataset.js";
import { generationText, nullableGenerationText, publishedEntityVisibility, storedDate, visibleFact } from "./shared.js";
import { getSyncStatus } from "./sync-status.js";

export class PublicIdMissingError extends Error {
  override name = "PublicIdMissingError";

  constructor(readonly missing: ReadonlyArray<{ subject: "entity" | "team_era"; id: string }>) {
    super(`Snapshot export failed closed: public ID missing for ${missing.map((item) => `${item.subject === "entity" ? "entity" : "team era"} ${item.id}`).join(", ")}.`);
  }
}

/** 缺少 public ID 的 entity 與 team era（依主體種類與 id 排序）。 */
export async function findMissingPublicIds(db: Kysely<SqliteSchema>): Promise<Array<{ subject: "entity" | "team_era"; id: string }>> {
  return (await sql<{ subject: "entity" | "team_era"; id: string }>`
    select 'entity' as subject, e.id from entities e where not exists (select 1 from entity_public_ids p where p.entity_id = e.id)
    union all
    select 'team_era' as subject, era.id from team_eras era where not exists (select 1 from team_era_public_ids p where p.team_era_id = era.id)
    order by subject, id`.execute(db)).rows;
}

export async function exportSnapshotFacts(database: Kysely<SqliteSchema>): Promise<SnapshotProjection> {
  if (sqliteSessionOf(database).session.isWriter) {
    throw new Error("SQLite snapshot export must run on a readonly connection (createSqliteDb mode \"readonly\").");
  }
  // readonly 連線沒有 authorizer，Kysely 的 transaction() 發出的是 BEGIN（DEFERRED）
  return database.transaction().execute(async (db) => {
    const missing = await findMissingPublicIds(db);
    if (missing.length > 0) throw new PublicIdMissingError(missing);
    const publicIds = await db.selectFrom("entity_public_ids").selectAll().execute();
    const publicEras = await db.selectFrom("team_era_public_ids").selectAll().execute();
    const dataset = await getDatasetStatus(db);
    if (dataset === null) throw new Error("Cannot export an unpublished dataset.");
    const entities = await db.selectFrom("entities as e").selectAll("e").where(publishedEntityVisibility(sql.ref("e.id"))).orderBy("e.id").execute();
    const eras = await db.selectFrom("team_eras").selectAll().orderBy("id").execute();
    const aliases = await db.selectFrom("entity_aliases").selectAll().where("searchable", "=", 1).orderBy("id").execute();
    const media = await db.selectFrom("media_assets").selectAll().where("is_current", "=", 1).orderBy("id").execute();
    const series = await db.selectFrom("series_facts as s").selectAll("s").where(visibleFact("s"))
      .where("s.completed", "=", 1).where("s.side_a_score", "is not", null).where("s.side_b_score", "is not", null).orderBy("s.id").execute();
    const games = await db.selectFrom("game_facts as g").selectAll("g").where(visibleFact("g")).orderBy("g.played_at").orderBy("g.id").execute();
    const players = await db.selectFrom("game_players").selectAll().orderBy("game_id").orderBy("player_entity_id").execute();
    const tournaments = await db.selectFrom("tournaments").selectAll().orderBy("id").execute();
    const health = await getSyncStatus(db);
    return projectSnapshot({
      dataset,
      publicByEntity: new Map(publicIds.map((item) => [item.entity_id, item.public_id])),
      publicByEra: new Map(publicEras.map((item) => [item.team_era_id, item.public_id])),
      entities: entities.map((row): Selectable<Database["entities"]> => ({
        id: row.id, kind: row.kind, canonical_name: row.canonical_name, player_id: row.player_id, slug: row.slug,
        created_at: storedDate(row.created_at), updated_at: storedDate(row.updated_at),
      })),
      eras,
      aliases: aliases.map((row): Selectable<Database["entity_aliases"]> => ({
        id: row.id, entity_id: row.entity_id, provider: row.provider, source_key: row.source_key, display_name: row.display_name,
        valid_from: row.valid_from, valid_to: row.valid_to, searchable: row.searchable === 1,
      })),
      media: media.map((row): Selectable<Database["media_assets"]> => ({
        id: row.id, entity_id: row.entity_id, team_era_id: row.team_era_id, kind: row.kind, provider: row.provider, source_url: row.source_url,
        object_key: row.object_key, attribution: row.attribution, license: row.license, is_current: row.is_current === 1,
        // PG 回傳未驗證的 jsonb 物件，驗證由 projectSnapshot 的 validMediaRights 負責
        rights_basis: row.rights_basis === null ? null : decodeJson(row.rights_basis) as MediaRightsBasis,
      })),
      series: series.map((row): Selectable<Database["series_facts"]> => ({
        ...row, played_at: storedDate(row.played_at), completed: row.completed === 1,
        publication_generation: generationText(row.publication_generation), retired_generation: nullableGenerationText(row.retired_generation),
      })),
      games: games.map((row): Selectable<Database["game_facts"]> => ({
        ...row, played_at: storedDate(row.played_at),
        publication_generation: generationText(row.publication_generation), retired_generation: nullableGenerationText(row.retired_generation),
      })),
      players,
      tournaments,
      health,
    });
  });
}
