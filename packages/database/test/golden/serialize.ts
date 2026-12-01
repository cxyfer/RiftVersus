// golden 的正規化與序列化。方言中立，PG 與 SQLite 路徑共用。

export interface SerializeOptions {
  /** 執行時才產生的暫存目錄前綴，字串中出現時一律替換為 <tmp>。這是唯一允許的輸出端替換。 */
  temporaryDirectories?: readonly string[];
}

function normalize(value: unknown, path: string, options: SerializeOptions): unknown {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "string") {
    return (options.temporaryDirectories ?? []).reduce((text, directory) => text.replaceAll(directory, "<tmp>"), value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`Golden value at ${path} is not a finite number.`);
    return value;
  }
  if (typeof value === "bigint") return value.toString(10);
  // 陣列保持 API 回傳的順序；需要排序的欄位由 cases.ts 明確宣告
  if (Array.isArray(value)) return Array.from(value, (item, index) => normalize(item, `${path}[${index}]`, options));
  if (typeof value === "object") {
    const prototype: unknown = Object.getPrototypeOf(value);
    if (value instanceof Date) {
      if (Number.isNaN(value.getTime())) throw new Error(`Golden value at ${path} is an invalid date.`);
      return value.toISOString();
    }
    if (prototype !== Object.prototype && prototype !== null) throw new Error(`Golden value at ${path} is an unsupported class instance.`);
    return Object.fromEntries(Object.entries(value)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, item]) => [key, normalize(item, `${path}.${key}`, options)]));
  }
  throw new Error(`Golden value at ${path} has unsupported type ${typeof value}.`);
}

/** 物件鍵遞迴排序、兩格縮排、結尾 LF；遇到無法忠實表示的值就拋錯。 */
export function serializeGolden(value: unknown, options: SerializeOptions = {}): string {
  return `${JSON.stringify(normalize(value, "$", options), null, 2)}\n`;
}
