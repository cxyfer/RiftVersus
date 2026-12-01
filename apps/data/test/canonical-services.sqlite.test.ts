// publishReviewedMedia 與 readCanonicalSyncHealth 的 SQLite 直接測試；
// PG 對照在 canonical-services.integration.test.ts，兩邊共用情境與期望值。
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createSqliteCanonicalRepository } from "@riftversus/database/sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { syntheticRows } from "../../../packages/database/test/golden/fixture.js";
import { describeSqlite } from "../../../packages/database/test/support/sqlite-suite.js";
import { readCanonicalSyncHealth } from "../src/sync-health.js";
import { executeLeaguepediaSync } from "../src/sync-service.js";
import { expectedHealth, healthConfig, healthNow } from "./support/canonical-services.js";
import { expectReviewedMediaPublication } from "./support/reviewed-media-cases.js";
import { writeSqliteCanonical } from "./support/sqlite-canonical.js";
import { createSqliteSyncHarness, syncConfig } from "./support/sqlite-sync.js";

describeSqlite("SQLite canonical services", () => {
  let directory: string;
  beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), "riftversus-sqlite-services-")); });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  });

  it("evaluates sync health from a read-only canonical file", async () => {
    const path = await writeSqliteCanonical(join(directory, "canonical.sqlite"), syntheticRows, { allocatePublicIds: false });
    const canonical = createSqliteCanonicalRepository({ path, mode: "readonly" });
    try {
      vi.spyOn(Date, "now").mockReturnValue(healthNow);
      await expect(readCanonicalSyncHealth(canonical, healthConfig)).resolves.toEqual(expectedHealth);
      await expect(readCanonicalSyncHealth(canonical, { ...healthConfig, syncFailureThreshold: 2 })).resolves.toMatchObject({ status: "unhealthy" });
      vi.spyOn(Date, "now").mockReturnValue(healthNow + 25 * 3_600_000);
      await expect(readCanonicalSyncHealth(canonical, healthConfig)).resolves.toMatchObject({ status: "unhealthy", scopes: [{ fresh: false }] });
    } finally {
      await canonical.close();
    }
  });

  it("publishes reviewed media through the canonical repository", async () => {
    const harness = await createSqliteSyncHarness();
    try {
      await executeLeaguepediaSync({ config: syncConfig(), objectStore: harness.objectStore, request: { mode: "sync-once" }, fixture: "leaguepedia-small" }, harness.dependencies);
      await expectReviewedMediaPublication(harness.canonical, harness.objectStore, directory);
    } finally {
      await harness.dispose();
    }
  });
});
