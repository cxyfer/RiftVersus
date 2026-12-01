// 從 PG catalog 取得 migration 001–014 最終狀態的 schema 盤點（不看 migration 原始碼）。
// 只供 PG integration 測試使用；已提交的結果是 pg-schema-inventory.json。
import type { Pool } from "pg";

export interface InventoryConstraint { table: string; name: string; type: "p" | "u" | "f" | "c"; definition: string }
export interface InventoryIndex { table: string; name: string; definition: string }
export interface InventoryColumn { table: string; name: string; dataType: string; nullable: boolean; default: string | null; identity: string | null }
export interface InventoryTrigger { table: string; name: string }
export interface PgSchemaInventory {
  constraints: InventoryConstraint[];
  indexes: InventoryIndex[];
  columns: InventoryColumn[];
  triggers: InventoryTrigger[];
}

// Kysely 的 migration metadata 表不屬於 canonical schema
const notMetadata = (column: string) => `${column} not like 'kysely\\_%'`;

export async function collectPgSchemaInventory(pool: Pool, schema: string): Promise<PgSchemaInventory> {
  // 定義文字可能帶 schema 名稱；移除後結果才與測試 schema 無關
  const unqualified = (definition: string) => definition.replaceAll(`${schema}.`, "").replaceAll("public.", "");
  const constraints = await pool.query<InventoryConstraint>(
    `select c.relname as "table", k.conname as name, k.contype as type, pg_get_constraintdef(k.oid) as definition
     from pg_constraint k join pg_class c on c.oid = k.conrelid join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = $1 and k.contype in ('p', 'u', 'f', 'c') and ${notMetadata("c.relname")}`, [schema]);
  const indexes = await pool.query<InventoryIndex>(
    `select tablename as "table", indexname as name, indexdef as definition
     from pg_indexes where schemaname = $1 and ${notMetadata("tablename")}`, [schema]);
  const columns = await pool.query<{ table: string; name: string; dataType: string; isNullable: string; default: string | null; identity: string | null }>(
    `select table_name as "table", column_name as name, data_type as "dataType", is_nullable as "isNullable", column_default as "default",
       case when is_identity = 'YES' then identity_generation end as identity
     from information_schema.columns where table_schema = $1 and ${notMetadata("table_name")}`, [schema]);
  const triggers = await pool.query<InventoryTrigger>(
    `select c.relname as "table", t.tgname as name
     from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = $1 and not t.tgisinternal and ${notMetadata("c.relname")}`, [schema]);
  // 以 code unit 排序，不受 DB collation 影響
  const sorted = <T extends { table: string; name: string }>(rows: T[]) => rows.sort((a, b) => {
    const left = `${a.table}\u0000${a.name}`;
    const right = `${b.table}\u0000${b.name}`;
    return left < right ? -1 : left > right ? 1 : 0;
  });
  return {
    constraints: sorted(constraints.rows.map((row) => ({ table: row.table, name: row.name, type: row.type, definition: unqualified(row.definition) }))),
    indexes: sorted(indexes.rows.map((row) => ({ table: row.table, name: row.name, definition: unqualified(row.definition) }))),
    columns: sorted(columns.rows.map((row) => ({ table: row.table, name: row.name, dataType: row.dataType, nullable: row.isNullable === "YES", default: row.default, identity: row.identity }))),
    triggers: sorted(triggers.rows.map((row) => ({ table: row.table, name: row.name }))),
  };
}

/** 每個條目一行，鍵序固定；差異可逐行閱讀。 */
export function serializePgSchemaInventory(inventory: PgSchemaInventory): string {
  const section = (name: keyof PgSchemaInventory) => `  ${JSON.stringify(name)}: [\n${inventory[name].map((entry) => `    ${JSON.stringify(entry)}`).join(",\n")}\n  ]`;
  return `{\n${(["constraints", "indexes", "columns", "triggers"] as const).map(section).join(",\n")}\n}\n`;
}
