// canonical SQLite 的 suite 只在鎖定的 Node 小版本上執行（packages/database/test/support/sqlite-suite.ts）；
// publish.yml 以浮動的 24.x 執行 pnpm test。本檔以靜態分析找出「匯入圖到得了 canonical 開檔模組」的測試，
// 要求它們的 suite 使用 describeSqlite，例外必須逐一列名。
//
// 限制（靜態分析看不到的情況）：
// - 子行程（spawn 執行 dist 或 scripts）、非字串常值的 import()，以及經 tsconfig／vite 以外的別名匯入。
// - 例外清單中的 suite「不開啟資料庫」是人工聲明；之後在其中加入開檔程式不會被發現。
// - describeSqlite 的 callback 在 skip 時仍會執行以收集測試，直接寫在 callback 或模組頂層（任何呼叫之外）
//   的開檔程式不會被發現；開檔必須放在 test 或 hook 內。
// - 判定以匯入圖為準，只匯入而不執行開檔路徑的測試也要列入例外。
// - 只掃各套件的 test/；放在 src/ 旁的測試（apps/web）不在範圍。以別名宣告的 suite（`const run = describe`）追不到。
import { posix } from "node:path";

import ts from "typescript";

/** 唯一建立 canonical `DatabaseSync` 的模組；到得了它的檔案才可能開啟 canonical SQLite。 */
export const canonicalSqliteDriver = "packages/database/src/sqlite/db.ts";

export interface GateExemption {
  /** 允許留在 describeSqlite 之外的頂層 suite／test 名稱；這些內容不得開啟資料庫。 */
  ungated: readonly string[];
  reason: string;
}

/** 到得了 canonical SQLite、但有刻意不 gate 內容的檔案。過期或多餘的項目會讓守門測試失敗。 */
export const sqliteGateExemptions: Readonly<Record<string, GateExemption>> = {
  "apps/data/test/acceptance-cli.test.ts": { ungated: ["archival acceptance CLI configuration"], reason: "參數解析與開檔前的 fail-closed 檢查" },
  "apps/data/test/acceptance-command.test.ts": { ungated: ["hands the connection string accepted by the PostgreSQL configuration to createDb unchanged"], reason: "PostgreSQL 路徑，createDb 為 mock" },
  "apps/data/test/acceptance.test.ts": { ungated: ["historical acceptance evidence gate"], reason: "純驗收規則，相依以記憶體實作注入；動態載入 acceptance-cli（含 SQLite 模組）的案例在開檔前就 blocked" },
  "apps/data/test/canonical.test.ts": { ungated: ["canonical selector without a database file"], reason: "選擇器的 PostgreSQL 與拒絕案例，不載入 SQLite 模組" },
  "apps/data/test/cli.test.ts": { ungated: ["data CLI execution"], reason: "migrate 與 sync 指令，資料庫與同步流程為 mock" },
  "apps/data/test/commands.test.ts": { ungated: ["one-shot data commands"], reason: "只解析指令參數與設定" },
  "test/workspace.test.ts": { ungated: ["workspace public entry points"], reason: "只確認匯出存在" },
};

export type ReadSource = (path: string) => Promise<string | null>;

const suiteCalls = new Set(["describe", "suite", "it", "test", "bench"]);
const hookCalls = new Set(["beforeAll", "beforeEach", "afterAll", "afterEach"]);

function parse(path: string, source: string): ts.SourceFile {
  return ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
}

/** 執行期會載入的模組識別字；`import type`／`export type` 不載入模組。 */
export function runtimeImports(path: string, source: string): string[] {
  const output: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      if (!node.importClause?.isTypeOnly && ts.isStringLiteral(node.moduleSpecifier)) output.push(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node)) {
      if (!node.isTypeOnly && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) output.push(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const loads = callee.kind === ts.SyntaxKind.ImportKeyword
        || (ts.isIdentifier(callee) && callee.text === "require")
        || (ts.isPropertyAccessExpression(callee) && (callee.name.text === "importActual" || callee.name.text === "importMock"));
      const argument = node.arguments[0];
      if (loads && argument && ts.isStringLiteralLike(argument)) output.push(argument.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(parse(path, source));
  return output;
}

function candidates(specifier: string, from: string): string[] {
  if (specifier.startsWith(".")) {
    // 建置結果對回原始碼
    const base = posix.join(posix.dirname(from), specifier).replace("/dist/", "/src/");
    return [base.replace(/\.[cm]?jsx?$/u, ".ts"), base.replace(/\.jsx?$/u, ".tsx"), base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`];
  }
  const workspace = /^@riftversus\/([^/]+)(?:\/(.+))?$/u.exec(specifier);
  if (workspace === null) return [];
  const [, name, subpath] = workspace;
  return ["packages", "apps"].flatMap((group) => {
    const base = `${group}/${name}/src`;
    return subpath === undefined ? [`${base}/index.ts`] : [`${base}/${subpath}.ts`, `${base}/${subpath}/index.ts`];
  });
}

/**
 * 沿執行期匯入找 canonical 開檔模組，回傳匯入鏈；到不了回傳 null。
 * packages/database 內直接使用 node:sqlite 的測試與支援檔也視為 canonical（驅動行為只在鎖定版本上保證）；
 * 該套件以外直接使用 node:sqlite 的靜態匯出測試不在此限。
 */
export async function canonicalSqliteChain(file: string, read: ReadSource): Promise<string[] | null> {
  const seen = new Set([file]);
  const queue: string[][] = [[file]];
  for (const chain of queue) {
    const current = chain.at(-1)!;
    const source = await read(current);
    if (source === null) continue;
    for (const specifier of runtimeImports(current, source)) {
      if (specifier === "node:sqlite" && current.startsWith("packages/database/test/")) return [...chain, specifier];
      for (const candidate of candidates(specifier, current)) {
        if (!/\.[cm]?[jt]sx?$/u.test(candidate) || await read(candidate) === null) continue;
        if (candidate === canonicalSqliteDriver) return [...chain, candidate];
        if (!seen.has(candidate)) {
          seen.add(candidate);
          queue.push([...chain, candidate]);
        }
        break;
      }
    }
  }
  return null;
}

interface Declaration { call: string; title: string | null }

/** 呼叫鏈最左端的名稱（`describe.each(...)("x")` 為 describe），以及鏈上是否有 `.skip`。 */
function calleeRoot(expression: ts.Expression): { names: string[]; skipped: boolean } {
  if (ts.isIdentifier(expression)) return { names: [expression.text], skipped: false };
  if (ts.isPropertyAccessExpression(expression)) {
    const inner = calleeRoot(expression.expression);
    return { names: inner.names, skipped: inner.skipped || expression.name.text === "skip" };
  }
  if (ts.isCallExpression(expression)) return calleeRoot(expression.expression);
  if (ts.isTaggedTemplateExpression(expression)) return calleeRoot(expression.tag);
  if (ts.isParenthesizedExpression(expression)) return calleeRoot(expression.expression);
  // `(condition ? describe : describe.skip)(...)`
  if (ts.isConditionalExpression(expression)) return { names: [...calleeRoot(expression.whenTrue).names, ...calleeRoot(expression.whenFalse).names], skipped: false };
  return { names: [], skipped: false };
}

/** 不在任何 describeSqlite 內的最外層 suite、test 與 hook。 */
export function ungatedDeclarations(path: string, source: string): Declaration[] {
  const output: Declaration[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const { names, skipped } = calleeRoot(node.expression);
      if (names.includes("describeSqlite")) return;
      const call = names.find((name) => suiteCalls.has(name) || hookCalls.has(name));
      // `describe.each(...)` 本身也是呼叫，只在外層（帶名稱與 callback 的呼叫）記錄一次
      if (call !== undefined) {
        const title = node.arguments[0];
        if (!skipped) output.push({ call, title: title && ts.isStringLiteralLike(title) ? title.text : null });
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(parse(path, source));
  return output;
}

/** describeSqlite 必須來自共用 gate，不能在測試檔內另行定義。 */
function redefinesGate(path: string, source: string): boolean {
  if (!source.includes("describeSqlite")) return false;
  return !parse(path, source).statements.some((statement) => ts.isImportDeclaration(statement)
    && ts.isStringLiteral(statement.moduleSpecifier) && statement.moduleSpecifier.text.endsWith("/sqlite-suite.js")
    && statement.importClause?.namedBindings !== undefined && ts.isNamedImports(statement.importClause.namedBindings)
    && statement.importClause.namedBindings.elements.some((element) => element.name.text === "describeSqlite" && element.propertyName === undefined));
}

/** consumer 檢查不經 vitest、無法 gate，因此匯入 canonical SQLite 後不得呼叫任何匯入的函式。 */
function consumerCalls(path: string, source: string): string[] {
  const file = parse(path, source);
  const imported = new Set<string>();
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)
      || statement.moduleSpecifier.text !== "@riftversus/database/sqlite") continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) for (const element of bindings.elements) imported.add(element.name.text);
    else if (bindings) imported.add(bindings.name.text);
  }
  const output: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const { names } = calleeRoot(node.expression);
      output.push(...names.filter((name) => imported.has(name)));
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return output;
}

const isUnitTest = (path: string) => /\.test\.tsx?$/u.test(path) && !/\.integration\.test\.tsx?$/u.test(path);
const isConsumerCheck = (path: string) => path.endsWith(".consumer.mjs");

export async function sqliteGateViolations(
  files: readonly string[],
  read: ReadSource,
  exemptions: Readonly<Record<string, GateExemption>> = sqliteGateExemptions,
): Promise<string[]> {
  const violations: string[] = [];
  const reaching = new Set<string>();
  for (const file of files) {
    if (!isUnitTest(file) && !isConsumerCheck(file)) continue;
    const chain = await canonicalSqliteChain(file, read);
    if (chain === null) continue;
    reaching.add(file);
    const source = (await read(file))!;
    const via = chain.slice(1).join(" -> ");
    if (isConsumerCheck(file)) {
      for (const name of consumerCalls(file, source)) violations.push(`${file}: consumer checks cannot be gated and must not call canonical SQLite (${name})`);
      continue;
    }
    if (redefinesGate(file, source)) violations.push(`${file}: describeSqlite must be imported from support/sqlite-suite.js`);
    const allowed = exemptions[file]?.ungated ?? [];
    const declarations = ungatedDeclarations(file, source);
    for (const { call, title } of declarations) {
      if (hookCalls.has(call)) violations.push(`${file}: ${call} outside describeSqlite runs on every Node version (reaches ${via})`);
      else if (title === null || !allowed.includes(title)) violations.push(`${file}: ${call} "${title ?? "(dynamic title)"}" must use describeSqlite or be listed in sqliteGateExemptions (reaches ${via})`);
    }
    for (const title of allowed) {
      if (!declarations.some((item) => item.title === title)) violations.push(`${file}: stale exemption "${title}"`);
    }
  }
  for (const file of Object.keys(exemptions)) {
    if (!reaching.has(file)) violations.push(`${file}: stale exemption, the file is missing or no longer reaches canonical SQLite`);
  }
  return violations;
}
