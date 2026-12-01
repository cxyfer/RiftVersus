// presentation.integration.test.ts 的 SQLite 對照（§9.1，計畫附錄 B）：LIKE 的 metacharacter 以 `ESCAPE '\'` 當字面字元。
// getAvatarIdentity 的 fail-closed 案例（R02）在 sqlite-repository-rejections.test.ts；其餘案例是兩個引擎共用的純函式。
// 不需要 PG；每個測試使用獨立的暫存 DB 檔。
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";

import { escapeLikePattern } from "../src/repositories/entities.js";
import { fold } from "../src/sqlite/fold.js";
import { foldedContainsPattern, searchEntities } from "../src/sqlite/repositories/entities.js";
import { getAvatarIdentity } from "../src/sqlite/repositories/presentation.js";
import { beginSyncRun, publishDataset } from "../src/sqlite/repositories/sync.js";
import { seedIds } from "./fixtures/seed.js";
import { seedSqliteComparisonFixture } from "./fixtures/sqlite-comparison-seed.js";
import { createSqliteSandbox, type SqliteSandbox } from "./support/sqlite-database.js";
import { describeSqlite } from "./support/sqlite-suite.js";

describeSqlite("sqlite presentation queries", () => {
  let sandbox: SqliteSandbox;
  let template: string;

  beforeAll(async () => {
    sandbox = createSqliteSandbox("presentation");
    template = await sandbox.build(async (db) => {
      await seedSqliteComparisonFixture(db);
      const run = await beginSyncRun({ provider: "fixture", mode: "sync", parserVersion: "test" }, db);
      await publishDataset({ syncRunId: run.id, version: "avatar-identity-visible", coverage: [] }, db);
    });
  });
  afterAll(() => sandbox.dispose());

  it("treats SQLite LIKE metacharacters as literal search input", async () => {
    expect(escapeLikePattern("F_%\\")).toBe("F\\_\\%\\\\");
    expect(foldedContainsPattern(" Ｆ_%\\ ")).toBe("%f\\_\\%\\\\%");
    const db = sandbox.open(sandbox.copy(template));
    // 以真正的 SQLite LIKE 驗證：跳脫後只匹配含該字面字元的值
    const values = ["f_%\\x", "fa%\\x", "f_ab\\x", "f_%x", "plain"];
    const matches = async (term: string) => {
      const matched: string[] = [];
      for (const value of values) {
        const row = (await sql<{ matched: number }>`select ${fold(value)} like ${foldedContainsPattern(term)} escape '\\' as matched`.execute(db)).rows[0]!;
        if (row.matched === 1) matched.push(value);
      }
      return matched;
    };
    expect(await matches("F_%\\")).toEqual(["f_%\\x"]);
    expect(await matches("_")).toEqual(["f_%\\x", "f_ab\\x", "f_%x"]);
    expect(await matches("%")).toEqual(["f_%\\x", "fa%\\x", "f_%x"]);
    expect(await matches("\\")).toEqual(["f_%\\x", "fa%\\x", "f_ab\\x"]);
    for (const term of ["%", "_", "\\"]) expect((await searchEntities({ query: term }, db)).entities).toEqual([]);
  });

  it("follows publication visibility while using shared canonical labels", async () => {
    const db = sandbox.open(sandbox.copy(template));
    for (const [kind, id, label] of [["player", seedIds.faker, "Faker"], ["player", seedIds.xiaohu, "Xiaohu"], ["team", seedIds.t1, "T1"], ["region", seedIds.lck, "LCK"], ["team", seedIds.genG, "Gen.G"]] as const) {
      await expect(getAvatarIdentity(kind, id, db)).resolves.toEqual({ kind, id, label });
      await expect(getAvatarIdentity(kind, id.toUpperCase(), db)).resolves.toEqual({ kind, id, label });
    }
  });
});
