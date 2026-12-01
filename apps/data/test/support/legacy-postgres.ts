// legacy 測試（需要 PG 17）的共用輔助：DB 重建、列插入、checkpoint 打包與 CLI 子行程。只供 legacy-*.integration.test.ts 使用。
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { createDb, type Database } from "@riftversus/database";
import { createSqliteDb, finalizeSingleFile, loadLegacyRows, migrateSqliteToLatest, type LegacyRows } from "@riftversus/database/sqlite";
import { createFilesystemObjectStore } from "@riftversus/sync";
import { sql, type Kysely } from "kysely";

import { createCheckpoint, type CheckpointObjectInput } from "../../src/checkpoint.js";
import { dumpDatabase } from "../../src/postgres-checkpoint.js";

export const repositoryRoot = fileURLToPath(new URL("../../../../", import.meta.url));
export const legacyCli = join(repositoryRoot, "apps/data/dist/legacy/cli.js");
export const goldenObjects = join(repositoryRoot, "packages/database/test/golden/objects");
export const goldenReviewed = join(repositoryRoot, "apps/data/test/golden/current-reviewed.json");
export const syntheticFixture = join(repositoryRoot, "data/fixtures/archival-gen4-synthetic");
export const approvedEndpoint = "https://lol.fandom.com/api.php";

/** 共用的 CHECKPOINT_TEST_* DB 可能留有其他測試的資料：刪除所有非系統 schema，再建立空的 public。 */
export async function resetDatabase(databaseUrl: string): Promise<void> {
  const db = createDb({ databaseUrl });
  try {
    const schemas = (await sql<{ nspname: string }>`
      select nspname from pg_namespace
      where nspname not in ('pg_catalog', 'information_schema') and nspname not like 'pg\\_toast%' and nspname not like 'pg\\_temp%'`.execute(db)).rows;
    for (const { nspname } of schemas) await sql`drop schema ${sql.id(nspname)} cascade`.execute(db);
    await sql`create schema public`.execute(db);
  } finally {
    await db.destroy();
  }
}

export interface InsertOptions {
  /** 只插入目前 schema 存在的表與欄位（舊 migration 狀態的 fixture） */
  existingOnly?: boolean;
  transform?: (table: string, row: Record<string, unknown>) => Record<string, unknown>;
}

const insertOrder = [
  "entities", "entity_aliases", "team_eras", "entity_public_ids", "team_era_public_ids", "media_objects", "media_assets",
  "tournaments", "sync_runs", "source_objects", "override_applications", "series_facts", "game_facts", "game_players",
  "team_region_history", "source_cursors", "dataset_versions", "coverage_status", "override_application_runs",
  "fact_mutation_authorizations", "fact_mutation_audits",
] as const;

/** 以測試用 superuser 直接 INSERT PG 欄位形狀的列（不呼叫 ensurePublicIds）。 */
export async function insertCanonicalRows(db: Kysely<Database>, rows: Readonly<Record<string, readonly Record<string, unknown>[]>>, options: InsertOptions = {}): Promise<void> {
  await db.transaction().execute(async (trx) => {
    const columnsOf = async (table: string) => new Set((await sql<{ column_name: string }>`
      select column_name from information_schema.columns where table_schema = current_schema() and table_name = ${table}`.execute(trx)).rows.map((row) => row.column_name));
    const insert = async (table: string, source: readonly Record<string, unknown>[]) => {
      const columns = await columnsOf(table);
      if (columns.size === 0) {
        if (options.existingOnly) return;
        throw new Error(`table ${table} does not exist`);
      }
      for (const original of source) {
        const row = options.transform?.(table, { ...original }) ?? original;
        const entries = Object.entries(row).filter(([column]) => !options.existingOnly || columns.has(column));
        // audit_id 是 generated always identity
        const overriding = table === "fact_mutation_audits" ? sql`overriding system value` : sql``;
        await sql`insert into ${sql.table(table)} (${sql.join(entries.map(([column]) => sql.ref(column)))}) ${overriding} values (${sql.join(entries.map(([, value]) => sql.val(value)))})`.execute(trx);
      }
    };
    for (const table of insertOrder) {
      // dataset_versions 與 sync_runs 互相引用、PG 的 FK 不可延後：reused run 留到版本之後
      if (table === "sync_runs") { await insert(table, rows.sync_runs!.filter((row) => row.reused_dataset_version_id === null)); continue; }
      await insert(table, rows[table] ?? []);
      if (table === "dataset_versions") await insert("sync_runs", rows.sync_runs!.filter((row) => row.reused_dataset_version_id !== null));
    }
  });
}

/** 以 PG dump 與物件建立 checkpoint 格式的目錄（同 checkpoint pack；可多放未引用的物件）。 */
export async function packCheckpoint(input: { databaseUrl: string; objects: string; directory: string; id: string; extraObjects?: CheckpointObjectInput[] }): Promise<void> {
  const temporary = await mkdtemp(join(tmpdir(), "riftversus-legacy-dump-"));
  const db = createDb({ databaseUrl: input.databaseUrl });
  try {
    const dump = await dumpDatabase(input.databaseUrl, join(temporary, "database.dump"));
    const objects = (await sql<CheckpointObjectInput>`
      select distinct object_key as key, checksum, content_type as "contentType", byte_size::float8 as "byteSize" from source_objects
      union select object_key, checksum, content_type, byte_size::float8 from media_objects order by key`.execute(db)).rows;
    await createCheckpoint({
      directory: input.directory, databaseDump: dump, objects: [...objects, ...(input.extraObjects ?? [])],
      store: createFilesystemObjectStore(input.objects), id: input.id, parentId: null, sequence: 1, codeSha: "a".repeat(40),
    });
  } finally {
    await db.destroy();
    await rm(temporary, { recursive: true, force: true });
  }
}

/** 由 PG 欄位形狀的列寫出單一 SQLite canonical 檔（parity 的竄改案例使用）。 */
export async function writeCanonical(path: string, rows: LegacyRows): Promise<void> {
  const writer = createSqliteDb({ path, mode: "writer" });
  try {
    await migrateSqliteToLatest(writer);
    await loadLegacyRows(writer, rows);
  } catch (error) {
    await writer.destroy();
    throw error;
  }
  await finalizeSingleFile(writer);
}

export interface CliResult { code: number | null; stdout: string; stderr: string; json: unknown }

/** node apps/data/dist/legacy/cli.js；env 明確給定，不繼承呼叫端的 PG 或 token 變數。 */
export function runLegacy(args: readonly string[], env: Record<string, string>): Promise<CliResult> {
  return runNode(legacyCli, args, env);
}

export function runNode(script: string, args: readonly string[], env: Record<string, string>): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    // PATH／LD_LIBRARY_PATH 只用來找到 PG 17 client（pg_dump／pg_restore）
    const inherited = Object.fromEntries((["PATH", "LD_LIBRARY_PATH"] as const).flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]!]])));
    const child = spawn(process.execPath, [script, ...args], { env: { ...inherited, NODE_NO_WARNINGS: "1", ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => {
      let json: unknown = null;
      try { json = JSON.parse(stdout.trim().split("\n").at(-1) ?? ""); } catch { /* 非 JSON 輸出 */ }
      resolve({ code, stdout, stderr, json });
    });
  });
}
