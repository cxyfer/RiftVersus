// acceptance 判定的案例清單。不依賴資料庫引擎，PG 與 SQLite 路徑共用同一份擾動。
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { ObjectStore } from "@riftversus/sync";

import type { GoldenDataset } from "../../../../packages/database/test/golden/cases.js";
import { goldenIds as ids, syntheticRows } from "../../../../packages/database/test/golden/fixture.js";
import type { AcceptanceEvaluation, AcceptanceVerificationDependencies } from "../../src/acceptance.js";

export const approvedEndpoint = "https://lol.fandom.com/api.php";

/** reviewed JSON 的擾動只需要碰到的欄位。 */
export interface ReviewedInput {
  schemaVersion: number;
  status: string;
  datasetVersion?: string;
  expected: {
    seriesWins: number;
    media: { left: { checksum: string } };
    rows: Array<{ gameIds: string[] }>;
  };
}

const reviewedSourceKey = syntheticRows.source_objects.find((item) => item.id === ids.reviewedSource)!.object_key;
const retainedMediaKey = syntheticRows.media_assets.find((item) => item.entity_id === ids.t1 && item.is_current === 1)!.object_key;

function wrongExpectations(base: ReviewedInput): ReviewedInput {
  const value = structuredClone(base);
  value.expected.seriesWins += 1;
  value.expected.media.left.checksum = "0".repeat(64);
  value.expected.rows[0]!.gameIds.pop();
  return value;
}

function missingObject(store: ObjectStore, missing: string): ObjectStore {
  return {
    head: async (key) => (key === missing ? null : store.head(key)),
    get: async (key) => (key === missing ? null : store.get(key)),
    putImmutable: (object) => store.putImmutable(object),
  };
}

export interface CurrentCase {
  name: string;
  dataset: GoldenDataset;
  /** 回傳 null 代表 reviewed 檔不存在。 */
  reviewed?(base: ReviewedInput): ReviewedInput | null;
  store?(store: ObjectStore): ObjectStore;
  /** 在匯出目錄的副本上做擾動。 */
  snapshot?(directory: string): Promise<void>;
}

export const currentCases: CurrentCase[] = [
  { name: "ready", dataset: "synthetic" },
  { name: "historical-expectations", dataset: "synthetic", reviewed: wrongExpectations },
  { name: "missing-source-object", dataset: "synthetic", store: (store) => missingObject(store, reviewedSourceKey) },
  { name: "missing-retained-media", dataset: "synthetic", store: (store) => missingObject(store, retainedMediaKey) },
  { name: "tampered-presentation", dataset: "synthetic",
    snapshot: (directory) => writeFile(join(directory, "presentation", retainedMediaKey.slice("media/".length)), "tampered") },
  { name: "invalid-reviewed", dataset: "synthetic", reviewed: (base) => ({ ...base, schemaVersion: 1 }) },
  { name: "missing-reviewed", dataset: "synthetic", reviewed: () => null },
  { name: "missing-manifest", dataset: "synthetic", snapshot: (directory) => rm(join(directory, "data", "manifest.json")) },
  { name: "representative-dataset", dataset: "leaguepedia-small" },
];

export interface ArchivalCase {
  name: string;
  dataset: GoldenDataset;
  input?(base: ReviewedInput): unknown;
  dependencies?(base: AcceptanceVerificationDependencies): AcceptanceVerificationDependencies;
}

export const archivalCases: ArchivalCase[] = [
  { name: "ready", dataset: "synthetic" },
  { name: "awaiting-reviewed-source", dataset: "synthetic", input: () => ({ schemaVersion: 2, status: "awaiting-reviewed-source", note: "Golden awaiting review." }) },
  { name: "invalid-snapshot", dataset: "synthetic", input: (base) => ({ ...base, datasetVersion: "" }) },
  { name: "wrong-expectations", dataset: "synthetic", input: wrongExpectations },
  { name: "superseded-dataset-version", dataset: "synthetic", input: (base) => ({ ...base, datasetVersion: "golden-history" }) },
  { name: "unknown-dataset-version", dataset: "synthetic", input: (base) => ({ ...base, datasetVersion: "golden-missing" }) },
  { name: "missing-raw-object", dataset: "synthetic",
    dependencies: (base) => ({ ...base, getRawObject: async (key) => (key === reviewedSourceKey ? null : base.getRawObject(key)) }) },
  { name: "unapproved-endpoint", dataset: "synthetic", dependencies: (base) => ({ ...base, approvedLeaguepediaEndpoint: "https://leaguepedia.acme.org/api.php" }) },
  { name: "representative-dataset", dataset: "leaguepedia-small" },
];

const UNORDERED_BLOCKER = "Canonical dataset fact provenance is invalid for game ";

/**
 * 宣告為無序的欄位：findAcceptanceDatasetEvidence 的 game 查詢沒有 ORDER BY，
 * 因此只排序「相鄰的」game provenance blocker，其餘 blocker 維持原順序。
 */
export function orderArchivalResult(result: AcceptanceEvaluation): AcceptanceEvaluation {
  if (result.status !== "blocked") return result;
  const groups: string[][] = [];
  for (const blocker of result.blockers) {
    const group = groups.at(-1);
    if (blocker.startsWith(UNORDERED_BLOCKER) && group?.[0]?.startsWith(UNORDERED_BLOCKER)) group.push(blocker);
    else groups.push([blocker]);
  }
  return { status: "blocked", blockers: groups.flatMap((group) => group.sort()) };
}
