// 任務 6：legacy-row-map（R-DATA-42 欄位映射表、R-DATA-41 第 2 步、R-DATA-13）。不需要 PG；每個測試使用獨立的暫存 DB 檔。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { sql, type Kysely } from "kysely";
import { afterEach, beforeEach, expect, it } from "vitest";

import { maxGeneration } from "../src/sqlite/codec.js";
import { createSqliteDb, SqliteScopeError } from "../src/sqlite/db.js";
import { fold } from "../src/sqlite/fold.js";
import {
  insertLegacyRows, legacySourceColumns, legacyTables, loadLegacyRows, mapLegacyRow, sqliteOnlyTables,
  type LegacyRow, type LegacyRows, type LegacyTable,
} from "../src/sqlite/legacy-row-map.js";
import { baselineTables } from "../src/sqlite/migrations/001_baseline.js";
import { migrateSqliteToLatest } from "../src/sqlite/migrator.js";
import type { SqliteSchema } from "../src/sqlite/types.js";
import { withHistoricalImport, withWriteTransaction } from "../src/sqlite/write-transaction.js";
import { goldenIds, syntheticRows } from "./golden/fixture.js";
import { describeSqlite } from "./support/sqlite-suite.js";

const rows = syntheticRows as unknown as LegacyRows;
const authorization = rows.fact_mutation_authorizations[0]!;

/** 讀回的值轉成可比較的形式（generation 的 BigInt 轉十進位字串）。 */
const comparable = (value: unknown) => JSON.stringify(value, (_key, item: unknown) => (typeof item === "bigint" ? `${item}n` : item));

describeSqlite("sqlite legacy row map", () => {
  let directory: string;
  let db: Kysely<SqliteSchema>;

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), "riftversus-sqlite-legacy-"));
    db = createSqliteDb({ path: join(directory, "canonical.sqlite"), mode: "writer" });
    await migrateSqliteToLatest(db);
  });

  afterEach(async () => {
    await db.destroy();
    rmSync(directory, { recursive: true, force: true });
  });

  const tableRows = async (table: string) => (await sql<Record<string, unknown>>`select * from ${sql.table(table)}`.execute(db)).rows;
  const counts = async () => Object.fromEntries(await Promise.all([...legacyTables, ...sqliteOnlyTables].map(async (table) =>
    [table, Number((await sql<{ count: number }>`select count(*) as count from ${sql.table(table)}`.execute(db)).rows[0]!.count)] as const)));

  it("copies every same-named column of all 21 tables unchanged in a single historical import", async () => {
    const report = await loadLegacyRows(db, rows);
    for (const table of legacyTables) {
      expect(report[table], table).toBe(rows[table].length);
      // 「其餘所有表與欄位：與 PG 同名」：讀回的列與映射結果逐欄相同（順序不拘）
      const expected = rows[table].map((row) => comparable(mapLegacyRow(table, row))).sort();
      const actual = (await tableRows(table)).map((row) => comparable(Object.fromEntries(baselineTables[table].columns.map((column) => [column.name, row[column.name]])))).sort();
      expect(actual, table).toEqual(expected);
    }
    expect((await sql`pragma foreign_key_check`.execute(db)).rows).toEqual([]);
  });

  it("maps PG authorization rows to historical rows that keep transaction_id and backend_pid as legacy_*", async () => {
    await loadLegacyRows(db, rows);
    const stored = await db.selectFrom("fact_mutation_authorizations").selectAll().execute();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      state: "historical", legacy_transaction_id: 1234, legacy_backend_pid: 4321, fact_table: "series_facts", fact_id: goldenIds.t1Series,
      provenance_kind: "source_object", provenance_id: goldenIds.reviewedSource, created_at: authorization.created_at,
    });
    // SQLite 專用的 id 由 PG 複合主鍵決定性產生，同一份輸入每次匯入相同
    expect(mapLegacyRow("fact_mutation_authorizations", authorization).id).toBe(stored[0]!.id);
    expect(mapLegacyRow("fact_mutation_authorizations", { ...authorization, backend_pid: 4322 }).id).not.toBe(stored[0]!.id);
    expect(legacySourceColumns("fact_mutation_authorizations")).toEqual(
      ["backend_pid", "created_at", "fact_id", "fact_table", "provenance_id", "provenance_kind", "transaction_id"]);
  });

  it("derives every *_fold column from its source column", async () => {
    await loadLegacyRows(db, rows);
    const entities = await db.selectFrom("entities").selectAll().execute();
    expect(entities).toHaveLength(rows.entities.length);
    for (const entity of entities) {
      expect(entity.canonical_name_fold).toBe(fold(entity.canonical_name));
      expect(entity.slug_fold).toBe(fold(entity.slug));
      expect(entity.player_id_fold).toBe(entity.player_id === null ? null : fold(entity.player_id));
    }
    for (const alias of await db.selectFrom("entity_aliases").selectAll().execute()) expect(alias.display_name_fold).toBe(fold(alias.display_name));
    // 來源不得自帶 fold 欄位
    expect(() => mapLegacyRow("entities", { ...rows.entities[0]!, canonical_name_fold: "x" })).toThrow(/do not match the expected/u);
  });

  it("never writes the SQLite-only reservation tables and does not allocate public IDs", async () => {
    await loadLegacyRows(db, rows);
    const after = await counts();
    expect(after.entity_public_id_reservations).toBe(0);
    expect(after.team_era_public_id_reservations).toBe(0);
    // synthetic 只預先配置一部分 public ID；匯入原樣複製，不補配
    expect(after.entity_public_ids).toBe(rows.entity_public_ids.length);
    expect(after.team_era_public_ids).toBe(rows.team_era_public_ids.length);
  });

  it("loads the mutual dataset_versions and sync_runs references in one transaction and passes foreign_key_check", async () => {
    const reused = rows.sync_runs.filter((run) => run.reused_dataset_version_id !== null);
    expect(reused.length).toBeGreaterThan(0);
    await loadLegacyRows(db, rows);
    for (const run of reused) {
      const stored = await db.selectFrom("sync_runs").select("reused_dataset_version_id").where("id", "=", run.id as string).executeTakeFirstOrThrow();
      expect(stored.reused_dataset_version_id).toBe(run.reused_dataset_version_id);
    }
    expect((await sql`pragma foreign_key_check`.execute(db)).rows).toEqual([]);
  });

  it("rolls the whole import back when a foreign key is left dangling", async () => {
    const broken = { ...rows, coverage_status: [{ ...rows.coverage_status[0]!, dataset_version_id: "bbbbbbbb-bbbb-4bbb-8bbb-999999999999" }] };
    await expect(loadLegacyRows(db, broken)).rejects.toThrow(/foreign keys: coverage_status/u);
    expect(Object.values(await counts()).every((count) => count === 0)).toBe(true);
  });

  it("rejects historical authorization rows outside withHistoricalImport", async () => {
    // 入口本身要求 historical 範圍
    await expect(withWriteTransaction(db, (trx) => insertLegacyRows(trx, "fact_mutation_authorizations", [authorization])))
      .rejects.toThrow(SqliteScopeError);
    await expect(insertLegacyRows(db, "fact_mutation_authorizations", [authorization])).rejects.toThrow(SqliteScopeError);
    // 繞過入口直接插入映射後的列：由 trigger 拒絕（R-DATA-13）
    await loadLegacyRows(db, { ...rows, fact_mutation_authorizations: [] });
    const mapped = mapLegacyRow("fact_mutation_authorizations", authorization) as Record<string, string | number>;
    await expect(withWriteTransaction(db, (trx) => trx.insertInto("fact_mutation_authorizations").values(mapped as never).execute()))
      .rejects.toThrow(/riftversus_assert_historical_import/u);
    expect(await db.selectFrom("fact_mutation_authorizations").selectAll().execute()).toEqual([]);
    await withHistoricalImport(db, (trx) => insertLegacyRows(trx, "fact_mutation_authorizations", [authorization]));
    expect(await db.selectFrom("fact_mutation_authorizations").select("state").execute()).toEqual([{ state: "historical" }]);
  });

  it("keeps jsonb payload text verbatim, including integers beyond double precision", async () => {
    const payload = `{"id": "${goldenIds.t1Series}", "publication_generation": ${maxGeneration}, "completed": true}`;
    const audit = { ...rows.fact_mutation_audits[0]!, old_payload: payload, new_payload: payload };
    await loadLegacyRows(db, { ...rows, fact_mutation_audits: [audit] });
    const stored = await db.selectFrom("fact_mutation_audits").select(["old_payload", "new_payload"]).executeTakeFirstOrThrow();
    expect(stored).toEqual({ old_payload: payload, new_payload: payload });
    const extracted = await sql<{ payload_generation: bigint }>`select json_extract(new_payload, '$.publication_generation') as payload_generation from fact_mutation_audits`.execute(db);
    expect(extracted.rows[0]!.payload_generation).toBe(maxGeneration);
    // jsonb 必須以文字提供，物件會在序列化時失去原文
    expect(() => mapLegacyRow("fact_mutation_audits", { ...audit, new_payload: { id: goldenIds.t1Series } })).toThrow(/must be text/u);
  });

  it("normalizes R-DATA-42 representations and fails closed on lossy or drifting input", () => {
    const series = rows.series_facts.find((row) => row.publication_generation === maxGeneration.toString())!;
    expect(mapLegacyRow("series_facts", series)).toMatchObject({ publication_generation: maxGeneration, completed: 1 });
    expect(mapLegacyRow("series_facts", { ...series, completed: true, publication_generation: 3n })).toMatchObject({ completed: 1, publication_generation: 3n });
    expect(mapLegacyRow("source_objects", rows.source_objects[0]!)).toMatchObject({ byte_size: 514 });
    expect(mapLegacyRow("entities", { ...rows.entities[0]!, id: rows.entities[0]!.id!.toString().toUpperCase() }).id).toBe(rows.entities[0]!.id);
    const entity = rows.entities[0]!;
    const cases: Array<[LegacyTable, LegacyRow, RegExp]> = [
      ["entities", { ...entity, extra: 1 }, /do not match the expected/u],
      ["entities", Object.fromEntries(Object.entries(entity).filter(([key]) => key !== "slug")), /do not match the expected/u],
      ["entities", { ...entity, canonical_name: null }, /must not be null/u],
      ["entities", { ...entity, slug: "a\u0000b" }, /U\+0000/u],
      // Date 只有毫秒，會靜默丟掉微秒
      ["entities", { ...entity, created_at: new Date() }, /must be text/u],
      ["entities", { ...entity, created_at: "2026-06-01T00:00:00.000000+08:00" }, /^$/u],
      ["entity_aliases", { ...rows.entity_aliases[0]!, searchable: "t" }, /boolean/u],
      ["series_facts", { ...series, publication_generation: "-1" }, /Invalid generation/u],
      ["media_objects", { ...rows.media_objects[0]!, byte_size: "9007199254740993" }, /safe range/u],
    ];
    for (const [table, row, error] of cases) {
      if (error.source === "^$") expect(() => mapLegacyRow(table, row)).not.toThrow();
      else expect(() => mapLegacyRow(table, row), `${table} ${comparable(row)}`).toThrow(error);
    }
    // 任何 offset 都正規化為 UTC 6 位小數
    expect(mapLegacyRow("entities", { ...entity, created_at: "2026-06-01T08:00:00.000001+08:00" }).created_at).toBe("2026-06-01T00:00:00.000001Z");
  });
});
