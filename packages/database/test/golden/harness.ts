// 兩個 PG golden 測試共用的輔助：全新 schema、檔案比對與非決定值檢查。只供 PG 測試使用。
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { Kysely } from "kysely";
import { Pool } from "pg";
import { expect } from "vitest";

import { createDb, destroyDb } from "../../src/db.js";
import { migrateToLatest } from "../../src/migrator.js";
import type { Database } from "../../src/types.js";
import { createTestSchemaName } from "../fixtures/seed.js";
import { loadGoldenRows, type GoldenRows, type LoadOptions } from "./fixture.js";

export interface GoldenSchema {
  /** 帶 search_path 與 TimeZone 的連線字串，供只接收 databaseUrl 的函式使用。 */
  databaseUrl: string;
  db: Kysely<Database>;
  drop(): Promise<void>;
}

/** 建立全新 schema、migrate 到最新並載入列資料。 */
export async function createGoldenSchema(databaseUrl: string, rows: GoldenRows, options: LoadOptions = {}): Promise<GoldenSchema> {
  const schema = createTestSchemaName();
  const admin = new Pool({ connectionString: databaseUrl });
  await admin.query(`create schema ${schema}`);
  const url = new URL(databaseUrl);
  // 日期篩選使用 session 時區，固定為 UTC 才可跨機器重現
  url.searchParams.set("options", `-c search_path=${schema} -c TimeZone=UTC`);
  const db = createDb({ databaseUrl: url.toString() });
  const drop = async () => {
    await destroyDb(db);
    await admin.query(`drop schema if exists ${schema} cascade`);
    await admin.end();
  };
  try {
    await migrateToLatest(db, { schema });
    await loadGoldenRows(db, rows, options);
  } catch (error) {
    await drop();
    throw error;
  }
  return { databaseUrl: url.toString(), db, drop };
}

/**
 * 比對兩次獨立產生的結果與已提交的檔案（逐位元組）。
 * RIFTVERSUS_UPDATE_GOLDEN=1 時改為寫入，但仍先要求兩次產生一致。
 */
export async function verifyGoldenFiles(directory: string, first: ReadonlyMap<string, string>, second: ReadonlyMap<string, string>): Promise<void> {
  expect([...second.keys()]).toEqual([...first.keys()]);
  for (const [file, content] of first) {
    expect(Buffer.from(second.get(file)!).equals(Buffer.from(content)), `${file} 兩次產生結果不同\n${second.get(file)!}`).toBe(true);
  }
  for (const [file, content] of first) {
    const path = join(directory, file);
    if (process.env.RIFTVERSUS_UPDATE_GOLDEN === "1") {
      await writeFile(path, content, "utf8");
      continue;
    }
    const committed = await readFile(path);
    // 先比文字以取得可讀的差異，再比位元組
    expect(content, file).toBe(committed.toString("utf8"));
    expect(committed.equals(Buffer.from(content)), file).toBe(true);
  }
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu;
const TIMESTAMP = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})/gu;
const DATE = /\d{4}-\d{2}-\d{2}/gu;

/** 展開輸出中的 cursor（base64url JSON），使其中的識別值與時間也受檢查。 */
function withDecodedCursors(content: string): string {
  const cursors = [...content.matchAll(/"(?:nextCursor|cursor)": "([A-Za-z0-9_-]+)"/gu)];
  return [content, ...cursors.map((match) => Buffer.from(match[1]!, "base64url").toString("utf8"))].join("\n");
}

/**
 * 輸出中的 UUID 與時間只能來自 fixture 常數。
 * extraInputs 是非 DB 的固定輸入（案例查詢、reviewed JSON），其中的值也算常數。
 */
export function assertOnlyFixtureValues(outputs: ReadonlyMap<string, string>, fixtures: readonly GoldenRows[], extraInputs: readonly unknown[] = []): void {
  const constants = JSON.stringify([...fixtures, ...extraInputs]);
  const inputs = withDecodedCursors(constants);
  const uuids = new Set([...inputs.matchAll(UUID)].map((match) => match[0].toLowerCase()));
  // 輸出是毫秒精度的 ISO 文字，fixture 的 6 位小數以截斷方式對齊
  const timestamps = new Set([...inputs.matchAll(TIMESTAMP)].map((match) => new Date(match[0]).toISOString()));
  // 1970-01-01 是 getDatasetStatus 沒有任何覆蓋日期時的程式常數
  const dates = new Set(["1970-01-01", ...[...inputs.matchAll(DATE)].map((match) => match[0])]);
  for (const [file, content] of outputs) {
    const text = withDecodedCursors(content);
    expect([...text.matchAll(UUID)].map((match) => match[0].toLowerCase()).filter((value) => !uuids.has(value)), `${file} 出現 fixture 以外的 UUID`).toEqual([]);
    expect([...text.matchAll(TIMESTAMP)].map((match) => match[0]).filter((value) => !timestamps.has(value)), `${file} 出現 fixture 以外的時間`).toEqual([]);
    expect([...text.matchAll(DATE)].map((match) => match[0]).filter((value) => !dates.has(value)), `${file} 出現 fixture 以外的日期`).toEqual([]);
  }
}
