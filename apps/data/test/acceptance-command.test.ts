// `data acceptance` 的 canonical 組合（不需要任何資料庫服務）。
import { createDb } from "@riftversus/database";
import { expect, it, vi } from "vitest";

import { runDataCli } from "../src/cli.js";

vi.mock("@riftversus/database", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@riftversus/database")>();
  return { ...actual, createDb: vi.fn(() => { throw new Error("createDb reached"); }) };
});

it("hands the connection string accepted by the PostgreSQL configuration to createDb unchanged", async () => {
  // 全空白值通過 loadSyncConfig；PG 路徑不得改由選擇器判定為「未設定」
  await expect(runDataCli(["acceptance"], {
    DATABASE_URL: "   ",
    LEAGUEPEDIA_ENDPOINT: "https://leaguepedia.acme.org/api.php",
    LEAGUEPEDIA_USER_AGENT: "RiftVersus/0.1 (+https://riftversus.acme.org; ops@acme.org)",
    LEAGUEPEDIA_MEDIA_HOSTS: "static.acme.org",
    OBJECT_STORE_DIR: "objects",
    PUBLIC_SNAPSHOT_DIR: "public",
  })).rejects.toThrow("createDb reached");
  expect(createDb).toHaveBeenCalledExactlyOnceWith({ databaseUrl: "   " });
});
