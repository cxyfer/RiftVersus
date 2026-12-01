import { AsyncLocalStorage } from "node:async_hooks";
import { DatabaseSync, constants, type SQLInputValue, type StatementSync } from "node:sqlite";

import {
  Kysely,
  SqliteDialect,
  sql,
  type CompiledQuery,
  type ConnectionProvider,
  type DatabaseConnection,
  type DialectAdapter,
  type KyselyPlugin,
  type QueryExecutor,
  type QueryId,
  type QueryResult,
  type RootOperationNode,
  type SqliteDatabase,
} from "kysely";

import type { SqliteSchema } from "./types.js";

export type SqliteMode = "writer" | "readonly";

export interface CreateSqliteDbOptions {
  path: string;
  mode: SqliteMode;
}

// R-DEP-24：不依賴驅動預設值，每一項都明確設定並回讀。busy_timeout 放最前面，之後的 PRAGMA 才會等鎖
const connectionPragmas = [["busy_timeout", "5000", 5000], ["foreign_keys", "ON", 1]] as const;
// recursive_triggers 讓 REPLACE 造成的刪除也觸發 DELETE trigger
const writerPragmas = [["journal_mode", "WAL", "wal"], ["synchronous", "NORMAL", 1], ["recursive_triggers", "ON", 1]] as const;

/** 開檔並在任何交易之外設定連線 PRAGMA（foreign_keys 在交易內設定無效）。 */
function openConnection({ path, mode }: CreateSqliteDbOptions): DatabaseSync {
  const handle = new DatabaseSync(path, { readOnly: mode === "readonly" });
  try {
    for (const [name, value, expected] of [...connectionPragmas, ...(mode === "writer" ? writerPragmas : [])]) {
      handle.exec(`pragma ${name} = ${value}`);
      const actual = Object.values(handle.prepare(`pragma ${name}`).get() ?? {})[0];
      if (actual !== expected) throw new Error(`SQLite pragma ${name} is ${String(actual)}, expected ${expected}.`);
    }
  } catch (error) {
    handle.close();
    throw error;
  }
  return handle;
}

// 以 64-bit 讀回的 generation 類欄位；其他整數超出 safe range 就 fail closed（§7.2 bigint）
const generationColumns = new Set([
  "dataset_versions.generation",
  "series_facts.publication_generation", "series_facts.retired_generation",
  "game_facts.publication_generation", "game_facts.retired_generation",
]);

function rowDecoder(statement: StatementSync): (row: Record<string, unknown>) => Record<string, unknown> {
  // 有來源欄位時依來源判定（別名、子查詢不影響）；運算式沒有來源，依結果名稱是否以 generation 結尾
  const generations = new Set(statement.columns()
    .filter(({ table, column, name }) => column === null ? /generation$/iu.test(name) : generationColumns.has(`${table}.${column}`))
    .map(({ name }) => name));
  return (row) => Object.fromEntries(Object.entries(row).map(([name, value]) => {
    if (typeof value !== "bigint" || generations.has(name)) return [name, value];
    if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) {
      throw new RangeError(`SQLite integer in column ${name} exceeds the safe integer range.`);
    }
    return [name, Number(value)];
  }));
}

// node:sqlite 把純物件當成具名參數，其後的位置參數會錯位而不報錯
function bindings(parameters: ReadonlyArray<unknown>): SQLInputValue[] {
  if (parameters.some((value) => typeof value === "object" && value !== null && !ArrayBuffer.isView(value))) {
    throw new TypeError("SQLite parameters must be scalar values; encode them with the sqlite codec.");
  }
  return parameters as SQLInputValue[];
}

// 每個分支的結尾都唯一，避免回溯爆炸
const onlyTrivia = /^(?:\s|;|--[^\n]*(?:\n|$)|\/\*(?:[^*]|\*(?!\/))*\*\/)*$/u;

/** 驅動只編譯第一個 statement，其餘靜默忽略；多段 SQL 一律拒絕。 */
function assertSingleStatement(text: string, compiled: string): void {
  if (!onlyTrivia.test(text.slice(text.indexOf(compiled) + compiled.length))) {
    throw new Error("SQLite queries must contain exactly one statement.");
  }
}

// ---- 寫入範圍（任務 4a：R-DATA-10 的交易綁定） ----

export type ScopeKind = "write" | "historical" | "schema";
/** open → closing（fn settle 後）→ closed；任何污染都改為 poisoned，之後不再執行 fn 端的 statement。 */
export type ScopeStatus = "open" | "closing" | "poisoned" | "closed";

/** 一次寫入範圍（一個 SQLite 交易）的身分；以 AsyncLocalStorage 與 handle 綁定傳到每個執行點。 */
export class ScopeToken {
  status: ScopeStatus = "open";
  /** 第一個污染原因 */
  failure: unknown = undefined;

  constructor(readonly seq: number, readonly kind: ScopeKind) {}
}

export interface AuthorizationTicket {
  id: string;
  factTable: string;
  factId: string;
  provenanceKind: string;
  provenanceId: string;
}

/** 範圍外或已結束的範圍發出的 statement、巢狀範圍等違規。 */
export class SqliteScopeError extends Error {
  override name = "SqliteScopeError";
}

/** 對外的單一 statement；沒有 iterate（lazy 執行會逸出交易範圍）。 */
export interface SqliteWriterStatement {
  readonly reader: boolean;
  all(parameters?: ReadonlyArray<unknown>): unknown[];
  get(parameters?: ReadonlyArray<unknown>): unknown;
  run(parameters?: ReadonlyArray<unknown>): { changes: number | bigint; lastInsertRowid: number | bigint };
}

/** 不經 Kysely 的 statement 入口；與 Kysely 查詢走同一個執行入口與範圍檢查。 */
export interface SqliteRawConnection {
  prepare(text: string): SqliteWriterStatement;
  exec(text: string): void;
}

type ControlAction = "BEGIN" | "COMMIT" | "ROLLBACK";
const controlStatements: Record<ControlAction, string> = { BEGIN: "BEGIN IMMEDIATE", COMMIT: "COMMIT", ROLLBACK: "ROLLBACK" };

/**
 * 一個 Kysely handle 背後的連線與範圍狀態。DatabaseSync 不外露：所有 statement 經 #execute，
 * 交易控制只能經 #control 的一次性放行。writer 另有 authorizer、連線本地函式與範圍檢查。
 */
export class SqliteSession {
  readonly scopeStorage = new AsyncLocalStorage<ScopeToken>();
  /** handle 綁定（trx 與範圍內準備的 statement）；與 scopeStorage 分開，才能檢查兩者不一致 */
  readonly handleStorage = new AsyncLocalStorage<ScopeToken>();
  readonly #options: CreateSqliteDbOptions;
  #handle: DatabaseSync | null = null;
  #broken: unknown = undefined;
  #current: ScopeToken | null = null;
  #seq = 0;
  #ticket: (AuthorizationTicket & { seq: number }) | null = null;
  readonly #issued = new Set<string>();
  #txNow: string | null = null;
  #allow: ControlAction | null = null;

  constructor(options: CreateSqliteDbOptions) {
    this.#options = options;
  }

  get isWriter(): boolean { return this.#options.mode === "writer"; }
  get isConnected(): boolean { return this.#handle !== null; }
  get current(): ScopeToken | null { return this.#current; }
  get txNow(): string | null { return this.#txNow; }

  /** 由 Kysely dialect 的 database factory 呼叫（driver init 時一次）。 */
  connect(): SqliteDatabase {
    if (this.#handle === null) {
      const handle = openConnection(this.#options);
      if (this.isWriter) this.#installWriterGuards(handle);
      this.#handle = handle;
    }
    return {
      prepare: (text) => ({ ...this.prepare(text), iterate: () => { throw new Error("Streaming SQLite queries is not supported."); } }),
      close: () => { if (this.#handle?.isOpen === true) this.#handle.close(); },
    };
  }

  /** binding 是取得時 handle 的範圍（trx 才有）；之後的 prepare／exec 一律以它為準，範圍結束後不會落到 autocommit。 */
  raw(binding: ScopeToken | undefined): SqliteRawConnection {
    return { prepare: (text) => this.prepare(text, binding), exec: (text) => { this.#execute(binding, () => this.#connected().exec(text)); } };
  }

  /** prepare 本身不是執行；authorizer 在這裡拒絕交易控制。記下準備時所在的範圍（或 raw handle 的綁定）作為 handle 綁定。 */
  prepare(text: string, handleBinding?: ScopeToken): SqliteWriterStatement {
    const handle = this.#connected();
    const binding = handleBinding ?? this.handleStorage.getStore() ?? this.scopeStorage.getStore();
    const statement = handle.prepare(text);
    assertSingleStatement(text, statement.sourceSQL);
    statement.setReadBigInts(true);
    const decode = rowDecoder(statement);
    // 結果在受檢查的呼叫內同步取完
    return {
      reader: statement.columns().length > 0,
      all: (parameters = []) => this.#execute(binding, () => statement.all(...bindings(parameters)).map((row) => decode(row as Record<string, unknown>))),
      get: (parameters = []) => this.#execute(binding, () => {
        const row = statement.get(...bindings(parameters));
        return row === undefined ? undefined : decode(row as Record<string, unknown>);
      }),
      run: (parameters = []) => this.#execute(binding, () => statement.run(...bindings(parameters))),
    };
  }

  /**
   * statement 的單一執行入口。所屬範圍是 handle 綁定（準備時或 trx）與執行當下 ALS 的 token，
   * 兩者不一致就拒絕；有所屬範圍時必須是當前、open、同序號且仍在交易中；
   * 沒有所屬範圍時，只有在沒有範圍開著時才以 autocommit 執行。
   */
  #execute<T>(binding: ScopeToken | undefined, operation: () => T): T {
    const handle = this.#connected();
    if (!this.isWriter) return operation();
    const caller = this.scopeStorage.getStore();
    const owners = [binding, this.handleStorage.getStore(), caller].filter((token): token is ScopeToken => token !== undefined);
    const owner = owners[0];
    const current = this.#current;
    if (owners.some((token) => token !== owner)) {
      throw this.#reject(caller, "SQLite statement is bound to a different write scope than its caller.");
    }
    if (owner === undefined) {
      if (current !== null && current.status !== "closed") {
        throw new SqliteScopeError("SQLite statement issued outside the open write scope was rejected.");
      }
      return operation();
    }
    if (!handle.isOpen) throw this.#reject(owner, "SQLite statement rejected: the connection was closed inside its write scope.");
    if (owner !== current || owner.status !== "open" || owner.seq !== this.#seq || !handle.isTransaction) {
      throw this.#reject(owner, `SQLite statement rejected: its write scope is ${owner === current ? owner.status : "no longer current"}${handle.isTransaction ? "" : " and the connection is not in a transaction"}.`);
    }
    try {
      const result = operation();
      if (!this.inTransaction) this.#poison(owner, new SqliteScopeError("SQLite ended the transaction inside a write scope."));
      return result;
    } catch (error) {
      // 例如 INSERT OR ROLLBACK、RAISE(ROLLBACK)、SQLITE_FULL：SQLite 已自行結束交易
      if (!this.inTransaction) this.#poison(owner, error);
      throw error;
    }
  }

  /** 拒絕並在 token 是當前範圍時污染它。 */
  #reject(token: ScopeToken | undefined, message: string): SqliteScopeError {
    const error = new SqliteScopeError(message);
    if (token !== undefined && token === this.#current) this.#poison(token, error);
    return error;
  }

  #poison(token: ScopeToken, reason: unknown): void {
    if (token.status === "closed") return;
    if (token.status !== "poisoned") token.failure = reason;
    token.status = "poisoned";
  }

  #connected(): DatabaseSync {
    if (this.#broken !== undefined) throw new Error("SQLite connection is broken after a failed rollback.", { cause: this.#broken });
    if (this.#handle === null) throw new Error("SQLite connection is not open.");
    return this.#handle;
  }

  #installWriterGuards(handle: DatabaseSync): void {
    // 交易控制由 wrapper 獨占：只放行 #control 當下指定的那一個動作，用過即失效
    handle.setAuthorizer((action, operation) => {
      if (action !== constants.SQLITE_TRANSACTION && action !== constants.SQLITE_SAVEPOINT) return constants.SQLITE_OK;
      if (action === constants.SQLITE_TRANSACTION && this.#allow !== null && operation === this.#allow) {
        this.#allow = null;
        return constants.SQLITE_OK;
      }
      // 拒絕即污染，但只污染呼叫端自己的範圍
      const caller = this.scopeStorage.getStore();
      if (caller !== undefined && caller === this.#current) {
        this.#poison(caller, new SqliteScopeError(`Transaction control (${operation ?? "?"}) is reserved for the write scope wrapper.`));
      }
      return constants.SQLITE_DENY;
    });
    // 連線本地函式：不寫進 DB 檔，未經 createSqliteDb 開啟的連線都沒有它們（no such function）
    handle.function("riftversus_assert_write_transaction", () => {
      this.#requireScope("write", "riftversus_assert_write_transaction");
      return 1;
    });
    handle.function("riftversus_claim_authorization", (id, factTable, factId, provenanceKind, provenanceId) => {
      const scope = this.#requireScope("write", "riftversus_claim_authorization");
      const ticket = this.#ticket;
      this.#ticket = null;
      if (ticket === null || ticket.seq !== scope.seq || ticket.id !== id || ticket.factTable !== factTable || ticket.factId !== factId
        || ticket.provenanceKind !== provenanceKind || ticket.provenanceId !== provenanceId) {
        throw new Error("riftversus_claim_authorization: no authorization ticket of this transaction matches the inserted row.");
      }
      this.#issued.add(ticket.id);
      return 1;
    });
    handle.function("riftversus_assert_current_authorization", (id) => {
      this.#requireScope("write", "riftversus_assert_current_authorization");
      if (typeof id !== "string" || !this.#issued.has(id)) {
        throw new Error("riftversus_assert_current_authorization: the active authorization was not issued by the current transaction.");
      }
      return 1;
    });
    handle.function("riftversus_assert_historical_import", () => {
      this.#requireScope("historical", "riftversus_assert_historical_import");
      return 1;
    });
  }

  #requireScope(kind: ScopeKind, name: string): ScopeToken {
    const current = this.#current;
    if (current === null || current.kind !== kind || current.status !== "open" || current.seq !== this.#seq || !this.inTransaction) {
      throw new Error(`${name}: requires an open ${kind === "write" ? "withWriteTransaction" : kind === "historical" ? "withHistoricalImport" : "schema"} scope.`);
    }
    return current;
  }

  // ---- 以下只供 write-transaction.ts 使用（不經 sqlite/index.ts 匯出） ----

  /** 巢狀判定：只有呼叫端的 ALS token 就是當前範圍時才污染它。 */
  assertNoOpenScope(): void {
    const current = this.#current;
    if (current === null) return;
    throw this.#reject(this.scopeStorage.getStore() === current ? current : undefined,
      "SQLite write scopes cannot be nested or run concurrently on one connection.");
  }

  /** 同步開範圍：token → BEGIN IMMEDIATE → 序號、清空 ticket 與已發出集合、txNow → 殘留檢查。 */
  beginScope(kind: ScopeKind): ScopeToken {
    this.assertNoOpenScope();
    const handle = this.#connected();
    const token = new ScopeToken(this.#seq + 1, kind);
    this.#current = token;
    try {
      this.#control("BEGIN");
      this.#seq = token.seq;
      this.#ticket = null;
      this.#issued.clear();
      this.#txNow = `${new Date().toISOString().slice(0, 23)}000Z`;
      if (kind !== "schema" && this.#activeAuthorizations() > 0) {
        const message = "Committed active fact mutation authorizations exist; refusing to start a write transaction.";
        process.emitWarning(message, { code: "RIFTVERSUS_AUTHORIZATION_RESIDUE" });
        throw new Error(message);
      }
    } catch (error) {
      if (handle.isOpen && handle.isTransaction) this.#rollbackOrBreak();
      this.endScope(token);
      throw error;
    }
    return token;
  }

  /**
   * fn settle 後同步收尾：closing → 檢查 → COMMIT 或 ROLLBACK，中間不 await、不經 Kysely。
   * 拋出時交易已回滾（或連線已標為 broken）。
   */
  settleScope(token: ScopeToken, outcome: { failed: false } | { failed: true; error: unknown }): void {
    if (token.status === "open") token.status = "closing";
    const handle = this.#connected();
    // fn 內關閉了連線（例如 db.destroy()）：SQLite 已在關閉時回滾，不再讀交易狀態，保留 fn 的原始錯誤
    if (!handle.isOpen) {
      if (outcome.failed) throw outcome.error;
      throw new SqliteScopeError("SQLite connection was closed inside the write scope; the transaction has been rolled back.", { cause: token.failure });
    }
    if (outcome.failed || token.status === "poisoned" || !handle.isTransaction) {
      if (handle.isTransaction) this.#rollbackOrBreak();
      if (outcome.failed) throw outcome.error;
      throw new SqliteScopeError(token.status === "poisoned" ? "SQLite write scope was poisoned and has been rolled back." : "SQLite ended the transaction before commit.", { cause: token.failure });
    }
    if (token.kind !== "schema" && this.#activeAuthorizations() > 0) {
      this.#rollbackOrBreak();
      throw new Error("Active fact mutation authorizations remain at commit; the transaction has been rolled back.");
    }
    try {
      this.#control("COMMIT");
    } catch (error) {
      if (this.inTransaction) this.#rollbackOrBreak();
      throw error;
    }
  }

  /** 所有出口：token 改為 closed、釋放共用範圍、清除 ticket 與已發出集合。 */
  endScope(token: ScopeToken): void {
    token.status = "closed";
    if (this.#current === token) this.#current = null;
    this.#ticket = null;
    this.#issued.clear();
    this.#txNow = null;
  }

  /** 解析呼叫端所在的範圍（handle 綁定優先，與 ALS 不一致即拒絕）。 */
  callerScope(binding: ScopeToken | undefined): ScopeToken | undefined {
    const caller = this.scopeStorage.getStore();
    const owners = [binding, this.handleStorage.getStore(), caller].filter((token): token is ScopeToken => token !== undefined);
    if (owners.some((token) => token !== owners[0])) throw this.#reject(caller, "SQLite handle is bound to a different write scope than its caller.");
    return owners[0];
  }

  /** 污染呼叫端的範圍；只有它就是當前範圍時才生效（已結束的範圍不受影響）。 */
  poisonScope(token: ScopeToken, reason: unknown): void {
    if (token === this.#current) this.#poison(token, reason);
  }

  issueTicket(token: ScopeToken, ticket: AuthorizationTicket): void {
    if (token !== this.#current || token.kind !== "write" || token.status !== "open" || !this.inTransaction) {
      throw new SqliteScopeError("Authorization tickets can only be issued inside the open withWriteTransaction scope.");
    }
    this.#ticket = { ...ticket, seq: token.seq };
  }

  /** 測試 hook：只會讓檢查更嚴。 */
  forgetIssuedAuthorizations(): void {
    this.#issued.clear();
  }

  /** 驅動回報的交易狀態；連線已關閉時為 false（不讀 isTransaction，避免 ERR_INVALID_STATE）。測試 hook 也用它。 */
  get inTransaction(): boolean {
    return this.#handle?.isOpen === true && this.#handle.isTransaction;
  }

  /** 私有、一次性的交易控制：固定字串、exec 直接執行，不保留任何 statement。 */
  #control(action: ControlAction): void {
    this.#allow = action;
    try {
      this.#connected().exec(controlStatements[action]);
    } finally {
      this.#allow = null;
    }
  }

  /** ROLLBACK；失敗或之後仍在交易中就把連線標為 broken 並關閉。 */
  #rollbackOrBreak(): void {
    this.#connected();
    try {
      this.#control("ROLLBACK");
    } catch (error) {
      this.#break(error);
      return;
    }
    if (this.inTransaction) this.#break(new Error("SQLite connection is still in a transaction after ROLLBACK."));
  }

  #break(reason: unknown): void {
    this.#broken = reason;
    if (this.#handle?.isOpen === true) this.#handle.close();
  }

  /** wrapper 的私有唯讀路徑：同步 prepare 固定 SELECT、立即取完並丟棄，不經執行入口。 */
  #activeAuthorizations(): number {
    const row = this.#connected().prepare("select count(*) as active from fact_mutation_authorizations where state = 'active'").get();
    return Number(row?.active ?? 0);
  }
}

const sessions = new WeakMap<Kysely<SqliteSchema>, { session: SqliteSession; binding: ScopeToken | undefined }>();
const kyselyProps = new WeakMap<SqliteSession, { root: Kysely<SqliteSchema>; dialect: SqliteDialect }>();

/** SQLite canonical DB 唯一的開檔入口。連線在第一次查詢（或第一次進入寫入範圍）時建立。 */
export function createSqliteDb(options: CreateSqliteDbOptions): Kysely<SqliteSchema> {
  const session = new SqliteSession({ path: options.path, mode: options.mode });
  const dialect = new SqliteDialect({ database: async () => session.connect() });
  const db = new Kysely<SqliteSchema>({ dialect });
  sessions.set(db, { session, binding: undefined });
  kyselyProps.set(session, { root: db, dialect });
  return db;
}

/** createSqliteDb 建立的 handle（或範圍內的 trx）背後的 session；其他 Kysely 一律拒絕。 */
export function sqliteSessionOf(db: Kysely<SqliteSchema>): { session: SqliteSession; binding: ScopeToken | undefined } {
  const entry = sessions.get(db);
  if (entry === undefined) throw new Error("Not a canonical SQLite handle created by createSqliteDb (or its write scope).");
  return entry;
}

/** 確保連線已開（經 Kysely init，db.destroy() 才會關閉它）。已開時不 await 任何東西以外的工作。 */
export async function ensureSqliteConnected(db: Kysely<SqliteSchema>): Promise<SqliteSession> {
  const { session } = sqliteSessionOf(db);
  if (!session.isConnected) await kyselyProps.get(session)!.root.connection().execute(async () => undefined);
  return session;
}

/** 從 Kysely handle 取得不經 Kysely 的 statement 入口（同一個執行入口與範圍檢查）。 */
export async function sqliteRawConnection(db: Kysely<SqliteSchema>): Promise<SqliteRawConnection> {
  const { binding } = sqliteSessionOf(db);
  return (await ensureSqliteConnected(db)).raw(binding);
}

/**
 * 範圍內交給 fn 的 trx：包一層 executor，讓經它建立的 builder、closure 與衍生 handle
 * （withPlugin、connection()、transaction()）執行時都帶著該範圍的 token。
 */
class ScopedExecutor implements QueryExecutor {
  readonly #inner: QueryExecutor;
  readonly #storage: AsyncLocalStorage<ScopeToken>;
  readonly #token: ScopeToken;

  constructor(inner: QueryExecutor, storage: AsyncLocalStorage<ScopeToken>, token: ScopeToken) {
    this.#inner = inner;
    this.#storage = storage;
    this.#token = token;
  }

  get adapter(): DialectAdapter { return this.#inner.adapter; }
  get plugins(): ReadonlyArray<KyselyPlugin> { return this.#inner.plugins; }
  transformQuery<T extends RootOperationNode>(node: T, queryId: QueryId): T { return this.#inner.transformQuery(node, queryId); }
  compileQuery<R = unknown>(node: RootOperationNode, queryId: QueryId): CompiledQuery<R> { return this.#inner.compileQuery(node, queryId); }
  executeQuery<R>(compiledQuery: CompiledQuery<R>, options?: Parameters<QueryExecutor["executeQuery"]>[1]): Promise<QueryResult<R>> {
    return this.#storage.run(this.#token, () => this.#inner.executeQuery(compiledQuery, options));
  }
  stream<R>(): AsyncIterableIterator<QueryResult<R>> {
    throw new Error("Streaming SQLite queries is not supported.");
  }
  provideConnection<T>(consumer: (connection: DatabaseConnection) => Promise<T>, options?: Parameters<ConnectionProvider["provideConnection"]>[1]): Promise<T> {
    return this.#storage.run(this.#token, () => this.#inner.provideConnection(consumer, options));
  }
  withConnectionProvider(connectionProvider: ConnectionProvider): QueryExecutor { return this.#wrap(this.#inner.withConnectionProvider(connectionProvider)); }
  withPlugin(plugin: KyselyPlugin): QueryExecutor { return this.#wrap(this.#inner.withPlugin(plugin)); }
  withPlugins(plugins: ReadonlyArray<KyselyPlugin>): QueryExecutor { return this.#wrap(this.#inner.withPlugins(plugins)); }
  withPluginAtFront(plugin: KyselyPlugin): QueryExecutor { return this.#wrap(this.#inner.withPluginAtFront(plugin)); }
  withoutPlugins(): QueryExecutor { return this.#wrap(this.#inner.withoutPlugins()); }
  #wrap(inner: QueryExecutor): QueryExecutor { return new ScopedExecutor(inner, this.#storage, this.#token); }
}

/** 建立綁定 token 的 trx（只供 write-transaction.ts 使用）。 */
export function scopedHandle(session: SqliteSession, token: ScopeToken): Kysely<SqliteSchema> {
  const { root, dialect } = kyselyProps.get(session)!;
  const executor = new ScopedExecutor(root.getExecutor(), session.handleStorage, token);
  // driver 只用於 trx.transaction() 的 begin（會被 authorizer 拒絕）與 destroy（未 init，不關閉共用連線）
  const trx = new Kysely<SqliteSchema>({ config: { dialect }, dialect, driver: dialect.createDriver(), executor });
  sessions.set(trx, { session, binding: token });
  return trx;
}

/**
 * 提交前把 writer 的 DB 切回單一檔案並驗證完整性（R-DEP-24），最後關閉連線；失敗時同樣關閉並拋錯。
 * 呼叫時不可有其他連線開著同一個檔案。
 */
export async function finalizeSingleFile(db: Kysely<SqliteSchema>): Promise<void> {
  try {
    await db.connection().execute(async (connection) => {
      const checkpoint = await sql<{ busy: number }>`pragma wal_checkpoint(truncate)`.execute(connection);
      if (checkpoint.rows[0]?.busy !== 0) throw new Error("SQLite WAL checkpoint could not complete.");
      const journal = await sql<{ journal_mode: string }>`pragma journal_mode = delete`.execute(connection);
      if (journal.rows[0]?.journal_mode !== "delete") throw new Error("SQLite journal mode could not be switched to delete.");
      const integrity = await sql<{ integrity_check: string }>`pragma integrity_check`.execute(connection);
      if (integrity.rows.length !== 1 || integrity.rows[0]?.integrity_check !== "ok") {
        throw new Error(`SQLite integrity_check failed: ${integrity.rows.map((row) => row.integrity_check).join("; ")}`);
      }
      const violations = await sql<{ table: string }>`pragma foreign_key_check`.execute(connection);
      if (violations.rows.length > 0) {
        throw new Error(`SQLite foreign_key_check failed in: ${[...new Set(violations.rows.map((row) => row.table))].join(", ")}`);
      }
    });
  } finally {
    await db.destroy();
  }
}
