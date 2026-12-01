// parity（R-DATA-42 全部子項；P1 計畫任務 9 步驟 4）。前提：import-postgres 已在同一個 PG staging DB 完成，
// PG 仍保持匯入時凍結的基準。輸出機器可讀的報告，每一項都有通過／失敗與差異位置。
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, lstat, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { createDb } from "@riftversus/database";
import { createSqliteCanonicalRepository, fold } from "@riftversus/database/sqlite";

import { renderMediaCredits } from "../media-credits.js";
import { verifyPublicSnapshot } from "../export-snapshot.js";
import { SiteManifestSchema } from "../site-bundle.js";
import { runDataCommand, type DataCommandResult } from "./data-command.js";
import { pinnedReviewedSnapshot } from "./gen4-input.js";
import { CANONICAL_FILE, IMPORT_REPORT_FILE, OBJECTS_DIRECTORY, type ImportReport, type LegacySource } from "./import-postgres.js";
import { compareLinkResolution, verifyUuidFallback } from "./link-parity.js";
import { diffTables, foldColumns, tableDigests } from "./normalize.js";
import { collectObjectReferences, describeReconciliation, loadObjectAllowlist, reconcileObjects } from "./objects.js";
import { readPostgresCanonical } from "./postgres-rows.js";
import { readSqliteCanonical } from "./sqlite-rows.js";

export const PARITY_BASE_PATH = "/RiftVersus/";

export interface ParityOptions {
  source: LegacySource;
  imported: string;
  databaseUrl: string;
  leaguepediaEndpoint: string;
  reviewed?: string;
  /** --source checkpoint：同一份 checkpoint 的 Pages site-manifest.json */
  pagesManifest?: string;
  allowlistPath?: string;
}

/** 只供測試在匯出之後製造差異；CLI 不提供。 */
export interface ParityHooks {
  afterExport?(engine: "postgres" | "sqlite", directory: string): Promise<void>;
  afterCleanExport?(directory: string): Promise<void>;
}

export interface ParityItem {
  status: "passed" | "failed";
  differences: string[];
  [detail: string]: unknown;
}

export interface ParityReport {
  status: "passed" | "failed";
  source: LegacySource;
  input: { checkpointId: string; sequence: number; manifestSha256: string; databaseDumpSha256: string; sqliteSha256: string };
  reviewed: { path: string; sha256: string };
  basePath: string;
  items: {
    export: ParityItem;
    tables: ParityItem;
    columnMapping: ParityItem;
    publicIds: ParityItem;
    objects: ParityItem;
    cleanDirectory: ParityItem;
  };
}

const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const item = (differences: string[], details: Record<string, unknown> = {}): ParityItem => ({ status: differences.length === 0 ? "passed" : "failed", differences, ...details });

/**
 * parity 的結論只對「單一主檔」成立：有 sidecar 或 WAL 時，連線讀到的內容與主檔（報告的 sha256、
 * 乾淨目錄的複本）可能不同。只讀檔案位元組、不開啟資料庫，回傳主檔 sha256。
 */
async function singleFileSha256(path: string): Promise<string> {
  // symlink 的 sidecar 位於目標檔旁邊，下面的檢查看不到
  if (!(await lstat(path)).isFile()) throw new Error(`Canonical SQLite path is not a regular file: ${path}`);
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    if (existsSync(`${path}${suffix}`)) throw new Error(`Canonical SQLite file has a ${suffix} sidecar; parity only judges the finalized single file: ${path}`);
  }
  const bytes = await readFile(path);
  if (bytes.subarray(0, 16).toString("latin1") !== "SQLite format 3\u0000") throw new Error(`Not a SQLite database file: ${path}`);
  // 檔頭位移 18／19 是寫入／讀取格式版本：1 為 rollback journal，2 為 WAL
  if (bytes[18] !== 1 || bytes[19] !== 1) throw new Error(`Canonical SQLite journal mode is WAL, not a finalized single file: ${path}`);
  return sha256(bytes);
}

function commandFailure(label: string, result: DataCommandResult): string {
  const output = `${result.stdout.trim()}\n${result.stderr.trim()}`.trim();
  return `${label} exited with ${String(result.code)}: ${output.slice(-2000)}`;
}

function snapshotIdOf(result: DataCommandResult): string | null {
  const json = result.json as { snapshotId?: unknown } | null;
  return result.code === 0 && typeof json?.snapshotId === "string" ? json.snapshotId : null;
}

export async function runParity(options: ParityOptions, hooks: ParityHooks = {}): Promise<ParityReport> {
  const imported = resolve(options.imported);
  const importReport = JSON.parse(await readFile(join(imported, IMPORT_REPORT_FILE), "utf8")) as ImportReport;
  if (importReport.status !== "imported" || importReport.baseline === undefined || importReport.sqlite === undefined) throw new Error("parity requires a successful import-postgres report.");
  if (importReport.source !== options.source) throw new Error(`parity --source ${options.source} does not match the import source ${importReport.source}.`);
  if (options.source === "checkpoint" && options.pagesManifest === undefined) throw new Error("parity --source checkpoint requires --pages-manifest (site-manifest.json of the Pages site built from the same checkpoint).");
  const canonicalPath = join(imported, CANONICAL_FILE);
  const objectsRoot = join(imported, OBJECTS_DIRECTORY);
  const reviewedPath = resolve(options.reviewed ?? pinnedReviewedSnapshot);
  const allowlist = await loadObjectAllowlist(options.allowlistPath);
  const sqliteSha256 = await singleFileSha256(canonicalPath);
  if (sqliteSha256 !== importReport.sqlite.sha256) {
    throw new Error(`Canonical SQLite file sha256 ${sqliteSha256} does not match the sha256 recorded in ${IMPORT_REPORT_FILE} (${importReport.sqlite.sha256}).`);
  }
  const work = await mkdtemp(join(tmpdir(), "riftversus-parity-"));
  const db = createDb({ databaseUrl: options.databaseUrl });
  try {
    const report: ParityReport = {
      status: "failed", source: options.source,
      input: { checkpointId: importReport.input.checkpointId, sequence: importReport.input.sequence, manifestSha256: importReport.input.manifestSha256,
        databaseDumpSha256: importReport.input.databaseDumpSha256, sqliteSha256 },
      reviewed: { path: reviewedPath, sha256: sha256(await readFile(reviewedPath)) },
      basePath: PARITY_BASE_PATH,
      items: {} as ParityReport["items"],
    };
    const baseline = JSON.stringify(importReport.baseline);
    const postgres = await readPostgresCanonical(db);
    const sqlite = await readSqliteCanonical(canonicalPath);

    // 1. 匯出比對：PG 路徑（legacy）與 SQLite 路徑，相同 basePath 與同一個 build 的 exporter
    {
      const differences: string[] = [];
      if (JSON.stringify(tableDigests(postgres.tables)) !== baseline) differences.push("PostgreSQL staging tables no longer match the frozen import baseline");
      const pgDirectory = join(work, "export-postgres");
      const sqliteDirectory = join(work, "export-sqlite");
      const pgExport = await runDataCommand(["snapshot", "export", pgDirectory], { DATABASE_URL: options.databaseUrl, OBJECT_STORE_DIR: objectsRoot, PUBLIC_BASE_PATH: PARITY_BASE_PATH });
      if (pgExport.code !== 0) differences.push(commandFailure("PostgreSQL snapshot export", pgExport));
      else await hooks.afterExport?.("postgres", pgDirectory);
      // ensurePublicIds 在基準完整時不得寫入
      if (JSON.stringify(tableDigests((await readPostgresCanonical(db)).tables)) !== baseline) differences.push("PostgreSQL tables changed during the legacy export (ensurePublicIds wrote rows)");
      const sqliteExport = await runDataCommand(["snapshot", "export", sqliteDirectory], { CANONICAL_SQLITE_PATH: canonicalPath, OBJECT_STORE_DIR: objectsRoot, PUBLIC_BASE_PATH: PARITY_BASE_PATH });
      if (sqliteExport.code !== 0) differences.push(commandFailure("SQLite snapshot export", sqliteExport));
      else await hooks.afterExport?.("sqlite", sqliteDirectory);
      const postgresSnapshotId = snapshotIdOf(pgExport);
      const sqliteSnapshotId = snapshotIdOf(sqliteExport);
      if (postgresSnapshotId !== null && sqliteSnapshotId !== null && postgresSnapshotId !== sqliteSnapshotId) differences.push(`snapshotId ${postgresSnapshotId} (PostgreSQL) != ${sqliteSnapshotId} (SQLite)`);
      let reference: Record<string, unknown>;
      if (options.source === "checkpoint") {
        const pages = SiteManifestSchema.parse(JSON.parse(await readFile(resolve(options.pagesManifest!), "utf8")));
        reference = { kind: "pages", siteId: pages.siteId, checkpointId: pages.checkpointId, snapshotId: pages.snapshotId };
        if (pages.checkpointId !== importReport.input.checkpointId) differences.push(`Pages site ${pages.siteId} was built from ${pages.checkpointId}, not ${importReport.input.checkpointId}`);
        if (pages.snapshotId !== sqliteSnapshotId) differences.push(`snapshotId ${String(sqliteSnapshotId)} (SQLite) != ${pages.snapshotId} (Pages ${pages.siteId})`);
      } else {
        // R-DATA-46 第 1 步：local 輸入的基準是 legacy 路徑對同一份 DB 的匯出
        reference = { kind: "legacy-export", snapshotId: postgresSnapshotId };
      }
      report.items.export = item(differences, { postgresSnapshotId, sqliteSnapshotId, reference });

      // 4. public ID 與連結解析（需要兩邊的匯出）
      const publicDifferences: string[] = [];
      for (const table of ["entity_public_ids", "team_era_public_ids"] as const) {
        publicDifferences.push(...diffTables(postgres.tables.find((entry) => entry.table === table)!, sqlite.tables.find((entry) => entry.table === table)!));
        if (postgres.tables.find((entry) => entry.table === table)!.sha256 !== importReport.baseline[table]?.sha256) publicDifferences.push(`${table} no longer matches the import baseline`);
      }
      let links: unknown = null;
      let fallback: unknown = null;
      if (pgExport.code === 0 && sqliteExport.code === 0) {
        const linkResult = await compareLinkResolution(pgDirectory, sqliteDirectory);
        links = { cases: linkResult.cases };
        publicDifferences.push(...linkResult.differences);
        const fallbackResult = await verifyUuidFallback(sqliteDirectory, join(work, "uuid-fallback"));
        fallback = { subject: fallbackResult.subject, status: fallbackResult.status };
        publicDifferences.push(...fallbackResult.differences);
      } else {
        publicDifferences.push("link resolution could not run because an export failed");
      }
      report.items.publicIds = item(publicDifferences, { links, uuidFallback: fallback });

      // 6. 乾淨目錄驗收（credits 需要 PG 匯出作為對照）
      report.items.cleanDirectory = await cleanDirectoryAcceptance({
        canonicalPath, objectsRoot, work, reviewedPath, endpoint: options.leaguepediaEndpoint,
        postgresCredits: pgExport.code === 0 ? join(pgDirectory, "presentation", "image-credits.html") : null,
      }, hooks);
    }

    // 2. 逐表比對
    {
      const differences: string[] = [];
      const tables: Record<string, unknown> = {};
      for (const expected of postgres.tables) {
        const actual = sqlite.tables.find((entry) => entry.table === expected.table)!;
        differences.push(...diffTables(expected, actual));
        tables[expected.table] = { rows: { postgres: expected.count, sqlite: actual.count }, sha256: { postgres: expected.sha256, sqlite: actual.sha256 } };
      }
      report.items.tables = item(differences, { tables });
    }

    // 3. 欄位映射表：fold、授權列 historical、reservation 表為空
    {
      const differences: string[] = [];
      for (const { table, column, source } of foldColumns) {
        for (const row of sqlite.raw[table]) {
          const value = row[source];
          const expected = value === null ? null : fold(String(value));
          if (row[column] !== expected) differences.push(`${table} ${String(row.id)}: ${column} is not fold(${source})`);
        }
      }
      for (const row of sqlite.raw.fact_mutation_authorizations) {
        if (row.state !== "historical") differences.push(`fact_mutation_authorizations ${String(row.id)}: state ${String(row.state)} is not historical`);
      }
      for (const [table, count] of Object.entries(sqlite.reservations)) if (count !== 0) differences.push(`${table} has ${count} rows; it must be empty`);
      report.items.columnMapping = item(differences, { authorizations: sqlite.raw.fact_mutation_authorizations.length, reservations: sqlite.reservations });
    }

    // 5. 物件：雙向對帳
    {
      const { references, conflicts } = collectObjectReferences(sqlite.raw);
      const result = await reconcileObjects({ references, conflicts, root: objectsRoot, allowlist });
      report.items.objects = item(describeReconciliation(result), { references: references.length, orphans: result.orphans, allowlisted: result.allowlisted });
    }

    // 比對期間主檔被改動或出現 sidecar 時，各項讀到的不一定是同一份內容
    const finalSha256 = await singleFileSha256(canonicalPath);
    if (finalSha256 !== sqliteSha256) throw new Error(`Canonical SQLite file changed while parity was running (sha256 ${sqliteSha256} became ${finalSha256}); rerun on a stable copy.`);

    const items = report.items;
    report.items = { export: items.export, tables: items.tables, columnMapping: items.columnMapping, publicIds: items.publicIds, objects: items.objects, cleanDirectory: items.cleanDirectory };
    report.status = Object.values(report.items).every((entry) => entry.status === "passed") ? "passed" : "failed";
    return report;
  } finally {
    await db.destroy();
    await rm(work, { recursive: true, force: true });
  }
}

interface CleanDirectoryInput {
  canonicalPath: string;
  objectsRoot: string;
  work: string;
  reviewedPath: string;
  endpoint: string;
  postgresCredits: string | null;
}

/** 新的空目錄只放入 SQLite 檔與 objects/（一律真複製），依序 export → verify → acceptance → credits。 */
async function cleanDirectoryAcceptance(input: CleanDirectoryInput, hooks: ParityHooks): Promise<ParityItem> {
  const differences: string[] = [];
  const clean = join(input.work, "clean");
  await mkdir(clean);
  await cp(input.canonicalPath, join(clean, CANONICAL_FILE));
  await cp(input.objectsRoot, join(clean, OBJECTS_DIRECTORY), { recursive: true });
  const env = { CANONICAL_SQLITE_PATH: join(clean, CANONICAL_FILE), OBJECT_STORE_DIR: join(clean, OBJECTS_DIRECTORY) };
  const publicDirectory = join(clean, "public");
  const exported = await runDataCommand(["snapshot", "export", publicDirectory], { ...env, PUBLIC_BASE_PATH: PARITY_BASE_PATH });
  const steps: Record<string, unknown> = { export: exported.json };
  if (exported.code !== 0) {
    differences.push(commandFailure("clean-directory snapshot export", exported));
    return item(differences, { steps });
  }
  await hooks.afterCleanExport?.(publicDirectory);
  const verified = await runDataCommand(["snapshot", "verify", publicDirectory], {});
  steps.verify = verified.json;
  if (verified.code !== 0) differences.push(commandFailure("clean-directory snapshot verify", verified));
  const acceptance = await runDataCommand(["acceptance"], { ...env, PUBLIC_SNAPSHOT_DIR: publicDirectory, LEAGUEPEDIA_ENDPOINT: input.endpoint, REVIEWED_ACCEPTANCE_PATH: input.reviewedPath });
  steps.acceptance = acceptance.json;
  if (acceptance.code !== 0 || (acceptance.json as { status?: unknown } | null)?.status !== "ready") differences.push(commandFailure("clean-directory current snapshot acceptance", acceptance));
  // credits：與 PG 路徑逐位元組相等，且等於 renderMediaCredits 的輸出
  try {
    const credits = await readFile(join(publicDirectory, "presentation", "image-credits.html"));
    if (input.postgresCredits === null) differences.push("credits: the PostgreSQL export is unavailable for comparison");
    else if (!credits.equals(await readFile(input.postgresCredits))) differences.push("credits: presentation/image-credits.html differs from the PostgreSQL export");
    // projection 取自 canonical（與 exportPublicSnapshot 相同的順序），mediaUrl 取自匯出成品
    const snapshot = await verifyPublicSnapshot(publicDirectory);
    const mediaUrls = new Map(snapshot.entities.map((entity) => [`${entity.id}:${entity.teamEraId ?? ""}`, entity.mediaUrl]));
    const canonical = createSqliteCanonicalRepository({ path: env.CANONICAL_SQLITE_PATH, mode: "readonly" });
    let projection;
    try { projection = await canonical.exportSnapshotFacts(); } finally { await canonical.close(); }
    for (const entity of projection.entities) entity.mediaUrl = mediaUrls.get(`${entity.id}:${entity.teamEraId ?? ""}`) ?? entity.mediaUrl;
    if (credits.toString("utf8") !== renderMediaCredits(projection, PARITY_BASE_PATH)) differences.push("credits: presentation/image-credits.html differs from renderMediaCredits(projection, basePath)");
    steps.creditsSha256 = sha256(credits);
  } catch (error) {
    differences.push(`credits: ${error instanceof Error ? error.message : String(error)}`);
  }
  return item(differences, { steps });
}
