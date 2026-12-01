// import-postgres 的輸出目錄所有權（R-DATA-41）：不需要 PG。兩個匯入使用不同 staging DB 的完整情境
// 另見 legacy-import.integration.test.ts。
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createFilesystemObjectStore } from "@riftversus/sync";
import { afterEach, beforeEach, expect, it } from "vitest";

import { describeSqlite } from "../../../packages/database/test/support/sqlite-suite.js";
import { createCheckpoint } from "../src/checkpoint.js";
import { importPostgres } from "../src/legacy/import-postgres.js";
import { holdImportAtAllowlist } from "./support/import-gate.js";

// 取得輸出目錄之後才連線；port 1 沒有服務
const unreachable = "postgresql://postgres:postgres@127.0.0.1:1/unused";

let root: string;
let input: string;

const run = (out: string, allowlistPath?: string) => importPostgres({
  source: "local", input, out, databaseUrl: unreachable,
  releaseStore: () => { throw new Error("no release access"); },
  ...(allowlistPath === undefined ? {} : { allowlistPath }),
});

describeSqlite("legacy import output ownership", () => {
  // hook 必須寫在 gate 之內
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "riftversus-import-output-"));
    input = join(root, "checkpoint");
    await createCheckpoint({
      directory: input, databaseDump: new TextEncoder().encode("not a real dump"), objects: [],
      store: createFilesystemObjectStore(join(root, "objects")), id: "checkpoint-output", parentId: null, sequence: 1, codeSha: "a".repeat(40),
    });
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  it("leaves the output of another run untouched when it loses the race for --out", async () => {
    const out = join(root, "imported");
    const gate = await holdImportAtAllowlist(join(root, "allowlist.fifo"), (allowlist) => run(out, allowlist));
    // 另一個匯入在此期間取得同一個目錄並完成
    await mkdir(out);
    await writeFile(join(out, "canonical.sqlite"), "winner database");
    await writeFile(join(out, "import-report.json"), "winner report");

    const result = await gate.release();
    expect((await readdir(out)).sort()).toEqual(["canonical.sqlite", "import-report.json"]);
    expect(await readFile(join(out, "canonical.sqlite"), "utf8")).toBe("winner database");
    expect(await readFile(join(out, "import-report.json"), "utf8")).toBe("winner report");
    expect(result).toMatchObject({ error: { name: "ImportFailure", message: `Import output directory already exists: ${out}` } });
  });

  it("creates missing parents and keeps the failed report in a directory it owns", async () => {
    const out = join(root, "nested", "work", "imported");
    await expect(run(out)).rejects.toThrow();
    expect(await readdir(out)).toEqual(["import-report.json"]);
    expect(JSON.parse(await readFile(join(out, "import-report.json"), "utf8"))).toMatchObject({ status: "failed" });
  });

  it("does not create --out when the checkpoint input is invalid", async () => {
    await writeFile(join(input, "database.dump"), "changed");
    const out = join(root, "imported");
    await expect(run(out)).rejects.toThrow();
    expect(existsSync(out)).toBe(false);
  });
});
