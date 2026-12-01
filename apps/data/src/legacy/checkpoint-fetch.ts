// fetch-checkpoint：取得最新（預設）或指定 tag 的已發布 checkpoint，下載後一律 verifyCheckpoint。
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { verifyCheckpoint } from "../checkpoint.js";
import { downloadCheckpoint, resolveCheckpointById, resolveLatestCheckpoint } from "../checkpoint-release.js";
import type { ReleaseStore } from "../release-store.js";

export interface FetchCheckpointReport {
  status: "fetched";
  checkpointId: string;
  sequence: number;
  parent: string | null;
  selection: "latest" | "id";
  directory: string;
  manifestSha256: string;
  databaseDumpSha256: string;
  objects: number;
}

export async function fetchCheckpoint(input: { releaseStore: ReleaseStore; id?: string; directory: string }): Promise<FetchCheckpointReport> {
  const resolved = input.id === undefined ? await resolveLatestCheckpoint(input.releaseStore) : await resolveCheckpointById(input.releaseStore, input.id);
  if (resolved === null) throw new Error("No published checkpoint exists.");
  const directory = resolve(input.directory);
  await downloadCheckpoint({ resolved, releaseStore: input.releaseStore, directory });
  const manifest = await verifyCheckpoint(directory);
  return {
    status: "fetched", checkpointId: manifest.id, sequence: manifest.sequence, parent: manifest.parent,
    selection: input.id === undefined ? "latest" : "id", directory,
    manifestSha256: createHash("sha256").update(await readFile(join(directory, "manifest.json"))).digest("hex"),
    databaseDumpSha256: manifest.databaseDump.checksum, objects: manifest.objects.length,
  };
}
