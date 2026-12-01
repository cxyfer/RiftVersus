// apps/data 的 SQLite 同步測試共用：暫存 canonical 檔、記憶體 object store 與同步設定。不需要任何資料庫服務。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

import { createSqliteCanonicalRepository, createSqliteDb, migrateSqliteToLatest, type SqliteSchema } from "@riftversus/database/sqlite";
import { loadSyncConfig, type ObjectStore, type StoredObjectMetadata } from "@riftversus/sync";

import { createCanonicalSyncRepository } from "../../src/sync-service.js";

export const rootDir = fileURLToPath(new URL("../../../..", import.meta.url));

export const syncConfig = () => loadSyncConfig({
  DATABASE_URL: "postgresql://fixture.invalid/riftversus",
  LEAGUEPEDIA_ENDPOINT: "https://leaguepedia.acme.org/api.php",
  LEAGUEPEDIA_USER_AGENT: "RiftVersus/0.1 (+https://riftversus.acme.org; ops@acme.org)",
  LEAGUEPEDIA_MEDIA_HOSTS: "static.acme.org",
  LEAGUEPEDIA_SYNC_YEARS: "2023,2024",
});

export async function createSqliteSyncHarness() {
  const directory = mkdtempSync(join(tmpdir(), "riftversus-sqlite-sync-"));
  const path = join(directory, "canonical.sqlite");
  const migrator = createSqliteDb({ path, mode: "writer" });
  await migrateSqliteToLatest(migrator);
  await migrator.destroy();
  const canonical = createSqliteCanonicalRepository({ path, mode: "writer" });
  // 斷言用的唯讀連線
  const db = createSqliteDb({ path, mode: "readonly" });

  const objects = new Map<string, StoredObjectMetadata>();
  const retainedBytes = new Map<string, Uint8Array>();
  const objectStore: ObjectStore = {
    get: async () => Readable.from([]),
    head: async (key) => objects.get(key) ?? null,
    putImmutable: async (object) => {
      if (objects.has(object.key)) return "existing";
      objects.set(object.key, { checksum: object.checksum, contentType: object.contentType, byteSize: object.bytes.byteLength });
      retainedBytes.set(object.key, object.bytes);
      return "inserted";
    },
  };

  return {
    canonical,
    db,
    objectStore,
    retainedBytes,
    /** executeLeaguepediaSync 的相依注入：寫入這個 SQLite canonical。 */
    dependencies: { rootDir, openRepository: async () => ({ repository: createCanonicalSyncRepository(canonical), close: async () => undefined }) },
    count: async (table: keyof SqliteSchema) => (await db.selectFrom(table).select(({ fn }) => fn.countAll<number>().as("count")).executeTakeFirstOrThrow()).count,
    /** 指定資料表的全部列（與順序無關），用來斷言內容不變。 */
    async contents(tables: readonly (keyof SqliteSchema)[]) {
      const output: Record<string, string[]> = {};
      for (const table of tables) {
        output[table] = (await db.selectFrom(table).selectAll().execute())
          .map((row) => JSON.stringify(row, (_key, value: unknown) => (typeof value === "bigint" ? value.toString() : value))).sort();
      }
      return output;
    },
    async dispose() {
      await db.destroy();
      await canonical.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

export type SqliteSyncHarness = Awaited<ReturnType<typeof createSqliteSyncHarness>>;
