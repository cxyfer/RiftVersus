// parity 對匯入產出主檔的前置檢查（R-DATA-42）：不需要 PG，檢查失敗發生在連線之前。
// WAL 內藏有不同內容的重現與執行途中的變動另見 legacy-parity.integration.test.ts。
import { mkdtemp, readFile, rm, symlink, writeFile, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import type { LegacyRows } from "@riftversus/database/sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";

import { describeSqlite } from "../../../packages/database/test/support/sqlite-suite.js";
import { runParity } from "../src/legacy/parity.js";
import { fileSha256, writeSqliteCanonical } from "./support/sqlite-canonical.js";

const fixtureRows = fileURLToPath(new URL("../../../data/fixtures/archival-gen4-synthetic/canonical-rows.json", import.meta.url));
// 前置檢查全部通過才會連線；port 1 沒有服務
const unreachable = "postgresql://postgres:postgres@127.0.0.1:1/unused";

let root: string;
let canonical: string;

async function writeImportReport(sqlite: { sha256: string } | undefined): Promise<void> {
  await writeFile(join(root, "import-report.json"), JSON.stringify({
    status: "imported", source: "local", baseline: {},
    input: { checkpointId: "checkpoint-input", sequence: 1, parent: null, manifestSha256: "0".repeat(64), databaseDumpSha256: "0".repeat(64) },
    ...(sqlite === undefined ? {} : { sqlite: { file: "canonical.sqlite", byteSize: 1, ...sqlite } }),
  }));
}

const parity = () => runParity({ source: "local", imported: root, databaseUrl: unreachable, leaguepediaEndpoint: "https://lol.fandom.com/api.php" });

describeSqlite("legacy parity input file checks", () => {
  // hook 必須寫在 gate 之內
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "riftversus-parity-input-"));
    const rows = JSON.parse(await readFile(fixtureRows, "utf8")) as LegacyRows;
    canonical = await writeSqliteCanonical(join(root, "canonical.sqlite"), rows, { allocatePublicIds: false });
    await writeImportReport({ sha256: fileSha256(canonical) });
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  it.each(["-wal", "-shm", "-journal"])("rejects a %s sidecar next to the canonical file", async (suffix) => {
    await writeFile(`${canonical}${suffix}`, "");
    await expect(parity()).rejects.toThrow(`has a ${suffix} sidecar`);
  });

  it("rejects a main file in WAL journal mode even when its checksum matches the report", async () => {
    const writer = new DatabaseSync(canonical);
    writer.exec("pragma journal_mode = wal");
    writer.close();
    await writeImportReport({ sha256: fileSha256(canonical) });
    await expect(parity()).rejects.toThrow(/journal mode is WAL/u);
  });

  it("rejects a main file that differs from the import report", async () => {
    const writer = new DatabaseSync(canonical);
    writer.exec("update source_cursors set cursor_value = 'changed after import'");
    writer.close();
    await expect(parity()).rejects.toThrow(/does not match the sha256 recorded in import-report\.json/u);
  });

  it("rejects an import report without the SQLite checksum", async () => {
    await writeImportReport(undefined);
    await expect(parity()).rejects.toThrow(/requires a successful import-postgres report/u);
  });

  it("rejects a canonical path that is not a regular file", async () => {
    await rename(canonical, join(root, "elsewhere.sqlite"));
    await symlink(join(root, "elsewhere.sqlite"), canonical);
    await expect(parity()).rejects.toThrow(/regular file/u);
  });
});
