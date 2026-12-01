// 任務 6：以 SQLite canonical 重現任務 2 凍結的 PG golden（§9.1 差異比對）。不需要 PG；每個測試使用獨立的暫存 DB 檔。
// 載入：legacy-row-map 在 withHistoricalImport 內載入 fixture → commit 後另開 withWriteTransaction 呼叫一次 ensurePublicIds
// → finalizeSingleFile → 以 readonly 重新開啟後讀取。golden 檔一律不更新，只比對。
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type { Kysely } from "kysely";
import { afterEach, beforeEach, expect, it } from "vitest";

import { createSqliteDb, finalizeSingleFile } from "../src/sqlite/db.js";
import { loadLegacyRows } from "../src/sqlite/legacy-row-map.js";
import { migrateSqliteToLatest } from "../src/sqlite/migrator.js";
import { compareHeadToHead } from "../src/sqlite/repositories/comparison.js";
import { getDatasetStatus } from "../src/sqlite/repositories/dataset.js";
import { searchEntities } from "../src/sqlite/repositories/entities.js";
import { listAvailableFilters } from "../src/sqlite/repositories/filters.js";
import { ensurePublicIds } from "../src/sqlite/repositories/public-ids.js";
import { exportSnapshotFacts } from "../src/sqlite/repositories/snapshot.js";
import { getSyncStatus } from "../src/sqlite/repositories/sync-status.js";
import type { SqliteSchema } from "../src/sqlite/types.js";
import { withWriteTransaction } from "../src/sqlite/write-transaction.js";
import { goldenCases, type GoldenDataset, type GoldenReader } from "./golden/cases.js";
import { syntheticRows, type GoldenRows } from "./golden/fixture.js";
import { serializeGolden } from "./golden/serialize.js";
import { describeSqlite } from "./support/sqlite-suite.js";

const goldenDirectory = fileURLToPath(new URL("./golden/", import.meta.url));
const datasets: Record<GoldenDataset, GoldenRows> = {
  synthetic: syntheticRows,
  "leaguepedia-small": JSON.parse(readFileSync(join(goldenDirectory, "leaguepedia-small.rows.json"), "utf8")) as GoldenRows,
};

function sqliteReader(db: Kysely<SqliteSchema>): GoldenReader {
  return {
    exportSnapshotFacts: () => exportSnapshotFacts(db),
    compareHeadToHead: (query) => compareHeadToHead(query, db),
    searchEntities: (query) => searchEntities(query, db),
    listAvailableFilters: () => listAvailableFilters(db),
    getSyncStatus: () => getSyncStatus(db),
    getDatasetStatus: () => getDatasetStatus(db),
    listPublicIds: async () => ({
      entities: (await db.selectFrom("entity_public_ids").selectAll().execute())
        .map((row) => ({ entityId: row.entity_id, kind: row.kind, publicId: row.public_id })),
      teamEras: (await db.selectFrom("team_era_public_ids").selectAll().execute())
        .map((row) => ({ teamEraId: row.team_era_id, entityId: row.entity_id, publicId: row.public_id })),
    }),
  };
}

/** 遞迴找出 bigint：serializeGolden 會把 bigint 轉成字串，golden 比對本身抓不到外洩的 BigInt。 */
function bigintPaths(value: unknown, path = "$"): string[] {
  if (typeof value === "bigint") return [path];
  if (Array.isArray(value)) return value.flatMap((item, index) => bigintPaths(item, `${path}[${index}]`));
  if (typeof value === "object" && value !== null && !(value instanceof Date)) {
    return Object.entries(value).flatMap(([key, item]) => bigintPaths(item, `${path}.${key}`));
  }
  return [];
}

const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

describeSqlite("sqlite golden parity with the frozen PostgreSQL outputs", () => {
  let directory: string;
  const opened: Array<Kysely<SqliteSchema>> = [];

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "riftversus-sqlite-golden-"));
  });

  afterEach(async () => {
    for (const db of opened.splice(0)) await db.destroy();
    rmSync(directory, { recursive: true, force: true });
  });

  /** 載入一個資料集並收尾成單一檔案；回傳檔案路徑。 */
  async function prepare(dataset: GoldenDataset): Promise<string> {
    const path = join(directory, `${dataset}.sqlite`);
    const writer = createSqliteDb({ path, mode: "writer" });
    await migrateSqliteToLatest(writer);
    await loadLegacyRows(writer, datasets[dataset]);
    // 與 PG 載入器相同：載入之後呼叫一次 ensurePublicIds，但必須在另一個交易（兩種範圍不可巢狀）
    await withWriteTransaction(writer, (trx) => ensurePublicIds(trx));
    await finalizeSingleFile(writer);
    return path;
  }

  function openReadonly(path: string): Kysely<SqliteSchema> {
    const db = createSqliteDb({ path, mode: "readonly" });
    opened.push(db);
    return db;
  }

  it.each(goldenCases.map((item) => [item.file, item] as const))("reproduces %s byte for byte", async (file, item) => {
    const db = openReadonly(await prepare(item.dataset));
    const output = await item.run(sqliteReader(db));
    expect(bigintPaths(output), `${file} 輸出含 BigInt`).toEqual([]);
    const content = serializeGolden(output);
    const committed = readFileSync(join(goldenDirectory, file));
    // 先比文字取得可讀的差異，再比位元組
    expect(content).toBe(committed.toString("utf8"));
    expect(Buffer.from(content).equals(committed)).toBe(true);
  });

  it("covers every committed repository golden file", () => {
    const committed = readdirSync(goldenDirectory).filter((file) => file.endsWith(".json") && file !== "leaguepedia-small.rows.json");
    expect(goldenCases.map((item) => item.file).sort()).toEqual(committed.sort());
  });

  it("reads through a readonly connection without changing the canonical file or creating a WAL", async () => {
    const path = await prepare("synthetic");
    const before = sha256(path);
    const db = openReadonly(path);
    for (const item of goldenCases.filter((entry) => entry.dataset === "synthetic")) await item.run(sqliteReader(db));
    await db.destroy();
    opened.splice(opened.indexOf(db), 1);
    expect(sha256(path)).toBe(before);
    expect(existsSync(`${path}-wal`)).toBe(false);
    expect(existsSync(`${path}-shm`)).toBe(false);
  });
});
