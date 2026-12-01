// 任務 1 驅動 spike 的固定測試（R-DATA-03）：以 node:sqlite 加最小 Kysely adapter 驗證任務 3／4a 依賴的驅動行為。
// 只用暫存檔 DB，不讀任何 PG 環境變數；之後的任務沿用這些斷言。
import { AsyncLocalStorage } from "node:async_hooks";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, constants, type SQLInputValue, type StatementSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";

import { Kysely, SqliteDialect, sql, type SqliteDatabase } from "kysely";
import { afterEach, beforeEach, expect, it } from "vitest";

import { describeSqlite } from "./support/sqlite-suite.js";

interface SpikeTables {
  f: { id: number; v: number };
  s: { n: number | string; j: string; d: string };
}

const als = new AsyncLocalStorage<string>();
let dir = "";
let counter = 0;
const opened: DatabaseSync[] = [];

function openDb(options: { readOnly?: boolean; path?: string } = {}): DatabaseSync {
  const path = options.path ?? join(dir, `db-${++counter}.sqlite`);
  const db = new DatabaseSync(path, { readOnly: options.readOnly ?? false });
  opened.push(db);
  return db;
}

// 自寫的最小 adapter：把 node:sqlite 轉成 Kysely SqliteDialect 需要的介面；onPrepare 記錄執行點的 ALS store
function kyselyOver(raw: DatabaseSync, onPrepare?: (text: string) => void): Kysely<SpikeTables> {
  const database: SqliteDatabase = {
    close: () => raw.close(),
    prepare(text) {
      onPrepare?.(text);
      const stmt = raw.prepare(text);
      const params = (p: ReadonlyArray<unknown>) => p as SQLInputValue[];
      return {
        reader: stmt.columns().length > 0,
        all: (p) => stmt.all(...params(p)),
        run: (p) => stmt.run(...params(p)),
        iterate: (p) => stmt.iterate(...params(p)),
      };
    },
  };
  return new Kysely<SpikeTables>({ dialect: new SqliteDialect({ database }) });
}

async function rejection(work: () => unknown): Promise<Error & { code?: string; errcode?: number }> {
  try {
    await work();
  } catch (error) {
    return error as Error & { code?: string; errcode?: number };
  }
  throw new Error("expected the operation to be rejected");
}

describeSqlite("node:sqlite driver (task 1 spike)", () => {
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "riftversus-sqlite-driver-")); });
  afterEach(() => {
    for (const db of opened.splice(0)) if (db.isOpen) db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("emits only the expected experimental warning and records the SQLite build of the pinned Node", () => {
    // 子行程確認：唯一的警告是 SQLite experimental，且不影響 exit code
    const child = spawnSync(process.execPath, ["-e", "require('node:sqlite')"], { encoding: "utf8" });
    expect(child.status).toBe(0);
    const warnings = child.stderr.match(/^\(node:\d+\) \w*Warning: .*$/gmu) ?? [];
    expect(warnings.filter((line) => !line.includes("ExperimentalWarning: SQLite is an experimental feature"))).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(openDb().prepare("select sqlite_version() as v").get()).toEqual({ v: "3.50.4" });
  });

  it("takes the write lock with BEGIN IMMEDIATE and rejects nested transactions instead of nesting", async () => {
    const path = join(dir, "lock.sqlite");
    const raw = openDb({ path });
    raw.exec("create table t(x integer) strict");
    const db = kyselyOver(raw);
    raw.exec("begin immediate");
    expect(raw.isTransaction).toBe(true);
    const other = openDb({ path });
    expect(await rejection(() => other.exec("begin immediate"))).toMatchObject({ errcode: 5, message: "database is locked" });
    expect(await rejection(() => raw.exec("begin"))).toMatchObject({ errcode: 1, message: "cannot start a transaction within a transaction" });
    expect(await rejection(() => sql`begin immediate`.execute(db))).toMatchObject({ message: "cannot start a transaction within a transaction" });
    expect(raw.isTransaction).toBe(true);
    raw.exec("rollback");

    expect(await rejection(() => db.transaction().execute(async (trx) => trx.transaction().execute(async () => 1))))
      .toMatchObject({ message: "calling the transaction method for a Transaction is not supported" });
    // 外層 db.transaction() 內再呼叫 db.transaction()：內層在連線 mutex 排隊，兩者互等、永不 settle（不是拋錯）
    const nested = db.transaction().execute(async () => db.transaction().execute(async () => "inner"));
    expect(await Promise.race([nested, sleep(300).then(() => "still-pending")])).toBe("still-pending");
  });

  it("round-trips the generation sentinel as BigInt and fails closed on unsafe integers only when reading", async () => {
    const raw = openDb();
    raw.exec("create table g(id integer primary key, publication_generation integer not null, n integer not null) strict");
    const db = kyselyOver(raw);
    // JS number 一律以 REAL 綁定；STRICT INTEGER 欄位只接受可無損轉換的 REAL
    expect(raw.prepare("select typeof(?) as t").get(1)).toEqual({ t: "real" });
    await sql`insert into g values (1, ${9223372036854775807n}, 7)`.execute(db);
    await sql`insert into g values (2, 1, ${9007199254740993n})`.execute(db);
    expect(await rejection(() => sql`insert into g values (3, 1, ${Number(9223372036854775807n)})`.execute(db)))
      .toMatchObject({ errcode: 3091, message: "cannot store REAL value in INTEGER column g.n" });
    // 寫入端不會 fail closed：超過 MAX_SAFE_INTEGER 但可精確表示的 number 照樣寫入（須由 codec 擋）
    await sql`insert into g values (4, 1, ${2 ** 53 + 2})`.execute(db);
    expect(raw.prepare("select typeof(n) as t from g where id = 4").get()).toEqual({ t: "integer" });

    // 預設讀取：任何超出 safe range 的整數都拋 ERR_OUT_OF_RANGE（含 sentinel）
    expect(await rejection(() => sql`select publication_generation from g where id = 1`.execute(db)))
      .toMatchObject({ code: "ERR_OUT_OF_RANGE", message: "Value is too large to be represented as a JavaScript number: 9223372036854775807" });
    expect(await rejection(() => sql`select n from g where id = 4`.execute(db))).toMatchObject({ code: "ERR_OUT_OF_RANGE" });

    // statement 層 readBigInts + columns() 的來源欄位，可以逐欄決定：generation 保留 BigInt，其他欄位轉 Number 或 fail closed
    const readRow = (id: number) => {
      const stmt: StatementSync = raw.prepare("select publication_generation, n, n + 0 as expr from g where id = ?");
      stmt.setReadBigInts(true);
      const row = stmt.get(id) as Record<string, unknown>;
      return Object.fromEntries(stmt.columns().map((column) => {
        const value = row[column.name];
        if (typeof value !== "bigint" || column.column?.endsWith("_generation")) return [column.name, value];
        if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) throw new Error(`unsafe integer in ${column.table ?? "?"}.${column.column ?? column.name}`);
        return [column.name, Number(value)];
      }));
    };
    expect(raw.prepare("select publication_generation, n + 0 as expr from g").columns()).toEqual([
      { column: "publication_generation", database: "main", name: "publication_generation", table: "g", type: "INTEGER" },
      { column: null, database: null, name: "expr", table: null, type: null },
    ]);
    expect(readRow(1)).toEqual({ publication_generation: 9223372036854775807n, n: 7, expr: 7 });
    expect(await rejection(() => readRow(2))).toMatchObject({ message: "unsafe integer in g.n" });
  });

  it("defers foreign keys inside one transaction and keeps the transaction open when COMMIT fails", () => {
    const raw = openDb();
    expect(raw.prepare("pragma foreign_keys").get()).toEqual({ foreign_keys: 1 });
    raw.exec("create table a(id text primary key, b_id text references b(id)) strict; create table b(id text primary key, a_id text references a(id)) strict;");
    raw.exec("begin immediate; pragma defer_foreign_keys = on;");
    raw.prepare("insert into a values ('a1', 'b1')").run();
    raw.prepare("insert into b values ('b1', 'a1')").run();
    expect(raw.prepare("pragma foreign_key_check").all()).toEqual([]);
    raw.exec("commit");
    expect(raw.prepare("pragma defer_foreign_keys").get()).toEqual({ defer_foreign_keys: 0 });

    raw.exec("begin immediate; pragma defer_foreign_keys = on;");
    raw.prepare("insert into a values ('a2', 'missing')").run();
    expect(raw.prepare("pragma foreign_key_check").all()).toEqual([{ table: "a", rowid: 2, parent: "b", fkid: 0 }]);
    expect(() => raw.exec("commit")).toThrow(expect.objectContaining({ errcode: 787, message: "FOREIGN KEY constraint failed" }));
    // COMMIT 失敗後仍在交易中，必須由呼叫端 ROLLBACK
    expect(raw.isTransaction).toBe(true);
    raw.exec("rollback");
    expect(raw.isTransaction).toBe(false);
    expect(raw.prepare("select count(*) as n from a where id = 'a2'").get()).toEqual({ n: 0 });
  });

  it("enforces STRICT types, json_valid and GLOB date CHECKs with the constraint name in the message", async () => {
    const raw = openDb();
    raw.exec(`create table s(
      n integer not null,
      j text not null constraint s_j_json check (json_valid(j)),
      d text not null constraint s_d_date check (d glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' and date(d) is d)
    ) strict`);
    const db = kyselyOver(raw);
    expect(raw.prepare("select strict from pragma_table_list where name = 's'").get()).toEqual({ strict: 1 });
    // adapter 以 columns().length 判斷 reader，INSERT … RETURNING 因此走 all() 並回傳列
    expect(await db.insertInto("s").values({ n: "1", j: "{\"a\":1}", d: "2026-02-28" }).returning(["n", "d"]).execute()).toEqual([{ n: 1, d: "2026-02-28" }]);
    const insert = (row: SpikeTables["s"]) => rejection(() => db.insertInto("s").values(row).execute());
    expect(await insert({ n: "x", j: "{}", d: "2026-01-01" })).toMatchObject({ errcode: 3091, message: "cannot store TEXT value in INTEGER column s.n" });
    expect(await insert({ n: 1, j: "{a:1}", d: "2026-01-01" })).toMatchObject({ errcode: 275, message: "CHECK constraint failed: s_j_json" });
    expect(await insert({ n: 1, j: "[1,]", d: "2026-01-01" })).toMatchObject({ message: "CHECK constraint failed: s_j_json" });
    for (const d of ["2026-13-01", "2026-02-30", "2026-1-01", "20260101"]) {
      expect(await insert({ n: 1, j: "{}", d })).toMatchObject({ message: "CHECK constraint failed: s_d_date" });
    }
    // STRICT 先把可無損轉換的值轉成欄位型別，再評估 CHECK
    raw.exec("create table c(x integer not null check (typeof(x) = 'integer')) strict");
    raw.prepare("insert into c values (?)").run(1);
  });

  it("rejects every write on a readOnly connection to a WAL database while the writer stays open", () => {
    const path = join(dir, "wal.sqlite");
    const writer = openDb({ path });
    writer.exec("pragma journal_mode = wal; create table t(x integer) strict; insert into t values (1);");
    const reader = openDb({ path, readOnly: true });
    for (const statement of ["insert into t values (2)", "update t set x = 3", "delete from t"]) {
      expect(() => reader.prepare(statement).run()).toThrow(expect.objectContaining({ errcode: 8, message: "attempt to write a readonly database" }));
    }
    writer.prepare("insert into t values (4)").run();
    expect(reader.prepare("select x from t order by x").all()).toEqual([{ x: 1 }, { x: 4 }]);
    expect(reader.prepare("pragma journal_mode").get()).toEqual({ journal_mode: "wal" });
  });

  it("surfaces RAISE(ABORT) from a BEFORE UPDATE trigger through Kysely with the original message", async () => {
    const raw = openDb();
    raw.exec("create table f(id integer primary key, v integer not null) strict; insert into f values (1, 1); create trigger f_guard before update on f begin select raise(abort, 'riftversus: f is append-only'); end;");
    const db = kyselyOver(raw);
    expect(await rejection(() => db.updateTable("f").set({ v: 2 }).where("id", "=", 1).execute()))
      .toMatchObject({ code: "ERR_SQLITE_ERROR", errcode: 1811, message: "riftversus: f is append-only" });
    expect(raw.prepare("select v from f").get()).toEqual({ v: 1 });
  });

  it("calls a connection-local function from a trigger and aborts the whole statement when it throws", async () => {
    const raw = openDb();
    raw.exec("create table f(id integer primary key, v integer not null) strict; insert into f values (1, 1), (2, 2);");
    // 函式尚未註冊時也能 CREATE TRIGGER
    raw.exec("create trigger f_check before update on f begin select riftversus_check(old.id); end;");
    const thrown = new Error("riftversus_check rejected id 2");
    const calls: unknown[] = [];
    raw.function("riftversus_check", (id) => {
      calls.push(id);
      if (id === 2) throw thrown;
      return 1;
    });
    const db = kyselyOver(raw);
    const error = await rejection(() => db.updateTable("f").set({ v: sql`v + 10` }).execute());
    // Kysely 拿到的就是 JS 端丟出的同一個 Error 物件
    expect(error).toBe(thrown);
    expect(calls).toEqual([1, 2]);
    expect(raw.prepare("select v from f order by id").all()).toEqual([{ v: 1 }, { v: 2 }]);
    await db.updateTable("f").set({ v: 5 }).where("id", "=", 1).execute();
    expect(raw.prepare("select v from f where id = 1").get()).toEqual({ v: 5 });
  });

  it("reports the transaction state per statement and carries AsyncLocalStorage to every execution point", async () => {
    const raw = openDb();
    raw.exec("create table u(k text primary key) strict; insert into u values ('a');");
    let seenInTransaction: boolean | null = null;
    let storeInFunction: string | undefined;
    raw.function("probe", () => {
      seenInTransaction = raw.isTransaction;
      storeInFunction = als.getStore();
      return 1;
    });
    raw.prepare("select probe()").get();
    expect(seenInTransaction).toBe(false);
    raw.exec("begin immediate");
    raw.prepare("select probe()").get();
    expect(seenInTransaction).toBe(true);
    raw.prepare("insert into u values ('b')").run();
    expect(() => raw.prepare("insert or rollback into u values ('a')").run()).toThrow(expect.objectContaining({ errcode: 1555, message: "UNIQUE constraint failed: u.k" }));
    // SQLite 自行結束交易後立即回報 false，之前的寫入已回滾
    expect(raw.isTransaction).toBe(false);
    expect(raw.prepare("select k from u order by k").all()).toEqual([{ k: "a" }]);

    const executions: string[] = [];
    const db = kyselyOver(raw, (text) => executions.push(`${text}@${als.getStore() ?? "-"}`));
    const holder = als.run("A", () => db.transaction().execute(async (trx) => {
      await sql`select 'a1'`.execute(trx);
      await sleep(30);
      await sql`select 'a2'`.execute(trx);
    }));
    const queued = als.run("B", () => sql`select 'b1'`.execute(db));
    await Promise.all([holder, queued]);
    // B 在連線 mutex 排隊、A commit 之後才抵達 driver，仍帶著自己的 store
    expect(executions).toEqual(["begin@A", "select 'a1'@A", "select 'a2'@A", "commit@A", "select 'b1'@B"]);

    expect(await als.run("T", () => new Promise((resolve) => setTimeout(() => resolve(als.getStore()), 5)))).toBe("T");
    await als.run("F", () => sql`select probe()`.execute(db));
    expect(storeInFunction).toBe("F");
    let storeInAuthorizer: string | undefined;
    raw.setAuthorizer((action) => {
      if (action === constants.SQLITE_SELECT) storeInAuthorizer = als.getStore();
      return constants.SQLITE_OK;
    });
    await als.run("Z", () => sql`select 1`.execute(db));
    raw.setAuthorizer(null);
    expect(storeInAuthorizer).toBe("Z");
  });

  it("fails closed with no such function on connections without the function, including readOnly ones", () => {
    const path = join(dir, "functions.sqlite");
    const writer = openDb({ path });
    writer.exec("pragma journal_mode = wal; create table f(id integer primary key, v integer not null) strict; insert into f values (1, 1);");
    writer.exec("create trigger f_guard before update on f begin select riftversus_assert_write_transaction(); end;");
    writer.function("riftversus_assert_write_transaction", () => 1);
    const other = openDb({ path });
    const reader = openDb({ path, readOnly: true });
    const noSuchFunction = expect.objectContaining({ errcode: 1, message: "no such function: riftversus_assert_write_transaction" });
    expect(() => other.prepare("update f set v = 2").run()).toThrow(noSuchFunction);
    // readOnly 連線在 prepare 階段就因缺函式失敗，先於唯讀檢查
    expect(() => reader.prepare("update f set v = 3")).toThrow(noSuchFunction);
    expect(other.prepare("select v from f").all()).toEqual([{ v: 1 }]);
    expect(reader.prepare("select v from f").all()).toEqual([{ v: 1 }]);
    reader.function("riftversus_assert_write_transaction", () => 1);
    expect(() => reader.prepare("update f set v = 4").run()).toThrow(expect.objectContaining({ errcode: 8 }));
    writer.prepare("update f set v = 5").run();
    expect(writer.prepare("select v from f").get()).toEqual({ v: 5 });
  });

  it("lets the authorizer deny transaction control while keeping the connection inside the transaction", async () => {
    const raw = openDb();
    raw.exec("create table t(x integer) strict");
    let allow: string | null = null;
    const actions: string[] = [];
    raw.setAuthorizer((action, arg1, arg2) => {
      if (action !== constants.SQLITE_TRANSACTION && action !== constants.SQLITE_SAVEPOINT) return constants.SQLITE_OK;
      actions.push(`${action === constants.SQLITE_TRANSACTION ? "transaction" : "savepoint"}:${arg1 ?? ""}${arg2 === null ? "" : `:${arg2}`}`);
      return allow === arg1 ? constants.SQLITE_OK : constants.SQLITE_DENY;
    });
    // wrapper 以一次性 exec 放行
    allow = "BEGIN";
    raw.exec("begin immediate");
    allow = null;
    raw.prepare("insert into t values (1)").run();
    const db = kyselyOver(raw);
    const notAuthorized = expect.objectContaining({ errcode: 23, message: "not authorized" });
    for (const statement of ["COMMIT", "END", "ROLLBACK", "BEGIN", "SAVEPOINT s1", "RELEASE s1", "ROLLBACK TO s1"]) {
      expect(() => raw.exec(statement)).toThrow(notAuthorized);
    }
    expect(() => raw.prepare("COMMIT")).toThrow(notAuthorized);
    expect(await rejection(() => sql`commit`.execute(db))).toEqual(notAuthorized);
    expect(await rejection(() => db.transaction().execute(async () => 1))).toEqual(notAuthorized);
    expect(raw.isTransaction).toBe(true);
    expect(actions).toEqual(["transaction:BEGIN", "transaction:COMMIT", "transaction:COMMIT", "transaction:ROLLBACK", "transaction:BEGIN", "savepoint:BEGIN:s1", "savepoint:RELEASE:s1", "savepoint:ROLLBACK:s1", "transaction:COMMIT", "transaction:COMMIT", "transaction:BEGIN"]);
    allow = "COMMIT";
    raw.exec("COMMIT");
    allow = null;
    expect(raw.isTransaction).toBe(false);
    expect(raw.prepare("select count(*) as n from t").get()).toEqual({ n: 1 });

    // SQLite 只在 prepare 時授權：放行期間 prepare 的 statement 之後仍可執行，所以 wrapper 不得保留任何控制 statement
    allow = "BEGIN";
    const leaked = raw.prepare("BEGIN");
    allow = null;
    leaked.run();
    expect(raw.isTransaction).toBe(true);
    allow = "ROLLBACK";
    raw.exec("ROLLBACK");
    allow = null;
  });

  it("keeps trusted_schema at 1 by default and rejects trigger function calls when it is OFF", () => {
    const raw = openDb();
    raw.exec("create table f(id integer primary key, v integer not null) strict; insert into f values (1, 1); create trigger f_fn before update on f begin select riftversus_fn(); end;");
    raw.function("riftversus_fn", () => 1);
    expect(raw.prepare("pragma trusted_schema").get()).toEqual({ trusted_schema: 1 });
    raw.prepare("update f set v = 2").run();
    raw.exec("pragma trusted_schema = off");
    expect(() => raw.prepare("update f set v = 3").run()).toThrow(expect.objectContaining({ errcode: 1, message: "unsafe use of riftversus_fn()" }));
    expect(raw.prepare("select v from f").get()).toEqual({ v: 2 });
    // 只限制 schema 內（trigger）的呼叫；直接呼叫仍可用
    expect(raw.prepare("select riftversus_fn() as x").get()).toEqual({ x: 1 });
  });

  // 以下五項是任務 4a 授權機制直接依賴、上面尚未固定的驅動與 SQLite 行為
  it("keeps the transaction and earlier writes when a trigger function throws inside a transaction", () => {
    const raw = openDb();
    raw.exec("create table f(id integer primary key, v integer not null) strict; insert into f values (1, 1);");
    raw.exec("create trigger f_check before update on f begin select riftversus_check(new.v); end;");
    raw.function("riftversus_check", (v) => { if (v === 9) throw new Error("rejected 9"); return 1; });
    raw.exec("begin immediate");
    raw.prepare("insert into f values (2, 2)").run();
    expect(() => raw.prepare("update f set v = 9 where id = 1").run()).toThrow("rejected 9");
    // 只有該 statement 回滾；交易與先前的寫入都還在
    expect(raw.isTransaction).toBe(true);
    expect(raw.prepare("select id, v from f order by id").all().map((row) => ({ ...row }))).toEqual([{ id: 1, v: 1 }, { id: 2, v: 2 }]);
    raw.exec("rollback");
  });

  it("rolls back DML done by trigger bodies for earlier rows when a later row of the same statement is rejected", () => {
    const raw = openDb();
    raw.exec(`create table f(id integer primary key, v integer not null) strict;
      create table log(f_id integer not null) strict;
      create table grant_(f_id integer primary key, used integer not null) strict;
      insert into f values (1, 1), (2, 2); insert into grant_ values (1, 0);
      create trigger f_guard before update on f begin
        select raise(abort, 'no grant') where not exists (select 1 from grant_ where f_id = old.id and used = 0);
        insert into log values (old.id);
        update grant_ set used = 1 where f_id = old.id;
      end;`);
    raw.exec("begin immediate");
    expect(() => raw.prepare("update f set v = v + 10").run()).toThrow("no grant");
    expect(raw.isTransaction).toBe(true);
    expect(raw.prepare("select count(*) as n from log").get()).toEqual({ n: 0 });
    expect(raw.prepare("select used from grant_").get()).toEqual({ used: 0 });
    expect(raw.prepare("select v from f order by id").all().map((row) => ({ ...row }))).toEqual([{ v: 1 }, { v: 2 }]);
    raw.exec("rollback");
  });

  it("shows BEFORE triggers the converted STRICT value of a JS number and fires them before CHECK and UNIQUE", () => {
    const raw = openDb();
    raw.exec(`create table f(id integer primary key, k text not null unique, n integer not null constraint f_n_check check (n >= 0)) strict;
      create table seen(kind text not null, value text not null) strict;
      insert into f values (1, 'a', 3);
      create trigger f_update before update on f begin insert into seen values (typeof(new.n), json_object('n', new.n)); end;
      create trigger f_insert before insert on f begin insert into seen values ('insert', new.k); end;`);
    // JS number 以 REAL 綁定（見上方 generation 測試）；BEFORE trigger 看到的 NEW 已轉成 INTEGER
    raw.prepare("update f set n = ? where id = 1").run(4);
    expect(raw.prepare("select kind, value from seen").all().map((row) => ({ ...row }))).toEqual([{ kind: "integer", value: "{\"n\":4}" }]);
    raw.exec("delete from seen");
    // OLD 與 NEW 數值相同但綁定型別不同時，IS NOT 為假
    expect(raw.prepare("select (n is not ?) as changed from f where id = 1").get(4)).toEqual({ changed: 0 });
    // BEFORE INSERT trigger 先於 CHECK 與 UNIQUE；trigger 的寫入隨 statement 一起回滾
    const order: string[] = [];
    raw.function("note", (step) => { order.push(String(step)); return 1; });
    raw.exec("drop trigger f_insert; create trigger f_insert before insert on f begin select note(new.k); end;");
    expect(() => raw.prepare("insert into f values (2, 'b', -1)").run()).toThrow(expect.objectContaining({ errcode: 275, message: "CHECK constraint failed: f_n_check" }));
    expect(() => raw.prepare("insert into f values (3, 'a', 1)").run()).toThrow(expect.objectContaining({ errcode: 2067, message: "UNIQUE constraint failed: f.k" }));
    expect(order).toEqual(["b", "a"]);
  });

  it("lets REPLACE overwrite a row guarded only by a BEFORE UPDATE trigger, and fires DELETE triggers only with recursive_triggers", () => {
    const raw = openDb();
    raw.exec(`create table f(id integer primary key, v integer not null) strict; insert into f values (1, 1);
      create table deleted(id integer not null) strict;
      create trigger f_update before update on f begin select raise(abort, 'update guarded'); end;`);
    expect(() => raw.prepare("update f set v = 2").run()).toThrow("update guarded");
    // REPLACE 是刪除加插入，不觸發 UPDATE trigger
    raw.prepare("insert or replace into f values (1, 3)").run();
    expect(raw.prepare("select v from f").get()).toEqual({ v: 3 });
    raw.exec("create trigger f_delete before delete on f begin insert into deleted values (old.id); end;");
    raw.prepare("replace into f values (1, 4)").run();
    expect(raw.prepare("select count(*) as n from deleted").get()).toEqual({ n: 0 });
    raw.exec("pragma recursive_triggers = on");
    raw.prepare("replace into f values (1, 5)").run();
    expect(raw.prepare("select id from deleted").all().map((row) => ({ ...row }))).toEqual([{ id: 1 }]);
  });

  it("applies flag PRAGMAs while preparing, before any statement runs", () => {
    // 執行入口的範圍判定在 prepare 之後：被拒的 PRAGMA 旗標仍已生效（ADR-0002 任務 4a 殘餘風險）
    const raw = openDb();
    raw.exec("pragma recursive_triggers = on");
    raw.prepare("pragma recursive_triggers = off");
    raw.prepare("pragma ignore_check_constraints = on");
    expect(raw.prepare("pragma recursive_triggers").get()).toEqual({ recursive_triggers: 0 });
    expect(raw.prepare("pragma ignore_check_constraints").get()).toEqual({ ignore_check_constraints: 1 });
  });

  it("enforces a partial unique index on a STRICT table", () => {
    const raw = openDb();
    raw.exec("create table a(id text primary key, fact_id text not null, state text not null check (state in ('active','consumed','historical'))) strict; create unique index a_active on a(fact_id) where state = 'active';");
    expect(raw.prepare("select partial from pragma_index_list('a') where name = 'a_active'").get()).toEqual({ partial: 1 });
    raw.prepare("insert into a values ('1', 'f', 'active')").run();
    expect(() => raw.prepare("insert into a values ('2', 'f', 'active')").run()).toThrow(expect.objectContaining({ errcode: 2067, message: "UNIQUE constraint failed: a.fact_id" }));
    raw.prepare("insert into a values ('3', 'f', 'consumed'), ('4', 'f', 'consumed')").run();
    raw.prepare("update a set state = 'consumed' where id = '1'").run();
    raw.prepare("insert into a values ('5', 'f', 'active')").run();
  });

  it("answers fold-column search and head-to-head queries on a production-sized synthetic fixture", async () => {
    const raw = openDb();
    const counts = seedLatencyFixture(raw);
    expect(counts.series).toBeGreaterThanOrEqual(7316);
    // 生產量級（2026-10-04 合併 SQLite）：7,316 series、1,787 entity／era 變體；games 數未記錄
    expect(counts.entities + counts.teamEras).toBeGreaterThanOrEqual(1787);
    const db = kyselyOver(raw);
    const measure = async (run: () => Promise<number>, iterations = 15) => {
      await run();
      const samples: number[] = [];
      let rows = 0;
      for (let i = 0; i < iterations; i += 1) {
        const started = performance.now();
        rows = await run();
        samples.push(performance.now() - started);
      }
      samples.sort((x, y) => x - y);
      return { rows, p50: samples[Math.floor(iterations / 2)]!, p95: samples[Math.floor(iterations * 0.95)]! };
    };
    const rowsOf = async (query: { execute: (db: Kysely<SpikeTables>) => Promise<{ rows: unknown[] }> }) => (await query.execute(db)).rows.length;
    const results: Record<string, { rows: number; p50: number; p95: number }> = {};
    for (const term of ["faker", "한", "ｆａ", "%_"]) results[`like ${term}`] = await measure(() => rowsOf(searchSql(term, "likeOnly")));
    raw.exec(SPLIT_INDEXES);
    for (const term of ["faker", "한", "ｆａ"]) results[`search ${term}`] = await measure(() => rowsOf(searchSql(term, "splitExists")));
    results["h2h team"] = await measure(() => rowsOf(comparisonSql("team")));
    results["h2h player"] = await measure(() => rowsOf(comparisonSql("player")));
    console.info(`sqlite latency (ms) ${JSON.stringify(counts)} ${JSON.stringify(results, (_key, value: unknown) => typeof value === "number" ? Math.round(value * 10) / 10 : value)}`);
    // fold 欄位 LIKE 與 ESCAPE 的語意：全形與韓文可查、%／_ 只當字面字元
    expect(results["like faker"]!.rows).toBe(1);
    expect(results["like ｆａ"]!.rows).toBe(328);
    expect(results["like %_"]!.rows).toBe(2560);
    expect(results["h2h team"]!.rows).toBeGreaterThan(0);
    expect(results["h2h player"]!.rows).toBeGreaterThan(0);
    // 寬鬆上限，只防止數量級退化（以 p50 判斷，避免共用 runner 的雜訊）；實際數據記在 ADR-0002
    for (const [name, value] of Object.entries(results)) expect(value.p50, name).toBeLessThan(name.startsWith("like") ? 250 : 2000);
  }, 120_000);
});

// ---- 延遲量測的 synthetic fixture（量級高於生產的 7,316 series、1,787 entity／era 變體） ----

const fold = (value: string) => value.normalize("NFKC").toLowerCase();
const fixtureId = (prefix: string, i: number) => `${prefix.padStart(8, "0")}-0000-4000-8000-${i.toString(16).padStart(12, "0")}`;
const HOT = { teamA: fixtureId("2", 0), teamB: fixtureId("2", 1), playerA: fixtureId("3", 0), playerB: fixtureId("3", 9) };
// 直接移植 PG 的 `id in (side_a_team_id, …)` 可見性條件時，SQLite 對每個候選實體掃描整張 series_facts；改為分欄 EXISTS 加下列 SQLite 專用索引
const SPLIT_INDEXES = "create index sf_a_team on series_facts(side_a_team_id); create index sf_b_team on series_facts(side_b_team_id); create index sf_a_region on series_facts(side_a_region_id); create index sf_b_region on series_facts(side_b_region_id);";

function seedLatencyFixture(raw: DatabaseSync) {
  let seed = 42;
  const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const pick = (n: number) => Math.floor(rand() * n);
  raw.exec(`
    create table entities(id text primary key, kind text not null check (kind in ('player','team','region')), canonical_name text not null, canonical_name_fold text not null, slug text not null, slug_fold text not null, player_id text, player_id_fold text) strict;
    create table entity_aliases(entity_id text not null references entities(id), display_name text not null, display_name_fold text not null, searchable integer not null check (searchable in (0,1))) strict;
    create table team_eras(id text primary key, team_entity_id text not null references entities(id), display_name text not null) strict;
    create table media_assets(id text primary key, entity_id text references entities(id), team_era_id text references team_eras(id), kind text not null, object_key text not null, is_current integer not null check (is_current in (0,1))) strict;
    create table dataset_versions(generation integer primary key) strict;
    create table tournaments(id text primary key, name text not null, category text not null, league_slug text, start_date text) strict;
    create table series_facts(id text primary key, tournament_id text not null references tournaments(id), played_at text not null, best_of integer not null, side_a_team_id text not null references entities(id), side_a_era_id text references team_eras(id), side_a_region_id text references entities(id), side_b_team_id text not null references entities(id), side_b_era_id text references team_eras(id), side_b_region_id text references entities(id), side_a_score integer, side_b_score integer, winner_team_id text references entities(id), completed integer not null check (completed in (0,1)), publication_generation integer not null, retired_generation integer) strict;
    create table game_facts(id text primary key, series_id text not null references series_facts(id), game_number integer not null, played_at text not null, side_a_team_id text not null, side_b_team_id text not null, side_a_region_id text, side_b_region_id text, winner_team_id text, publication_generation integer not null, retired_generation integer) strict;
    create table game_players(game_id text not null references game_facts(id), player_entity_id text not null references entities(id), team_entity_id text not null references entities(id), side text not null check (side in ('a','b')), primary key (game_id, player_entity_id)) strict;
    create index entities_canonical_name_fold on entities(canonical_name_fold);
    create index entity_aliases_display_name_fold on entity_aliases(display_name_fold) where searchable = 1;
    create unique index media_assets_current_entity_kind_unique on media_assets(entity_id, kind) where is_current = 1 and entity_id is not null;
    create index series_facts_comparison_lookup on series_facts(played_at, best_of, side_a_team_id, side_b_team_id, side_a_region_id, side_b_region_id);
    create index series_facts_retirement_visibility on series_facts(publication_generation, retired_generation, played_at);
    create index game_facts_comparison_lookup on game_facts(played_at, side_a_team_id, side_b_team_id, side_a_region_id, side_b_region_id);
    create index game_facts_publication_generation_lookup on game_facts(publication_generation, series_id, played_at, id);
    create index game_players_player_game_lookup on game_players(player_entity_id, game_id);
    create index game_players_game_player_lookup on game_players(game_id, player_entity_id);
  `);
  raw.exec("begin immediate");
  const entity = raw.prepare("insert into entities values (?,?,?,?,?,?,?,?)");
  const regions: string[] = [];
  const teams: string[] = [];
  const players: string[] = [];
  for (let i = 0; i < 20; i += 1) { const name = `Region ${i}`; entity.run(fixtureId("1", i), "region", name, fold(name), `region-${i}`, `region-${i}`, null, null); regions.push(fixtureId("1", i)); }
  for (let i = 0; i < 400; i += 1) { const name = i === 0 ? "T1" : i % 7 === 0 ? `중국팀 ${i}` : `Team ${i}`; entity.run(fixtureId("2", i), "team", name, fold(name), `team-${i}`, `team-${i}`, null, null); teams.push(fixtureId("2", i)); }
  for (let i = 0; i < 3600; i += 1) {
    const handle = i === 0 ? "Faker" : i % 11 === 0 ? `ＦＡ${i}` : i % 13 === 0 ? `한${i}` : `Player_${i}`;
    const name = i % 13 === 0 ? `이상혁 ${i}` : `Real Name ${i}`;
    entity.run(fixtureId("3", i), "player", name, fold(name), `player-${i}`, `player-${i}`, handle, fold(handle));
    players.push(fixtureId("3", i));
  }
  const alias = raw.prepare("insert into entity_aliases values (?,?,?,?)");
  for (let i = 0; i < 4000; i += 1) { const name = i % 5 === 0 ? `中文別名${i}` : `Alias ${i}%_`; alias.run(players[i % players.length]!, name, fold(name), i % 9 === 0 ? 0 : 1); }
  const era = raw.prepare("insert into team_eras values (?,?,?)");
  const firstEra = new Map<string, string>();
  for (let i = 0; i < 1000; i += 1) { const team = teams[i % teams.length]!; era.run(fixtureId("4", i), team, `Era ${i}`); if (!firstEra.has(team)) firstEra.set(team, fixtureId("4", i)); }
  const media = raw.prepare("insert into media_assets values (?,?,?,?,?,?)");
  for (let i = 0; i < players.length; i += 2) media.run(fixtureId("5", i), players[i]!, null, "avatar", `objects/${i}`, 1);
  raw.exec("insert into dataset_versions values (1),(2),(3),(4),(5)");
  const tournament = raw.prepare("insert into tournaments values (?,?,?,?,?)");
  for (let i = 0; i < 300; i += 1) tournament.run(fixtureId("6", i), `Tournament ${i}`, ["league", "msi", "worlds", "ewc"][i % 4]!, i % 4 === 0 ? "lck" : null, "2020-01-01");
  const series = raw.prepare("insert into series_facts values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
  const game = raw.prepare("insert into game_facts values (?,?,?,?,?,?,?,?,?,?,?)");
  const gamePlayer = raw.prepare("insert into game_players values (?,?,?,?)");
  const roster = (team: string) => Array.from({ length: 5 }, (_, k) => players[(teams.indexOf(team) * 9 + k) % players.length]!);
  let games = 0;
  let gamePlayers = 0;
  for (let i = 0; i < 10000; i += 1) {
    const hot = i % 33 === 0;
    const a = hot ? HOT.teamA : teams[pick(teams.length)]!;
    let b = hot ? HOT.teamB : teams[pick(teams.length)]!;
    if (b === a) b = teams[(teams.indexOf(a) + 1) % teams.length]!;
    const regionA = regions[teams.indexOf(a) % regions.length]!;
    const regionB = regions[teams.indexOf(b) % regions.length]!;
    const bestOf = [1, 3, 5][pick(3)]!;
    const need = Math.floor(bestOf / 2) + 1;
    const aWins = rand() < 0.5;
    const loser = pick(need);
    const [scoreA, scoreB] = aWins ? [need, loser] : [loser, need];
    const playedAt = new Date(Date.UTC(2013, 0, 1) + i * 43_200_000).toISOString().replace("Z", "000Z");
    const seriesId = fixtureId("7", i);
    const generation = 1 + pick(5);
    series.run(seriesId, fixtureId("6", pick(300)), playedAt, bestOf, a, firstEra.get(a) ?? null, regionA, b, firstEra.get(b) ?? null, regionB, scoreA, scoreB, aWins ? a : b, 1, generation, rand() < 0.02 ? 5 : null);
    for (let g = 0; g < scoreA + scoreB; g += 1) {
      const gameId = fixtureId("8", games);
      games += 1;
      game.run(gameId, seriesId, g + 1, playedAt, a, b, regionA, regionB, g < scoreA ? a : b, generation, null);
      for (const player of roster(a)) { gamePlayer.run(gameId, player, a, "a"); gamePlayers += 1; }
      for (const player of roster(b)) { gamePlayer.run(gameId, player, b, "b"); gamePlayers += 1; }
    }
  }
  raw.exec("commit; analyze;");
  return { entities: 4020, aliases: 4000, teamEras: 1000, series: 10000, games, gamePlayers };
}

const latest = sql`coalesce((select max(generation) from dataset_versions), -1)`;
const visible = (alias: string) => sql`${sql.ref(`${alias}.publication_generation`)} <= ${latest} and (${sql.ref(`${alias}.retired_generation`)} is null or ${sql.ref(`${alias}.retired_generation`)} > ${latest})`;
const escapeLike = (value: string) => value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");

// searchEntities 的 SQLite 等價：fold 欄位上的 `%term%` LIKE（§7.2），不使用原始欄位
function searchSql(term: string, variant: "likeOnly" | "splitExists", limit = 20) {
  const like = `%${escapeLike(fold(term.trim()))}%`;
  const matched = sql`select id from entities where canonical_name_fold like ${like} escape '\\'
    union select id from entities where slug_fold like ${like} escape '\\'
    union select id from entities where kind = 'player' and player_id_fold like ${like} escape '\\'
    union select entity_id as id from entity_aliases where searchable = 1 and display_name_fold like ${like} escape '\\'`;
  if (variant === "likeOnly") return matched;
  const sideExists = (column: string) => sql`exists (select 1 from series_facts series where ${sql.ref(`series.${column}`)} = entity.id and ${visible("series")})`;
  return sql`with matched_entities as materialized (${matched})
    select entity.id, entity.kind, entity.canonical_name, entity.player_id, era.id as era_id, era.display_name as era_label, media.object_key as media_key
    from entities entity join matched_entities matched on matched.id = entity.id
    left join team_eras era on era.team_entity_id = entity.id
    left join media_assets media on media.is_current = 1 and ((era.id is not null and media.team_era_id = era.id) or (era.id is null and media.entity_id = entity.id))
    where (${sideExists("side_a_team_id")} or ${sideExists("side_b_team_id")} or ${sideExists("side_a_region_id")} or ${sideExists("side_b_region_id")}
      or exists (select 1 from game_players player join game_facts game on game.id = player.game_id where ${visible("game")} and player.player_entity_id = entity.id))
    order by entity.canonical_name limit ${limit}`;
}

// compareHeadToHead 的 candidate／summary／direct 三個查詢依序執行
function comparisonSql(kind: "team" | "player", limit = 20) {
  const detail = sql`(select count(*) from game_facts detail where detail.series_id = s.id and ${visible("detail")})`;
  const base = sql`${visible("s")} and s.completed = 1 and s.side_a_score is not null and s.side_b_score is not null`;
  let queries;
  if (kind === "team") {
    const assign = sql`((s.side_a_team_id = ${HOT.teamA} and s.side_b_team_id = ${HOT.teamB}) or (s.side_a_team_id = ${HOT.teamB} and s.side_b_team_id = ${HOT.teamA}))`;
    const gameAssign = sql`((g.side_a_team_id = ${HOT.teamA} and g.side_b_team_id = ${HOT.teamB}) or (g.side_a_team_id = ${HOT.teamB} and g.side_b_team_id = ${HOT.teamA}))`;
    queries = [
      sql`with candidate_series as (select s.*, t.name as tournament_name, t.category, ${detail} as game_detail_count, coalesce(ea.display_name, a.canonical_name) as side_a_team_name, coalesce(eb.display_name, b.canonical_name) as side_b_team_name from series_facts s join tournaments t on t.id = s.tournament_id join entities a on a.id = s.side_a_team_id join entities b on b.id = s.side_b_team_id left join team_eras ea on ea.id = s.side_a_era_id and ea.team_entity_id = s.side_a_team_id left join team_eras eb on eb.id = s.side_b_era_id and eb.team_entity_id = s.side_b_team_id where ${base} and ${assign}) select * from candidate_series order by played_at desc, id desc limit ${limit + 1}`,
      sql`select s.*, t.name as tournament_name, ${detail} as game_detail_count from series_facts s join tournaments t on t.id = s.tournament_id where ${base} and ${assign}`,
      sql`with candidate_series as (select s.id from series_facts s join tournaments t on t.id = s.tournament_id where ${base} and ${assign}) select distinct g.id, g.series_id, g.played_at, g.winner_team_id from game_facts g join candidate_series c on c.id = g.series_id where ${visible("g")} and ${gameAssign}`,
    ];
  } else {
    const participant = sql`select l.game_id from game_players l join game_players r on r.game_id = l.game_id and r.side <> l.side where l.player_entity_id = ${HOT.playerA} and r.player_entity_id = ${HOT.playerB}`;
    const gameAssign = sql`exists (select 1 from game_players p where p.game_id = g.id and p.player_entity_id = ${HOT.playerA}) and exists (select 1 from game_players p where p.game_id = g.id and p.player_entity_id = ${HOT.playerB})`;
    const matched = sql`select distinct g.series_id from participant_games pg join game_facts g on g.id = pg.game_id where ${visible("g")} and ${gameAssign}`;
    queries = [
      sql`with participant_games as materialized (${participant}), matched_series as materialized (${matched}) select s.*, t.name as tournament_name, ${detail} as game_detail_count from matched_series m join series_facts s on s.id = m.series_id join tournaments t on t.id = s.tournament_id where ${base} order by s.played_at desc, s.id desc limit ${limit + 1}`,
      sql`with participant_games as materialized (${participant}), matched_series as materialized (${matched}) select s.* from matched_series m join series_facts s on s.id = m.series_id join tournaments t on t.id = s.tournament_id where ${base}`,
      sql`with participant_games as materialized (${participant}) select distinct g.id, g.series_id, g.played_at, g.winner_team_id from participant_games pg join game_facts g on g.id = pg.game_id where ${visible("g")} and ${gameAssign}`,
    ];
  }
  return {
    async execute(db: Kysely<SpikeTables>) {
      let rows: unknown[] = [];
      for (const query of queries) rows = (await query.execute(db)).rows;
      return { rows };
    },
  };
}
