import { copyFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { Pool } from "pg";
import { beforeAll, describe, expect, it } from "vitest";

import { compareHeadToHead, exportSnapshotFacts, getDatasetStatus, getSyncStatus, listAvailableFilters, searchEntities } from "../../src/index.js";
import { goldenCases, type GoldenDataset, type GoldenReader } from "./cases.js";
import { goldenIds, goldenTables, syntheticRows, type GoldenRows } from "./fixture.js";
import { assertOnlyFixtureValues, createGoldenSchema, verifyGoldenFiles, type GoldenSchema } from "./harness.js";
import { serializeGolden } from "./serialize.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const captureUrl = process.env.RIFTVERSUS_CAPTURE_DATABASE_URL;
const describeWithDatabase = databaseUrl ? describe : describe.skip;
const directory = dirname(fileURLToPath(import.meta.url));
const rowsFile = join(directory, "leaguepedia-small.rows.json");

interface CatalogColumn { table_name: string; column_name: string; data_type: string }

async function catalogColumns(pool: Pool, schema: string): Promise<CatalogColumn[]> {
  return (await pool.query<CatalogColumn>(
    `select table_name, column_name, data_type from information_schema.columns
     where table_schema = $1 and table_name not like 'kysely\\_%' order by table_name, ordinal_position`, [schema])).rows;
}

/** 依 fixture.ts 的表示法取出欄位；在 SQL 端轉文字，避免微秒與 bigint 失真。 */
function selectExpression({ column_name, data_type }: CatalogColumn): string {
  const column = `"${column_name}"`;
  if (data_type === "timestamp with time zone") return `to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as ${column}`;
  if (data_type === "date") return `to_char(${column}, 'YYYY-MM-DD') as ${column}`;
  if (data_type === "boolean") return `${column}::integer as ${column}`;
  if (data_type === "bigint" || data_type === "jsonb") return `${column}::text as ${column}`;
  if (["uuid", "text", "integer", "smallint"].includes(data_type)) return column;
  throw new Error(`Unsupported golden column type ${data_type} for ${column_name}.`);
}

async function captureRepresentativeRows(url: string, objectStoreDirectory: string): Promise<void> {
  const pool = new Pool({ connectionString: url });
  try {
    const columns = await catalogColumns(pool, "public");
    expect([...new Set(columns.map((item) => item.table_name))].sort()).toEqual([...goldenTables].sort());
    const keys = (await pool.query<{ table_name: string; column_name: string; data_type: string }>(
      `select c.relname as table_name, a.attname as column_name, format_type(a.atttypid, null) as data_type
       from pg_index i join pg_class c on c.oid = i.indrelid join pg_namespace n on n.oid = c.relnamespace
       cross join lateral unnest(i.indkey) with ordinality k(attnum, position)
       join pg_attribute a on a.attrelid = c.oid and a.attnum = k.attnum
       where n.nspname = 'public' and i.indisprimary order by c.relname, k.position`)).rows;
    const captured: Record<string, unknown[]> = {};
    for (const table of goldenTables) {
      // 依主鍵排序；文字鍵固定用 C collation
      const order = keys.filter((key) => key.table_name === table)
        .map((key) => key.data_type === "text" ? `source."${key.column_name}" collate "C"` : `source."${key.column_name}"`);
      expect(order.length, `${table} 缺少主鍵`).toBeGreaterThan(0);
      const select = columns.filter((item) => item.table_name === table).map(selectExpression).join(", ");
      captured[table] = (await pool.query(`select ${select} from public."${table}" as source order by ${order.join(", ")}`)).rows;
    }
    const rows = captured as unknown as GoldenRows;
    // 來源必須是 migrate 後跑兩次 fixture sync 的全新 DB：一次發布、一次 unchanged
    expect(rows.dataset_versions).toHaveLength(1);
    expect(rows.sync_runs.map((item) => item.status)).toEqual(["succeeded", "succeeded"]);
    expect(rows.sync_runs.filter((item) => item.reused_dataset_version_id !== null)).toHaveLength(1);
    const objectKeys = new Set([...rows.source_objects, ...rows.media_objects].map((item) => item.object_key));
    for (const key of objectKeys) {
      const target = join(directory, "objects", key);
      await mkdir(target, { recursive: true });
      for (const file of ["body", "metadata.json"]) await copyFile(join(objectStoreDirectory, key, file), join(target, file));
    }
    await writeFile(rowsFile, serializeGolden(rows), "utf8");
  } finally {
    await pool.end();
  }
}

function postgresReader({ db }: GoldenSchema): GoldenReader {
  return {
    exportSnapshotFacts: () => exportSnapshotFacts(db),
    compareHeadToHead: (query) => compareHeadToHead(query, db),
    searchEntities: (query) => searchEntities(query, db),
    listAvailableFilters: () => listAvailableFilters(db),
    getSyncStatus: () => getSyncStatus(db),
    getDatasetStatus: () => getDatasetStatus(db),
    listPublicIds: async () => ({
      entities: (await db.selectFrom("entity_public_ids").selectAll().execute())
        .map((row) => ({ entityId: row.entity_id, kind: row.kind, publicId: row.public_id })),
      teamEras: (await db.selectFrom("team_era_public_ids").selectAll().execute())
        .map((row) => ({ teamEraId: row.team_era_id, entityId: row.entity_id, publicId: row.public_id })),
    }),
  };
}

async function readRepresentativeRows(): Promise<GoldenRows> {
  return JSON.parse(await readFile(rowsFile, "utf8")) as GoldenRows;
}

async function loadDatasets(): Promise<Record<GoldenDataset, GoldenRows>> {
  return { synthetic: syntheticRows, "leaguepedia-small": await readRepresentativeRows() };
}

/** 在全新 schema 中載入各資料集並執行全部案例。 */
async function generate(url: string, reverse: boolean): Promise<Map<string, string>> {
  const datasets = await loadDatasets();
  const schemas = new Map<GoldenDataset, GoldenSchema>();
  try {
    // 依序建立：migration 使用資料庫層級的 advisory lock
    for (const [name, rows] of Object.entries(datasets) as Array<[GoldenDataset, GoldenRows]>) {
      schemas.set(name, await createGoldenSchema(url, rows, { reverse }));
    }
    const outputs = new Map<string, string>();
    for (const item of goldenCases) outputs.set(item.file, serializeGolden(await item.run(postgresReader(schemas.get(item.dataset)!))));
    return outputs;
  } finally {
    for (const schema of schemas.values()) await schema.drop();
  }
}

/** 依 binary（code unit）順序遞增；SQLite 預設排序必須能得到同一順序。 */
function expectBinaryOrder(values: readonly string[], label: string): void {
  expect(values, label).toEqual([...values].sort());
}

// 只在擷取模式註冊；獨立的 suite 排在前面，讓後面的產生步驟讀到剛擷取的列
if (captureUrl) {
  describeWithDatabase("PostgreSQL golden capture", () => {
    it("captures the representative rows and objects from a freshly synced database", async () => {
      const objects = process.env.OBJECT_STORE_DIR;
      expect(objects, "擷取模式需要 OBJECT_STORE_DIR").toBeTruthy();
      // OBJECT_STORE_DIR 若是相對路徑，與 CLI 一樣以 repo 根目錄為準
      await captureRepresentativeRows(captureUrl, resolve(objects!));
      expect(JSON.parse(await readFile(rowsFile, "utf8"))).toHaveProperty("entities");
    }, 60_000);
  });
}

describeWithDatabase("PostgreSQL golden baseline", () => {
  let first: Map<string, string>;
  let second: Map<string, string>;
  const output = <T>(file: string) => JSON.parse(first.get(file)!) as T;

  beforeAll(async () => {
    first = await generate(databaseUrl!, false);
    // 第二次以相反順序插入列，輸出仍須相同
    second = await generate(databaseUrl!, true);
  }, 120_000);

  it("defines every column of the migrated schema for both datasets", async () => {
    const schema = await createGoldenSchema(databaseUrl!, syntheticRows);
    const pool = new Pool({ connectionString: schema.databaseUrl });
    try {
      const name = (await pool.query<{ name: string }>("select current_schema() as name")).rows[0]!.name;
      const columns = await catalogColumns(pool, name);
      expect([...new Set(columns.map((item) => item.table_name))].sort()).toEqual([...goldenTables].sort());
      // 漏寫的欄位會套用 default now() 之類的非決定值，因此要求每一列欄位完整
      for (const [dataset, rows] of Object.entries(await loadDatasets())) {
        expect(Object.keys(rows).sort()).toEqual([...goldenTables].sort());
        for (const table of goldenTables) {
          const expected = columns.filter((item) => item.table_name === table).map((item) => item.column_name).sort();
          for (const row of rows[table]) expect(Object.keys(row).sort(), `${dataset}.${table}`).toEqual(expected);
        }
      }
    } finally {
      await pool.end();
      await schema.drop();
    }
  }, 60_000);

  it("reproduces every committed golden file byte for byte from two independent schemas", async () => {
    await verifyGoldenFiles(directory, first, second);
    const committed = (await readdir(directory)).filter((file) => file.endsWith(".json") && file !== "leaguepedia-small.rows.json");
    expect(committed.sort()).toEqual(goldenCases.map((item) => item.file).sort());
  });

  it("only emits identifiers and times defined by the fixtures", async () => {
    const datasets = await loadDatasets();
    for (const [dataset, rows] of Object.entries(datasets)) {
      const own = goldenCases.filter((item) => item.dataset === dataset);
      assertOnlyFixtureValues(new Map(own.map((item) => [item.file, first.get(item.file)!])), [rows], own.map((item) => item.inputs));
    }
  });

  it("freezes aliases in fixture id order rather than insertion order", () => {
    const projection = output<{ entities: Array<{ id: string; aliases: string[] }> }>("synthetic.projection.json");
    for (const subject of [goldenIds.t1, goldenIds.faker]) {
      const inserted = syntheticRows.entity_aliases.filter((item) => item.entity_id === subject && item.searchable === 1);
      const byId = [...inserted].sort((left, right) => (left.id < right.id ? -1 : 1)).map((item) => item.display_name);
      expect(inserted.length).toBeGreaterThan(1);
      expect(byId).not.toEqual(inserted.map((item) => item.display_name));
      expect(projection.entities.find((item) => item.id === subject)!.aliases).toEqual(byId);
    }
  });

  it("keeps text-ordered results independent of the database collation", async () => {
    for (const [dataset, rows] of Object.entries(await loadDatasets())) {
      const names = new Map(rows.entities.map((item) => [item.id, item.canonical_name]));
      for (const result of output<Array<{ name: string; response: { entities: Array<{ id: string }> } }>>(`${dataset}.search.json`)) {
        expectBinaryOrder(result.response.entities.map((item) => names.get(item.id)!), `${dataset} search ${result.name}`);
      }
      const filters = output<{ tournaments: Array<{ name: string }> }>(`${dataset}.filters.json`);
      expectBinaryOrder(filters.tournaments.map((item) => item.name), `${dataset} filters`);
      const status = output<{ coverageStatus: Array<{ provider: string; competition: string; seasonYear: number }> }>(`${dataset}.dataset-status.json`);
      expectBinaryOrder(status.coverageStatus.map((item) => `${item.provider}\u0000${item.competition}\u0000${item.seasonYear}`), `${dataset} coverage`);
      const sync = output<{ scopes: Array<{ competition: string; seasonYear: number }> }>(`${dataset}.sync-status.json`);
      expectBinaryOrder(sync.scopes.map((item) => `${item.competition}\u0000${item.seasonYear}`), `${dataset} scopes`);
    }
  });
});
