// R-DATA-41 第 4 步的雙向物件對帳（P1 計畫任務 9 步驟 3 第 5 小步、步驟 4 第 5 項）。
// 正向：每個 source_objects／media_objects 參照都要有物件，key、checksum、大小與類型一致。
// 反向：objects/ 中每個邏輯 key 都要被引用，否則必須以 key 加 checksum 列在白名單；metadata.json 是附屬檔，不另外掃描。
import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { createFilesystemObjectStore } from "@riftversus/sync";
import { z } from "zod";

/** 已提交的白名單（P1 初始為空陣列）；從 dist/legacy 回到 src/legacy。 */
export const defaultAllowlistPath = fileURLToPath(new URL("../../src/legacy/object-allowlist.json", import.meta.url));

export const ObjectAllowlistSchema = z.array(z.object({
  key: z.string().min(1),
  checksum: z.string().regex(/^[a-f0-9]{64}$/u),
  reason: z.string().trim().min(1),
}).strict()).superRefine((entries, context) => {
  if (new Set(entries.map((entry) => entry.key)).size !== entries.length) context.addIssue({ code: "custom", message: "Allowlist keys must be unique." });
});
export type ObjectAllowlist = z.infer<typeof ObjectAllowlistSchema>;

export async function loadObjectAllowlist(path: string = defaultAllowlistPath): Promise<ObjectAllowlist> {
  return ObjectAllowlistSchema.parse(JSON.parse(await readFile(path, "utf8")));
}

export interface ObjectReference {
  key: string;
  checksum: string;
  byteSize: number | null;
  contentType: string | null;
  tables: string[];
}

type ReferenceRow = Readonly<Record<string, unknown>>;

/** source_objects 與 media_objects 的參照（同一 key 的多列合併；中繼資料衝突時列為不一致）。 */
export function collectObjectReferences(rows: { source_objects: readonly ReferenceRow[]; media_objects: readonly ReferenceRow[] }): { references: ObjectReference[]; conflicts: string[] } {
  const references = new Map<string, ObjectReference>();
  const conflicts: string[] = [];
  for (const table of ["source_objects", "media_objects"] as const) {
    for (const row of rows[table]) {
      const reference: ObjectReference = {
        key: String(row.object_key),
        checksum: String(row.checksum),
        byteSize: row.byte_size === null || row.byte_size === undefined ? null : Number(row.byte_size),
        contentType: row.content_type === null || row.content_type === undefined ? null : String(row.content_type),
        tables: [table],
      };
      const existing = references.get(reference.key);
      if (existing === undefined) { references.set(reference.key, reference); continue; }
      if (existing.checksum !== reference.checksum || (existing.byteSize ?? reference.byteSize) !== (reference.byteSize ?? existing.byteSize)
        || (existing.contentType ?? reference.contentType) !== (reference.contentType ?? existing.contentType)) {
        conflicts.push(`${reference.key}: ${table} metadata conflicts with ${existing.tables.join(", ")}`);
      }
      existing.byteSize ??= reference.byteSize;
      existing.contentType ??= reference.contentType;
      if (!existing.tables.includes(table)) existing.tables.push(table);
    }
  }
  return { references: [...references.values()].sort((left, right) => (left.key < right.key ? -1 : 1)), conflicts };
}

/** objects/ 目錄中的邏輯 key（含 body 與 metadata.json 的目錄），以及不符合佈局的項目。 */
export async function scanObjectKeys(root: string): Promise<{ keys: string[]; unexpected: string[] }> {
  const keys: string[] = [];
  const unexpected: string[] = [];
  async function visit(directory: string, prefix: string): Promise<void> {
    const names = (await readdir(directory)).sort();
    if (names.includes("body") || names.includes("metadata.json")) {
      if (prefix === "" || names.length !== 2 || !names.includes("body") || !names.includes("metadata.json")) unexpected.push(prefix || ".");
      else keys.push(prefix);
      return;
    }
    for (const name of names) {
      const path = join(directory, name);
      const stats = await lstat(path);
      const relative = prefix === "" ? name : `${prefix}/${name}`;
      if (stats.isDirectory() && !stats.isSymbolicLink()) await visit(path, relative);
      else unexpected.push(relative);
    }
  }
  await visit(root, "");
  return { keys, unexpected };
}

export interface ObjectReconciliation {
  ok: boolean;
  missing: string[];
  mismatched: string[];
  orphans: Array<{ key: string; checksum: string }>;
  allowlisted: Array<{ key: string; checksum: string; reason: string }>;
  unexpected: string[];
}

export async function reconcileObjects(input: { references: readonly ObjectReference[]; conflicts?: readonly string[]; root: string; allowlist: ObjectAllowlist }): Promise<ObjectReconciliation> {
  const store = createFilesystemObjectStore(input.root);
  const missing: string[] = [];
  const mismatched: string[] = [...(input.conflicts ?? [])];
  for (const reference of input.references) {
    let metadata;
    try {
      metadata = await store.head(reference.key);
    } catch (error) {
      mismatched.push(`${reference.key}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    if (metadata === null) { missing.push(reference.key); continue; }
    const problems: string[] = [];
    if (metadata.checksum !== reference.checksum) problems.push(`checksum ${metadata.checksum} != ${reference.checksum}`);
    if (reference.byteSize !== null && metadata.byteSize !== reference.byteSize) problems.push(`byte size ${metadata.byteSize} != ${reference.byteSize}`);
    if (reference.contentType !== null && metadata.contentType !== reference.contentType) problems.push(`content type ${metadata.contentType} != ${reference.contentType}`);
    if (problems.length > 0) mismatched.push(`${reference.key}: ${problems.join("; ")}`);
  }
  const referenced = new Set(input.references.map((reference) => reference.key));
  const scan = await scanObjectKeys(input.root);
  const orphans: ObjectReconciliation["orphans"] = [];
  const allowlisted: ObjectReconciliation["allowlisted"] = [];
  for (const key of scan.keys) {
    if (referenced.has(key)) continue;
    let checksum = "unreadable";
    try {
      checksum = (await store.head(key))?.checksum ?? "missing";
    } catch { /* 損毀的物件以 unreadable 列為孤兒 */ }
    const entry = input.allowlist.find((item) => item.key === key && item.checksum === checksum);
    if (entry === undefined) orphans.push({ key, checksum });
    else allowlisted.push({ key, checksum, reason: entry.reason });
  }
  const ok = missing.length === 0 && mismatched.length === 0 && orphans.length === 0 && scan.unexpected.length === 0;
  return { ok, missing, mismatched, orphans, allowlisted, unexpected: scan.unexpected };
}

export function describeReconciliation(result: ObjectReconciliation): string[] {
  return [
    ...result.missing.map((key) => `missing object ${key}`),
    ...result.mismatched.map((item) => `mismatched object ${item}`),
    ...result.orphans.map((item) => `orphan object ${item.key} (sha256 ${item.checksum})`),
    ...result.unexpected.map((item) => `unexpected entry in objects/: ${item}`),
  ];
}
