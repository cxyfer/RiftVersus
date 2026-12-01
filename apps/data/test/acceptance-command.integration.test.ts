// 從 CLI 入口執行 PostgreSQL 路徑的 `data acceptance`：正例、blocked 判定與缺設定的錯誤。
// 指令的 env 一律以參數傳入。
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { syntheticRows } from "../../../packages/database/test/golden/fixture.js";
import { createGoldenSchema, type GoldenSchema } from "../../../packages/database/test/golden/harness.js";
import { runDataCli } from "../src/cli.js";
import { approvedEndpoint } from "./golden/cases.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const describeWithDatabase = databaseUrl ? describe : describe.skip;
const objectsDirectory = fileURLToPath(new URL("../../../packages/database/test/golden/objects", import.meta.url));
const reviewedPath = fileURLToPath(new URL("./golden/current-reviewed.json", import.meta.url));
const failure = "Current SQLite acceptance failed; do not publish.";

describeWithDatabase("PostgreSQL data acceptance command", () => {
  let schema: GoldenSchema;
  let root: string;
  let environment: Record<string, string | undefined>;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "riftversus-acceptance-command-"));
    schema = await createGoldenSchema(databaseUrl!, syntheticRows);
    environment = {
      DATABASE_URL: schema.databaseUrl,
      LEAGUEPEDIA_ENDPOINT: approvedEndpoint,
      LEAGUEPEDIA_USER_AGENT: "RiftVersus/0.1 (+https://riftversus.acme.org; ops@acme.org)",
      LEAGUEPEDIA_MEDIA_HOSTS: "static.acme.org",
      OBJECT_STORE_DIR: objectsDirectory,
      PUBLIC_SNAPSHOT_DIR: join(root, "public"),
      REVIEWED_ACCEPTANCE_PATH: reviewedPath,
    };
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await runDataCli(["snapshot", "export", environment.PUBLIC_SNAPSHOT_DIR!], environment);
    log.mockRestore();
  }, 60_000);
  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => {
    await schema?.drop();
    await rm(root, { recursive: true, force: true });
  });

  const spyLog = () => vi.spyOn(console, "log").mockImplementation(() => undefined);

  it("accepts the exported snapshot and prints the ready verdict", async () => {
    const log = spyLog();
    await expect(runDataCli(["acceptance"], environment)).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ status: "ready", blockers: [] }));
  });

  it("prints the blockers and fails when the artifact is missing", async () => {
    const log = spyLog();
    await expect(runDataCli(["acceptance"], { ...environment, PUBLIC_SNAPSHOT_DIR: join(root, "absent") })).rejects.toThrow(failure);
    expect(log).toHaveBeenCalledOnce();
    expect(JSON.parse(log.mock.calls[0]![0] as string)).toMatchObject({ status: "blocked", blockers: [expect.stringContaining("Public snapshot verification failed")] });
  });

  it.each(["OBJECT_STORE_DIR", "PUBLIC_SNAPSHOT_DIR"])("names the required directories when %s is missing", async (name) => {
    const log = spyLog();
    for (const value of [undefined, " "]) {
      await expect(runDataCli(["acceptance"], { ...environment, [name]: value }))
        .rejects.toThrow("SQLite acceptance requires OBJECT_STORE_DIR and PUBLIC_SNAPSHOT_DIR.");
    }
    expect(log).not.toHaveBeenCalled();
  });

  it.each(["DATABASE_URL", "LEAGUEPEDIA_ENDPOINT", "LEAGUEPEDIA_USER_AGENT", "LEAGUEPEDIA_MEDIA_HOSTS"])("reports the configuration schema error when %s is missing", async (name) => {
    const log = spyLog();
    await expect(runDataCli(["acceptance"], { ...environment, [name]: undefined }))
      .rejects.toMatchObject({ name: "ZodError", issues: [expect.objectContaining({ path: [name] })] });
    expect(log).not.toHaveBeenCalled();
  });

  it("fails closed when a canonical SQLite path is configured as well", async () => {
    const log = spyLog();
    await expect(runDataCli(["acceptance"], { ...environment, CANONICAL_SQLITE_PATH: join(root, "canonical.sqlite") }))
      .rejects.toThrow("CANONICAL_SQLITE_PATH and DATABASE_URL are both set; set exactly one.");
    expect(log).not.toHaveBeenCalled();
  });
});
