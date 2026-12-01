// publishReviewedMedia 與 readCanonicalSyncHealth 的 PostgreSQL 直接測試；
// SQLite 對照在 canonical-services.sqlite.test.ts，兩邊共用情境與期望值。
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { createDb, createPostgresCanonicalRepository } from "@riftversus/database";
import { createFilesystemObjectStore } from "@riftversus/sync";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { syntheticRows, type GoldenRows } from "../../../packages/database/test/golden/fixture.js";
import { createGoldenSchema } from "../../../packages/database/test/golden/harness.js";
import { readCanonicalSyncHealth, readSyncHealth } from "../src/sync-health.js";
import { createDatabaseSyncRepository, executeLeaguepediaSync } from "../src/sync-service.js";
import { expectedHealth, healthConfig, healthNow } from "./support/canonical-services.js";
import { expectReviewedMediaPublication } from "./support/reviewed-media-cases.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const describeWithDatabase = databaseUrl ? describe : describe.skip;
const rootDir = fileURLToPath(new URL("../../..", import.meta.url));
const emptyRows = Object.fromEntries(Object.keys(syntheticRows).map((table) => [table, []])) as unknown as GoldenRows;

describeWithDatabase("PostgreSQL canonical services", () => {
  let directory: string;
  beforeAll(async () => { directory = await mkdtemp(join(tmpdir(), "riftversus-pg-services-")); });
  afterEach(() => vi.restoreAllMocks());
  afterAll(() => rm(directory, { recursive: true, force: true }));

  it("evaluates sync health through the repository and the command entry point", async () => {
    const schema = await createGoldenSchema(databaseUrl!, syntheticRows);
    const canonical = createPostgresCanonicalRepository(createDb({ databaseUrl: schema.databaseUrl }));
    try {
      vi.spyOn(Date, "now").mockReturnValue(healthNow);
      await expect(readCanonicalSyncHealth(canonical, healthConfig)).resolves.toEqual(expectedHealth);
      await expect(readCanonicalSyncHealth(canonical, { ...healthConfig, syncFailureThreshold: 2 })).resolves.toMatchObject({ status: "unhealthy" });
      await expect(readSyncHealth({ ...healthConfig, databaseUrl: schema.databaseUrl })).resolves.toEqual(expectedHealth);
      vi.spyOn(Date, "now").mockReturnValue(healthNow + 25 * 3_600_000);
      await expect(readCanonicalSyncHealth(canonical, healthConfig)).resolves.toMatchObject({ status: "unhealthy", scopes: [{ fresh: false }] });
    } finally {
      await canonical.close();
      await schema.drop();
    }
  });

  it("publishes reviewed media through the canonical repository", async () => {
    const schema = await createGoldenSchema(databaseUrl!, emptyRows);
    const canonical = createPostgresCanonicalRepository(createDb({ databaseUrl: schema.databaseUrl }));
    const objectStore = createFilesystemObjectStore(join(directory, "objects"));
    try {
      await executeLeaguepediaSync(
        { config: { ...healthConfig, databaseUrl: schema.databaseUrl }, objectStore, request: { mode: "sync-once" }, fixture: "leaguepedia-small" },
        { rootDir, openRepository: async () => ({ repository: createDatabaseSyncRepository(schema.db), close: async () => undefined }) },
      );
      await expectReviewedMediaPublication(canonical, objectStore, directory);
    } finally {
      await canonical.close();
      await schema.drop();
    }
  }, 60_000);
});
