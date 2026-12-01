// fact audit payload 的無損解析與正規化（R-DATA-46 第 1 步的比較欄位清單）。不經 JSON.parse：generation sentinel 超出 double 精度。
// 兩種 PG 形狀：app 寫的新增 audit（generation 為字串、UUID 保留輸入大小寫、毫秒時間），
// trigger 寫的修改 audit（to_jsonb：generation 為整數、時間帶 session offset）。任何不認得的形狀一律列為錯誤。
import { encodeGeneration, encodeTimestamp, encodeUuid, type SuccessorField } from "@riftversus/database/sqlite";

export type PayloadToken = { kind: "string" | "integer"; value: string } | { kind: "boolean"; value: boolean } | { kind: "null" };

const whitespace = /[ \t\n\r]*/uy;
// eslint-disable-next-line no-control-regex -- JSON 字串不允許未跳脫的控制字元
const stringToken = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/uy;
const integerToken = /-?(?:0|[1-9]\d*)(?![.\deE])/uy;
const literalToken = /true|false|null/uy;

/** 只接受扁平物件：值限字串、整數、boolean、null；浮點、指數、巢狀值與重複鍵都拒絕。 */
export function parsePayloadObject(text: string): Map<string, PayloadToken> {
  let index = 0;
  const take = (pattern: RegExp): string | null => {
    pattern.lastIndex = index;
    const match = pattern.exec(text);
    if (match === null) return null;
    index += match[0].length;
    return match[0];
  };
  const fail = (): never => { throw new Error(`unsupported payload JSON at offset ${index}`); };
  const expect = (character: string) => { take(whitespace); if (text[index] !== character) fail(); index += 1; take(whitespace); };
  const entries = new Map<string, PayloadToken>();
  expect("{");
  if (text[index] !== "}") {
    for (;;) {
      const key = JSON.parse(take(stringToken) ?? fail()) as string;
      if (entries.has(key)) throw new Error(`duplicate payload key ${key}`);
      expect(":");
      const string = take(stringToken);
      if (string !== null) entries.set(key, { kind: "string", value: JSON.parse(string) as string });
      else {
        const integer = take(integerToken);
        if (integer !== null) entries.set(key, { kind: "integer", value: integer });
        else {
          const literal = take(literalToken) ?? fail();
          entries.set(key, literal === "null" ? { kind: "null" } : { kind: "boolean", value: literal === "true" });
        }
      }
      take(whitespace);
      if (text[index] !== ",") break;
      expect(",");
    }
  }
  expect("}");
  if (index !== text.length) fail();
  return entries;
}

/** 單一欄位轉成與 normalizeTable 相同的表示（時間為 UTC 6 位小數、整數為十進位字串、boolean 為 1/0）。 */
function normalizeField(field: SuccessorField, token: PayloadToken): string | null {
  const reject = (): never => { throw new Error(`${field.name} is not a ${field.nullable ? "nullable " : ""}${field.type}`); };
  if (token.kind === "null") return field.nullable ? null : reject();
  switch (field.type) {
    case "text": return token.kind === "string" ? token.value : reject();
    case "uuid": return token.kind === "string" ? encodeUuid(token.value) : reject();
    case "timestamp": return token.kind === "string" ? encodeTimestamp(token.value) : reject();
    case "boolean": return token.kind === "boolean" ? (token.value ? "1" : "0") : reject();
    case "smallint": return token.kind === "integer" ? BigInt(token.value).toString() : reject();
    case "generation":
      if (token.kind === "boolean" || !/^(?:0|[1-9]\d*)$/u.test(token.value)) return reject();
      return encodeGeneration(token.value).toString();
  }
}

export type PayloadRecord = Readonly<Record<string, string | null>>;

/** `{}` 回傳 null；其他 payload 的鍵必須恰好是比較欄位，缺鍵與值為 null 不同。 */
export function normalizePayload(text: unknown, fields: readonly SuccessorField[]): PayloadRecord | null {
  if (typeof text !== "string") throw new Error("payload is not JSON text");
  const entries = parsePayloadObject(text);
  if (entries.size === 0) return null;
  const missing = fields.filter((field) => !entries.has(field.name)).map((field) => field.name);
  const extra = [...entries.keys()].filter((key) => !fields.some((field) => field.name === key));
  if (missing.length > 0 || extra.length > 0) throw new Error(`payload fields differ from the comparison list (missing [${missing.join(", ")}], unexpected [${extra.join(", ")}])`);
  return Object.fromEntries(fields.map((field) => [field.name, normalizeField(field, entries.get(field.name)!)]));
}
