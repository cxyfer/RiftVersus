// 寫入路徑的型別編碼（§7.2）。SQLite repository 一律經由這裡寫入；不合法的值在送到 DB 前就拋錯。
import { DateSchema } from "@riftversus/contracts";

export const maxGeneration = 9223372036854775807n;

/** YYYY-MM-DD；PG 沒有西元 0 年。 */
export function encodeDate(value: string): string {
  const date = DateSchema.parse(value);
  if (date.startsWith("0000")) throw new RangeError("Year 0000 is not a valid canonical date.");
  return date;
}

const timestampPattern = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(?:Z|([+-])(\d{2})(?::?(\d{2}))?)$/u;

/** 任何 offset 的時間正規化為 UTC、6 位小數；超過微秒精度時拒絕，不靜默截斷。 */
export function encodeTimestamp(value: Date | string): string {
  const text = value instanceof Date ? value.toISOString() : value;
  const match = timestampPattern.exec(text);
  if (match === null) throw new RangeError(`Invalid timestamp: ${text}`);
  const [, date, hour, minute, second, fraction = "", sign, offsetHour = "0", offsetMinute = "0"] = match;
  if (Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59 || Number(offsetHour) > 15 || Number(offsetMinute) > 59) {
    throw new RangeError(`Invalid timestamp: ${text}`);
  }
  const [year, month, day] = encodeDate(date!).split("-").map(Number);
  const offset = (sign === "-" ? -1 : 1) * (Number(offsetHour) * 60 + Number(offsetMinute));
  const instant = new Date(0);
  instant.setUTCFullYear(year!, month! - 1, day);
  instant.setUTCHours(Number(hour), Number(minute) - offset, Number(second), 0);
  const utc = instant.toISOString();
  // 換算成 UTC 後年份仍須落在 0001–9999
  if (!/^\d{4}-/u.test(utc) || utc.startsWith("0000")) throw new RangeError(`Timestamp is outside the canonical range: ${text}`);
  return `${utc.slice(0, 19)}.${fraction.padEnd(6, "0")}Z`;
}

/** 穩定鍵序的 JSON 文字；無法原樣讀回的值（NaN、Map、陣列中的 undefined 等）一律拒絕。 */
export function encodeJson(value: unknown): string {
  const text = JSON.stringify(value, function (this: unknown, _key: string, item: unknown) {
    if ((typeof item === "number" && !Number.isFinite(item)) || typeof item === "bigint" || typeof item === "function" || typeof item === "symbol"
      || (item === undefined && Array.isArray(this))) {
      throw new TypeError("Value cannot be stored as JSON without loss.");
    }
    if (typeof item !== "object" || item === null || Array.isArray(item)) return item;
    const prototype: unknown = Object.getPrototypeOf(item);
    if (prototype !== Object.prototype && prototype !== null) throw new TypeError("Only plain objects can be stored as JSON.");
    const record = item as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort().map((key) => [key, record[key]]));
  }) as string | undefined;
  if (text === undefined) throw new TypeError("Value cannot be stored as JSON without loss.");
  return text;
}

export function decodeJson(text: string): unknown {
  return JSON.parse(text);
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/** 小寫 8-4-4-4-12 正規形式；接受 PG 也接受的大寫與大括號寫法。 */
export function encodeUuid(value: string): string {
  const lower = value.toLowerCase();
  const bare = lower.startsWith("{") && lower.endsWith("}") ? lower.slice(1, -1) : lower;
  if (!uuidPattern.test(bare)) throw new TypeError(`Invalid UUID: ${value}`);
  return bare;
}

/**
 * repository 寫入前檢查整份輸入的文字不含 U+0000（fail closed）。PG text 在型別層拒絕 NUL；
 * SQLite 會存入，但 length() 與 node:sqlite 讀回都在第一個 NUL 截斷（ADR-0002 text-nul）。
 */
export function assertNoNulText(value: unknown, path = "input"): void {
  if (typeof value === "string") {
    if (value.includes("\u0000")) throw new TypeError(`${path} must not contain U+0000.`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoNulText(item, `${path}[${index}]`));
    return;
  }
  if (typeof value === "object" && value !== null && !(value instanceof Date)) {
    for (const [key, item] of Object.entries(value)) assertNoNulText(item, `${path}.${key}`);
  }
}

/** PG bigint 欄位（非 generation）的十進位文字輸入，例如 byte_size。 */
export function encodeBigintText(value: string): number {
  if (!/^-?\d+$/u.test(value)) throw new RangeError(`Invalid integer text: ${value}`);
  return encodeInteger(BigInt(value));
}

export function encodeBoolean(value: boolean): 0 | 1 {
  if (typeof value !== "boolean") throw new TypeError("Expected a boolean.");
  return value ? 1 : 0;
}

/** generation 以外的整數欄位：超出 safe range 就拋錯（驅動寫入端不會拒絕可表示為 double 的值）。 */
export function encodeInteger(value: number | bigint): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || (typeof value === "bigint" && BigInt(number) !== value)) {
    throw new RangeError(`Integer is outside the safe range: ${value}`);
  }
  return number;
}

/** generation 類欄位一律以 BigInt 寫入；接受 PG 取出的十進位文字。 */
export function encodeGeneration(value: bigint | number | string): bigint {
  if ((typeof value === "number" && !Number.isSafeInteger(value)) || (typeof value === "string" && !/^\d+$/u.test(value))) {
    throw new RangeError(`Invalid generation: ${value}`);
  }
  const generation = BigInt(value);
  if (generation < 0n || generation > maxGeneration) throw new RangeError(`Invalid generation: ${value}`);
  return generation;
}
