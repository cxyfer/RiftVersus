// current snapshot acceptance 的 canonical 查詢；PG 版在 pg-adapter.ts。
// id 清單先去重再分批（綁定變數上限），輸出沿用 PG 路徑的形狀。
import type { Kysely } from "kysely";

import type {
  AcceptanceFactAudit, AcceptanceGameFact, AcceptanceMediaOwner, AcceptanceSeriesFact, AcceptanceSourceRecord, LatestDatasetVersion,
} from "../../repositories/types.js";
import { decodeJson, encodeUuid } from "../codec.js";
import type { SqliteSchema } from "../types.js";
import { bigintText, chunks, generationText, maxInListSize, nullableGenerationText } from "./shared.js";

type Db = Kysely<SqliteSchema>;

async function selectByIds<T>(ids: readonly string[], query: (batch: string[]) => Promise<T[]>): Promise<T[]> {
  const output: T[] = [];
  for (const batch of chunks([...new Set(ids.map(encodeUuid))], maxInListSize)) output.push(...await query(batch));
  return output;
}

export async function findLatestDatasetVersion(db: Db): Promise<LatestDatasetVersion | null> {
  const row = await db.selectFrom("dataset_versions").select(["version", "generation"]).orderBy("generation", "desc").limit(1).executeTakeFirst();
  return row === undefined ? null : { version: row.version, generation: generationText(row.generation) };
}

export async function findAcceptanceFacts(seriesIds: readonly string[], gameIds: readonly string[], db: Db): Promise<{ series: AcceptanceSeriesFact[]; games: AcceptanceGameFact[] }> {
  const series = await selectByIds(seriesIds, (batch) => db.selectFrom("series_facts").select(["id", "provider", "publication_generation", "retired_generation"]).where("id", "in", batch).execute());
  const games = await selectByIds(gameIds, (batch) => db.selectFrom("game_facts").select(["id", "series_id", "provider", "publication_generation", "retired_generation"]).where("id", "in", batch).execute());
  return {
    series: series.map((fact) => ({ id: fact.id, provider: fact.provider, publicationGeneration: generationText(fact.publication_generation), retiredGeneration: nullableGenerationText(fact.retired_generation) })),
    games: games.map((fact) => ({ id: fact.id, provider: fact.provider, publicationGeneration: generationText(fact.publication_generation), retiredGeneration: nullableGenerationText(fact.retired_generation), seriesId: fact.series_id })),
  };
}

export async function listFactAudits(factIds: readonly string[], db: Db): Promise<AcceptanceFactAudit[]> {
  // fact_table 條件只為了使用 (fact_table, fact_id) 索引；CHECK 保證只有這兩個值
  const audits = await selectByIds(factIds, (batch) => db.selectFrom("fact_mutation_audits")
    .select(["audit_id", "fact_table", "fact_id", "source_object_id"])
    .where("fact_table", "in", ["series_facts", "game_facts"])
    .where("fact_id", "in", batch)
    .execute());
  // 跨批合併後才排序
  return audits.sort((left, right) => right.audit_id - left.audit_id)
    .map((audit) => ({ factTable: audit.fact_table, factId: audit.fact_id, sourceObjectId: audit.source_object_id }));
}

export async function findSourceObjectsByIds(ids: readonly string[], db: Db): Promise<AcceptanceSourceRecord[]> {
  const sources = await selectByIds(ids, (batch) => db.selectFrom("source_objects")
    .select(["id", "provider", "source_url", "object_key", "checksum", "content_type", "byte_size"]).where("id", "in", batch).execute());
  return sources.map((source) => ({ id: source.id, provider: source.provider, sourceUrl: source.source_url, objectKey: source.object_key, checksum: source.checksum, contentType: source.content_type, byteSize: bigintText(source.byte_size) }));
}

export async function listCurrentMediaOwners(objectKey: string, db: Db): Promise<AcceptanceMediaOwner[]> {
  const rows = await db.selectFrom("media_assets").select(["entity_id", "team_era_id", "source_url", "license", "attribution", "rights_basis"])
    .where("object_key", "=", objectKey).where("is_current", "=", 1).execute();
  return rows.map((row) => ({
    entityId: row.entity_id, teamEraId: row.team_era_id, sourceUrl: row.source_url, license: row.license, attribution: row.attribution,
    rightsBasis: row.rights_basis === null ? null : decodeJson(row.rights_basis),
  }));
}
