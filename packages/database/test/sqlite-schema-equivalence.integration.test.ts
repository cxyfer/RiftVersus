import { readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";

import { sql } from "kysely";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createDb, destroyDb } from "../src/db.js";
import { migrateToLatest } from "../src/migrator.js";
import { constraintCases, constraintParents, controlCodePointRanges, type Expectation, type Row } from "./fixtures/constraint-cases.js";
import { collectPgSchemaInventory, serializePgSchemaInventory, type InventoryConstraint, type PgSchemaInventory } from "./fixtures/pg-schema-inventory.js";
import { createTestSchemaName, seedComparisonFixture } from "./fixtures/seed.js";
import { createTemporarySqlite, type TemporarySqlite } from "./fixtures/sqlite-cases.js";
import {
  columnDispositions, indexDispositions, portedConstraints, replacedConstraints, sqliteOnly, triggerDispositions, type SqliteIndex,
} from "./fixtures/sqlite-constraint-map.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const describeWithDatabase = databaseUrl ? describe : describe.skip;
const inventoryFile = new URL("./fixtures/pg-schema-inventory.json", import.meta.url);

const sorted = (values: Iterable<string>) => [...values].sort();
const columnList = (text: string) => text.split(",").map((value) => value.trim());

/** PK／UNIQUE／FK 的 PG 定義文字轉成可與 SQLite pragma 比對的字串。 */
function keySignature({ type, definition }: Pick<InventoryConstraint, "type" | "definition">): string {
  if (type === "f") {
    const match = /^FOREIGN KEY \(([^)]+)\) REFERENCES (\w+)\(([^)]+)\)$/u.exec(definition);
    if (match === null) throw new Error(`Unsupported foreign key definition: ${definition}`);
    return `fk ${columnList(match[1]!)} -> ${match[2]}(${columnList(match[3]!)}) NO ACTION`;
  }
  const match = /^(PRIMARY KEY|UNIQUE) \(([^)]+)\)$/u.exec(definition);
  if (match === null) throw new Error(`Unsupported key definition: ${definition}`);
  return `${type === "p" ? "pk" : "u"} ${columnList(match[2]!)}`;
}

const sqliteTypes: Record<string, "TEXT" | "INTEGER"> = {
  uuid: "TEXT", text: "TEXT", date: "TEXT", "timestamp with time zone": "TEXT", jsonb: "TEXT",
  boolean: "INTEGER", smallint: "INTEGER", integer: "INTEGER", bigint: "INTEGER",
};

const sqliteDefaults = new Map<string | null, string | null>([
  [null, null],
  ["now()", "strftime('%Y-%m-%dT%H:%M:%f', 'now') || '000Z'"],
  ["true", "1"], ["false", "0"], ["0", "0"],
  ["'9223372036854775807'::bigint", "9223372036854775807"],
]);

describeWithDatabase("sqlite schema equivalence with PostgreSQL", () => {
  const schema = createTestSchemaName();
  const pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
  const db = createDb({ databaseUrl: databaseUrl!, schema });
  let inventory: PgSchemaInventory;
  let sqlite: TemporarySqlite;

  beforeAll(async () => {
    await pool.query(`create schema ${schema}`);
    await migrateToLatest(db, { schema });
    inventory = await collectPgSchemaInventory(pool, schema);
    sqlite = await createTemporarySqlite();
  }, 60_000);

  afterAll(async () => {
    await sqlite?.destroy();
    await destroyDb(db);
    await pool.query(`drop schema if exists ${schema} cascade`);
    await pool.end();
  });

  const rows = async <T>(query: ReturnType<typeof sql>) => (await query.execute(sqlite.db)).rows as T[];
  const tableSql = async (name: string) => (await rows<{ sql: string }>(sql`select sql from sqlite_schema where name = ${name}`))[0]!.sql;
  const columnsOf = (table: string) => inventory.columns.filter((item) => item.table === table);

  it("matches the committed catalog inventory byte for byte", async () => {
    const serialized = serializePgSchemaInventory(inventory);
    if (process.env.RIFTVERSUS_UPDATE_PG_INVENTORY === "1") await writeFile(inventoryFile, serialized, "utf8");
    expect(serialized).toBe(await readFile(inventoryFile, "utf8"));
  });

  it("gives every inventory entry exactly one disposition", () => {
    expect(inventory.columns.length).toBeGreaterThan(0);
    expect(sorted(Object.entries(columnDispositions).flatMap(([table, columns]) => Object.keys(columns).map((column) => `${table}.${column}`))))
      .toEqual(sorted(inventory.columns.map((item) => `${item.table}.${item.name}`)));
    // 串接兩份清單後逐一比對，重複處置也會失敗
    expect(sorted([
      ...Object.entries(portedConstraints).flatMap(([table, names]) => names.map((name) => `${table}.${name}`)),
      ...Object.entries(replacedConstraints).flatMap(([table, entries]) => Object.keys(entries).map((name) => `${table}.${name}`)),
    ])).toEqual(sorted(inventory.constraints.map((item) => `${item.table}.${item.name}`)));
    expect(sorted(Object.keys(indexDispositions))).toEqual(sorted(inventory.indexes.map((item) => item.name)));
    expect(sorted(Object.keys(triggerDispositions))).toEqual(sorted(inventory.triggers.map((item) => item.name)));
  });

  it("declares exactly the mapped tables, columns and nullability", async () => {
    const tables = await rows<{ name: string }>(sql`select name from sqlite_schema where type = 'table'`);
    const pgTables = new Set(inventory.columns.map((item) => item.table));
    expect(sorted(tables.map((table) => table.name))).toEqual(sorted([...pgTables, ...Object.keys(sqliteOnly.tables)]));
    const others = await rows<{ type: string; name: string }>(sql`select type, name from sqlite_schema where type not in ('table', 'index')`);
    expect(sorted(others.map((item) => `${item.type} ${item.name}`))).toEqual(sorted(sqliteOnly.triggers.map((name) => `trigger ${name}`)));

    for (const { name: table } of tables) {
      const expected = [
        ...columnsOf(table).filter((item) => columnDispositions[table]![item.name]!.disposition !== "replaced").map((item) => {
          expect(sqliteTypes, `${table}.${item.name}`).toHaveProperty([item.dataType]);
          expect(sqliteDefaults.has(item.default), `${table}.${item.name} default ${item.default}`).toBe(true);
          return { name: item.name, type: sqliteTypes[item.dataType]!, notnull: item.nullable ? 0 : 1, dflt_value: sqliteDefaults.get(item.default)! };
        }),
        ...Object.entries(sqliteOnly.columns[table] ?? {}).map(([name, column]) =>
          ({ name, type: column.type, notnull: column.notNull ? 1 : 0, dflt_value: column.default ?? null })),
      ];
      const actual = await rows<{ name: string; type: string; notnull: number; dflt_value: string | null; hidden: number }>(
        sql`select name, type, "notnull", dflt_value, hidden from pragma_table_xinfo(${table})`);
      const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
      // hidden = 0：沒有隱藏欄位或 generated column
      expect(actual.sort(byName), table).toEqual(expected.map((column) => ({ ...column, hidden: 0 })).sort(byName));
    }
    // 取代欄位的目標必須列在 SQLite 專用欄位中
    for (const [table, columns] of Object.entries(columnDispositions)) {
      for (const disposition of Object.values(columns)) {
        if (disposition.disposition === "replaced") expect(sqliteOnly.columns[table]).toHaveProperty([disposition.replacement]);
      }
    }
  });

  it("declares every CHECK once by name and in PostgreSQL evaluation order", async () => {
    const tables = new Set([...Object.keys(columnDispositions), ...Object.keys(sqliteOnly.tables)]);
    for (const table of tables) {
      const ddl = await tableSql(table);
      const names = [...ddl.matchAll(/CONSTRAINT (\w+) CHECK \(/gu)].map((match) => match[1]!);
      expect(ddl.match(/\bCHECK\s*\(/giu)?.length ?? 0, `${table} 有未具名的 CHECK`).toBe(names.length);
      const typeChecks = [
        ...Object.entries(columnDispositions[table] ?? {}).flatMap(([column, disposition]) => {
          if (!("check" in disposition) || disposition.check === undefined) return [];
          return [`${table}_${disposition.disposition === "replaced" ? disposition.replacement : column}_${disposition.check}`];
        }),
        ...Object.entries(sqliteOnly.columns[table] ?? {}).flatMap(([column, definition]) =>
          (definition.check === undefined ? [] : [`${table}_${column}_${definition.check}`])),
      ];
      const ported = inventory.constraints.filter((item) => item.table === table && item.type === "c" && portedConstraints[table]!.includes(item.name)).map((item) => item.name);
      // 型別 CHECK 在前；語意 CHECK（含 PG 同名者）依名稱字母序
      expect(names, table).toEqual([...sorted(typeChecks), ...sorted([...ported, ...(sqliteOnly.checks[table] ?? [])])]);
    }
  });

  it("matches primary keys, unique constraints and foreign keys by name and columns", async () => {
    const tables = new Set([...Object.keys(columnDispositions), ...Object.keys(sqliteOnly.tables)]);
    for (const table of tables) {
      const ported = inventory.constraints.filter((item) => item.table === table && item.type !== "c" && portedConstraints[table]?.includes(item.name));
      const added = sqliteOnly.keys[table] ?? [];
      const expected = [...ported.map(keySignature), ...added.map((key) => `${key.kind} ${key.columns}`)];

      const actual: string[] = [];
      const indexes = await rows<{ name: string; origin: string }>(sql`select name, origin from pragma_index_list(${table}) where origin in ('pk', 'u')`);
      for (const index of indexes) {
        const columns = await rows<{ name: string }>(sql`select name from pragma_index_xinfo(${index.name}) where key = 1 order by seqno`);
        actual.push(`${index.origin} ${columns.map((column) => column.name)}`);
      }
      // rowid 主鍵沒有索引，只出現在 table_xinfo.pk
      if (!indexes.some((index) => index.origin === "pk")) {
        const primary = await rows<{ name: string }>(sql`select name from pragma_table_xinfo(${table}) where pk > 0 order by pk`);
        actual.push(`pk ${primary.map((column) => column.name)}`);
      }
      const foreign = await rows<{ id: number; table: string; from: string; to: string; on_update: string; on_delete: string }>(
        sql`select id, "table", "from", "to", on_update, on_delete from pragma_foreign_key_list(${table}) order by id, seq`);
      for (const id of new Set(foreign.map((key) => key.id))) {
        const parts = foreign.filter((key) => key.id === id);
        const actions = new Set(parts.flatMap((key) => [key.on_update, key.on_delete]));
        actual.push(`fk ${parts.map((key) => key.from)} -> ${parts[0]!.table}(${parts.map((key) => key.to)}) ${[...actions]}`);
      }
      expect(sorted(actual), table).toEqual(sorted(expected));

      const declared = [...(await tableSql(table)).matchAll(/CONSTRAINT (\w+) (?:PRIMARY KEY|UNIQUE|FOREIGN KEY) \(/gu)].map((match) => match[1]!);
      expect(sorted(declared), `${table} constraint names`).toEqual(sorted([...ported.map((item) => item.name), ...added.map((key) => key.name)]));
    }
  });

  it("matches every secondary and partial index", async () => {
    const constraintNames = new Set(inventory.constraints.map((item) => item.name));
    const expected: Array<SqliteIndex & { name: string }> = [];
    for (const item of inventory.indexes) {
      const disposition = indexDispositions[item.name]!;
      if (disposition.disposition === "replaced") {
        if (disposition.sqlite !== null) {
          // 授權表的取代索引以新名稱建立，其餘沿用 PG 名稱
          const name = item.name === "fact_mutation_authorizations_pkey" ? "fact_mutation_authorizations_active_unique" : item.name;
          expected.push({ name, ...disposition.sqlite });
        }
        continue;
      }
      // 由 PK／UNIQUE 支撐的索引已由約束比對涵蓋
      if (constraintNames.has(item.name)) continue;
      const match = /^CREATE (UNIQUE )?INDEX \w+ ON (\w+) USING btree \(([^()]+)\)(?: WHERE (.+))?$/u.exec(item.definition);
      expect(match, item.definition).not.toBeNull();
      expect(match![4] === undefined, `${item.name} predicate`).toBe(disposition.predicate === undefined);
      expected.push({ name: item.name, table: match![2]!, columns: columnList(match![3]!), unique: match![1] !== undefined, predicate: disposition.predicate ?? null });
    }
    for (const [name, { table, columns, unique, predicate }] of Object.entries(sqliteOnly.indexes)) expected.push({ name, table, columns, unique, predicate });

    const actual: Array<SqliteIndex & { name: string }> = [];
    const indexes = await rows<{ table: string; name: string; unique: number; partial: number; sql: string }>(sql`
      select master.name as "table", list.name, list."unique", list.partial, index_schema.sql
      from sqlite_schema master join pragma_index_list(master.name) list join sqlite_schema index_schema on index_schema.name = list.name
      where master.type = 'table' and list.origin = 'c'`);
    for (const index of indexes) {
      const columns = await rows<{ name: string; desc: number }>(sql`select name, "desc" from pragma_index_xinfo(${index.name}) where key = 1 order by seqno`);
      expect(columns.filter((column) => column.desc !== 0)).toEqual([]);
      const predicate = / WHERE (.+)$/u.exec(index.sql)?.[1] ?? null;
      expect(predicate === null, index.name).toBe(index.partial === 0);
      actual.push({ name: index.name, table: index.table, columns: columns.map((column) => column.name), unique: index.unique === 1, predicate });
    }
    const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
    expect(actual.sort(byName)).toEqual(expected.sort(byName));
    // SQLite 專用索引的前導欄位不得已被移植索引涵蓋
    for (const [name, index] of Object.entries(sqliteOnly.indexes)) {
      expect(actual.filter((other) => other.name !== name && other.table === index.table && other.columns[0] === index.columns[0]), name).toEqual([]);
    }
  });

  async function insertPg(client: PoolClient, table: string, row: Row): Promise<void> {
    // PG 的授權表以交易與 backend 識別，SQLite 沒有這兩欄
    const values: Row = table === "fact_mutation_authorizations" ? { transaction_id: "1", backend_pid: 1, ...row } : row;
    const columns = Object.keys(values);
    await client.query(`insert into ${table} (${columns.join(", ")}) values (${columns.map((_, index) => `$${index + 1}`).join(", ")})`, Object.values(values));
  }

  it("rejects and accepts the shared constraint cases exactly as expected", async () => {
    await seedComparisonFixture(db);
    const client = await pool.connect();
    const mismatches: Array<{ name: string; expected: Expectation | string; actual: string }> = [];
    try {
      for (const { table, row } of constraintParents) await insertPg(client, table, row);
      const kinds: Record<string, string> = { "23514": "check", "23505": "unique", "23503": "foreign-key" };
      const shared = constraintCases.filter((entry) => !entry.sqliteOnly);
      expect(shared.length).toBeGreaterThan(200);
      for (const entry of shared) {
        let actual = "ok";
        await client.query("begin");
        try {
          await insertPg(client, entry.table, entry.row);
        } catch (error) {
          const { code = "", constraint, message } = error as Error & { code?: string; constraint?: string };
          actual = kinds[code] === undefined ? `${code} ${message}` : `${kinds[code]} ${constraint}`;
        } finally {
          await client.query("rollback");
        }
        const expected = entry.expect === "ok" ? "ok" : `${entry.expect.kind} ${entry.expect.constraint}`;
        if (actual !== expected) mismatches.push({ name: entry.name, expected, actual });
      }
    } finally {
      client.release();
    }
    expect(mismatches).toEqual([]);
  }, 60_000);

  it("rejects the same control characters as PostgreSQL [[:cntrl:]]", async () => {
    const postgres = (await pool.query<{ cp: number }>(
      "select cp from generate_series(1, 1114111) cp where (cp < 55296 or cp > 57343) and chr(cp) ~ '[[:cntrl:]]' order by cp")).rows.map((row) => row.cp);
    const locale = (await pool.query("select datlocprovider, datctype, datlocale from pg_database where datname = current_database()")).rows[0];
    expect(locale).toEqual({ datlocprovider: "c", datctype: "en_US.utf8", datlocale: null });
    expect(postgres).toEqual(controlCodePointRanges.flatMap(([from, to]) => Array.from({ length: to - from + 1 }, (_, index) => from + index)));

    const expression = /CONSTRAINT entities_canonical_name_bounded CHECK \((.*)\)(?=,\n|\n\) STRICT)/u.exec(await tableSql("entities"))![1]!;
    const sqliteRejected = await rows<{ cp: number }>(sql`
      with recursive range(cp) as (select 1 union all select cp + 1 from range where cp < 1114111)
      select cp from (select cp, char(cp) as canonical_name from range where cp < 55296 or cp > 57343)
      where not (${sql.raw(expression)}) order by cp`);
    expect(sqliteRejected.map((row) => row.cp)).toEqual(postgres);
    const nul = await rows<{ accepted: number }>(sql`select (${sql.raw(expression)}) as accepted from (select 'a' || char(0) || 'b' as canonical_name)`);
    expect(nul).toEqual([{ accepted: 0 }]);

    const adr = readFileSync(new URL("../../../docs/aegis/adr/ADR-0002-docker-sqlite-self-hosted-deployment.md", import.meta.url), "utf8");
    const code = (value: number) => `U+${value.toString(16).toUpperCase().padStart(4, "0")}`;
    for (const [from, to] of controlCodePointRanges) expect(adr).toContain(`${code(from)}～${code(to)}`);
    expect(adr).toContain("`datlocprovider=c`、`datctype=en_US.utf8`、`datlocale` 為 null");
  }, 60_000);
});
