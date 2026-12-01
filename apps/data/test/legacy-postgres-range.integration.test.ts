// date／timestamptz 超出 SQLite canonical 可無損表示的範圍時，三個 legacy 工具一律 fail closed（需要 PG 17）。
// to_char 的 'YYYY' 不含紀元，對 infinity 回傳 null：不先檢查原始值，不同的內容會正規化成相同結果。
import { readFileSync, existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDb, migrateToLatest } from "@riftversus/database";
import { legacySourceColumnTypes, legacyTables, type LegacyTable } from "@riftversus/database/sqlite";
import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { primaryKeys } from "../src/legacy/normalize.js";
import { readPostgresCanonical } from "../src/legacy/postgres-rows.js";
import { insertCanonicalRows, packCheckpoint, resetDatabase, runLegacy, syntheticFixture } from "./support/legacy-postgres.js";

const sourceUrl = process.env.CHECKPOINT_TEST_SOURCE_DATABASE_URL!;
const targetUrl = process.env.CHECKPOINT_TEST_TARGET_DATABASE_URL!;
const offsetUrl = `${sourceUrl}?options=${encodeURIComponent("-c TimeZone=Asia/Taipei")}`;
const fixtureRows = JSON.parse(readFileSync(join(syntheticFixture, "canonical-rows.json"), "utf8")) as Record<string, Record<string, unknown>[]>;
const objects = join(syntheticFixture, "objects");

const temporalColumns = legacyTables.flatMap((table) => Object.entries(legacySourceColumnTypes(table))
  .flatMap(([column, type]) => (type === "date" || type === "timestamp" ? [{ table, column, type }] : [])));

type Db = ReturnType<typeof createDb>;

async function withDb<T>(url: string, work: (db: Db) => Promise<T>): Promise<T> {
  const db = createDb({ databaseUrl: url });
  try { return await work(db); } finally { await db.destroy(); }
}

/** 只改主鍵最小的那一列（重複呼叫改到同一列）；停用 trigger 以改寫 append-only 表。回傳原值的文字。 */
async function overwrite(db: Db, table: string, column: string, value: string | null): Promise<string | null> {
  return db.transaction().execute(async (trx) => {
    await sql`set local session_replication_role = replica`.execute(trx);
    const row = (await sql<{ ctid: string; original: string | null }>`
      select ctid::text as ctid, ${sql.ref(column)}::text as original from ${sql.table(table)}
      order by ${sql.join(primaryKeys[table as LegacyTable].map((key) => sql.ref(key)))} limit 1`.execute(trx)).rows[0];
    if (row === undefined) throw new Error(`fixture has no ${table} row`);
    await sql`update ${sql.table(table)} set ${sql.ref(column)} = ${value} where ctid = ${row.ctid}::tid`.execute(trx);
    return row.original;
  });
}

/** 把指定值還原回原值（以值定位：測試值在表內唯一）。 */
async function restore(db: Db, table: string, column: string, value: string, original: string | null): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await sql`set local session_replication_role = replica`.execute(trx);
    await sql`update ${sql.table(table)} set ${sql.ref(column)} = ${original} where ${sql.ref(column)} = ${value}`.execute(trx);
  });
}

async function seed(db: Db): Promise<void> {
  await migrateToLatest(db);
  await insertCanonicalRows(db, fixtureRows);
}

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "riftversus-legacy-range-"));
  await resetDatabase(sourceUrl);
  await resetDatabase(targetUrl);
});
afterEach(() => rm(root, { recursive: true, force: true }));
afterAll(async () => {
  await resetDatabase(sourceUrl);
  await resetDatabase(targetUrl);
});

describe("legacy PostgreSQL temporal range: every column", () => {
  beforeAll(async () => {
    await resetDatabase(sourceUrl);
  });

  it("rejects BC, infinite and five-digit-year values in every date and timestamptz column", async () => {
    expect(new Set(temporalColumns.map((item) => item.type))).toEqual(new Set(["date", "timestamp"]));
    await withDb(sourceUrl, async (db) => {
      await seed(db);
      const checks = (await sql<{ table: string; name: string }>`
        select conrelid::regclass::text as table, conname as name from pg_constraint where contype in ('c', 'x') and conrelid <> 0`.execute(db)).rows;
      for (const check of checks) await sql`alter table ${sql.table(check.table)} drop constraint ${sql.id(check.name)}`.execute(db);
      await readPostgresCanonical(db);
      const accepted: string[] = [];
      for (const { table, column } of temporalColumns) {
        for (const value of ["0001-01-01 BC", "infinity", "-infinity", "10000-01-01"]) {
          const original = await overwrite(db, table, column, value);
          try {
            await readPostgresCanonical(db);
            accepted.push(`${table}.${column} = ${value}`);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (!message.includes(`${table}.${column}`) || !message.includes("outside the range")) accepted.push(`${table}.${column} = ${value}: unrelated error ${message}`);
          }
          await restore(db, table, column, value, original);
        }
      }
      expect(accepted).toEqual([]);
      await readPostgresCanonical(db);
    });
  });

  it("accepts both ends of the range and judges timestamptz by its UTC value in any session time zone", async () => {
    await resetDatabase(sourceUrl);
    await withDb(sourceUrl, seed);
    await withDb(offsetUrl, async (db) => {
      await sql`alter table tournaments drop constraint tournaments_date_range`.execute(db);
      for (const value of ["0001-01-01", "9999-12-31"]) {
        await overwrite(db, "tournaments", "start_date", value);
        await overwrite(db, "tournaments", "end_date", "9999-12-31");
        expect((await readPostgresCanonical(db)).rows.tournaments.map((row) => row.start_date)).toContain(value);
      }
      for (const [value, expected] of [["0001-01-01 08:00:00+08", "0001-01-01T00:00:00.000000Z"], ["10000-01-01 07:59:59.999999+08", "9999-12-31T23:59:59.999999Z"]] as const) {
        await overwrite(db, "sync_runs", "started_at", value);
        expect((await readPostgresCanonical(db)).rows.sync_runs.map((row) => row.started_at)).toContain(expected);
      }
      // 本地時間仍是西元 1 年或 9999 年，換算成 UTC 後超出範圍
      for (const value of ["0001-01-01 07:59:59.999999+08", "9999-12-31 23:00:00-02"]) {
        await overwrite(db, "sync_runs", "started_at", value);
        await expect(readPostgresCanonical(db)).rejects.toThrow(/sync_runs\.started_at .*outside the range/u);
      }
    });
  });
});

describe("legacy PostgreSQL temporal range: tools", () => {
  it.each([
    ["tournaments", "start_date", "0001-01-01", "0001-01-01 BC"],
    ["sync_runs", "started_at", "0001-01-01 00:00:00.000001+00", "0001-01-01 00:00:00.000001+00 BC"],
  ])("successor-check does not treat %s.%s changed from AD to BC as a successor", async (table, column, ad, bc) => {
    const checkpoint = join(root, "checkpoint");
    const archive = join(root, "archive");
    await mkdir(archive);
    await withDb(sourceUrl, async (db) => { await seed(db); await overwrite(db, table, column, ad); });
    await packCheckpoint({ databaseUrl: sourceUrl, objects, directory: checkpoint, id: "checkpoint-range" });
    await withDb(sourceUrl, (db) => overwrite(db, table, column, bc));
    await packCheckpoint({ databaseUrl: sourceUrl, objects, directory: join(archive, "database"), id: "local-range" });
    await resetDatabase(sourceUrl);
    const result = await runLegacy(["successor-check", "--checkpoint", checkpoint, "--archive", archive], { DATABASE_URL: sourceUrl, SUCCESSOR_DATABASE_URL: targetUrl });
    expect(result.stdout).not.toContain('"verdict":"successor"');
    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(new RegExp(`${table}\\.${column} .*outside the range`, "u"));
  });

  it("import-postgres does not store -infinity as null", async () => {
    await withDb(sourceUrl, async (db) => { await seed(db); await overwrite(db, "coverage_status", "earliest_date", "-infinity"); });
    const input = join(root, "checkpoint");
    await packCheckpoint({ databaseUrl: sourceUrl, objects, directory: input, id: "checkpoint-range-import" });
    const out = join(root, "imported");
    const result = await runLegacy(["import-postgres", "--source", "local", "--input", input, "--out", out], { DATABASE_URL: targetUrl });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(/coverage_status\.earliest_date .*outside the range/u);
    expect(existsSync(join(out, "canonical.sqlite"))).toBe(false);
  });

  it("parity rejects staging rows that moved out of range after the import", async () => {
    await withDb(sourceUrl, async (db) => { await seed(db); await overwrite(db, "tournaments", "start_date", "0001-01-01"); });
    const input = join(root, "checkpoint");
    await packCheckpoint({ databaseUrl: sourceUrl, objects, directory: input, id: "checkpoint-range-parity" });
    const out = join(root, "imported");
    expect((await runLegacy(["import-postgres", "--source", "local", "--input", input, "--out", out], { DATABASE_URL: targetUrl })).stderr).toBe("");
    await withDb(targetUrl, (db) => overwrite(db, "tournaments", "start_date", "0001-01-01 BC"));
    const result = await runLegacy(["parity", "--source", "local", "--imported", out, "--reviewed", join(syntheticFixture, "reviewed-snapshot.json")],
      { DATABASE_URL: targetUrl, LEAGUEPEDIA_ENDPOINT: "https://lol.fandom.com/api.php" });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(/tournaments\.start_date .*outside the range/u);
  });
});
