// archival acceptance 的指令入口：唯讀開啟 SQLite canonical，不需要任何 PostgreSQL 服務（R-DATA-43）。
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import type { CanonicalReader } from "@riftversus/database";
import { createSqliteCanonicalRepository, createSqliteDb, finalizeSingleFile, loadLegacyRows, migrateSqliteToLatest, type LegacyRows } from "@riftversus/database/sqlite";
import { createFilesystemObjectStore, type ObjectStore } from "@riftversus/sync";

import { verifyAcceptanceSnapshot, type AcceptanceEvaluation, type AcceptanceVerificationDependencies } from "./acceptance.js";
import { loadArchivalAcceptanceConfig, type ArchivalAcceptanceConfig } from "./archival-acceptance-config.js";
import { generateCanonicalAvatar } from "./avatar.js";

/** 判定所依據的輸入；synthetic 的通過結果不是真實 gen-4 的 archival 證據。 */
export interface ArchivalAcceptanceInput {
  kind: ArchivalAcceptanceConfig["kind"];
  /** 實際開啟的 SQLite 檔；synthetic 模式是由 fixture 重建的暫存檔，不能當作 checkpoint 識別。 */
  canonicalSha256: string;
  snapshotSha256: string;
}

/** 設定或開檔失敗時沒有 input。 */
export type ArchivalAcceptanceResult = AcceptanceEvaluation & { input?: ArchivalAcceptanceInput };

export function archivalVerificationDependencies(
  canonical: CanonicalReader,
  store: ObjectStore,
  settings: Pick<AcceptanceVerificationDependencies, "approvedLeaguepediaEndpoint" | "maxRawObjectBytes">,
): AcceptanceVerificationDependencies {
  return {
    approvedLeaguepediaEndpoint: settings.approvedLeaguepediaEndpoint,
    maxRawObjectBytes: settings.maxRawObjectBytes,
    maxMediaObjectBytes: 10_000_000,
    compare: (query) => canonical.compareHeadToHead(query),
    getRawObject: (key) => store.get(key),
    getSourceMetadata: (key) => canonical.findSourceObjectMetadataByKey(key),
    getDatasetEvidence: (version, ids) => canonical.findAcceptanceDatasetEvidence(version, ids),
    getMediaMetadata: (key) => canonical.findMediaObjectMetadataByKey(key),
    getAvatarIdentity: (kind, id) => canonical.getAvatarIdentity(kind, id),
    generateAvatar: generateCanonicalAvatar,
  };
}

async function fileSha256(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** 以 synthetic fixture 的列建立單一 SQLite 檔；不配置 public ID（fixture 自帶）。 */
async function buildSyntheticCanonical(path: string, rowsPath: string): Promise<void> {
  const rows = JSON.parse(await readFile(rowsPath, "utf8")) as LegacyRows;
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

async function verifyArchive(config: ArchivalAcceptanceConfig, canonicalPath: string): Promise<ArchivalAcceptanceResult> {
  // object store 讀取時會建立不存在的根目錄，因此先確認目錄存在
  if (!(await stat(config.objectsDirectory)).isDirectory()) throw new Error(`Objects path is not a directory: ${config.objectsDirectory}`);
  // 有 -wal 時主檔的 checksum 不代表實際內容
  if (existsSync(`${canonicalPath}-wal`)) throw new Error("Canonical SQLite file has a -wal sidecar; finalize it into a single file first.");
  const snapshotBytes = await readFile(config.snapshotPath);
  const input: ArchivalAcceptanceInput = {
    kind: config.kind,
    canonicalSha256: await fileSha256(canonicalPath),
    snapshotSha256: createHash("sha256").update(snapshotBytes).digest("hex"),
  };
  const snapshot: unknown = JSON.parse(snapshotBytes.toString("utf8"));
  const canonical = createSqliteCanonicalRepository({ path: canonicalPath, mode: "readonly" });
  try {
    const dependencies = archivalVerificationDependencies(canonical, createFilesystemObjectStore(config.objectsDirectory), config);
    return { ...await verifyAcceptanceSnapshot(snapshot, dependencies), input };
  } finally {
    await canonical.close();
  }
}

/** fixtureDirectory 只供測試以竄改過的 fixture 副本執行 synthetic 模式。 */
export async function runDataAcceptanceCheck(
  argv: string[],
  env: Record<string, string | undefined>,
  fixtureDirectory?: string,
): Promise<ArchivalAcceptanceResult> {
  try {
    const config = await loadArchivalAcceptanceConfig(argv, env, fixtureDirectory);
    if (config.kind === "gen-4") return await verifyArchive(config, config.canonicalPath);
    const directory = await mkdtemp(join(tmpdir(), "riftversus-archival-"));
    try {
      const canonicalPath = join(directory, "canonical.sqlite");
      await buildSyntheticCanonical(canonicalPath, config.rowsPath);
      return await verifyArchive(config, canonicalPath);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  } catch (error) {
    return { status: "blocked", blockers: [`Acceptance runtime configuration or dependency failed: ${error instanceof Error ? error.message : String(error)}`] };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void runDataAcceptanceCheck(process.argv.slice(2), process.env).then(result => {
    console.log(JSON.stringify(result));
    if (result.status !== "ready") process.exitCode = 1;
  }).catch((error: unknown) => { console.error(error); process.exitCode = 1; });
}
