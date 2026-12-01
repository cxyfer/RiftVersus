// 寫入範圍 wrapper（任務 4a，R-DATA-10）：交易控制由 wrapper 獨占，範圍以 token 綁定到每個 statement。
// 三個 wrapper 共用同一個範圍狀態、交易序號、執行入口與檢查（見 db.ts 的 SqliteSession）。
import type { Kysely } from "kysely";

import { ensureSqliteConnected, scopedHandle, sqliteSessionOf, SqliteScopeError, type AuthorizationTicket, type ScopeKind } from "./db.js";
import type { SqliteSchema } from "./types.js";

export interface WriteScopeContext {
  /** 交易開始時間（UTC、6 位小數），對應 PG now()；default now() 欄位一律明確寫入它 */
  readonly txNow: string;
}

export type WriteScopeWork<T> = (trx: Kysely<SqliteSchema>, context: WriteScopeContext) => Promise<T> | T;

async function runScope<T>(db: Kysely<SqliteSchema>, kind: ScopeKind, work: WriteScopeWork<T>): Promise<T> {
  const { session, binding } = sqliteSessionOf(db);
  if (!session.isWriter) throw new Error("SQLite write scopes require a writer connection.");
  // 巢狀判定在任何 await 之前同步完成；只有尚未開檔時才 await（此時不可能有範圍開著），之後再判定一次
  // 呼叫端帶著已結束範圍的 token：是 fn 遺留的工作，與遺留的 statement 一樣拒絕（不另開交易）
  const caller = session.callerScope(binding);
  if (caller !== undefined && caller !== session.current) {
    throw new SqliteScopeError("Write scope rejected: it was opened by work left behind by a write scope that has ended.");
  }
  session.assertNoOpenScope();
  if (binding !== undefined) throw new SqliteScopeError("Write scopes must be opened on the db returned by createSqliteDb, not on a scope's trx.");
  if (!session.isConnected) await ensureSqliteConnected(db);
  const token = session.beginScope(kind);
  try {
    const trx = scopedHandle(session, token);
    const context: WriteScopeContext = { txNow: session.txNow! };
    let result: T;
    try {
      result = await session.scopeStorage.run(token, () => work(trx, context));
    } catch (error) {
      session.settleScope(token, { failed: true, error });
      throw error;
    }
    session.settleScope(token, { failed: false });
    return result;
  } finally {
    session.endScope(token);
  }
}

/** 執行期的寫入交易（BEGIN IMMEDIATE）。不可巢狀；fn 內不得自行控制交易；commit 前不得殘留 active 授權。 */
export function withWriteTransaction<T>(db: Kysely<SqliteSchema>, work: WriteScopeWork<T>): Promise<T> {
  return runScope(db, "write", work);
}

/** 只由匯入器開啟（R-DATA-13）：範圍內才能插入 historical 授權列。執行期 writer 不開。 */
export function withHistoricalImport<T>(db: Kysely<SqliteSchema>, work: WriteScopeWork<T>): Promise<T> {
  return runScope(db, "historical", work);
}

/** 只供 sqlite/migrator.ts：與 withWriteTransaction 相同的獨占交易控制，但不做授權檢查。 */
export function withSchemaTransaction<T>(db: Kysely<SqliteSchema>, work: WriteScopeWork<T>): Promise<T> {
  return runScope(db, "schema", work);
}

/** 呼叫端所在的 withWriteTransaction 範圍；不在其中就拋錯。 */
export function requireWriteScope(trx: Kysely<SqliteSchema>): WriteScopeContext {
  return requireScope(trx, "write");
}

/** 呼叫端所在的 withHistoricalImport 範圍；不在其中就拋錯（legacy-row-map 的載入入口）。 */
export function requireHistoricalImportScope(trx: Kysely<SqliteSchema>): WriteScopeContext {
  return requireScope(trx, "historical");
}

function requireScope(trx: Kysely<SqliteSchema>, kind: "write" | "historical"): WriteScopeContext {
  const { session, binding } = sqliteSessionOf(trx);
  const token = session.callerScope(binding);
  if (token === undefined || token !== session.current || token.kind !== kind || token.status !== "open") {
    throw new SqliteScopeError(`This operation must run inside the open ${kind === "write" ? "withWriteTransaction" : "withHistoricalImport"} scope.`);
  }
  return { txNow: session.txNow! };
}

/**
 * 設定本交易唯一一張授權 ticket（下一筆 active 授權 INSERT 由 trigger 取出並清除）。
 * 內部 API：只由 authorize.ts 與測試使用，不經 sqlite/index.ts 匯出。
 */
export function issueAuthorizationTicket(trx: Kysely<SqliteSchema>, ticket: AuthorizationTicket): void {
  const { session, binding } = sqliteSessionOf(trx);
  const token = session.callerScope(binding);
  if (token === undefined) throw new SqliteScopeError("Authorization tickets can only be issued inside the open withWriteTransaction scope.");
  session.issueTicket(token, ticket);
}

/**
 * 污染呼叫端所在的寫入範圍：之後 fn 端的 statement 一律被拒，結束時整筆回滾。
 * 內部 API：只由 authorize.ts 使用，不經 sqlite/index.ts 匯出。
 */
export function poisonWriteScope(trx: Kysely<SqliteSchema>, reason: unknown): void {
  const { session, binding } = sqliteSessionOf(trx);
  const token = session.callerScope(binding);
  if (token !== undefined) session.poisonScope(token, reason);
}

/** 測試 hook：只會讓檢查更嚴，不略過任何檢查。不經 sqlite/index.ts 匯出。 */
export const writeTransactionTestHooks = {
  /** 清空本交易的已發出集合，模擬 active 授權不屬於當前交易。 */
  forgetIssuedAuthorizations(db: Kysely<SqliteSchema>): void {
    sqliteSessionOf(db).session.forgetIssuedAuthorizations();
  },
  /** 唯讀：連線是否仍在交易中。 */
  isTransaction(db: Kysely<SqliteSchema>): boolean {
    return sqliteSessionOf(db).session.inTransaction;
  },
};
