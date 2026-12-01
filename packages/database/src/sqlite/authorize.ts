// R-DATA-10 寫入 API：唯一能建立 active 授權並修改 canonical fact 的途徑。
import { randomUUID } from "node:crypto";

import { sql, type Kysely, type Updateable } from "kysely";

import { authorizationMessages } from "./triggers.js";
import type { SqliteSchema } from "./types.js";
import { issueAuthorizationTicket, poisonWriteScope, requireWriteScope } from "./write-transaction.js";

export type FactTable = "series_facts" | "game_facts";
export type ProvenanceKind = "source_object" | "override_application";

export interface FactMutation<T extends FactTable> {
  factTable: T;
  factId: string;
  provenanceKind: ProvenanceKind;
  provenanceId: string;
  /** 要寫入的欄位（儲存形式，經 codec.ts 編碼）；主鍵 id 不可更新 */
  values: Omit<Updateable<SqliteSchema[T]>, "id">;
}

export type FactMutationResult = { status: "unchanged" } | { status: "updated"; authorizationId: string };

const factTables: ReadonlySet<string> = new Set<FactTable>(["series_facts", "game_facts"]);
const provenanceTables: Record<ProvenanceKind, "source_objects" | "override_applications"> = {
  source_object: "source_objects",
  override_application: "override_applications",
};

/**
 * 只能在 withWriteTransaction 內呼叫。內容與既有列相同時不授權、不 UPDATE（no-op）；
 * 不同時插入一筆 active 授權並執行 UPDATE，由 fact trigger 消費並寫入稽核。
 * 每一次 UPDATE 都要重新授權，同一交易內改同一 fact 兩次就呼叫兩次。
 * 範圍檢查之後的任何失敗（比對、授權列 INSERT、UPDATE、消費檢查）都污染當前範圍。
 */
export async function authorizeFactMutation<T extends FactTable>(trx: Kysely<SqliteSchema>, mutation: FactMutation<T>): Promise<FactMutationResult> {
  const { txNow } = requireWriteScope(trx);
  try {
    return await mutate(trx, mutation, txNow);
  } catch (error) {
    // 與 PG 敘述失敗後整個交易中止相同：任何一步失敗都污染範圍，殘留的 active 授權不會被之後的 UPDATE 消費
    poisonWriteScope(trx, error);
    throw error;
  }
}

async function mutate<T extends FactTable>(trx: Kysely<SqliteSchema>, mutation: FactMutation<T>, txNow: string): Promise<FactMutationResult> {
  const { factTable, factId, provenanceKind, provenanceId } = mutation;
  if (!factTables.has(factTable)) throw new Error(`Only canonical fact tables may be authorized: ${String(factTable)}`);
  const provenanceTable = provenanceTables[provenanceKind];
  if (provenanceTable === undefined) throw new Error(`Unknown fact update provenance kind: ${String(provenanceKind)}`);
  const values = Object.entries(mutation.values as Record<string, unknown>).filter(([, value]) => value !== undefined);
  // 型別已排除 id；執行期再擋一次（trigger 同樣拒絕）
  if (values.some(([column]) => column === "id")) throw new Error(authorizationMessages.factIdImmutable);

  // 以 SQL 的 IS NOT 逐欄比對，與 trigger 的 WHEN 子句同一語意
  const changed = values.length === 0
    ? sql<number>`0`
    : sql.join(values.map(([column, value]) => sql`(${sql.ref(column)} is not ${value})`), sql` or `);
  const existing = await sql<{ changed: number }>`select ${changed} as changed from ${sql.table(factTable)} where id = ${factId}`.execute(trx);
  if (existing.rows.length === 0) throw new Error(`Fact does not exist: ${factTable}.${factId}`);
  if (existing.rows[0]!.changed === 0) return { status: "unchanged" };

  const provenance = await sql`select 1 from ${sql.table(provenanceTable)} where id = ${provenanceId}`.execute(trx);
  if (provenance.rows.length === 0) throw new Error(`Fact update provenance does not exist: ${provenanceKind} ${provenanceId}`);

  const id = randomUUID();
  issueAuthorizationTicket(trx, { id, factTable, factId, provenanceKind, provenanceId });
  await trx.insertInto("fact_mutation_authorizations")
    .values({ id, fact_table: factTable, fact_id: factId, provenance_kind: provenanceKind, provenance_id: provenanceId, state: "active", created_at: txNow })
    .execute();
  const updated = await sql`update ${sql.table(factTable)} set ${sql.join(values.map(([column, value]) => sql`${sql.ref(column)} = ${value}`))} where id = ${factId}`.execute(trx);
  if (updated.numAffectedRows !== 1n) throw new Error(`Authorized fact update affected ${String(updated.numAffectedRows)} rows instead of 1: ${factTable}.${factId}`);
  const state = await trx.selectFrom("fact_mutation_authorizations").select("state").where("id", "=", id).executeTakeFirst();
  if (state?.state !== "consumed") throw new Error(`Fact mutation authorization was not consumed by the update: ${factTable}.${factId}`);
  return { status: "updated", authorizationId: id };
}
