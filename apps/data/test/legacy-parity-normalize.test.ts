// parity 的正規化規則（R-DATA-42；P1 計畫任務 9）：不需要 PG。
import { encodeJson, legacyDerivedColumns, legacySourceColumns, legacySourceColumnTypes, legacyTables } from "@riftversus/database/sqlite";
import { expect, it } from "vitest";

import { describeSqlite } from "../../../packages/database/test/support/sqlite-suite.js";
import {
  canonicalJson, diffTables, foldColumns, normalizeTable, normalizeValue, parityTables, primaryKeys, sqliteOnlyColumns, sqliteRowToSource,
} from "../src/legacy/normalize.js";

describeSqlite("legacy parity normalization", () => {
  it("serializes JSON with the encodeJson key order without passing integers through Number", () => {
    for (const text of ['{"b": 1, "a": [1, 2, {"d": null, "c": true}]}', '{"10": 1, "2": 2, "a": 3, "B": 4}', '{"name": "이상혁 \\u0001 \\"quoted\\""}', "[]", '{"x": -0, "y": 1.50, "z": 1e2}']) {
      expect(canonicalJson(text)).toBe(encodeJson(JSON.parse(text)));
    }
    // PG 歷史稽核的 generation sentinel 超出 double 精度，必須逐位保留
    expect(canonicalJson('{"publication_generation": 9223372036854775807, "id": "x"}')).toBe('{"id":"x","publication_generation":9223372036854775807}');
    expect(canonicalJson("9223372036854775807")).not.toBe(JSON.stringify(JSON.parse("9223372036854775807")));
    expect(canonicalJson('{"a": 1}')).toBe(canonicalJson('{ "a" : 1 }'));
    expect(() => canonicalJson('{"a": 1, "a": 2}')).toThrow(/duplicate key/u);
    expect(() => canonicalJson('{"a": 1')).toThrow(/Invalid JSON/u);
    expect(() => canonicalJson('{"a": 1} x')).toThrow(/trailing/u);
  });

  it("keeps decimals that differ beyond double precision distinct", () => {
    for (const [left, right] of [
      ["1.000000000000000000001", "1.000000000000000000002"],
      ["12345678901234567890.5", "12345678901234567890.25"],
      ["9007199254740993.0", "9007199254740992.0"],
      ["0.1000000000000000000000001", "0.1"],
      ["1e-400", "0"],
      ["1.0000000000000000000001e-7", "1e-7"],
    ] as const) {
      expect(canonicalJson(`{"v": [${left}]}`), `${left} and ${right}`).not.toBe(canonicalJson(`{"v": [${right}]}`));
    }
    const types = legacySourceColumnTypes("fact_mutation_audits");
    const audit = (ratio: string) => ({ audit_id: "1", fact_table: "series_facts", fact_id: "11111111-1111-4111-8111-111111111111", source_object_id: null, override_application_id: null, changed_at: "2026-07-13T01:02:04.000000Z", old_payload: "{}", new_payload: `{"ratio": ${ratio}}` });
    expect(diffTables(
      normalizeTable("fact_mutation_audits", types, [audit("1.000000000000000000001")]),
      normalizeTable("fact_mutation_audits", types, [audit("1.000000000000000000002")]),
    )).toEqual(['fact_mutation_audits {"audit_id":"1"}: new_payload differ']);
  });

  it("writes one canonical form for every notation of the same number", () => {
    // PG jsonb 輸出不含指數並保留小數尾零；SQLite 端可能是任何合法寫法
    for (const [expected, ...texts] of [
      ["1.5", "1.50", "1.5", "15e-1", "0.15E1", "150e-2", "1.5000000000000000000000"],
      ["100", "100", "1e2", "1.00e+2", "100.000"],
      ["0", "0", "-0", "0.000", "-0.0", "0e5"],
      ["10000000000000000000000", "10000000000000000000000", "1e22", "10000000000000000000000.00"],
      ["9223372036854775807", "9223372036854775807", "9223372036854775807.0", "9.223372036854775807e18"],
      ["-1.5e-7", "-0.00000015", "-1.5e-7", "-15E-8"],
      ["1.000000000000000000001", "1.000000000000000000001", "1000000000000000000001e-21"],
    ]) {
      for (const text of texts) expect(canonicalJson(text!), text).toBe(expected);
    }
    // double 能精確表示的非整數寫法與 encodeJson 相同
    for (const text of ["0.000001", "1e-7", "1.25e-7", "123.456", "-2.5", "5e-324", "0.1", "1234567.875"]) {
      expect(canonicalJson(text), text).toBe(JSON.stringify(JSON.parse(text)));
    }
    expect(() => canonicalJson("1e400")).toThrow(/out of range/u);
    expect(() => canonicalJson("-1.5E999999999999999999")).toThrow(/out of range/u);
  });

  it("compares times as UTC text with six fractional digits and never at millisecond precision", () => {
    expect(normalizeValue("timestamp", "2026-07-01T00:00:00.123456Z", "t")).toBe("2026-07-01T00:00:00.123456Z");
    for (const value of ["2026-07-01T00:00:00.123Z", "2026-07-01T00:00:00Z", "2026-07-01T08:00:00.123456+08:00", "2026-07-01 00:00:00.123456Z"]) {
      expect(() => normalizeValue("timestamp", value, "t")).toThrow(/6 fractional digits/u);
    }
    expect(() => normalizeValue("timestamp", new Date("2026-07-01T00:00:00.123Z"), "t")).toThrow(/6 fractional digits/u);
    expect(normalizeValue("date", "2026-07-01", "d")).toBe("2026-07-01");
  });

  it("writes integers and BigInt as decimal strings and booleans as 1/0", () => {
    expect(normalizeValue("bigint", 9223372036854775807n, "g")).toBe("9223372036854775807");
    expect(normalizeValue("bigint", "9223372036854775807", "g")).toBe("9223372036854775807");
    expect(normalizeValue("integer", 42, "i")).toBe("42");
    expect(normalizeValue("bigint", "007", "i")).toBe("7");
    expect(() => normalizeValue("integer", 1.5, "i")).toThrow(/not an integer/u);
    expect(() => normalizeValue("bigint", Number.MAX_SAFE_INTEGER + 2, "i")).toThrow(/not an integer/u);
    expect([true, 1, false, 0].map((value) => normalizeValue("boolean", value, "b"))).toEqual(["1", "1", "0", "0"]);
    expect(() => normalizeValue("boolean", "t", "b")).toThrow(/boolean/u);
    expect(normalizeValue("text", null, "n")).toBeNull();
  });

  it("hashes rows in primary key order, independent of the stored order", () => {
    const types = legacySourceColumnTypes("fact_mutation_audits");
    const audit = (id: string) => ({ audit_id: id, fact_table: "series_facts", fact_id: "11111111-1111-4111-8111-111111111111", source_object_id: null, override_application_id: null, changed_at: "2026-07-13T01:02:04.000000Z", old_payload: "{}", new_payload: `{"id": "${id}"}` });
    const ordered = normalizeTable("fact_mutation_audits", types, ["1", "2", "9", "10"].map(audit));
    const shuffled = normalizeTable("fact_mutation_audits", types, ["10", "1", "9", "2"].map(audit));
    expect(shuffled.sha256).toBe(ordered.sha256);
    // 整數主鍵依數值排序（9 在 10 之前）
    expect(ordered.rows.map((row) => row.key)).toEqual(["1", "2", "9", "10"].map((id) => JSON.stringify({ audit_id: id })));
    const changed = normalizeTable("fact_mutation_audits", types, ["1", "2", "9", "10"].map((id) => (id === "9" ? { ...audit(id), new_payload: '{"id": "x"}' } : audit(id))));
    expect(diffTables(ordered, changed)).toEqual(['fact_mutation_audits {"audit_id":"9"}: new_payload differ']);
    const shorter = normalizeTable("fact_mutation_audits", types, ["1", "2", "9"].map(audit));
    expect(diffTables(ordered, shorter)).toEqual(["fact_mutation_audits: row count 4 (PostgreSQL) != 3 (SQLite)", 'fact_mutation_audits {"audit_id":"10"}: missing in SQLite']);
    const millisecond = normalizeTable("fact_mutation_audits", types, [{ ...audit("1"), changed_at: "2026-07-13T01:02:04.000Z" }]);
    expect(millisecond.errors).toEqual([expect.stringContaining("6 fractional digits")]);
    expect(diffTables(normalizeTable("fact_mutation_audits", types, [audit("1")]), millisecond)[0]).toMatch(/^SQLite fact_mutation_audits/u);
  });

  it("maps SQLite-only authorization columns back to the PostgreSQL key", () => {
    const row = { id: "x", state: "historical", legacy_transaction_id: 1234, legacy_backend_pid: 4321, fact_table: "series_facts", fact_id: "f", provenance_kind: "source_object", provenance_id: "p", created_at: "2026-07-13T01:02:04.000000Z" };
    expect(sqliteRowToSource("fact_mutation_authorizations", row)).toEqual({ transaction_id: 1234, backend_pid: 4321, fact_table: "series_facts", fact_id: "f", provenance_kind: "source_object", provenance_id: "p", created_at: "2026-07-13T01:02:04.000000Z" });
    expect(Object.keys(sqliteRowToSource("fact_mutation_authorizations", row)).sort()).toEqual(legacySourceColumns("fact_mutation_authorizations"));
  });

  it("agrees with the legacy row map on tables, keys and SQLite-only columns", () => {
    expect([...parityTables]).toEqual([...legacyTables]);
    for (const table of legacyTables) {
      expect(Object.keys(legacySourceColumnTypes(table)).sort()).toEqual(legacySourceColumns(table));
      for (const column of primaryKeys[table]) expect(legacySourceColumns(table)).toContain(column);
      expect([...(sqliteOnlyColumns[table] ?? [])].sort()).toEqual(Object.keys(legacyDerivedColumns[table] ?? {}).sort());
    }
    expect(foldColumns.map((item) => `${item.table}.${item.column}`).sort()).toEqual(
      Object.entries(legacyDerivedColumns).flatMap(([table, columns]) => Object.keys(columns ?? {}).filter((column) => column.endsWith("_fold")).map((column) => `${table}.${column}`)).sort());
  });
});
