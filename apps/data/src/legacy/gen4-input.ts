// gen-4 模式的輸入檢查（P1 計畫任務 9 步驟 2）：轉換結果的最新 dataset version 必須等於 pinned archival snapshot 的
// datasetVersion，不符就在執行 acceptance:archival 之前失敗。
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { createSqliteCanonicalRepository } from "@riftversus/database/sqlite";
import { z } from "zod";

/** pinned 的 reviewed snapshot；從 dist/legacy 回到 repo 根目錄的 data/acceptance。 */
export const pinnedReviewedSnapshot = fileURLToPath(new URL("../../../../data/acceptance/leaguepedia-t1-lpl-worlds-bo5.json", import.meta.url));

const SnapshotVersionSchema = z.object({ schemaVersion: z.literal(2), status: z.literal("reviewed"), datasetVersion: z.string().min(1) });

export async function assertGen4DatasetVersion(canonicalPath: string, snapshotPath: string = pinnedReviewedSnapshot): Promise<{ datasetVersion: string }> {
  const snapshot = SnapshotVersionSchema.parse(JSON.parse(await readFile(snapshotPath, "utf8")));
  const canonical = createSqliteCanonicalRepository({ path: canonicalPath, mode: "readonly" });
  let latest;
  try {
    latest = await canonical.findLatestDatasetVersion();
  } finally {
    await canonical.close();
  }
  if (latest?.version !== snapshot.datasetVersion) {
    throw new Error(`gen-4 input check failed: the converted checkpoint's latest dataset version ${latest?.version ?? "(none)"} does not match the archival snapshot datasetVersion ${snapshot.datasetVersion}; do not run acceptance:archival on it.`);
  }
  return { datasetVersion: latest.version };
}
