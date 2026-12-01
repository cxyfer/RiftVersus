// import-postgres（R-DATA-41；P1 計畫任務 9 步驟 3）：PG 17 還原 dump → migrate 到 014 → 凍結基準 →
// 單一交易複製 21 張表到 SQLite → putImmutable 物件 → 雙向對帳 → 媒體驗證與補取 → finalizeSingleFile。
// 基準凍結後不在 PG 寫入任何東西（含 ensurePublicIds）；public ID 缺漏視為輸入差異，停止並回報。
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import { createDb, createMigrator, migrateToLatest } from "@riftversus/database";
import { createSqliteDb, finalizeSingleFile, loadLegacyRows, migrateSqliteToLatest } from "@riftversus/database/sqlite";
import { createFilesystemObjectStore } from "@riftversus/sync";
import type { Kysely } from "kysely";
import type { SqliteSchema } from "@riftversus/database/sqlite";

import { restoreCheckpointObjects, verifyCheckpoint } from "../checkpoint.js";
import { restoreDatabase } from "../postgres-checkpoint.js";
import type { ReleaseStore } from "../release-store.js";
import { assertGen4DatasetVersion } from "./gen4-input.js";
import { verifyAndRecoverMedia, type MediaAssetRecord } from "./media-fallback.js";
import { tableDigests, type TableDigest } from "./normalize.js";
import { collectObjectReferences, describeReconciliation, loadObjectAllowlist, reconcileObjects, type ObjectReconciliation } from "./objects.js";
import { appliedMigrations, missingPublicIds, readPostgresCanonical } from "./postgres-rows.js";

export const CANONICAL_FILE = "canonical.sqlite";
export const OBJECTS_DIRECTORY = "objects";
export const IMPORT_REPORT_FILE = "import-report.json";

export type LegacySource = "checkpoint" | "local";

export interface ImportOptions {
  source: LegacySource;
  /** checkpoint 格式的目錄（manifest.json、database.dump、objects/）；local 為已驗證本機 DB 以 checkpoint pack 打包的封存 */
  input: string;
  out: string;
  databaseUrl: string;
  allowlistPath?: string;
  /** 設定時執行 gen-4 輸入檢查 */
  archivalSnapshot?: string;
  /** 只在需要補取審閱媒體時呼叫 */
  releaseStore: () => ReleaseStore;
}

export interface ImportedObject {
  key: string;
  checksum: string;
  origin: "input" | "media-release";
  releaseTag?: string;
}

export interface ImportReport {
  status: "imported" | "failed";
  source: LegacySource;
  input: { checkpointId: string; sequence: number; parent: string | null; manifestSha256: string; databaseDumpSha256: string };
  migrations?: { beforeLatest: string | null; afterLatest: string | null; applied: string[] };
  baseline?: Record<string, TableDigest>;
  missingPublicIds?: { entities: string[]; teamEras: string[] };
  sqlite?: { file: string; sha256: string; byteSize: number };
  objects?: ImportedObject[];
  allowlisted?: ObjectReconciliation["allowlisted"];
  orphans?: ObjectReconciliation["orphans"];
  gen4?: { datasetVersion: string; snapshot: string };
  postgresUnchanged?: boolean;
  error?: string;
}

export class ImportFailure extends Error {
  override name = "ImportFailure";
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function mediaRecords(rows: { media_assets: readonly Record<string, unknown>[]; media_objects: readonly Record<string, unknown>[] }): MediaAssetRecord[] {
  const objects = new Map(rows.media_objects.map((row) => [String(row.object_key), row]));
  return rows.media_assets.map((asset) => {
    const object = objects.get(String(asset.object_key));
    if (object === undefined) throw new ImportFailure(`media_assets ${String(asset.id)} references a missing media_objects row ${String(asset.object_key)}.`);
    return {
      assetId: String(asset.id), objectKey: String(asset.object_key), checksum: String(object.checksum), byteSize: Number(object.byte_size),
      contentType: String(object.content_type), sourceUrl: String(asset.source_url),
      rightsBasis: asset.rights_basis === null ? null : String(asset.rights_basis), isCurrent: asset.is_current === true || asset.is_current === 1,
    };
  });
}

/**
 * 以非 recursive 的 mkdir 原子取得 --out 的所有權。沒有取得時直接拋錯：目錄屬於別的執行，
 * 不得清理或寫入任何東西。
 */
async function claimOutput(out: string): Promise<void> {
  await mkdir(dirname(out), { recursive: true });
  try {
    await mkdir(out);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new ImportFailure(`Import output directory already exists: ${out}`);
    throw error;
  }
}

/** 只能寫入已由 claimOutput 取得的目錄。 */
async function writeReport(out: string, report: ImportReport): Promise<void> {
  await writeFile(join(out, IMPORT_REPORT_FILE), `${JSON.stringify(report, null, 2)}\n`);
}

export async function importPostgres(options: ImportOptions): Promise<ImportReport> {
  const input = resolve(options.input);
  const out = resolve(options.out);
  if (existsSync(out)) throw new ImportFailure(`Import output directory already exists: ${out}`);
  const allowlist = await loadObjectAllowlist(options.allowlistPath);
  const manifest = await verifyCheckpoint(input);
  const report: ImportReport = {
    status: "failed", source: options.source,
    input: {
      checkpointId: manifest.id, sequence: manifest.sequence, parent: manifest.parent,
      manifestSha256: sha256(await readFile(join(input, "manifest.json"))), databaseDumpSha256: manifest.databaseDump.checksum,
    },
  };
  const canonicalPath = join(out, CANONICAL_FILE);
  let writer: Kysely<SqliteSchema> | undefined;
  await claimOutput(out);
  const db = createDb({ databaseUrl: options.databaseUrl });
  try {
    // 第 1 小步：空的 PG 17 還原 dump，再 migrate 到最終狀態
    await restoreDatabase(options.databaseUrl, input);
    const before = await appliedMigrations(db);
    await migrateToLatest(db);
    const pending = (await createMigrator(db).getMigrations()).filter((migration) => migration.executedAt === undefined);
    if (pending.length > 0) throw new ImportFailure(`PostgreSQL migrations are still pending: ${pending.map((migration) => migration.name).join(", ")}`);
    const after = await appliedMigrations(db);
    report.migrations = { beforeLatest: before.at(-1) ?? null, afterLatest: after.at(-1) ?? null, applied: after.filter((name) => !before.includes(name)) };

    // 第 2 小步：凍結基準；之後不得在 PG 寫入
    const postgres = await readPostgresCanonical(db);
    report.baseline = tableDigests(postgres.tables);
    const gaps = missingPublicIds(postgres.rows);
    if (gaps.entities.length > 0 || gaps.teamEras.length > 0) {
      report.missingPublicIds = gaps;
      throw new ImportFailure(`Input is missing public IDs (not allocated by the importer): entities [${gaps.entities.join(", ")}], team eras [${gaps.teamEras.join(", ")}].`);
    }

    // 第 3 小步：單一 historical 交易複製 21 張表（defer_foreign_keys 與 foreign_key_check 由 loadLegacyRows 執行）
    writer = createSqliteDb({ path: canonicalPath, mode: "writer" });
    await migrateSqliteToLatest(writer);
    await loadLegacyRows(writer, postgres.rows);

    // 第 4 小步：遷移輸入的所有物件經 putImmutable 寫入（含 metadata.json）
    const objectsRoot = join(out, OBJECTS_DIRECTORY);
    const store = createFilesystemObjectStore(objectsRoot);
    await restoreCheckpointObjects(input, store);

    // 第 5 小步：雙向對帳；缺少的審閱媒體留給第 6 小步
    const { references, conflicts } = collectObjectReferences(postgres.rows);
    const media = mediaRecords(postgres.rows);
    const recoverable = new Set(media.filter((record) => record.rightsBasis !== null).map((record) => record.objectKey));
    const preliminary = await reconcileObjects({ references, conflicts, root: objectsRoot, allowlist });
    report.orphans = preliminary.orphans;
    report.allowlisted = preliminary.allowlisted;
    const blocking = describeReconciliation({ ...preliminary, missing: preliminary.missing.filter((key) => !recoverable.has(key)) });
    if (blocking.length > 0) throw new ImportFailure(`Object reconciliation failed:\n- ${blocking.join("\n- ")}`);

    // 第 6 小步：驗證被引用的媒體並補取缺少的審閱媒體，之後重跑對帳
    const recovery = await verifyAndRecoverMedia({
      media, store, releaseStore: options.releaseStore,
      sources: postgres.rows.source_objects.map((row) => ({ sourceKey: String(row.source_key), objectKey: String(row.object_key) })),
    });
    const final = await reconcileObjects({ references, conflicts, root: objectsRoot, allowlist });
    report.orphans = final.orphans;
    report.allowlisted = final.allowlisted;
    if (!final.ok) throw new ImportFailure(`Object reconciliation failed after media recovery:\n- ${describeReconciliation(final).join("\n- ")}`);
    const recovered = new Map(recovery.recovered.map((item) => [item.key, item.releaseTag]));
    report.objects = references.map((reference) => ({
      key: reference.key, checksum: reference.checksum,
      ...(recovered.has(reference.key) ? { origin: "media-release" as const, releaseTag: recovered.get(reference.key)! } : { origin: "input" as const }),
    }));

    // 收尾：切回單一檔案（integrity_check、foreign_key_check），之後才計算 sha256
    const finalizing = writer;
    writer = undefined;
    await finalizeSingleFile(finalizing);
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      if (existsSync(`${canonicalPath}${suffix}`)) throw new ImportFailure(`Finalized SQLite file still has a ${suffix} sidecar.`);
    }
    const bytes = await readFile(canonicalPath);
    report.sqlite = { file: CANONICAL_FILE, sha256: sha256(bytes), byteSize: (await stat(canonicalPath)).size };

    if (options.archivalSnapshot !== undefined) {
      const checked = await assertGen4DatasetVersion(canonicalPath, options.archivalSnapshot);
      report.gen4 = { datasetVersion: checked.datasetVersion, snapshot: resolve(options.archivalSnapshot) };
    }
    const now = tableDigests((await readPostgresCanonical(db)).tables);
    report.postgresUnchanged = JSON.stringify(now) === JSON.stringify(report.baseline);
    if (!report.postgresUnchanged) throw new ImportFailure("PostgreSQL staging tables changed after the baseline was frozen.");
    report.status = "imported";
    await writeReport(out, report);
    return report;
  } catch (error) {
    report.error = error instanceof Error ? error.message : String(error);
    if (writer !== undefined) await writer.destroy().catch(() => undefined);
    // 失敗的轉換結果不得留下可被誤用的 SQLite 檔；報告與 objects/ 保留供診斷
    for (const suffix of ["", "-wal", "-shm", "-journal"]) await rm(`${canonicalPath}${suffix}`, { force: true });
    delete report.sqlite;
    await writeReport(out, report);
    throw error;
  } finally {
    await db.destroy();
  }
}
