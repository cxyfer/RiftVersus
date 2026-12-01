// public ID 配置器與跨表雙向唯一檢查（R-DATA-12、R-DATA-16）。對應 PG 的 repositories/public-ids.ts。
import { allocatePublicIds, type PublicIdAssignment, type PublicIdCandidate } from "@riftversus/domain";
import type { Kysely } from "kysely";

import type { SqliteSchema } from "../types.js";
import { requireWriteScope } from "../write-transaction.js";

/**
 * 一筆綁定：主體 UUID（id）對應的 key。entity 的 namespace 是 kind，team era 的 namespace 是 team entity id（scope）。
 * entity 與 team era 是兩個獨立的命名空間，必須分開檢查。
 */
export type PublicIdBinding = PublicIdAssignment;
export type PublicIdSubject = "entity" | "team_era";

export interface PublicIdConflict {
  /** key：同一個 key 屬於不同 UUID；subject：同一個 UUID 有不同的 key */
  reason: "key" | "subject";
  existing: PublicIdBinding;
  incoming: PublicIdBinding;
}

export interface PublicIdBindingCheck {
  /** 沒有衝突的綁定，完全相同者合併為一筆 */
  bindings: PublicIdBinding[];
  conflicts: PublicIdConflict[];
}

/**
 * R-DATA-16 雙向唯一檢查：一個 key 只對應一個 UUID，一個 UUID 只對應一個 key。
 * 傳入同一種主體在 *_public_ids 與 reservation 中的全部綁定（還原時為雙方的聯集）。
 */
export function checkPublicIdBindings(input: Iterable<PublicIdBinding>): PublicIdBindingCheck {
  const byKey = new Map<string, PublicIdBinding>();
  const bySubject = new Map<string, PublicIdBinding>();
  const conflicts: PublicIdConflict[] = [];
  for (const incoming of input) {
    const key = JSON.stringify([incoming.namespace, incoming.publicId]);
    const owner = byKey.get(key);
    const held = bySubject.get(incoming.id);
    if (owner !== undefined && owner.id === incoming.id) continue;
    if (owner !== undefined) conflicts.push({ reason: "key", existing: owner, incoming });
    if (held !== undefined) conflicts.push({ reason: "subject", existing: held, incoming });
    if (owner === undefined && held === undefined) {
      byKey.set(key, incoming);
      bySubject.set(incoming.id, incoming);
    }
  }
  return { bindings: [...bySubject.values()], conflicts };
}

export class PublicIdConflictError extends Error {
  override name = "PublicIdConflictError";

  constructor(readonly subject: PublicIdSubject, readonly conflicts: readonly PublicIdConflict[]) {
    const describe = ({ namespace, publicId, id }: PublicIdBinding) => `${namespace}/${publicId} -> ${id}`;
    super(`Conflicting ${subject} public ID bindings: ${conflicts
      .map(({ reason, existing, incoming }) => `${reason}: ${describe(existing)} and ${describe(incoming)}`).join("; ")}`);
  }
}

export interface PublicIdSources {
  /** *_public_ids */
  published: PublicIdBinding[];
  /** *_public_id_reservations */
  reserved: PublicIdBinding[];
}

/** 讀出一個 canonical DB 的全部綁定。 */
export async function loadPublicIdBindings(db: Kysely<SqliteSchema>): Promise<{ entities: PublicIdSources; teamEras: PublicIdSources }> {
  const entity = (table: "entity_public_ids" | "entity_public_id_reservations") => db.selectFrom(table)
    .select(["entity_id as id", "kind as namespace", "public_id as publicId"]).orderBy("entity_id").execute();
  const teamEra = (table: "team_era_public_ids" | "team_era_public_id_reservations") => db.selectFrom(table)
    .select(["team_era_id as id", "entity_id as namespace", "public_id as publicId"]).orderBy("team_era_id").execute();
  return {
    entities: { published: await entity("entity_public_ids"), reserved: await entity("entity_public_id_reservations") },
    teamEras: { published: await teamEra("team_era_public_ids"), reserved: await teamEra("team_era_public_id_reservations") },
  };
}

/** 尚未發布的主體要寫入的綁定：有 reservation 就取回同一個 key，否則依名稱產生並跳過他人的 key。 */
function pendingAssignments(subject: PublicIdSubject, candidates: readonly PublicIdCandidate[], { published, reserved }: PublicIdSources): PublicIdBinding[] {
  const { bindings, conflicts } = checkPublicIdBindings([...published, ...reserved]);
  if (conflicts.length > 0) throw new PublicIdConflictError(subject, conflicts);
  const publishedIds = new Set(published.map((item) => item.id));
  // 主體的 kind 或 team scope 與既有綁定不同時，allocatePublicIds 拒絕（namespace 不可變）
  return allocatePublicIds(candidates, bindings).filter((item) => !publishedIds.has(item.id));
}

/**
 * 為缺少 public ID 的 entity 與 team era 配置。只能在 withWriteTransaction 內呼叫；認領後 reservation 列保留。
 * 候選的組成與 PG 版相同。兩種主體都檢查並配置完成後才寫入。
 */
export async function ensurePublicIds(db: Kysely<SqliteSchema>): Promise<void> {
  requireWriteScope(db);
  const entities = await db.selectFrom("entities").select(["id", "kind", "canonical_name", "player_id"]).orderBy("id").execute();
  const eras = await db.selectFrom("team_eras").selectAll().orderBy("id").execute();
  const existing = await loadPublicIdBindings(db);
  const entityAssignments = pendingAssignments("entity", entities.map((entity) => ({
    id: entity.id, namespace: entity.kind, label: entity.player_id ?? entity.canonical_name,
    disambiguator: entity.canonical_name,
  })), existing.entities);
  const eraAssignments = pendingAssignments("team_era", eras.map((era) => ({
    id: era.id, namespace: era.team_entity_id, label: era.display_name,
    disambiguator: [era.valid_from ?? "open", era.valid_to ?? "open"].join("-"),
  })), existing.teamEras);
  for (const item of entityAssignments) {
    await db.insertInto("entity_public_ids").values({ entity_id: item.id, kind: item.namespace as "player" | "team" | "region", public_id: item.publicId }).execute();
  }
  for (const item of eraAssignments) {
    await db.insertInto("team_era_public_ids").values({ team_era_id: item.id, entity_id: item.namespace, public_id: item.publicId }).execute();
  }
}
