import { afterEach, beforeEach, expect, it } from "vitest";

import { checkNullPass, constraintCases, kindGuardedForeignKeys, unreachableViolations } from "./fixtures/constraint-cases.js";
import { createTemporarySqlite, readInventory, runSqliteCase, type TemporarySqlite } from "./fixtures/sqlite-cases.js";
import { indexDispositions, portedConstraints, sqliteOnly } from "./fixtures/sqlite-constraint-map.js";
import { describeSqlite } from "./support/sqlite-suite.js";

const inventory = readInventory();
const ported = new Set(Object.values(portedConstraints).flat());
const portedOfType = (...types: string[]) => inventory.constraints.filter((item) => ported.has(item.name) && types.includes(item.type));

describeSqlite("sqlite constraint cases", () => {
  let sqlite: TemporarySqlite;
  beforeEach(async () => { sqlite = await createTemporarySqlite({ parents: true }); });
  afterEach(async () => { await sqlite.destroy(); });

  it.each(constraintCases.map((entry) => [entry.name, entry] as const))("%s", async (_name, entry) => {
    const outcome = await runSqliteCase(sqlite.db, entry.table, entry.row);
    const expected = entry.expect === "ok" || entry.expect.kind === "check"
      ? entry.expect
      : { kind: entry.expect.kind, columns: entry.expect.columns };
    expect(outcome).toEqual(expected);
  });

  it("covers every ported and SQLite-only CHECK with a legal and an illegal case", () => {
    const checks = [
      ...portedOfType("c").map((item) => ({ table: item.table, name: item.name })),
      ...Object.entries(sqliteOnly.checks).flatMap(([table, names]) => names.map((name) => ({ table, name }))),
    ];
    const missing: string[] = [];
    for (const { table, name } of checks) {
      const cases = constraintCases.filter((entry) => entry.table === table);
      if (!cases.some((entry) => entry.expect === "ok" && entry.legalFor?.includes(name))) missing.push(`${name}: legal`);
      // 無法單獨違反者，仍須有以較前約束回報的拒絕案例
      const reportedAs = unreachableViolations[name]?.reportedAs ?? name;
      if (!cases.some((entry) => entry.expect !== "ok" && entry.expect.constraint === reportedAs)) missing.push(`${name}: illegal`);
    }
    expect(missing).toEqual([]);
    const known = new Set(checks.map((item) => item.name));
    expect(constraintCases.flatMap((entry) => entry.legalFor ?? []).filter((name) => !known.has(name))).toEqual([]);
  });

  it("explains why no ported CHECK can pass by evaluating to NULL", () => {
    expect(Object.keys(checkNullPass).sort()).toEqual(portedOfType("c").map((item) => item.name).sort());
  });

  it("covers every ported key constraint and partial unique index with a violation", () => {
    const violated = new Set(constraintCases.flatMap((entry) => (entry.expect === "ok" ? [] : [entry.expect.constraint])));
    const partialUnique = inventory.indexes
      .filter((item) => item.definition.startsWith("CREATE UNIQUE INDEX") && item.definition.includes(" WHERE ") && indexDispositions[item.name]?.disposition === "ported")
      .map((item) => item.name);
    const required = [...portedOfType("p", "u", "f").map((item) => item.name), ...partialUnique];
    expect(required.filter((name) => !violated.has(name) && !kindGuardedForeignKeys.includes(name))).toEqual([]);
    expect(kindGuardedForeignKeys.filter((name) => !ported.has(name) || violated.has(name))).toEqual([]);
  });
});
