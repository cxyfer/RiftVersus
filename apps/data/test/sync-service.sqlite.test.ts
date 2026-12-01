// sync-service.integration.test.ts 的 SQLite 對照（§9.1，P1 計畫附錄 B）。P1 的 sync 指令仍只走 PG；
// 這裡直接把 SQLite canonical repository 注入同一組同步流程。
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

import { runSync, type StagedSyncBatch } from "@riftversus/sync";
import { afterEach, beforeEach, expect, it } from "vitest";

import { describeSqlite } from "../../../packages/database/test/support/sqlite-suite.js";
import { createCanonicalSyncRepository, executeLeaguepediaSync } from "../src/sync-service.js";
import { createSqliteSyncHarness, rootDir, syncConfig, type SqliteSyncHarness } from "./support/sqlite-sync.js";

describeSqlite("Leaguepedia SQLite fixture composition", () => {
  let harness: SqliteSyncHarness;
  beforeEach(async () => { harness = await createSqliteSyncHarness(); });
  afterEach(() => harness?.dispose());

  it("publishes the deployable fixture once and records the unchanged replay", async () => {
    const { db, canonical, objectStore, retainedBytes, count } = harness;
    const input = { config: syncConfig(), objectStore, request: { mode: "sync-once" as const }, fixture: "leaguepedia-small" as const };
    const batches: StagedSyncBatch[] = [];
    const dependencies = { ...harness.dependencies, observeBatch: (batch: StagedSyncBatch) => batches.push(batch) };
    const first = await executeLeaguepediaSync(input, dependencies); const second = await executeLeaguepediaSync(input, dependencies);
    expect(first.status).toBe("published"); expect(second).toEqual({ status: "unchanged", version: first.version });
    expect(await count("entities")).toBe(14);
    expect(await count("series_facts")).toBe(1); expect(await count("game_facts")).toBe(5); expect(await count("game_players")).toBe(50);
    expect(await count("source_objects")).toBe(1); expect(await count("media_objects")).toBe(1); expect(await count("media_assets")).toBe(1);
    expect(await count("coverage_status")).toBe(1); expect(await count("dataset_versions")).toBe(1);
    const publishingRun = await db.selectFrom("sync_runs").select("id").where("reused_dataset_version_id", "is", null).executeTakeFirstOrThrow();
    const overrideFiles = ["data/overrides/identities.yaml", "data/overrides/regions.yaml", "data/overrides/tournaments.yaml"];
    const expectedOverrides = await Promise.all(overrideFiles.map(async (overrideFile) => ({
      override_file: overrideFile,
      checksum: `sha256:${createHash("sha256").update(await readFile(`${rootDir}/${overrideFile}`)).digest("hex")}`,
      sync_run_id: publishingRun.id,
    })));
    const recordedOverrides = await db.selectFrom("override_application_runs as link")
      .innerJoin("override_applications as application", "application.id", "link.override_application_id")
      .select(["application.override_file", "application.checksum", "link.sync_run_id"])
      .orderBy("application.override_file")
      .execute();
    expect(recordedOverrides).toEqual(expectedOverrides);
    expect(await db.selectFrom("coverage_status").select(["status", "detail"]).executeTakeFirstOrThrow()).toMatchObject({ status: "partial", detail: expect.stringContaining("synthetic fixture is not source coverage") });
    const retained = await db.selectFrom("source_objects").select(["source_url", "object_key"]).executeTakeFirstOrThrow();
    expect(retained.source_url).toBe("https://fixture.riftversus.invalid/dataset/leaguepedia-small");
    expect(JSON.parse(new TextDecoder().decode(retainedBytes.get(retained.object_key)!))).toHaveProperty("input.provenance", { kind: "synthetic-fixture", name: "leaguepedia-small" });
    expect(batches).toHaveLength(2); expect(batches.every((batch) => batch.publicationScopes.every((scope) => scope.status !== "complete"))).toBe(true);
    const runs = await db.selectFrom("sync_runs").select(["status", "reused_dataset_version_id"]).orderBy("started_at").orderBy("reused_dataset_version_id").execute();
    expect(runs).toEqual([{ status: "succeeded", reused_dataset_version_id: null }, { status: "succeeded", reused_dataset_version_id: expect.any(String) }]);
    // 發布時已配置全部 public ID，唯讀匯出可以直接成功
    await expect(canonical.exportSnapshotFacts()).resolves.toMatchObject({ dataset: { version: first.version } });

    const preservedTables = ["series_facts", "game_facts", "game_players", "entity_public_ids", "team_era_public_ids", "coverage_status"] as const;
    const beforeMedia = await harness.contents(preservedTables);
    const bytes = new TextEncoder().encode("reviewed image fixture");
    const checksum = createHash("sha256").update(bytes).digest("hex");
    const team = await db.selectFrom("entities").select("id").where("kind", "=", "team").executeTakeFirstOrThrow();
    const mediaProvider = { id: "fixture", parserVersion: "media-test", async stage() {
      return { version: "fixture-media-only", provenance: { parserVersion: "media-test", sourceDigest: checksum, overrideFiles: [] }, source: { sourceKey: "media-review", sourceUrl: "https://fixture.riftversus.invalid/media-review", bytes: new TextEncoder().encode("reviewed manifest"), contentType: "application/json" },
        dimensions: { entities: [], teamEras: [], regions: [], tournaments: [] }, facts: { series: [], games: [], gamePlayers: [] }, rosterGameIds: [], publicationScopes: [], coverage: [],
        media: [{ entityId: team.id, sourceUrl: "https://static.wikia.nocookie.net/fixture.png", license: null, attribution: "Leaguepedia fixture",
          rightsBasis: { kind: "editorial-use" as const, policy: "leaguepedia-editorial-v1" as const, sourcePageUrl: "https://lol.fandom.com/wiki/File:Fixture.png", revisionId: 1, fileChecksum: checksum, statement: "Fixture source rights statement.", reviewedNote: "Fixture exact owner reviewed." } }] };
    } };
    expect((await runSync(mediaProvider, { mode: "media" }, { objectStore, repository: createCanonicalSyncRepository(canonical), validate: () => undefined,
      downloadMedia: async () => ({ bytes, contentType: "image/png", finalUrl: "https://static.wikia.nocookie.net/fixture.png" }) })).status).toBe("published");
    expect(await harness.contents(preservedTables)).toEqual(beforeMedia);
    expect(await db.selectFrom("sync_runs").select("mode").where("parser_version", "=", "media-test").executeTakeFirstOrThrow()).toEqual({ mode: "media" });
  });
});
