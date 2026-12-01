// successor-check 的輸入與輸入綁定（R-DATA-46「輸入綁定」；P1 計畫任務 10）。不連資料庫：dump 的還原由呼叫端注入。
// 本機封存（backups/pre-cutover-local-<ts>/）的佈局：
//   database/                             本機 DB 與引用物件，checkpoint 格式（data checkpoint pack）
//   reviewed-inputs/<快照>/<override_file>  審閱輸入；同一檔案的不同版本放在不同的快照目錄
// 其他檔案可以一併封存，同樣納入封存 sha256。
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { successorRulesIdentity } from "@riftversus/database/sqlite";
import { createFilesystemObjectStore } from "@riftversus/sync";

import { restoreCheckpointObjects, verifyCheckpoint } from "../checkpoint.js";
import { compareSuccessor, type SuccessorComparison, type SuccessorRows } from "./successor-check.js";

export const ARCHIVE_DATABASE_DIRECTORY = "database";
export const ARCHIVE_REVIEWED_DIRECTORY = "reviewed-inputs";

const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

/**
 * 目錄內容的 sha256：每個一般檔案一行 `<sha256>  <相對路徑>`，依路徑位元組排序後雜湊。
 * 等同 `find . -type f -printf '%P\0' | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum`。
 */
export async function digestDirectory(root: string): Promise<{ sha256: string; files: number }> {
  const files: string[] = [];
  async function visit(prefix: string): Promise<void> {
    for (const name of await readdir(join(root, prefix))) {
      // sha256sum 會跳脫換行與反斜線，這種檔名無法以同一格式重算
      if (/[\n\r\\]/u.test(name)) throw new Error(`Unsupported file name in ${root}: ${JSON.stringify(name)}`);
      const path = prefix === "" ? name : `${prefix}/${name}`;
      const stats = await lstat(join(root, path));
      if (stats.isDirectory()) await visit(path);
      else if (stats.isFile()) files.push(path);
      else throw new Error(`Only regular files and directories are allowed in ${root}: ${path}`);
    }
  }
  if (!(await lstat(root)).isDirectory()) throw new Error(`Not a directory: ${root}`);
  await visit("");
  files.sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
  const hash = createHash("sha256");
  for (const path of files) hash.update(`${sha256(await readFile(join(root, path)))}  ${path}\n`);
  return { sha256: hash.digest("hex"), files: files.length };
}

/** 封存中某一審閱輸入在各快照目錄裡的 checksum（`sha256:<hex>`）；不跟隨 symlink，不接受跳出快照的路徑。 */
export function createReviewedInputLookup(root: string): (overrideFile: string) => Promise<string[]> {
  return async (overrideFile) => {
    const segments = overrideFile.split("/");
    if (segments.some((segment) => segment === "" || segment === "." || segment === ".." || segment.includes("\\") || segment.includes("\0"))) return [];
    let snapshots: string[];
    try {
      snapshots = (await readdir(root)).sort();
    } catch (error) {
      if (isMissing(error)) return [];
      throw error;
    }
    const checksums: string[] = [];
    for (const snapshot of snapshots) {
      let path = join(root, snapshot);
      let found = (await lstat(path)).isDirectory();
      for (const [index, segment] of segments.entries()) {
        if (!found) break;
        path = join(path, segment);
        try {
          const stats = await lstat(path);
          found = index === segments.length - 1 ? stats.isFile() : stats.isDirectory();
        } catch (error) {
          if (!isMissing(error) && (error as NodeJS.ErrnoException).code !== "ENOTDIR") throw error;
          found = false;
        }
      }
      if (found) checksums.push(`sha256:${sha256(await readFile(path))}`);
    }
    return checksums;
  };
}

/** 判定、差異紀錄與核准綁定的輸入；P5 以第 3 步鎖定的 checkpoint 與重算的封存 sha256 逐欄比對。 */
export interface SuccessorBinding {
  checkpoint: { id: string; sequence: number; manifestSha256: string; databaseDumpSha256: string };
  local: {
    archive: string;
    archiveSha256: string;
    archiveFiles: number;
    reviewedInputsSha256: string | null;
    packId: string;
    manifestSha256: string;
    databaseDumpSha256: string;
  };
  rules: { version: number; sha256: string };
}

export async function readSuccessorBinding(checkpointDirectory: string, archiveDirectory: string): Promise<SuccessorBinding> {
  const checkpoint = resolve(checkpointDirectory);
  const archive = resolve(archiveDirectory);
  const pack = join(archive, ARCHIVE_DATABASE_DIRECTORY);
  const checkpointManifest = await verifyCheckpoint(checkpoint);
  const localManifest = await verifyCheckpoint(pack);
  const archived = await digestDirectory(archive);
  let reviewed: string | null = null;
  try {
    reviewed = (await digestDirectory(join(archive, ARCHIVE_REVIEWED_DIRECTORY))).sha256;
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  return {
    checkpoint: {
      id: checkpointManifest.id, sequence: checkpointManifest.sequence,
      manifestSha256: sha256(await readFile(join(checkpoint, "manifest.json"))), databaseDumpSha256: checkpointManifest.databaseDump.checksum,
    },
    local: {
      archive, archiveSha256: archived.sha256, archiveFiles: archived.files, reviewedInputsSha256: reviewed,
      packId: localManifest.id, manifestSha256: sha256(await readFile(join(pack, "manifest.json"))), databaseDumpSha256: localManifest.databaseDump.checksum,
    },
    rules: successorRulesIdentity(),
  };
}

export type SuccessorSide = "checkpoint" | "local";

export interface LoadedSuccessorDatabase {
  /** PG 欄位形狀的 21 張表 */
  rows: SuccessorRows;
  unexpectedTables: readonly string[];
  /** 還原後為了比較而套用的 migration */
  appliedMigrations: readonly string[];
}

export interface SuccessorOptions {
  /** 正式 checkpoint 目錄（fetch-checkpoint 的輸出） */
  checkpoint: string;
  /** 本機封存目錄 */
  archive: string;
  /** 把 checkpoint 格式目錄中的 dump 還原到 staging DB 後讀出 */
  loadDatabase(side: SuccessorSide, packDirectory: string): Promise<LoadedSuccessorDatabase>;
}

/** 欄位順序即輸出順序：報告開頭是輸入綁定資訊。 */
export interface SuccessorReport extends SuccessorComparison {
  binding: SuccessorBinding;
  appliedMigrations: Record<SuccessorSide, readonly string[]>;
}

export async function runSuccessorCheck(options: SuccessorOptions): Promise<SuccessorReport> {
  const binding = await readSuccessorBinding(options.checkpoint, options.archive);
  const pack = join(binding.local.archive, ARCHIVE_DATABASE_DIRECTORY);
  const checkpoint = await options.loadDatabase("checkpoint", resolve(options.checkpoint));
  const local = await options.loadDatabase("local", pack);
  const work = await mkdtemp(join(tmpdir(), "riftversus-successor-"));
  try {
    const objects = join(work, "objects");
    await mkdir(objects);
    await restoreCheckpointObjects(pack, createFilesystemObjectStore(objects));
    const comparison = await compareSuccessor({
      checkpoint: checkpoint.rows, local: local.rows, localObjects: objects,
      reviewedChecksums: createReviewedInputLookup(join(binding.local.archive, ARCHIVE_REVIEWED_DIRECTORY)),
      unexpectedTables: [
        ...checkpoint.unexpectedTables.map((table) => `checkpoint: ${table}`),
        ...local.unexpectedTables.map((table) => `local: ${table}`),
      ],
    });
    // 判定期間輸入被改動時，報告與實際讀到的內容不再對得上
    if (JSON.stringify(await readSuccessorBinding(options.checkpoint, options.archive)) !== JSON.stringify(binding)) {
      throw new Error("successor-check inputs changed while they were being compared; rerun on stable copies.");
    }
    return { binding, appliedMigrations: { checkpoint: checkpoint.appliedMigrations, local: local.appliedMigrations }, ...comparison };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
