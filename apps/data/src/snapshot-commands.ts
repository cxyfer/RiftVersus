import { resolve } from "node:path";
import { createFilesystemObjectStore } from "@riftversus/sync";
import { openCanonicalRepository } from "./canonical.js";
import { exportPublicSnapshot, verifyPublicSnapshot } from "./export-snapshot.js";

export async function runSnapshotCommand(mode: "export" | "verify", directory: string, env: Record<string, string | undefined>): Promise<void> {
  if (mode === "verify") {
    const snapshot = await verifyPublicSnapshot(resolve(directory));
    console.log(JSON.stringify({ status: "verified", snapshotId: snapshot.snapshotId }));
    return;
  }
  // 沒有選 SQLite 時沿用 PG 路徑原有的前置檢查與訊息
  if (!env.CANONICAL_SQLITE_PATH?.trim() && (!env.DATABASE_URL?.trim() || !env.OBJECT_STORE_DIR?.trim())) throw new Error("Snapshot export requires DATABASE_URL and OBJECT_STORE_DIR.");
  if (!env.OBJECT_STORE_DIR?.trim()) throw new Error("Snapshot export requires OBJECT_STORE_DIR.");
  const store = createFilesystemObjectStore(resolve(env.OBJECT_STORE_DIR));
  const canonical = await openCanonicalRepository(env);
  try {
    const snapshot = await exportPublicSnapshot({ canonical, directory: resolve(directory), store, ...(env.PUBLIC_BASE_PATH ? { basePath: env.PUBLIC_BASE_PATH } : {}) });
    console.log(JSON.stringify({ status: "exported", snapshotId: snapshot.snapshotId, series: snapshot.series.length }));
  } finally { await canonical.close(); }
}
