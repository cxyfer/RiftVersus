// 對應 PG repositories/presentation.ts 的 DB 查詢；呈現規則（entityPresentation）兩個引擎共用。
import { UuidSchema, type EntityKind } from "@riftversus/contracts";
import { sql, type Kysely } from "kysely";

import { entityPresentation } from "../../repositories/presentation.js";
import type { SqliteSchema } from "../types.js";
import { publishedEntityVisibility } from "./shared.js";

export async function getAvatarIdentity(
  kind: EntityKind,
  id: string,
  db: Kysely<SqliteSchema>,
): Promise<{ kind: EntityKind; id: string; label: string } | null> {
  const canonicalId = UuidSchema.parse(id).toLowerCase();
  const row = await db.selectFrom("entities as entity")
    .select(["entity.kind", "entity.id", "entity.canonical_name", "entity.player_id"])
    .where("entity.id", "=", canonicalId)
    .where(publishedEntityVisibility(sql.ref("entity.id")))
    .executeTakeFirst();
  if (row === undefined || row.kind !== kind) return null;
  const presentation = entityPresentation({ kind: row.kind, canonicalName: row.canonical_name, playerId: row.player_id });
  return { kind: row.kind, id: row.id, label: presentation.displayName };
}
