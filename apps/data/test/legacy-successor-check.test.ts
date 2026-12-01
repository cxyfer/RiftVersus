// 同源後繼判定（R-DATA-46 第 1 步、§9.1；P1 計畫任務 10）：清單完整性、判定案例與輸入綁定。不需要 PG；
// 由真實 PG repository 與 trigger 產生的 audit 另見 legacy-successor-check.integration.test.ts。
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { appendFile, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { legacySourceColumnTypes, legacyTables, sqliteOnlyTables, successorRules, successorRulesIdentity, type SuccessorTableRule } from "@riftversus/database/sqlite";
import { createFilesystemObjectStore } from "@riftversus/sync";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";

import { baselineTables } from "../../../packages/database/src/sqlite/migrations/001_baseline.js";
import { describeSqlite } from "../../../packages/database/test/support/sqlite-suite.js";
import { createCheckpoint } from "../src/checkpoint.js";
import { parityTables, primaryKeys } from "../src/legacy/normalize.js";
import { compareSuccessor, successorChecks, type SuccessorCheckId, type SuccessorComparison } from "../src/legacy/successor-check.js";
import { createReviewedInputLookup, digestDirectory, runSuccessorCheck } from "../src/legacy/successor-input.js";
import {
  baseRows, correct, digest, find, ids, insertFact, newGame, newSeries, object, publish, reviewedFile, reviewedText, sentinel, sourceRow,
  uuid, writeObjects, writeReviewed, type Row, type Rows,
} from "./support/successor-fixture.js";

const repository = fileURLToPath(new URL("../../../", import.meta.url));
const source = (path: string) => readFileSync(join(repository, path), "utf8");

let root: string;
let checkpoint: Rows;
let local: Rows;

const regionsFile = "data/overrides/regions.yaml";
const regionsText = "version: 1\n# regions\n";

async function check(options: { objects?: readonly string[]; unexpectedTables?: string[]; checkpointRows?: Rows } = {}): Promise<SuccessorComparison> {
  const work = await mkdtemp(join(root, "case-"));
  const keys = [...local.source_objects, ...local.media_objects].map((row) => String(row.object_key));
  await writeObjects(join(work, "objects"), options.objects ?? keys);
  await writeReviewed(join(work, "reviewed"));
  await writeReviewed(join(work, "reviewed"), "newer", regionsFile, regionsText);
  return compareSuccessor({
    checkpoint: options.checkpointRows ?? checkpoint, local, localObjects: join(work, "objects"),
    reviewedChecksums: createReviewedInputLookup(join(work, "reviewed")),
    ...(options.unexpectedTables === undefined ? {} : { unexpectedTables: options.unexpectedTables }),
  });
}

const failures = (result: SuccessorComparison) => Object.fromEntries(result.checks.filter((item) => item.status !== "passed").map((item) => [item.id, item.findings]));

async function expectSuccessor(options: Parameters<typeof check>[0] = {}): Promise<SuccessorComparison> {
  const result = await check(options);
  expect(failures(result)).toEqual({});
  expect(result).toMatchObject({ verdict: "successor", label: "同源後繼" });
  return result;
}

/** 分岔，且未通過的項目恰好是預期的那些（避免案例因其他原因意外成立）。 */
async function expectDiverged(expected: Partial<Record<SuccessorCheckId, RegExp>>, options: Parameters<typeof check>[0] = {}): Promise<SuccessorComparison> {
  const result = await check(options);
  expect(result).toMatchObject({ verdict: "diverged", label: "分岔" });
  const found = failures(result);
  expect(Object.keys(found).sort()).toEqual(Object.keys(expected).sort());
  for (const [id, pattern] of Object.entries(expected)) expect(found[id]!.join("\n")).toMatch(pattern);
  return result;
}

const createRoot = async () => { root = await mkdtemp(join(tmpdir(), "riftversus-successor-test-")); };
const removeRoot = () => rm(root, { recursive: true, force: true });
const reset = () => {
  checkpoint = baseRows();
  local = structuredClone(checkpoint);
};

// --- 清單 -------------------------------------------------------------------

describeSqlite("successor rules (R-DATA-46 step 1 lists)", () => {
  const rules = successorRules.tables as Record<string, SuccessorTableRule>;
  const allSources = [
    ...Object.values(rules).flatMap((rule) => [...rule.writes, ...rule.guards]),
    ...Object.values(successorRules.audits).flatMap((audit) => [audit.insert.source, ...audit.update.sources]),
    ...successorRules.migrationWrites, ...successorRules.downgradeWrites,
  ];

  it("classifies exactly the 21 canonical tables, including every table the PostgreSQL migrations create", () => {
    const canonical = Object.keys(baselineTables).filter((table) => !(sqliteOnlyTables as readonly string[]).includes(table)).sort();
    expect(canonical).toHaveLength(21);
    expect(Object.keys(rules).sort()).toEqual(canonical);
    expect([...parityTables].sort()).toEqual(canonical);
    expect([...legacyTables].sort()).toEqual(canonical);
    const migrations = readdirSync(join(repository, "packages/database/src/migrations")).filter((name) => name.endsWith(".ts"));
    const created = migrations.flatMap((name) => [...source(`packages/database/src/migrations/${name}`).matchAll(/create table (?:if not exists )?([a-z_]+)/giu)].map((match) => match[1]!));
    expect([...new Set(created)].sort()).toEqual(canonical);
    const byCategory = Object.fromEntries((["A", "B", "C", "D", "E"] as const).map((category) => [category, canonical.filter((table) => rules[table]!.category === category)]));
    expect(byCategory).toEqual({
      A: ["dataset_versions", "entity_public_ids", "fact_mutation_audits", "media_objects", "override_application_runs", "override_applications", "source_objects", "team_era_public_ids"],
      B: ["coverage_status", "entity_aliases", "fact_mutation_authorizations", "team_eras", "team_region_history", "tournaments"],
      C: ["entities", "media_assets", "source_cursors", "sync_runs"],
      D: ["game_facts", "series_facts"],
      E: ["game_players"],
    });
  });

  it("denies changes by default", () => {
    for (const [table, rule] of Object.entries(rules)) {
      expect(rule.deletable, table).toBe(table === "game_players");
      if (rule.category === "A" || rule.category === "B") expect(rule.mutableColumns, table).toEqual([]);
      for (const column of rule.mutableColumns) {
        expect(Object.keys(legacySourceColumnTypes(table as never)), table).toContain(column);
        expect(primaryKeys[table as keyof typeof primaryKeys], table).not.toContain(column);
      }
    }
  });

  it("cites a line of the current source for every entry", () => {
    for (const [table, rule] of Object.entries(rules)) {
      if (table === "source_cursors") {
        expect(rule.writes).toEqual([]);
        expect(rule.note).toContain("無現行寫入點");
        expect(rule.guards.length).toBeGreaterThan(0);
      } else {
        expect(rule.writes.length, table).toBeGreaterThan(0);
      }
    }
    for (const entry of allSources) {
      const [path, line] = entry.at.split(":") as [string, string];
      expect(source(path).split("\n")[Number(line) - 1], entry.at).toContain(entry.contains);
    }
  });

  it("lists every write statement of the current repositories and migrations", () => {
    const cited = new Set(allSources.map((entry) => entry.at as string));
    const statement = /\b(?:insertInto|updateTable|deleteFrom|replaceInto|mergeInto)\(|\binsert\s+into\b|\bupdate\s+[a-z_%.]+(?:\s+[a-z_]+)?\s+set\b|\bdelete\s+from\b|\btruncate\s+(?:table\s+)?[a-z_]+|ensurePublicIds\((?!db: )/iu;
    const files = ["migrations", "repositories"].flatMap((directory) => readdirSync(join(repository, "packages/database/src", directory))
      .filter((name) => name.endsWith(".ts")).map((name) => `packages/database/src/${directory}/${name}`));
    const writes = files.flatMap((path) => source(path).split("\n").flatMap((text, index) => (statement.test(text) ? [`${path}:${index + 1}`] : [])));
    expect(writes.length).toBeGreaterThan(30);
    expect(writes.filter((location) => !cited.has(location))).toEqual([]);
    // apps/data 不直接寫入 canonical 表（匯出的公開 SQLite 另有自己的 schema）
    const sources = (directory: string): string[] => readdirSync(join(repository, directory), { withFileTypes: true })
      .flatMap((entry) => (entry.isDirectory() ? sources(`${directory}/${entry.name}`) : [`${directory}/${entry.name}`]));
    expect(sources("apps/data/src").filter((path) => path.endsWith(".ts") && /\.(?:insertInto|updateTable|deleteFrom|replaceInto|mergeInto)\(/u.test(source(path)))).toEqual([]);
  });

  it("compares every column of both fact tables, matching what the app writes into the insert audit", () => {
    for (const table of ["series_facts", "game_facts"] as const) {
      const audit = successorRules.audits[table];
      const columns = baselineTables[table].columns.map((column) => ({ name: column.name, type: column.type === "bigint" ? "generation" : column.type, nullable: column.nullable }));
      expect(audit.compare).toEqual(columns);
      expect([...audit.update.fields].sort()).toEqual(columns.map((column) => column.name).sort());
      // 新增 audit 的 new_payload 就是同一個函式前兩行組出的 values 物件
      const line = Number(audit.insert.source.at.split(":")[1]);
      const values = source("packages/database/src/repositories/sync.ts").split("\n")[line - 3]!;
      expect(values).toContain("const values = {");
      expect([...values.matchAll(/[{,]\s*([a-z_]+):/gu)].map((match) => match[1])).toEqual([...audit.insert.fields]);
    }
  });

  it("pins the version and hash of the lists", () => {
    // 清單有任何修改時，提高 successorRules.version 並更新這裡的 hash
    expect(successorRulesIdentity()).toEqual({ version: 1, sha256: "ade75cdd8a08bdd761de75b938d765c4b3d793db5bce7267e43b269c3fc16189" });
    expect(successorRulesIdentity({ ...successorRules, version: 2 }).sha256).not.toBe(successorRulesIdentity().sha256);
  });

  it("documents every table, the missing write site and the roster limitation for reviewers", () => {
    const document = source("docs/sqlite-successor-rules.md");
    for (const table of parityTables) expect(document).toContain(`\`${table}\``);
    for (const id of Object.keys(successorChecks)) expect(document).toContain(`\`${id}\``);
    expect(document).toContain("無現行寫入點");
    expect(document).toContain("不是 provenance 證明");
    expect(document).toContain(successorRulesIdentity().sha256);
  });
});

// --- 同源後繼 ---------------------------------------------------------------

describeSqlite("successor-check same-origin successors", () => {
  beforeAll(createRoot);
  afterAll(removeRoot);
  beforeEach(reset);

  it("accepts an identical database", async () => {
    const result = await expectSuccessor();
    expect(result.checks.map((item) => item.id)).toEqual(Object.keys(successorChecks));
    expect(result.facts).toEqual([]);
  });

  it("accepts new rows in the append-only, public ID and insert-only tables", async () => {
    publish(local);
    const run = local.sync_runs.at(-1)!.id;
    const added = sourceRow(uuid(41), "two");
    local.source_objects.push(added);
    local.override_applications.push({ ...local.override_applications[0]!, id: uuid(51), override_file: regionsFile, checksum: `sha256:${digest(regionsText)}` });
    local.override_application_runs.push({ override_application_id: uuid(51), sync_run_id: run });
    const media = object("media/new.png", "new", "image/png");
    local.media_objects.push(media);
    local.media_assets.push({ ...local.media_assets[1]!, id: uuid(15), entity_id: ids.teamB, object_key: media.object_key });
    local.entities.push({ ...find(local, "entities", ids.teamA), id: uuid(7), slug: "charlie", canonical_name: "Charlie" });
    local.entity_aliases.push({ ...local.entity_aliases[0]!, id: uuid(16), source_key: "Alpha:alias", display_name: "A" });
    local.team_eras.push({ ...local.team_eras[0]!, id: uuid(17), slug: "alpha-older" });
    local.entity_public_ids.push({ entity_id: ids.teamB, kind: "team", public_id: "bravo" });
    local.team_era_public_ids.push({ team_era_id: uuid(17), entity_id: ids.teamA, public_id: "alpha-older" });
    local.tournaments.push({ ...local.tournaments[0]!, id: uuid(18), source_key: "U" });
    local.team_region_history.push({ ...local.team_region_history[0]!, source_key: "Bravo", team_entity_id: ids.teamB });
    local.source_cursors.push({ ...local.source_cursors[0]!, cursor_key: "other" });
    local.coverage_status.push({ ...local.coverage_status[0]!, id: uuid(32), dataset_version_id: local.dataset_versions.at(-1)!.id });
    const result = await expectSuccessor();
    expect(result.tables.source_objects).toMatchObject({ category: "A", rows: { checkpoint: 1, local: 2 }, added: [JSON.stringify({ id: uuid(41) })], removed: [], changed: [] });
  });

  it("accepts a legal is_current switch and a source cursor update", async () => {
    publish(local);
    find(local, "media_assets", ids.asset).is_current = false;
    find(local, "media_assets", ids.oldAsset).is_current = true;
    Object.assign(local.source_cursors[0]!, { cursor_value: "2", updated_at: "2026-07-02T00:00:00.000000Z" });
    await expectSuccessor();
  });

  it.each([
    ["succeeded with a publication", { status: "succeeded" }],
    ["succeeded reusing a dataset version", { status: "succeeded", reused_dataset_version_id: ids.version }],
    ["failed", { status: "failed", error: "upstream failed" }],
  ])("accepts a running sync run that is now %s", async (_name, changes) => {
    Object.assign(find(local, "sync_runs", ids.runningRun), { ...changes, finished_at: "2026-07-02T00:00:00.000000Z" });
    await expectSuccessor();
  });

  it("accepts real name adoption and a player_id filled from null", async () => {
    publish(local);
    find(local, "entities", ids.playerOne).canonical_name = "Real Name";
    Object.assign(find(local, "entities", ids.playerTwo), { player_id: "Two", canonical_name: "Second Real Name" });
    await expectSuccessor();
  });

  it("proves an authorized played_at correction that keeps the generation, from +08:00 trigger payloads", async () => {
    const audit = correct(local, "series_facts", ids.series, { played_at: "2026-06-02T10:00:00.123456Z" }, { override: ids.override });
    expect(audit.new_payload).toContain('"played_at": "2026-06-02T18:00:00.123456+08:00"');
    expect(audit.new_payload).toContain('"publication_generation": 1');
    const result = await expectSuccessor();
    expect(result.facts).toEqual([{ table: "series_facts", factId: ids.series, status: "proven", audits: [{ auditId: "9", kind: "update", provenance: `override_application:${ids.override}` }] }]);
  });

  it("proves facts created after the checkpoint and corrected later, ordering audits numerically", async () => {
    publish(local);
    insertFact(local, "series_facts", newSeries({ publication_generation: "2" }));
    const insert = insertFact(local, "game_facts", newGame({ publication_generation: "2" }));
    // app 寫的新增 audit：generation 是字串、UUID 保留大寫、毫秒時間
    expect(insert.new_payload).toContain('"publication_generation":"2"');
    expect(insert.new_payload).toContain(uuid(71).toUpperCase());
    expect(insert.audit_id).toBe("10");
    correct(local, "series_facts", uuid(61), { side_a_score: 0, side_b_score: 1, winner_team_id: ids.teamB });
    correct(local, "game_facts", uuid(71), { winner_team_id: ids.teamB });
    // 同一交易、同一來源的第二次修改沒有新的授權列
    correct(local, "game_facts", uuid(71), { retired_generation: "3" });
    local.fact_mutation_audits.reverse();
    const result = await expectSuccessor();
    expect(result.facts.find((fact) => fact.factId === uuid(71))!.audits.map((audit) => [audit.auditId, audit.kind])).toEqual([["10", "insert"], ["12", "update"], ["13", "update"]]);
    expect(local.fact_mutation_authorizations).toHaveLength(3);
  });

  it("carries the generation sentinel through the chain without passing it through Number", async () => {
    correct(local, "series_facts", ids.series, { publication_generation: sentinel });
    correct(local, "series_facts", ids.series, { played_at: "2026-06-03T00:00:00.000000Z" });
    await expectSuccessor();
    const last = local.fact_mutation_audits.at(-1)!;
    last.old_payload = String(last.old_payload).replace(sentinel, "9223372036854775806");
    await expectDiverged({ "fact-audit-chain": /does not continue the previous new_payload \(publication_generation\)/u });
  });

  it("accepts a roster replacement with a new publication of the same provider", async () => {
    publish(local);
    local.game_players = [
      { game_id: ids.game, player_entity_id: ids.playerOne, side: "b", team_entity_id: ids.teamB },
      { game_id: ids.game, player_entity_id: ids.playerThree, side: "a", team_entity_id: ids.teamA },
    ];
    await expectSuccessor();
  });

  it("accepts deleting the whole roster of a game with a new publication", async () => {
    publish(local);
    local.game_players = [];
    await expectSuccessor();
  });
});

// --- 分岔 -------------------------------------------------------------------

describeSqlite("successor-check divergence: publication history", () => {
  beforeAll(createRoot);
  afterAll(removeRoot);
  beforeEach(reset);

  it.each([
    ["source_objects", "parser_version", "v2"],
    ["override_applications", "applied_at", "2026-07-02T00:00:00.000000Z"],
    ["media_objects", "content_type", "image/webp"],
    ["fact_mutation_audits", "changed_at", "2026-07-01T00:00:00.000002Z"],
    ["entity_public_ids", "entity_id", ids.teamB],
    ["team_era_public_ids", "team_era_id", uuid(99)],
  ] as const)("rejects a modified append-only row in %s", async (table, column, value) => {
    local[table][0]![column] = value;
    const result = await check();
    expect(result.verdict).toBe("diverged");
    expect(failures(result)["append-only"]).toEqual([expect.stringContaining(`${column} may not change`)]);
  });

  it.each(parityTables.filter((table) => table !== "game_players"))("rejects a deleted checkpoint row in %s", async (table) => {
    local[table].shift();
    const result = await check();
    expect(result.verdict).toBe("diverged");
    expect(failures(result)[{ A: "append-only", B: "insert-only", C: "mutable-columns", D: "fact-audit-chain", E: "game-players" }[successorRules.tables[table].category]]!.join("\n"))
      .toMatch(/checkpoint row was deleted/u);
  });

  // 每張表中清單沒有放行的每一個非主鍵欄位
  const immutable = parityTables.flatMap((table) => {
    const rule: SuccessorTableRule = successorRules.tables[table];
    return Object.entries(legacySourceColumnTypes(table))
      .filter(([column]) => !rule.mutableColumns.includes(column) && !primaryKeys[table].includes(column))
      .map(([column, type]) => [table, column, type] as const);
  });

  it.each(immutable)("rejects a change to the unlisted column %s.%s", async (table, column, type) => {
    const row = local[table][0]!;
    const replacement = { text: "changed", uuid: uuid(999), date: "2001-02-03", timestamp: "2001-02-03T04:05:06.000007Z", json: '{"changed": true}', boolean: row[column] !== true, smallint: 99, integer: 99, bigint: "99" }[type];
    row[column] = replacement;
    const result = await check();
    expect(result.verdict).toBe("diverged");
    expect(result.tables[table]!.changed.flatMap((item) => item.columns)).toEqual([column]);
    expect(Object.values(failures(result)).flat().join("\n")).toContain(`${column} may not change`);
  });

  it("rejects two different versions of one generation", async () => {
    publish(checkpoint, "leaguepedia", "official");
    publish(local, "leaguepedia", "local");
    await expectDiverged({
      "append-only": /dataset_versions .*checkpoint row was deleted/u,
      "mutable-columns": /sync_runs .*checkpoint row was deleted/u,
      "dataset-generations": /generation 2 has a different version in the local database: local != official/u,
    });
  });

  it("rejects an ancestor of the checkpoint and swapped inputs", async () => {
    publish(checkpoint);
    await expectDiverged({
      "append-only": /checkpoint row was deleted/u,
      "mutable-columns": /sync_runs .*checkpoint row was deleted/u,
      "dataset-generations": /generation 2 .* is missing from the local database/u,
    });
  });

  it.each([
    ["skips a generation", ["3"], /new generation 3 does not continue the checkpoint \(expected 2\)/u],
    ["reuses an older generation", ["0"], /new generation 0 does not continue the checkpoint/u],
    ["leaves a gap between new versions", ["2", "4"], /new generation 4 does not continue the checkpoint \(expected 3\)/u],
  ])("rejects a publication that %s", async (_name, generations, message) => {
    for (const generation of generations) {
      publish(local);
      local.dataset_versions.at(-1)!.generation = generation;
    }
    await expectDiverged({ "dataset-generations": message });
  });

  it("rejects a checkpoint without any publication", async () => {
    checkpoint.dataset_versions = [];
    checkpoint.coverage_status = [];
    publish(local);
    local.dataset_versions = [{ ...local.dataset_versions.at(-1)!, generation: "1" }];
    local.coverage_status = [];
    await expectDiverged({ "checkpoint-history": /no common publication history/u });
  });
});

describeSqlite("successor-check divergence: mutable and roster rules", () => {
  beforeAll(createRoot);
  afterAll(removeRoot);
  beforeEach(reset);

  it.each([
    ["media_assets.attribution", () => { find(local, "media_assets", ids.asset).attribution = "someone else"; }, /attribution may not change/u],
    ["a team canonical_name", () => { find(local, "entities", ids.teamA).canonical_name = "Renamed"; }, /canonical_name may only change for a player/u],
    ["a player name without a player_id", () => { find(local, "entities", ids.playerTwo).canonical_name = "Renamed"; }, /canonical_name may only change for a player/u],
    ["a replaced player_id", () => { find(local, "entities", ids.playerOne).player_id = "Other"; }, /player_id may only be filled from null/u],
    ["a cleared player_id", () => { find(local, "entities", ids.playerOne).player_id = null; }, /player_id may only be filled from null/u],
    ["a player_id on a team", () => { find(local, "entities", ids.teamA).player_id = "Alpha"; }, /player_id may only be filled from null on a player/u],
    ["an entity slug", () => { find(local, "entities", ids.playerOne).slug = "moved"; }, /slug may not change/u],
    ["a finished sync run", () => { find(local, "sync_runs", ids.publishedRun).finished_at = "2026-07-02T00:00:00.000000Z"; }, /a succeeded run may not change/u],
    ["a succeeded run turned failed", () => { Object.assign(find(local, "sync_runs", ids.publishedRun), { status: "failed", error: "x" }); }, /a succeeded run may not change to failed/u],
    ["a running run edited in place", () => { find(local, "sync_runs", ids.runningRun).error = "x"; }, /a running run may not change to running/u],
    ["a successful run with an error", () => { Object.assign(find(local, "sync_runs", ids.runningRun), { status: "succeeded", finished_at: "2026-07-02T00:00:00.000000Z", error: "x" }); }, /running to succeeded may not change error/u],
    ["a failed run reusing a version", () => { Object.assign(find(local, "sync_runs", ids.runningRun), { status: "failed", finished_at: "2026-07-02T00:00:00.000000Z", reused_dataset_version_id: ids.version }); }, /running to failed may not change reused_dataset_version_id/u],
    ["a finished run without finished_at", () => { find(local, "sync_runs", ids.runningRun).status = "failed"; }, /requires finished_at/u],
  ])("rejects %s", async (_name, tamper, message) => {
    tamper();
    await expectDiverged({ "mutable-columns": message });
  });

  it("rejects a modified insert-only row", async () => {
    local.entity_aliases[0]!.display_name = "Renamed";
    await expectDiverged({ "insert-only": /entity_aliases .*display_name may not change/u });
  });

  it.each([
    ["a team that does not match the side", () => { publish(local); local.game_players[0]!.team_entity_id = ids.teamB; }, /team_entity_id does not match side a/u],
    ["a side that does not match the team", () => { publish(local); local.game_players[0]!.side = "b"; }, /team_entity_id does not match side b/u],
    ["a new row whose entity is not a player", () => { publish(local); local.game_players.push({ game_id: ids.game, player_entity_id: ids.teamB, side: "a", team_entity_id: ids.teamA }); }, /the entity is not a player/u],
    ["a changed roster without a new publication", () => { local.game_players.pop(); }, /no publication after the checkpoint by provider leaguepedia/u],
    ["an emptied roster without a new publication", () => { local.game_players = []; }, /no publication after the checkpoint/u],
    ["a changed roster published only by another provider", () => { publish(local, "fixture"); local.game_players.pop(); }, /no publication after the checkpoint by provider leaguepedia/u],
    ["a roster of a game that does not exist", () => { publish(local); local.game_players.push({ game_id: uuid(404), player_entity_id: ids.playerThree, side: "a", team_entity_id: ids.teamA }); }, /the game does not exist/u],
  ])("rejects %s", async (_name, tamper, message) => {
    tamper();
    await expectDiverged({ "game-players": message });
  });

  it("checks every row of a changed roster, not only the changed rows", async () => {
    checkpoint.game_players[1]!.team_entity_id = ids.teamA;
    local = structuredClone(checkpoint);
    publish(local);
    local.game_players.shift();
    await expectDiverged({ "game-players": new RegExp(`${ids.playerTwo}: team_entity_id does not match side b`, "u") });
  });
});

describeSqlite("successor-check divergence: fact audit chain", () => {
  beforeAll(createRoot);
  afterAll(removeRoot);
  beforeEach(reset);

  const moveSeries = (day: number, table: "series_facts" = "series_facts") => correct(local, table, ids.series, { played_at: `2026-06-0${day}T10:00:00.000000Z` });
  const payload = (row: Row, column: "old_payload" | "new_payload", from: string, to: string) => {
    expect(String(row[column])).toContain(from);
    row[column] = String(row[column]).replace(from, to);
  };

  it.each([
    ["a fact change without any audit", () => { find(local, "series_facts", ids.series).played_at = "2026-06-02T10:00:00.000000Z"; }, /differs from the checkpoint without any new audit \(played_at\)/u],
    ["a change of one microsecond without any audit", () => { find(local, "game_facts", ids.game).played_at = "2026-06-01T10:00:00.000001Z"; }, /differs from the checkpoint without any new audit/u],
    ["a deleted fact", () => { local.game_facts = []; local.game_players = []; publish(local); }, /the fact was deleted/u],
    ["a new fact without any audit", () => { local.series_facts.push(newSeries()); }, /new fact without any new audit/u],
    ["a missing first audit", () => { const first = moveSeries(2); moveSeries(3); local.fact_mutation_audits.splice(local.fact_mutation_audits.indexOf(first), 1); }, /old_payload does not continue the checkpoint row \(played_at\)/u],
    ["a missing middle audit", () => { moveSeries(2); const middle = moveSeries(3); moveSeries(4); local.fact_mutation_audits.splice(local.fact_mutation_audits.indexOf(middle), 1); }, /old_payload does not continue the previous new_payload/u],
    ["a missing last audit", () => { moveSeries(2); local.fact_mutation_audits.splice(local.fact_mutation_audits.indexOf(moveSeries(3)), 1); }, /the current row does not equal the last new_payload \(played_at\)/u],
    ["audits in the wrong order", () => { const first = moveSeries(2); const second = moveSeries(3); [first.audit_id, second.audit_id] = [second.audit_id, first.audit_id]; }, /does not continue/u],
    ["a current row that differs from the last new_payload", () => { moveSeries(2); find(local, "series_facts", ids.series).completed = false; }, /the current row does not equal the last new_payload \(completed\)/u],
    ["a reverted fact whose chain is broken", () => { const audit = moveSeries(2); find(local, "series_facts", ids.series).played_at = "2026-06-01T10:00:00.000000Z"; expect(audit).toBeDefined(); }, /the current row does not equal the last new_payload/u],
    ["a payload missing a nullable field", () => { payload(moveSeries(2), "new_payload", ', "retired_generation": null', ""); }, /missing \[retired_generation\]/u],
    ["a payload with an unknown field", () => { payload(moveSeries(2), "new_payload", "{", '{"extra": 1, '); }, /unexpected \[extra\]/u],
    ["a payload with a duplicate key", () => { payload(moveSeries(2), "new_payload", "{", '{"best_of": 1, '); }, /duplicate/u],
    ["a null where the row has a value", () => { payload(moveSeries(2), "new_payload", `"side_a_era_id": "${ids.era}"`, '"side_a_era_id": null'); }, /the current row does not equal the last new_payload \(side_a_era_id\)/u],
    ["a number written as text", () => { payload(moveSeries(2), "new_payload", '"side_a_score": 1', '"side_a_score": "1"'); }, /side_a_score is not a nullable smallint/u],
    ["a fractional number", () => { payload(moveSeries(2), "new_payload", '"best_of": 1', '"best_of": 1.0000000000000000001'); }, /new_payload contains a non-integer number and cannot be compared without loss/u],
    ["a boolean written as an integer", () => { payload(moveSeries(2), "new_payload", '"completed": true', '"completed": 1'); }, /completed is not a boolean/u],
    ["an intermediate payload of another fact", () => { const first = moveSeries(2); const second = moveSeries(3); payload(first, "new_payload", ids.series, uuid(61)); payload(second, "old_payload", ids.series, uuid(61)); }, /payload id .* is not the audited fact/u],
    ["an empty old_payload on an existing fact", () => { moveSeries(2).old_payload = "{}"; }, /an empty old_payload is only valid as the first audit of a new fact/u],
    ["an empty new_payload", () => { moveSeries(2).new_payload = "{}"; }, /new_payload is empty/u],
    ["a new fact whose first audit is not an insert", () => { publish(local); local.series_facts.push(newSeries()); correct(local, "series_facts", uuid(61), { side_a_score: 1 }); }, /the first audit of a new fact must have an empty old_payload/u],
    ["a second insert audit in the chain", () => { insertFact(local, "series_facts", newSeries()); local.fact_mutation_audits.push({ ...local.fact_mutation_audits.at(-1)!, audit_id: "100" }); }, /an empty old_payload is only valid as the first audit/u],
    ["an audit for a fact that does not exist", () => { insertFact(local, "game_facts", newGame()); local.game_facts.pop(); }, /references a fact that does not exist/u],
    ["an audit filed under the other fact table", () => { moveSeries(2).fact_table = "game_facts"; }, /series_facts .*without any new audit \(played_at\)[\s\S]*game_facts .*references a fact that does not exist/u],
  ])("rejects %s", async (_name, tamper, message) => {
    tamper();
    const result = await check();
    expect(result.verdict).toBe("diverged");
    expect([...(failures(result)["fact-audit-chain"] ?? []), ...(failures(result).input ?? [])].join("\n")).toMatch(message);
  });

  it("rejects a checkpoint that audits a fact it does not contain", async () => {
    checkpoint.fact_mutation_audits.push({ ...checkpoint.fact_mutation_audits[0]!, audit_id: "9", fact_id: uuid(61) });
    local = structuredClone(checkpoint);
    insertFact(local, "series_facts", newSeries());
    await expectDiverged({ "fact-audit-chain": /the checkpoint has audits for a fact it does not contain/u });
  });

  it("rejects an insert audit with override provenance", async () => {
    insertFact(local, "series_facts", newSeries(), { override: ids.override }).source_object_id = null;
    await expectDiverged({ "fact-audit-chain": /an insert audit is written with source object provenance/u });
  });

  it.each([
    ["both provenance columns", (audit: Row) => { audit.override_application_id = ids.override; }],
    ["no provenance", (audit: Row) => { audit.source_object_id = null; }],
  ])("rejects an audit with %s", async (_name, tamper) => {
    tamper(moveSeries(2));
    const result = await check();
    expect(failures(result)["fact-audit-chain"]!.join("\n")).toMatch(/must reference exactly one provenance/u);
  });

  it("rejects a new audit numbered before the checkpoint maximum", async () => {
    moveSeries(2).audit_id = "3";
    await expectDiverged({ "audit-id-order": /must be greater than the checkpoint maximum 8/u });
  });

  it.each([
    ["no authorization row", () => { moveSeries(2); local.fact_mutation_authorizations.pop(); }],
    ["an authorization for another provenance", () => { moveSeries(2); local.fact_mutation_authorizations.at(-1)!.provenance_id = uuid(404); }],
    ["an authorization for another fact", () => { moveSeries(2); local.fact_mutation_authorizations.at(-1)!.fact_id = ids.game; }],
  ])("rejects a trigger audit with %s", async (_name, tamper) => {
    tamper();
    const result = await expectDiverged({ "audit-authorization": /has no fact_mutation_authorizations row/u });
    expect(result.facts[0]).toMatchObject({ factId: ids.series, status: "failed" });
  });
});

describeSqlite("successor-check divergence: provenance and input", () => {
  beforeAll(createRoot);
  afterAll(removeRoot);
  beforeEach(reset);

  const correctWithSource = (key: string, extra: Row = {}) => {
    local.source_objects.push({ ...sourceRow(uuid(42), key), ...extra });
    correct(local, "series_facts", ids.series, { played_at: "2026-06-02T10:00:00.000000Z" }, { source: uuid(42) });
  };
  const keys = () => [...local.source_objects, ...local.media_objects].map((row) => String(row.object_key));

  it("rejects an audit that references a missing source object or override application", async () => {
    correct(local, "series_facts", ids.series, { played_at: "2026-06-02T10:00:00.000000Z" }, { source: uuid(404) });
    correct(local, "game_facts", ids.game, { played_at: "2026-06-02T10:00:00.000000Z" }, { override: uuid(405) });
    const result = await expectDiverged({ "fact-provenance": /source_objects .*404: referenced by a new audit but missing[\s\S]*override_applications .*405: referenced by a new audit but missing/u });
    expect(result.facts.map((fact) => fact.status)).toEqual(["failed", "failed"]);
  });

  it.each([
    ["the checksum", { checksum: "0".repeat(64) }, /checksum .* != 0{64}/u],
    ["the byte size", { byte_size: "1" }, /byte size \d+ != 1/u],
    ["the content type", { content_type: "text/html" }, /content type application\/json != text\/html/u],
  ])("rejects a referenced source whose object does not match %s", async (_name, extra, message) => {
    correctWithSource("mismatch", extra);
    const result = await expectDiverged({ "fact-provenance": message });
    expect(result.facts[0]!.status).toBe("failed");
  });

  it("rejects a referenced source whose object is missing, including a checkpoint source", async () => {
    correct(local, "series_facts", ids.series, { played_at: "2026-06-02T10:00:00.000000Z" });
    await expectDiverged({ "fact-provenance": /missing object sources\/one/u }, { objects: keys().filter((key) => key !== "sources/one") });
  });

  it("rejects a referenced source whose bytes were corrupted", async () => {
    correctWithSource("corrupt");
    const work = await mkdtemp(join(root, "corrupt-"));
    await writeObjects(work, keys());
    await writeFile(join(work, "sources/corrupt/body"), "tampered");
    const result = await compareSuccessor({ checkpoint, local, localObjects: work, reviewedChecksums: async () => [String(local.override_applications[0]!.checksum)] });
    expect(failures(result)).toEqual({ "fact-provenance": [expect.stringContaining("sources/corrupt")] });
  });

  it.each(["byte_size", "content_type"])("rejects a referenced source without %s", async (column) => {
    correctWithSource(`unverifiable-${column}`, { [column]: null });
    await expectDiverged({ "source-metadata": /byte_size and content_type are required/u });
  });

  it.each([
    ["a different reviewed input", `sha256:${"b".repeat(64)}`, reviewedFile, /no archived reviewed input .* has checksum/u],
    ["another file's checksum", `sha256:${digest(reviewedText)}`, "data/overrides/regions.yaml", /no archived reviewed input data\/overrides\/regions.yaml/u],
    ["an unrecognized checksum form", digest(reviewedText), reviewedFile, /is not a sha256 reviewed input checksum/u],
    ["a path outside the archive", `sha256:${digest(reviewedText)}`, "../current/data/overrides/identities.yaml", /no archived reviewed input/u],
  ])("rejects an override application used by an audit with %s", async (_name, checksum, file, message) => {
    local.override_applications.push({ ...local.override_applications[0]!, id: uuid(52), override_file: file, checksum });
    correct(local, "series_facts", ids.series, { played_at: "2026-06-02T10:00:00.000000Z" }, { override: uuid(52) });
    await expectDiverged({ "fact-provenance": message });
  });

  it("verifies a checkpoint override application referenced by a new audit", async () => {
    checkpoint.override_applications[0]!.checksum = `sha256:${"c".repeat(64)}`;
    local = structuredClone(checkpoint);
    correct(local, "series_facts", ids.series, { played_at: "2026-06-02T10:00:00.000000Z" }, { override: ids.override });
    await expectDiverged({ "fact-provenance": /no archived reviewed input/u });
  });

  it("rejects added source and media objects that no audit references but the archive lacks", async () => {
    local.source_objects.push(sourceRow(uuid(43), "unreferenced"));
    local.media_objects.push(object("media/absent.png", "absent", "image/png"));
    await expectDiverged({ "added-objects": /missing object media\/absent.png[\s\S]*|missing object sources\/unreferenced/u }, { objects: keys().filter((key) => !/absent|unreferenced/u.test(key)) });
  });

  it("rejects an added media row that disagrees with a source object of the same key", async () => {
    local.media_objects.push({ ...object("sources/one"), content_type: "image/png" });
    const result = await check();
    expect(Object.values(failures(result)).flat().join("\n")).toMatch(/sources\/one: media_objects metadata conflicts/u);
  });

  it("rejects an added override application without an archived reviewed input", async () => {
    local.override_applications.push({ ...local.override_applications[0]!, id: uuid(53), checksum: `sha256:${"d".repeat(64)}` });
    await expectDiverged({ "added-override-inputs": /no archived reviewed input/u });
  });

  it("rejects tables outside the canonical set", async () => {
    await expectDiverged({ "unexpected-tables": /local: public.extra_facts/u }, { unexpectedTables: ["local: public.extra_facts"] });
  });

  it.each([
    ["a duplicate primary key", () => { local.entities.push({ ...local.entities[0]! }); }, /duplicate primary key/u],
    ["a duplicate primary key with different content", () => { local.source_objects.unshift({ ...local.source_objects[0]!, checksum: "x" }); }, /duplicate primary key/u],
    ["a millisecond timestamp", () => { local.sync_runs[0]!.started_at = "2026-07-01T00:00:00.000Z"; }, /6 fractional digits/u],
    ["a fractional number in a JSON column", () => { local.media_assets[0]!.rights_basis = '{"revisionId": 1.0000000000000000001}'; }, /non-integer number/u],
    ["invalid JSON", () => { local.fact_mutation_audits[0]!.new_payload = "{"; }, /Invalid JSON/u],
    ["a table on one side only", () => { (local as Record<string, Row[]>).extra = []; }, /local: unexpected table extra/u],
  ])("rejects %s", async (_name, tamper, message) => {
    tamper();
    const result = await check({ objects: [] });
    expect(result.verdict).toBe("diverged");
    expect(failures(result).input!.join("\n")).toMatch(message);
  });

  it.each([
    ["a missing table", () => { delete (local as Partial<Rows>).source_cursors; }, /local: missing table source_cursors/u],
    ["a missing column", () => { delete local.sync_runs[0]!.error; }, /missing column error/u],
    ["an unknown column", () => { local.sync_runs[0]!.extra = 1; }, /unexpected columns: extra/u],
  ])("reports the remaining checks as not run for %s", async (_name, tamper, message) => {
    tamper();
    const result = await check({ objects: [] });
    expect(result).toMatchObject({ verdict: "diverged", tables: {} });
    expect(failures(result).input!.join("\n")).toMatch(message);
    expect(result.checks.filter((item) => item.status === "not-run").length).toBeGreaterThan(8);
  });
});

// --- 輸入綁定 ---------------------------------------------------------------

describeSqlite("successor-check input binding", () => {
  beforeEach(async () => { reset(); await createRoot(); });
  afterAll(removeRoot);

  async function packs(): Promise<{ checkpoint: string; archive: string; dumps: Record<"checkpoint" | "local", Buffer> }> {
    const objects = join(root, "objects");
    const keys = local.source_objects.concat(local.media_objects).map((row) => String(row.object_key));
    await writeObjects(objects, keys);
    const dumps = { checkpoint: Buffer.from("checkpoint dump"), local: Buffer.from("local dump") };
    const inputs = [...local.source_objects, ...local.media_objects].map((row) => ({ key: String(row.object_key), checksum: String(row.checksum), contentType: String(row.content_type), byteSize: Number(row.byte_size) }));
    const archive = join(root, "pre-cutover-local-20261201");
    for (const [directory, dump, id, sequence] of [[join(root, "checkpoint"), dumps.checkpoint, "checkpoint-12", 12], [join(archive, "database"), dumps.local, "local-pack", 1]] as const) {
      await createCheckpoint({ directory, databaseDump: dump, objects: inputs, store: createFilesystemObjectStore(objects), id, parentId: null, sequence, codeSha: "a".repeat(40) });
    }
    await writeReviewed(join(archive, "reviewed-inputs"));
    return { checkpoint: join(root, "checkpoint"), archive, dumps };
  }
  const load = (during: () => Promise<void> = async () => {}) => async (side: "checkpoint" | "local") => {
    await during();
    return { rows: side === "checkpoint" ? checkpoint : local, unexpectedTables: [], appliedMigrations: [] };
  };

  it("starts the report with the checkpoint, dump and archive checksums and the rules identity", async () => {
    correct(local, "series_facts", ids.series, { played_at: "2026-06-02T10:00:00.000000Z" }, { override: ids.override });
    const input = await packs();
    const report = await runSuccessorCheck({ checkpoint: input.checkpoint, archive: input.archive, loadDatabase: load() });
    expect(Object.keys(report)[0]).toBe("binding");
    // 與文件記載的指令相同的算法
    const shell = (directory: string) => execFileSync("sh", ["-c", "find . -type f -printf '%P\\0' | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum"], { cwd: directory }).toString().split(" ")[0];
    expect(report.binding).toEqual({
      checkpoint: { id: "checkpoint-12", sequence: 12, manifestSha256: digest(readFileSync(join(input.checkpoint, "manifest.json"))), databaseDumpSha256: digest(input.dumps.checkpoint) },
      local: {
        archive: input.archive, archiveSha256: shell(input.archive), archiveFiles: (await digestDirectory(input.archive)).files,
        reviewedInputsSha256: shell(join(input.archive, "reviewed-inputs")), packId: "local-pack",
        manifestSha256: digest(readFileSync(join(input.archive, "database/manifest.json"))), databaseDumpSha256: digest(input.dumps.local),
      },
      rules: successorRulesIdentity(),
    });
    expect(report).toMatchObject({ verdict: "successor", label: "同源後繼" });
    await appendFile(join(input.archive, "reviewed-inputs/current", reviewedFile), "# edited\n");
    const edited = await runSuccessorCheck({ checkpoint: input.checkpoint, archive: input.archive, loadDatabase: load() });
    expect(edited.binding.local.archiveSha256).not.toBe(report.binding.local.archiveSha256);
    expect(edited.binding.local.reviewedInputsSha256).not.toBe(report.binding.local.reviewedInputsSha256);
    expect(edited.verdict).toBe("diverged");
  });

  it("fails when the archive changes during the comparison", async () => {
    const input = await packs();
    const during = () => writeFile(join(input.archive, "note.txt"), String(Math.random()));
    await expect(runSuccessorCheck({ checkpoint: input.checkpoint, archive: input.archive, loadDatabase: load(during) })).rejects.toThrow(/inputs changed/u);
  });

  it("rejects symbolic links and a damaged pack before reading a database", async () => {
    const input = await packs();
    const never = async () => { throw new Error("database must not be read"); };
    await symlink(join(input.checkpoint, "manifest.json"), join(input.archive, "link"));
    await expect(runSuccessorCheck({ checkpoint: input.checkpoint, archive: input.archive, loadDatabase: never })).rejects.toThrow(/Only regular files/u);
    await rm(join(input.archive, "link"));
    await appendFile(join(input.archive, "database/database.dump"), "x");
    await expect(runSuccessorCheck({ checkpoint: input.checkpoint, archive: input.archive, loadDatabase: never })).rejects.toThrow(/byte size mismatch/u);
  });
});
