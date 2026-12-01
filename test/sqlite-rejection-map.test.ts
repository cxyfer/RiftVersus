import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import ts from "typescript";
import { describe, expect, it } from "vitest";

import { pgIntegrationFiles, rejectionMap, type RejectionRow } from "../packages/database/test/sqlite-rejection-map.js";

// 拒絕案例對照表的守門測試（P1 計畫 §0.3）。只做靜態解析，不需要 PG，也不載入 SQLite 模組。
/** 任務 6 完成時改為 false，之後不得再有任何 pending。 */
const allowPending = true;

const root = fileURLToPath(new URL("..", import.meta.url));
const readRepositoryFile = (path: string): string | null =>
  (existsSync(`${root}${path}`) ? readFileSync(`${root}${path}`, "utf8") : null);

interface ParsedTest { title: string | null; assertions: number; disabled: boolean }

// 換行排版的 `.rejects\n.toThrow` 也要算到
const countAssertions = (text: string) => text.replace(/\s*\.\s*/gu, ".").match(/\.rejects\.|toThrow\(/gu)?.length ?? 0;

/** callee 鏈（it、it.each(...)、it.skip）最左側的識別字與經過的屬性名。 */
function calleeChain(expression: ts.Expression): { root: string; properties: string[] } {
  if (ts.isIdentifier(expression)) return { root: expression.text, properties: [] };
  if (ts.isPropertyAccessExpression(expression)) {
    const chain = calleeChain(expression.expression);
    return { root: chain.root, properties: [...chain.properties, expression.name.text] };
  }
  if (ts.isCallExpression(expression) || ts.isTaggedTemplateExpression(expression)) {
    return calleeChain(ts.isCallExpression(expression) ? expression.expression : expression.tag);
  }
  return { root: "", properties: [] };
}

function parseTests(source: string): ParsedTest[] {
  const file = ts.createSourceFile("suite.ts", source, ts.ScriptTarget.Latest, true);
  const tests: ParsedTest[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const { root: name, properties } = calleeChain(node.expression);
      if (name === "it" || name === "test") {
        const [title] = node.arguments;
        tests.push({
          title: title !== undefined && ts.isStringLiteralLike(title) ? title.text : null,
          assertions: countAssertions(node.getText(file)),
          disabled: properties.some((property) => property === "skip" || property === "todo"),
        });
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return tests;
}

interface MapInput {
  rows: readonly RejectionRow[];
  pgFiles: readonly string[];
  read: (path: string) => string | null;
  allowPending: boolean;
}

function mapViolations({ rows, pgFiles, read, allowPending: pendingAllowed }: MapInput): string[] {
  const violations: string[] = [];
  const duplicated = rows.map((row) => row.id).filter((id, index, ids) => ids.indexOf(id) !== index);
  violations.push(...duplicated.map((id) => `${id}: duplicate id`));
  violations.push(...rows.filter((row) => !pgFiles.includes(row.pgFile)).map((row) => `${row.id}: ${row.pgFile} is not in the fixed list`));

  for (const path of pgFiles) {
    const source = read(path);
    if (source === null) {
      violations.push(`${path}: file does not exist`);
      continue;
    }
    const tests = parseTests(source);
    const fileRows = rows.filter((row) => row.pgFile === path);
    const titles = new Set<string>();
    for (const { title, assertions } of tests) {
      if (title === null) {
        violations.push(`${path}: test title is not a string literal`);
        continue;
      }
      if (titles.has(title)) violations.push(`${path}: duplicate test title "${title}"`);
      titles.add(title);
      const mapped = fileRows.filter((row) => row.pgTest === title);
      if (mapped.length === 0) violations.push(`${path}: "${title}" is not in the rejection map`);
      violations.push(...mapped.filter((row) => row.assertions !== assertions)
        .map((row) => `${row.id}: assertions is ${row.assertions} but "${title}" has ${assertions}`));
    }
    violations.push(...fileRows.filter((row) => !titles.has(row.pgTest)).map((row) => `${row.id}: "${row.pgTest}" does not exist in ${path}`));
    // 寫在 it 之外的 helper 斷言不會被任何標題計到
    const attributed = tests.reduce((total, test) => total + test.assertions, 0);
    if (countAssertions(source) !== attributed) violations.push(`${path}: rejection assertions exist outside it() blocks`);
  }

  const missingTest = (file: string, title: string) => {
    const source = read(file);
    return source === null || !parseTests(source).some((test) => test.title === title && !test.disabled);
  };
  for (const row of rows) {
    if (row.disposition === "ported") {
      if (row.sqliteFile === undefined || row.sqliteTest === undefined || missingTest(row.sqliteFile, row.sqliteTest)) {
        violations.push(`${row.id}: ported test "${row.sqliteTest}" does not exist in ${row.sqliteFile}`);
      }
    }
    if (row.disposition === "replaced") {
      if (!row.reason) violations.push(`${row.id}: replaced requires a reason`);
      if ((row.replacedBy?.length ?? 0) === 0) violations.push(`${row.id}: replaced requires replacedBy`);
      violations.push(...(row.replacedBy ?? []).filter((item) => missingTest(item.sqliteFile, item.sqliteTest))
        .map((item) => `${row.id}: replacement "${item.sqliteTest}" does not exist in ${item.sqliteFile}`));
    } else if (row.replacedBy !== undefined) {
      violations.push(`${row.id}: replacedBy is only allowed on replaced rows`);
    }
    if (row.disposition === "not-applicable" && !row.reason) violations.push(`${row.id}: not-applicable requires a reason`);
    if (row.disposition === "pending") {
      if (!pendingAllowed) violations.push(`${row.id}: pending is no longer allowed`);
      else if (row.task !== "5" && row.task !== "6") violations.push(`${row.id}: pending is only allowed for tasks 5 and 6`);
    }
  }
  return violations;
}

describe("sqlite rejection map", () => {
  it("covers every PG integration test with matching rejection counts and existing SQLite tests", () => {
    expect(pgIntegrationFiles).toHaveLength(12);
    expect(mapViolations({ rows: rejectionMap, pgFiles: pgIntegrationFiles, read: readRepositoryFile, allowPending })).toEqual([]);
  });

  it("parses titles and counts assertions per test, including each, wrapped and disabled forms", () => {
    expect(parseTests(`
      describeWithDatabase("suite", () => {
        it("plain", async () => { await expect(a()).rejects
          .toThrow(/x/); expect(b).toThrow(); });
        it.each([1, 2])("each %s", () => { expect(c).toBeNull(); });
        it.skip("skipped", () => { void expect(d).rejects.toBe(e); });
      });
    `)).toEqual([
      { title: "plain", assertions: 3, disabled: false },
      { title: "each %s", assertions: 0, disabled: false },
      { title: "skipped", assertions: 1, disabled: true },
    ]);
  });

  it("reports every kind of drift between the suites and the map", () => {
    const files: Record<string, string> = {
      "pg.ts": 'it("a", () => { expect(x).toThrow(); }); it("unmapped", () => {}); function helper() { expect(y).toThrow(); }',
      "sqlite.ts": 'it("present", () => {}); it.skip("disabled", () => {});',
    };
    const row = (id: string, overrides: Partial<RejectionRow>): RejectionRow =>
      ({ id, pgFile: "pg.ts" as RejectionRow["pgFile"], pgTest: "a", assertions: 1, task: "4b", disposition: "ported", sqliteFile: "sqlite.ts", sqliteTest: "present", ...overrides });
    const violations = (rows: RejectionRow[], pending = true) =>
      mapViolations({ rows, pgFiles: ["pg.ts", "absent.ts"], read: (path) => files[path] ?? null, allowPending: pending });
    const baseline = ['pg.ts: "unmapped" is not in the rejection map', "pg.ts: rejection assertions exist outside it() blocks", "absent.ts: file does not exist"];

    expect(violations([row("ok", {})])).toEqual(baseline);
    expect(violations([
      row("count", { assertions: 2 }),
      row("stale", { pgTest: "gone" }),
      row("ported", { sqliteTest: "disabled" }),
      row("empty", { disposition: "replaced", reason: "r", replacedBy: [] }),
      row("dangling", { disposition: "replaced", reason: "r", replacedBy: [{ sqliteFile: "sqlite.ts", sqliteTest: "missing" }] }),
      row("reason", { disposition: "not-applicable" }),
      row("early", { disposition: "pending" }),
      row("early", { disposition: "pending", task: "5" }),
    ]).filter((item) => !baseline.includes(item))).toEqual([
      "early: duplicate id",
      'count: assertions is 2 but "a" has 1',
      'stale: "gone" does not exist in pg.ts',
      'ported: ported test "disabled" does not exist in sqlite.ts',
      "empty: replaced requires replacedBy",
      'dangling: replacement "missing" does not exist in sqlite.ts',
      "reason: not-applicable requires a reason",
      "early: pending is only allowed for tasks 5 and 6",
    ]);
    expect(violations([row("later", { disposition: "pending", task: "6" })], false)).toContain("later: pending is no longer allowed");
  });
});
