import { afterEach, beforeEach, expect, it } from "vitest";

import {
  decodeJson, encodeBoolean, encodeDate, encodeGeneration, encodeInteger, encodeJson, encodeTimestamp, encodeUuid, maxGeneration,
} from "../src/sqlite/codec.js";
import { fold } from "../src/sqlite/fold.js";
import { parentIds } from "./fixtures/constraint-cases.js";
import { createTemporarySqlite, type TemporarySqlite } from "./fixtures/sqlite-cases.js";
import { describeSqlite } from "./support/sqlite-suite.js";

describeSqlite("sqlite write codec", () => {
  let sqlite: TemporarySqlite;
  beforeEach(async () => { sqlite = await createTemporarySqlite({ parents: true }); });
  afterEach(async () => { await sqlite.destroy(); });

  // 日期邊界沿用 test/database-date-parser.test.ts
  it("accepts canonical calendar dates and rejects everything DateSchema rejects", () => {
    expect(encodeDate("0001-01-01")).toBe("0001-01-01");
    expect(encodeDate("2024-02-29")).toBe("2024-02-29");
    for (const invalid of ["2023-02-29", "infinity", "-infinity", "0001-01-01 BC", "10000-01-01", "0000-01-01", "2024-2-29"]) {
      expect(() => encodeDate(invalid), invalid).toThrow();
    }
  });

  it("does not send a rejected date to the database", async () => {
    const insert = async (value: string) => sqlite.db.insertInto("tournaments").values({
      id: encodeUuid("11111111-1111-4111-8111-111111111111"), provider: "codec", source_key: value, name: "n", category: "league",
      start_date: encodeDate(value),
    }).execute();
    await expect(insert("2023-02-29")).rejects.toThrow("Expected a valid calendar date.");
    expect(await sqlite.db.selectFrom("tournaments").select("provider").where("provider", "=", "codec").execute()).toEqual([]);
  });

  it.each([
    ["2024-01-01T08:00:00+08:00", "2024-01-01T00:00:00.000000Z"],
    ["2024-01-01T00:00:00.123456+08:00", "2023-12-31T16:00:00.123456Z"],
    ["2023-12-31T18:30:00.5-0530", "2024-01-01T00:00:00.500000Z"],
    ["2024-01-01 00:00:00.000001+00", "2024-01-01T00:00:00.000001Z"],
    ["2024-02-29T23:59:59.999999Z", "2024-02-29T23:59:59.999999Z"],
    ["0001-01-01T00:00:00Z", "0001-01-01T00:00:00.000000Z"],
    ["0099-06-01T00:00:00Z", "0099-06-01T00:00:00.000000Z"],
  ])("normalizes %s to UTC with microseconds", (input, expected) => {
    expect(encodeTimestamp(input)).toBe(expected);
  });

  it("accepts Date values and rejects ambiguous, imprecise or out-of-range timestamps", () => {
    expect(encodeTimestamp(new Date("2024-01-01T00:00:00.123Z"))).toBe("2024-01-01T00:00:00.123000Z");
    expect(() => encodeTimestamp(new Date(Number.NaN))).toThrow(RangeError);
    for (const invalid of [
      "2024-01-01T00:00:00", "2024-01-01", "2024-01-01T24:00:00Z", "2024-01-01T00:60:00Z", "2024-01-01T00:00:60Z", "2023-02-29T00:00:00Z",
      "2024-01-01T00:00:00.1234567Z", "2024-01-01T00:00:00+16:00", "0001-01-01T00:00:00+01:00", "9999-12-31T23:00:00-02:00", "0000-06-01T00:00:00Z",
    ]) {
      expect(() => encodeTimestamp(invalid), invalid).toThrow();
    }
  });

  it("keeps text order equal to chronological order and round-trips microseconds through the database", async () => {
    // 輸入依時間先後排列，offset 刻意打亂文字順序
    const chronological = [
      "2024-01-01T01:00:00.000000+08:00", "2023-12-31T20:00:00.000000Z", "2024-01-01T00:00:00.000001Z",
      "2024-01-01T00:00:00.000002Z", "2023-12-31T23:00:00.000000-02:00",
    ].map((value) => encodeTimestamp(value));
    expect([...chronological].sort()).toEqual(chronological);
    for (const [index, updated_at] of chronological.entries()) {
      await sqlite.db.insertInto("source_cursors").values({ provider: "codec", cursor_key: String(index), cursor_value: "v", updated_at }).execute();
    }
    const stored = await sqlite.db.selectFrom("source_cursors").select("updated_at").where("provider", "=", "codec").orderBy("updated_at").execute();
    expect(stored.map((row) => row.updated_at)).toEqual(chronological);
  });

  it("serializes JSON with stable key order and round-trips the value through the database", async () => {
    const value = { b: [1, { d: null, c: "한" }], a: { z: true, y: 1.5 }, "10": 1, "2": 2 };
    const reordered = { "2": 2, "10": 1, a: { y: 1.5, z: true }, b: [1, { c: "한", d: null }] };
    expect(encodeJson(value)).toBe('{"2":2,"10":1,"a":{"y":1.5,"z":true},"b":[1,{"c":"한","d":null}]}');
    expect(encodeJson(reordered)).toBe(encodeJson(value));
    await sqlite.db.insertInto("fact_mutation_audits").values({
      fact_table: "series_facts", fact_id: parentIds.series, source_object_id: parentIds.sourceObject,
      old_payload: encodeJson(value), new_payload: encodeJson(reordered),
    }).execute();
    const stored = await sqlite.db.selectFrom("fact_mutation_audits").select(["old_payload", "new_payload"]).orderBy("audit_id", "desc").executeTakeFirstOrThrow();
    expect(stored.new_payload).toBe(stored.old_payload);
    expect(decodeJson(stored.old_payload)).toEqual(value);
    // 與 JSON.stringify 相同：省略值為 undefined 的屬性，Date 經 toJSON
    expect(encodeJson({ a: undefined, at: new Date("2024-01-01T00:00:00Z") })).toBe('{"at":"2024-01-01T00:00:00.000Z"}');
  });

  it("refuses values that JSON would silently change", () => {
    for (const value of [undefined, Number.NaN, Number.POSITIVE_INFINITY, 1n, [undefined], { a: () => 1 }, new Map([["a", 1]])]) {
      expect(() => encodeJson(value)).toThrow(TypeError);
    }
  });

  it("writes lowercase canonical UUIDs", () => {
    expect(encodeUuid("ABCDEF00-0000-4000-8000-00000000000A")).toBe("abcdef00-0000-4000-8000-00000000000a");
    expect(encodeUuid("{abcdef00-0000-4000-8000-00000000000a}")).toBe("abcdef00-0000-4000-8000-00000000000a");
    for (const invalid of ["", "abcdef0000004000800000000000000a", "{abcdef00-0000-4000-8000-00000000000a", "g0000000-0000-4000-8000-000000000000"]) {
      expect(() => encodeUuid(invalid), invalid).toThrow(TypeError);
    }
  });

  it("fails closed on non-generation integers outside the safe range", () => {
    expect(encodeInteger(Number.MAX_SAFE_INTEGER)).toBe(Number.MAX_SAFE_INTEGER);
    expect(encodeInteger(-5n)).toBe(-5);
    for (const invalid of [2 ** 53, 9007199254740993n, maxGeneration, 1.5, Number.NaN]) {
      expect(() => encodeInteger(invalid), String(invalid)).toThrow(RangeError);
    }
  });

  it("writes generations as BigInt within the 64-bit non-negative range", () => {
    expect(encodeGeneration("9223372036854775807")).toBe(maxGeneration);
    expect(encodeGeneration(0)).toBe(0n);
    expect(encodeGeneration(7n)).toBe(7n);
    for (const invalid of [-1n, -1, maxGeneration + 1n, 2 ** 53, 1.5, "", "-1", "0x10", " 1"]) {
      expect(() => encodeGeneration(invalid), String(invalid)).toThrow(RangeError);
    }
  });

  it("encodes booleans as 0 or 1", () => {
    expect([encodeBoolean(true), encodeBoolean(false)]).toEqual([1, 0]);
    expect(() => encodeBoolean(1 as unknown as boolean)).toThrow(TypeError);
  });

  it("folds names with NFKC and Unicode lowercase", () => {
    expect(fold("ＦＡＫＥＲ")).toBe("faker");
    expect(fold("ÉCLAIR ΣΤΟ")).toBe("éclair στο");
    expect(fold("한화생명 滔搏")).toBe("한화생명 滔搏");
    expect(fold("한")).toBe("한");
    expect(fold("100%_Win")).toBe("100%_win");
  });
});
