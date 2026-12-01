// 任務 4a：事實修改授權機制（R-DATA-10、R-DATA-13、R-DATA-14）。不需要 PG；前置資料以 sqlite-seed.ts 直接 INSERT。
// 依 §0.2 第 5 點直接匯入模組，不經 sqlite/index.ts，也不匯入任何 repository。
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, constants } from "node:sqlite";

import { sql, type Kysely, type KyselyPlugin } from "kysely";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { authorizeFactMutation } from "../src/sqlite/authorize.js";
import { createSqliteDb, SqliteScopeError, sqliteRawConnection } from "../src/sqlite/db.js";
import { baselineTables } from "../src/sqlite/migrations/001_baseline.js";
import { migrateSqliteToLatest } from "../src/sqlite/migrator.js";
import { authorizationMessages, authorizationTriggerNames, integrityTriggerNames } from "../src/sqlite/triggers.js";
import type { SqliteSchema } from "../src/sqlite/types.js";
import {
  issueAuthorizationTicket,
  withHistoricalImport,
  withWriteTransaction,
  writeTransactionTestHooks,
} from "../src/sqlite/write-transaction.js";
import { inRollback, insertActiveAuthorization } from "./fixtures/sqlite-cases.js";
import { seedIds, seedSqliteFacts } from "./fixtures/sqlite-seed.js";
import { describeSqlite } from "./support/sqlite-suite.js";

const time = "2024-01-01T00:00:00.000000Z";
const publishedRun = "99999999-9999-4999-8999-999999999901";
const notAuthorized = expect.objectContaining({ errcode: 23, message: "not authorized" });
const unauthorizedUpdate = authorizationMessages.unauthorizedFactUpdate;

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => { resolve = settle; });
  return { promise, resolve };
}

const nextTick = () => new Promise<void>((resolve) => { setTimeout(resolve, 0); });

let sourceCounter = 0;
function newSource() {
  sourceCounter += 1;
  return {
    id: randomUUID(), provider: "test", source_key: `source-${sourceCounter}`, source_url: "https://example.test/source",
    object_key: `test/source-${sourceCounter}`, checksum: "c", retrieved_at: time, parser_version: "1",
  };
}

const sourceColumns = "id, provider, source_key, source_url, object_key, checksum, retrieved_at, parser_version";
const sourceValues = (row: ReturnType<typeof newSource>) => [row.id, row.provider, row.source_key, row.source_url, row.object_key, row.checksum, row.retrieved_at, row.parser_version];

/** 授權一次 t1Series 的 played_at 修改。 */
const changePlayedAt = (trx: Kysely<SqliteSchema>, playedAt: string, factId: string = seedIds.t1Series) => authorizeFactMutation(trx, {
  factTable: "series_facts", factId, provenanceKind: "source_object", provenanceId: seedIds.sourceObject, values: { played_at: playedAt },
});

/** 與 authorizeFactMutation 相同的 ticket 路徑，但不執行 UPDATE。 */
function activeRow(overrides: Partial<Record<"id" | "fact_table" | "fact_id" | "provenance_kind" | "provenance_id", string>> = {}) {
  return {
    id: randomUUID(), fact_table: "series_facts", fact_id: seedIds.t1Series, provenance_kind: "source_object", provenance_id: seedIds.sourceObject,
    state: "active", created_at: time, legacy_transaction_id: null, legacy_backend_pid: null, ...overrides,
  };
}

const ticketOf = (row: ReturnType<typeof activeRow>) =>
  ({ id: row.id, factTable: row.fact_table, factId: row.fact_id, provenanceKind: row.provenance_kind, provenanceId: row.provenance_id });

const insertAuthorization = (trx: Kysely<SqliteSchema>, row: Record<string, unknown>) =>
  sql`insert into fact_mutation_authorizations (${sql.join(Object.keys(row).map((name) => sql.ref(name)))}) values (${sql.join(Object.values(row))})`.execute(trx);

describeSqlite("sqlite fact mutation authorization (task 4a)", () => {
  let directory: string;
  let path: string;
  let db: Kysely<SqliteSchema>;
  const extra: Array<Kysely<SqliteSchema>> = [];

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), "riftversus-sqlite-write-"));
    path = join(directory, "canonical.sqlite");
    db = createSqliteDb({ path, mode: "writer" });
    await migrateSqliteToLatest(db);
    await seedSqliteFacts(db);
    // 一列已發布的版本，讓「拒絕後 dataset_versions 不變」（§0.3）有東西可比對
    await db.insertInto("sync_runs").values({ id: publishedRun, provider: "fixture", mode: "sync", status: "succeeded", parser_version: "1", started_at: time, finished_at: time }).execute();
    await db.insertInto("dataset_versions").values({ id: randomUUID(), version: "seed-v1", published_at: time, sync_run_id: publishedRun, generation: 1n }).execute();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const handle of extra.splice(0)) await handle.destroy();
    await db.destroy();
    rmSync(directory, { recursive: true, force: true });
  });

  const rows = async (query: string) => (await sql.raw<Record<string, unknown>>(query).execute(db)).rows;
  const count = async (table: string) => Number((await rows(`select count(*) as n from ${table}`))[0]!.n);
  const series = async (id: string = seedIds.t1Series) => (await rows(`select * from series_facts where id = '${id}'`))[0];
  /** fact、授權、稽核、source_objects 與 dataset_versions 的完整內容，用來斷言「沒有變更」。 */
  const snapshot = async () => ({
    series: await rows("select * from series_facts order by id"),
    games: await rows("select * from game_facts order by id"),
    authorizations: await rows("select * from fact_mutation_authorizations order by rowid"),
    audits: await rows("select * from fact_mutation_audits order by audit_id"),
    sources: await rows("select * from source_objects order by rowid"),
    datasetVersions: await rows("select * from dataset_versions order by rowid"),
  });

  /** 以未經 createSqliteDb 的連線、自帶同名函式留下已 commit 的 active 授權（信任邊界外的殘留）。 */
  function leaveCommittedActiveAuthorization(): string {
    const id = randomUUID();
    const raw = new DatabaseSync(path);
    try {
      raw.function("riftversus_claim_authorization", { varargs: true }, () => 1);
      raw.function("riftversus_assert_historical_import", () => 1);
      raw.prepare("insert into fact_mutation_authorizations (id, fact_table, fact_id, provenance_kind, provenance_id, state, created_at) values (?, 'series_facts', ?, 'source_object', ?, 'active', ?)")
        .run(id, seedIds.t1Series, seedIds.sourceObject, time);
    } finally {
      raw.close();
    }
    return id;
  }

  // ---- 建立途徑 ----

  it("rejects an active authorization inserted outside withWriteTransaction or inside it without a ticket", async () => {
    const before = await snapshot();
    await expect(insertAuthorization(db, activeRow())).rejects.toThrow("riftversus_claim_authorization: requires an open withWriteTransaction scope.");
    await expect(withHistoricalImport(db, (trx) => insertAuthorization(trx, activeRow())))
      .rejects.toThrow("riftversus_claim_authorization: requires an open withWriteTransaction scope.");
    await expect(withWriteTransaction(db, (trx) => insertAuthorization(trx, activeRow())))
      .rejects.toThrow("riftversus_claim_authorization: no authorization ticket of this transaction matches the inserted row.");
    expect(await snapshot()).toEqual(before);
  });

  it.each([
    ["fact_id", { fact_id: seedIds.incompleteSeries }],
    ["provenance_id", { provenance_id: seedIds.sourceObjectTwo }],
    ["provenance_kind", { provenance_kind: "override_application", provenance_id: seedIds.sourceObject }],
    ["id", { id: randomUUID() }],
  ] as const)("rejects an active authorization whose %s differs from the ticket", async (_column, overrides) => {
    const before = await snapshot();
    const ticketed = activeRow();
    await expect(withWriteTransaction(db, async (trx) => {
      issueAuthorizationTicket(trx, ticketOf(ticketed));
      await insertAuthorization(trx, { ...ticketed, ...overrides });
    })).rejects.toThrow("riftversus_claim_authorization: no authorization ticket of this transaction matches the inserted row.");
    expect(await snapshot()).toEqual(before);
  });

  it("rejects a directly inserted consumed authorization", async () => {
    const consumed = { ...activeRow(), state: "consumed" };
    await expect(insertAuthorization(db, consumed)).rejects.toThrow(authorizationMessages.consumedInsert);
    await expect(withWriteTransaction(db, async (trx) => {
      issueAuthorizationTicket(trx, ticketOf(consumed));
      await insertAuthorization(trx, consumed);
    })).rejects.toThrow(authorizationMessages.consumedInsert);
    expect(await count("fact_mutation_authorizations")).toBe(0);
  });

  it("accepts historical authorizations only inside withHistoricalImport", async () => {
    const historical = () => ({ ...activeRow(), state: "historical", legacy_transaction_id: 7, legacy_backend_pid: 8 });
    await expect(insertAuthorization(db, historical())).rejects.toThrow("riftversus_assert_historical_import: requires an open withHistoricalImport scope.");
    await expect(withWriteTransaction(db, (trx) => insertAuthorization(trx, historical())))
      .rejects.toThrow("riftversus_assert_historical_import: requires an open withHistoricalImport scope.");
    expect(await count("fact_mutation_authorizations")).toBe(0);
    await withHistoricalImport(db, (trx) => insertAuthorization(trx, historical()));
    expect(await rows("select state, legacy_transaction_id, legacy_backend_pid from fact_mutation_authorizations"))
      .toEqual([{ state: "historical", legacy_transaction_id: 7, legacy_backend_pid: 8 }]);
    // historical 不參與執行期授權：fact trigger 只查 active
    await expect(withWriteTransaction(db, (trx) => trx.updateTable("series_facts").set({ provider: "x" }).where("id", "=", seedIds.t1Series).execute()))
      .rejects.toThrow(unauthorizedUpdate);
  });

  it("fails with no such function on connections not opened by createSqliteDb and rejects writes from a readonly connection", async () => {
    const before = await snapshot();
    const raw = new DatabaseSync(path);
    try {
      const values = activeRow();
      expect(() => raw.prepare("insert into fact_mutation_authorizations (id, fact_table, fact_id, provenance_kind, provenance_id, state) values (?, ?, ?, ?, ?, 'active')")
        .run(values.id, values.fact_table, values.fact_id, values.provenance_kind, values.provenance_id))
        // INSERT 的所有 trigger 在 prepare 時一起編譯，回報第一個缺少的函式
        .toThrow(expect.objectContaining({ errcode: 1, message: "no such function: riftversus_assert_historical_import" }));
      expect(() => raw.prepare("update series_facts set provider = 'x' where id = ?").run(seedIds.t1Series))
        .toThrow(expect.objectContaining({ errcode: 1, message: "no such function: riftversus_assert_write_transaction" }));
    } finally {
      raw.close();
    }
    const reader = createSqliteDb({ path, mode: "readonly" });
    extra.push(reader);
    // 帶函式的 trigger 在 prepare 時就因缺函式失敗，先於唯讀檢查
    await expect(insertAuthorization(reader, activeRow())).rejects.toThrow(/^no such function: riftversus_/u);
    await expect(reader.updateTable("series_facts").set({ provider: "x" }).execute()).rejects.toThrow("no such function: riftversus_assert_write_transaction");
    await expect(reader.insertInto("source_objects").values(newSource()).execute()).rejects.toMatchObject({ errcode: 8, message: "attempt to write a readonly database" });
    await expect(withWriteTransaction(reader, async () => 1)).rejects.toThrow("SQLite write scopes require a writer connection.");
    expect(await snapshot()).toEqual(before);
  });

  // ---- 交易綁定 ----

  it("aborts and warns at the start of the next transaction when a committed active authorization is left behind", async () => {
    leaveCommittedActiveAuthorization();
    const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    const work = vi.fn(async () => "never");
    await expect(withWriteTransaction(db, work)).rejects.toThrow("Committed active fact mutation authorizations exist; refusing to start a write transaction.");
    await expect(withHistoricalImport(db, work)).rejects.toThrow("Committed active fact mutation authorizations exist");
    expect(work).not.toHaveBeenCalled();
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("Committed active fact mutation authorizations exist"), { code: "RIFTVERSUS_AUTHORIZATION_RESIDUE" });
    expect(writeTransactionTestHooks.isTransaction(db)).toBe(false);
  });

  it("does not let a committed authorization left by a previous transaction be used", async () => {
    leaveCommittedActiveAuthorization();
    vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    const before = await snapshot();
    expect(before.datasetVersions).toHaveLength(1);
    // 範圍外：trigger 先要求寫入範圍；範圍內：每個寫入交易開始時就中止
    await expect(db.updateTable("series_facts").set({ provider: "x" }).where("id", "=", seedIds.t1Series).execute())
      .rejects.toThrow("riftversus_assert_write_transaction: requires an open withWriteTransaction scope.");
    await expect(withWriteTransaction(db, (trx) => trx.updateTable("series_facts").set({ provider: "x" }).where("id", "=", seedIds.t1Series).execute()))
      .rejects.toThrow("Committed active fact mutation authorizations exist");
    expect(await snapshot()).toEqual(before);
    expect(before.audits).toEqual([]);
  });

  it("does not let another transaction reuse an authorization even for the same fact, provenance and content", async () => {
    const first = await withWriteTransaction(db, (trx) => changePlayedAt(trx, "2024-11-03T12:00:00.000000Z"));
    expect(first.status).toBe("updated");
    // 前一交易的授權已 consumed；以相同 fact 與 provenance 直接 UPDATE 仍被拒
    await expect(withWriteTransaction(db, (trx) => trx.updateTable("series_facts").set({ played_at: "2024-11-02T12:00:00.000000Z" }).where("id", "=", seedIds.t1Series).execute()))
      .rejects.toThrow(unauthorizedUpdate);
    // 相同內容：把前一交易授權過的同一個新值再授權一次是 no-op，不建立授權
    expect(await withWriteTransaction(db, (trx) => changePlayedAt(trx, "2024-11-03T12:00:00.000000Z"))).toEqual({ status: "unchanged" });
    // 本交易自己授權才可修改，產生新的授權
    const second = await withWriteTransaction(db, (trx) => changePlayedAt(trx, "2024-11-02T12:00:00.000000Z"));
    expect(second.status === "updated" && first.status === "updated" && second.authorizationId !== first.authorizationId).toBe(true);
    expect(await rows("select state from fact_mutation_authorizations")).toEqual([{ state: "consumed" }, { state: "consumed" }]);
    expect(await count("fact_mutation_audits")).toBe(2);
  });

  it("invalidates tickets left by rolled back, failed or committed transactions", async () => {
    const committed = activeRow();
    await withWriteTransaction(db, (trx) => { issueAuthorizationTicket(trx, ticketOf(committed)); });
    const rolledBack = activeRow({ fact_id: seedIds.incompleteSeries });
    await expect(withWriteTransaction(db, (trx) => {
      issueAuthorizationTicket(trx, ticketOf(rolledBack));
      throw new Error("rollback");
    })).rejects.toThrow("rollback");
    const poisoned = activeRow({ fact_table: "game_facts", fact_id: seedIds.t1Game });
    await expect(withWriteTransaction(db, async (trx) => {
      issueAuthorizationTicket(trx, ticketOf(poisoned));
      await sql`commit`.execute(trx).catch(() => undefined);
    })).rejects.toThrow("SQLite write scope was poisoned and has been rolled back.");
    for (const row of [committed, rolledBack, poisoned]) {
      await expect(withWriteTransaction(db, (trx) => insertAuthorization(trx, row)))
        .rejects.toThrow("riftversus_claim_authorization: no authorization ticket of this transaction matches the inserted row.");
    }
    expect(await count("fact_mutation_authorizations")).toBe(0);
  });

  const controlStatements = ["COMMIT", "ROLLBACK", "BEGIN", "END", "SAVEPOINT s1", "RELEASE s1", "ROLLBACK TO s1"] as const;

  it.each([
    ...controlStatements.map((statement) => [`raw SQL ${statement}`, (trx: Kysely<SqliteSchema>) => sql.raw(statement).execute(trx)] as const),
    ...controlStatements.map((statement) => [`prepared ${statement}`, async () => (await sqliteRawConnection(db)).prepare(statement).run()] as const),
    ["Kysely transaction()", (trx: Kysely<SqliteSchema>) => trx.transaction().execute(async () => 1)] as const,
    ["Kysely transaction() on the root db", () => db.transaction().execute(async () => 1)] as const,
  ])("rejects %s inside fn and rolls back every earlier write", async (_name, control) => {
    const before = await snapshot();
    await expect(withWriteTransaction(db, async (trx) => {
      await changePlayedAt(trx, "2024-11-03T12:00:00.000000Z");
      await trx.insertInto("source_objects").values(newSource()).execute();
      await control(trx);
    })).rejects.toEqual(notAuthorized);
    expect(writeTransactionTestHooks.isTransaction(db)).toBe(false);
    expect(await snapshot()).toEqual(before);
  });

  it("rejects nested write scopes and rolls back the outer one", async () => {
    const before = await snapshot();
    for (const nested of [
      (trx: Kysely<SqliteSchema>) => withWriteTransaction(trx, async () => 1),
      () => withWriteTransaction(db, async () => 1),
      () => withHistoricalImport(db, async () => 1),
    ]) {
      await expect(withWriteTransaction(db, async (trx) => {
        await changePlayedAt(trx, "2024-11-03T12:00:00.000000Z");
        await nested(trx);
      })).rejects.toThrow("SQLite write scopes cannot be nested or run concurrently on one connection.");
    }
    expect(await snapshot()).toEqual(before);
  });

  it("still rolls back and throws when fn catches not authorized and returns normally", async () => {
    const before = await snapshot();
    let caught: unknown;
    await expect(withWriteTransaction(db, async (trx) => {
      await changePlayedAt(trx, "2024-11-03T12:00:00.000000Z");
      await sql`commit`.execute(trx).catch((error: unknown) => { caught = error; });
      return "returned normally";
    })).rejects.toThrow("SQLite write scope was poisoned and has been rolled back.");
    expect(caught).toEqual(notAuthorized);
    expect(await snapshot()).toEqual(before);
  });

  // 隱式結束交易：INSERT OR ROLLBACK 衝突後，fn 捕捉錯誤並繼續
  const conflict = { ...newSource(), id: seedIds.sourceObject };
  type Channel = (trx: Kysely<SqliteSchema>, row: ReturnType<typeof newSource>, verb: "insert" | "insert or rollback") => Promise<unknown>;
  const channels: ReadonlyArray<readonly [string, (prepared: Map<string, ReturnType<Awaited<ReturnType<typeof sqliteRawConnection>>["prepare"]>>) => Channel]> = [
    ["Kysely", () => (trx, row, verb) => (verb === "insert" ? trx.insertInto("source_objects").values(row) : trx.insertInto("source_objects").values(row).orRollback()).execute()],
    ["sql raw", () => (trx, row, verb) => sql`${sql.raw(verb)} into source_objects (${sql.raw(sourceColumns)}) values (${sql.join(sourceValues(row))})`.execute(trx)],
    ["adapter prepare", () => async (_trx, row, verb) => (await sqliteRawConnection(db)).prepare(`${verb} into source_objects (${sourceColumns}) values (?, ?, ?, ?, ?, ?, ?, ?)`).run(sourceValues(row))],
    ["adapter prepare before the scope", (prepared) => async (_trx, row, verb) => prepared.get(verb)!.run(sourceValues(row))],
  ];

  it.each(channels.flatMap(([name, channel]) => (["withWriteTransaction", "withHistoricalImport"] as const).map((wrapper) => [name, wrapper, channel] as const)))(
    "rejects statements after an implicit rollback via %s in %s",
    async (_name, wrapperName, makeChannel) => {
      const raw = await sqliteRawConnection(db);
      const prepared = new Map((["insert", "insert or rollback"] as const).map((verb) =>
        [verb, raw.prepare(`${verb} into source_objects (${sourceColumns}) values (?, ?, ?, ?, ?, ?, ?, ?)`)] as const));
      const channel = makeChannel(prepared);
      const wrapper = wrapperName === "withWriteTransaction" ? withWriteTransaction : withHistoricalImport;
      const before = await count("source_objects");
      let conflictError: unknown;
      let laterError: unknown;
      await expect(wrapper(db, async (trx) => {
        await channel(trx, newSource(), "insert");
        await channel(trx, conflict, "insert or rollback").catch((error: unknown) => { conflictError = error; });
        await channel(trx, newSource(), "insert").catch((error: unknown) => { laterError = error; });
        return "returned normally";
      })).rejects.toThrow("SQLite write scope was poisoned and has been rolled back.");
      expect(conflictError).toMatchObject({ errcode: 1555 });
      expect(laterError).toBeInstanceOf(SqliteScopeError);
      expect(await count("source_objects")).toBe(before);
    },
  );

  it("has no iterate on writer statements, rejects .stream() and rejects a saved statement executed after commit", async () => {
    const raw = await sqliteRawConnection(db);
    expect("iterate" in raw.prepare("select 1")).toBe(false);
    const drain = async (handle: Kysely<SqliteSchema>) => { for await (const row of handle.selectFrom("series_facts").selectAll().stream()) return row; return undefined; };
    await expect(drain(db)).rejects.toThrow("Streaming SQLite queries is not supported.");
    await expect(withWriteTransaction(db, (trx) => drain(trx))).rejects.toThrow("Streaming SQLite queries is not supported.");
    const before = await count("source_objects");
    const saved = await withWriteTransaction(db, async () => {
      const statement = raw.prepare(`insert into source_objects (${sourceColumns}) values (?, ?, ?, ?, ?, ?, ?, ?) returning id`);
      expect(statement.reader).toBe(true);
      return statement;
    });
    expect(() => saved.all(sourceValues(newSource()))).toThrow(SqliteScopeError);
    expect(await count("source_objects")).toBe(before);
  });

  it("rejects statements left behind by fn, including ones that arrive inside the next scope", async () => {
    const before = { sources: await count("source_objects"), authorizations: await count("fact_mutation_authorizations") };
    const afterCommit = deferred();
    const nextScope = deferred();
    const leaks: Array<Promise<unknown>> = [];
    await withWriteTransaction(db, async (trx) => {
      leaks.push(nextTick().then(() => trx.insertInto("source_objects").values(newSource()).execute()));
      leaks.push(nextTick().then(() => sql`insert into source_objects (${sql.raw(sourceColumns)}) values (${sql.join(sourceValues(newSource()))})`.execute(db)));
      leaks.push(afterCommit.promise.then(() => trx.insertInto("source_objects").values(newSource()).execute()));
      leaks.push(nextScope.promise.then(() => trx.insertInto("source_objects").values(newSource()).execute()));
    });
    afterCommit.resolve();
    const [viaTrx, viaRaw, delayed] = await Promise.allSettled(leaks.slice(0, 3));
    for (const result of [viaTrx, viaRaw, delayed]) expect(result).toMatchObject({ status: "rejected", reason: expect.any(SqliteScopeError) });
    await withWriteTransaction(db, async (trx) => {
      nextScope.resolve();
      await expect(leaks[3]).rejects.toThrow(SqliteScopeError);
      await trx.insertInto("source_objects").values(newSource()).execute();
    });
    // 只有下一個範圍自己的那一列
    expect(await count("source_objects")).toBe(before.sources + 1);
    expect(await count("fact_mutation_authorizations")).toBe(before.authorizations);
  });

  const insertSourceSql = `insert into source_objects (${sourceColumns}) values (?, ?, ?, ?, ?, ?, ?, ?)`;
  const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;
  const insertSourceExec = () => `insert into source_objects (${sourceColumns}) values (${sourceValues(newSource()).map(literal).join(", ")})`;

  it.each(["withWriteTransaction", "withHistoricalImport"] as const)(
    "rejects a raw connection taken from the trx of %s once the scope has rolled back or committed",
    async (wrapperName) => {
      const wrapper = wrapperName === "withWriteTransaction" ? withWriteTransaction : withHistoricalImport;
      const before = await count("source_objects");
      const leaked: Array<Awaited<ReturnType<typeof sqliteRawConnection>>> = [];
      await expect(wrapper(db, async (trx) => {
        leaked.push(await sqliteRawConnection(trx));
        throw new Error("rollback");
      })).rejects.toThrow("rollback");
      await wrapper(db, async (trx) => { leaked.push(await sqliteRawConnection(trx)); });
      for (const raw of leaked) {
        // 範圍結束後由外層（沒有 token）使用，不得落到 autocommit
        expect(() => raw.prepare(insertSourceSql).run(sourceValues(newSource()))).toThrow(SqliteScopeError);
        expect(() => raw.exec(insertSourceExec())).toThrow(SqliteScopeError);
      }
      // 在下一個範圍開著時才抵達：被拒，且不污染下一個範圍
      const arrive = deferred();
      const late = arrive.promise.then(() => leaked[1]!.exec(insertSourceExec()));
      await wrapper(db, async (trx) => {
        arrive.resolve();
        await expect(late).rejects.toThrow(SqliteScopeError);
        await trx.insertInto("source_objects").values(newSource()).execute();
      });
      // 在下一個範圍的 fn 內直接使用：不得寫進新交易；被拒並污染該範圍，整筆回滾
      let direct: unknown;
      await expect(wrapper(db, async (trx) => {
        await trx.insertInto("source_objects").values(newSource()).execute();
        try { leaked[0]!.exec(insertSourceExec()); } catch (error) { direct = error; }
      })).rejects.toThrow("SQLite write scope was poisoned and has been rolled back.");
      expect(direct).toBeInstanceOf(SqliteScopeError);
      expect(await count("source_objects")).toBe(before + 1);
    },
  );

  it.each(["withWriteTransaction", "withHistoricalImport"] as const)(
    "rejects %s opened by work that fn left behind, after rollback, after commit and inside the next scope",
    async (wrapperName) => {
      const wrapper = wrapperName === "withWriteTransaction" ? withWriteTransaction : withHistoricalImport;
      const before = await count("source_objects");
      const insertVia = (handle: Kysely<SqliteSchema>) => wrapper(handle, (inner) => inner.insertInto("source_objects").values(newSource()).execute());
      const afterRollback = deferred();
      const afterCommit = deferred();
      const nextScope = deferred();
      const leaks: Array<Promise<unknown>> = [];
      await expect(wrapper(db, () => {
        leaks.push(afterRollback.promise.then(() => insertVia(db)));
        throw new Error("rollback");
      })).rejects.toThrow("rollback");
      afterRollback.resolve();
      await expect(leaks[0]).rejects.toThrow(SqliteScopeError);
      await wrapper(db, () => {
        leaks.push(nextTick().then(() => insertVia(db)));
        leaks.push(afterCommit.promise.then(() => insertVia(db)));
        leaks.push(nextScope.promise.then(() => insertVia(db)));
      });
      afterCommit.resolve();
      for (const result of await Promise.allSettled(leaks.slice(1, 3))) expect(result).toMatchObject({ status: "rejected", reason: expect.any(SqliteScopeError) });
      await wrapper(db, async (trx) => {
        nextScope.resolve();
        await expect(leaks[3]).rejects.toThrow(SqliteScopeError);
        await trx.insertInto("source_objects").values(newSource()).execute();
      });
      // 一般的外層呼叫：await 結束後依序開範圍不受影響
      await insertVia(db);
      expect(await count("source_objects")).toBe(before + 2);
    },
  );

  it("rejects builders and closures returned from fn once the scope has committed", async () => {
    const before = await count("source_objects");
    const noop: KyselyPlugin = { transformQuery: (args) => args.node, transformResult: async (args) => args.result };
    const leaked = await withWriteTransaction(db, async (trx) => ({
      builder: trx.insertInto("source_objects").values(newSource()),
      closure: () => trx.insertInto("source_objects").values(newSource()).execute(),
      plugged: trx.withPlugin(noop).insertInto("source_objects").values(newSource()),
      connected: await trx.connection().execute(async (connection) => connection.insertInto("source_objects").values(newSource())),
    }));
    for (const run of [() => leaked.builder.execute(), leaked.closure, () => leaked.plugged.execute(), () => leaked.connected.execute()]) {
      await expect(run()).rejects.toThrow(SqliteScopeError);
    }
    expect(await count("source_objects")).toBe(before);
  });

  it("does not poison a scope when unrelated code is rejected while it is open", async () => {
    const raw = await sqliteRawConnection(db);
    const entered = deferred();
    const release = deferred();
    const [first, second] = [newSource(), newSource()];
    const running = withWriteTransaction(db, async (trx) => {
      await trx.insertInto("source_objects").values(first).execute();
      entered.resolve();
      await release.promise;
      await trx.insertInto("source_objects").values(second).execute();
    });
    await entered.promise;
    await expect(withWriteTransaction(db, async () => 1)).rejects.toThrow("SQLite write scopes cannot be nested or run concurrently on one connection.");
    expect(() => raw.prepare("COMMIT")).toThrow(notAuthorized);
    release.resolve();
    await running;
    expect(await rows(`select id from source_objects where id in ('${first.id}', '${second.id}')`)).toHaveLength(2);
  });

  it("rejects a concurrent statement without a scope while another scope awaits", async () => {
    const entered = deferred();
    const release = deferred();
    const outsider = newSource();
    const running = withWriteTransaction(db, async (trx) => {
      await changePlayedAt(trx, "2024-11-03T12:00:00.000000Z");
      entered.resolve();
      await release.promise;
    });
    await entered.promise;
    await expect(db.insertInto("source_objects").values(outsider).execute()).rejects.toThrow("SQLite statement issued outside the open write scope was rejected.");
    release.resolve();
    await running;
    expect(await rows(`select id from source_objects where id = '${outsider.id}'`)).toEqual([]);
    expect((await series())!.played_at).toBe("2024-11-03T12:00:00.000000Z");
  });

  it("rejects every statement of fn after the scope is poisoned", async () => {
    const before = await snapshot();
    let later: unknown;
    await expect(withWriteTransaction(db, async (trx) => {
      await changePlayedAt(trx, "2024-11-03T12:00:00.000000Z");
      await sql`rollback`.execute(trx).catch(() => undefined);
      await trx.insertInto("source_objects").values(newSource()).execute().catch((error: unknown) => { later = error; });
    })).rejects.toThrow("SQLite write scope was poisoned and has been rolled back.");
    expect(later).toBeInstanceOf(SqliteScopeError);
    expect((later as Error).message).toContain("poisoned");
    expect(await snapshot()).toEqual(before);
  });

  it("rejects withHistoricalImport opened by fn after an implicit rollback and keeps no writes", async () => {
    const before = await snapshot();
    let nested: unknown;
    await expect(withWriteTransaction(db, async (trx) => {
      await trx.insertInto("source_objects").values(newSource()).execute();
      await trx.insertInto("source_objects").values(conflict).orRollback().execute().catch(() => undefined);
      await withHistoricalImport(db, (inner) => inner.insertInto("source_objects").values(newSource()).execute()).catch((error: unknown) => { nested = error; });
    })).rejects.toThrow("SQLite write scope was poisoned and has been rolled back.");
    expect(nested).toBeInstanceOf(SqliteScopeError);
    expect(await snapshot()).toEqual(before);
  });

  it("rolls back when COMMIT fails on a deferred foreign key and starts the next transaction normally", async () => {
    await expect(withWriteTransaction(db, async (trx) => {
      await sql`pragma defer_foreign_keys = on`.execute(trx);
      // 缺父列；選不受 entity kind trigger 保護的表
      await trx.insertInto("coverage_status").values({
        id: randomUUID(), dataset_version_id: randomUUID(), provider: "fixture", competition: "Worlds", season_year: 2024, status: "complete",
      }).execute();
    })).rejects.toMatchObject({ errcode: 787, message: "FOREIGN KEY constraint failed" });
    expect(writeTransactionTestHooks.isTransaction(db)).toBe(false);
    expect(await count("coverage_status")).toBe(0);
    expect(await withWriteTransaction(db, (trx) => changePlayedAt(trx, "2024-11-03T12:00:00.000000Z"))).toMatchObject({ status: "updated" });
  });

  it.each(["withWriteTransaction", "withHistoricalImport"] as const)(
    "keeps the original error, or reports a scope error, when fn of %s closes the connection",
    async (wrapperName) => {
      const wrapper = wrapperName === "withWriteTransaction" ? withWriteTransaction : withHistoricalImport;
      const before = await snapshot();
      const original = new Error("original failure");
      const closing = (handle: Kysely<SqliteSchema>) => async (trx: Kysely<SqliteSchema>) => {
        await trx.insertInto("source_objects").values(newSource()).execute();
        await handle.destroy();
      };
      const first = createSqliteDb({ path, mode: "writer" });
      extra.push(first);
      await expect(wrapper(first, async (trx) => { await closing(first)(trx); throw original; })).rejects.toBe(original);
      const second = createSqliteDb({ path, mode: "writer" });
      extra.push(second);
      await expect(wrapper(second, closing(second))).rejects.toThrow(SqliteScopeError);
      // 範圍內、關閉前準備的 statement 在關閉後執行：明確的範圍錯誤，不是驅動的 ERR_INVALID_STATE
      const third = createSqliteDb({ path, mode: "writer" });
      extra.push(third);
      let later: unknown;
      await expect(wrapper(third, async (trx) => {
        const statement = (await sqliteRawConnection(trx)).prepare(insertSourceSql);
        await third.destroy();
        try { statement.run(sourceValues(newSource())); } catch (error) { later = error; }
      })).rejects.toThrow(SqliteScopeError);
      expect(later).toBeInstanceOf(SqliteScopeError);
      expect(await snapshot()).toEqual(before);
    },
  );

  it("never prepares transaction control, so no released control statement can be reused", async () => {
    const raw = await sqliteRawConnection(db);
    expect(() => raw.prepare("COMMIT")).toThrow(notAuthorized);
    const prepared: string[] = [];
    const executed: string[] = [];
    const prepare = DatabaseSync.prototype.prepare;
    const exec = DatabaseSync.prototype.exec;
    vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: DatabaseSync, text: string) { prepared.push(text); return prepare.call(this, text); });
    vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, text: string) { executed.push(text); exec.call(this, text); });
    await withWriteTransaction(db, (trx) => changePlayedAt(trx, "2024-11-03T12:00:00.000000Z"));
    await expect(withWriteTransaction(db, () => { throw new Error("rollback"); })).rejects.toThrow("rollback");
    const controlText = /^\s*(?:begin|commit|end|rollback|savepoint|release)\b/iu;
    expect(prepared.filter((text) => controlText.test(text))).toEqual([]);
    expect(executed).toEqual(["BEGIN IMMEDIATE", "COMMIT", "BEGIN IMMEDIATE", "ROLLBACK"]);
    // fn 以 wrapper 用過的同一字串再次準備 COMMIT，仍被拒
    await expect(withWriteTransaction(db, async () => { raw.prepare("COMMIT"); })).rejects.toEqual(notAuthorized);
  });

  it("runs the baseline migration on a writer without any denied transaction control", async () => {
    const decisions: string[] = [];
    const setAuthorizer = DatabaseSync.prototype.setAuthorizer;
    vi.spyOn(DatabaseSync.prototype, "setAuthorizer").mockImplementation(function (this: DatabaseSync, callback) {
      setAuthorizer.call(this, callback === null ? null : (action, ...args) => {
        const result = callback(action, ...args);
        if (action === constants.SQLITE_TRANSACTION || action === constants.SQLITE_SAVEPOINT) decisions.push(`${String(args[0])}:${result === constants.SQLITE_OK ? "ok" : "denied"}`);
        return result;
      });
    });
    const fresh = createSqliteDb({ path: join(directory, "fresh.sqlite"), mode: "writer" });
    extra.push(fresh);
    expect(await migrateSqliteToLatest(fresh)).toEqual(["001_baseline"]);
    expect(decisions).toEqual(["BEGIN:ok", "COMMIT:ok"]);
  });

  it("rejects a fact update whose active authorization was not issued by the current transaction", async () => {
    const before = await snapshot();
    await expect(withWriteTransaction(db, async (trx) => {
      await insertActiveAuthorization(trx, activeRow());
      writeTransactionTestHooks.forgetIssuedAuthorizations(db);
      await trx.updateTable("series_facts").set({ provider: "x" }).where("id", "=", seedIds.t1Series).execute();
    })).rejects.toThrow("riftversus_assert_current_authorization: the active authorization was not issued by the current transaction.");
    expect(await snapshot()).toEqual(before);
  });

  it("rolls back when an active authorization remains at commit", async () => {
    const before = await snapshot();
    await expect(withWriteTransaction(db, async (trx) => {
      await changePlayedAt(trx, "2024-11-03T12:00:00.000000Z");
      await insertActiveAuthorization(trx, activeRow({ fact_id: seedIds.incompleteSeries }));
    })).rejects.toThrow("Active fact mutation authorizations remain at commit; the transaction has been rolled back.");
    expect(await snapshot()).toEqual(before);
  });

  // ---- 只消費一次 ----

  it("rejects a second active authorization for the same fact and the reuse of a consumed one", async () => {
    await withWriteTransaction(db, async (trx) => {
      await insertActiveAuthorization(trx, activeRow());
      await expect(insertActiveAuthorization(trx, activeRow({ provenance_id: seedIds.sourceObjectTwo })))
        .rejects.toMatchObject({ errcode: 2067, message: "UNIQUE constraint failed: fact_mutation_authorizations.fact_table, fact_mutation_authorizations.fact_id" });
      await trx.updateTable("series_facts").set({ provider: "first" }).where("id", "=", seedIds.t1Series).execute();
      await expect(trx.updateTable("series_facts").set({ provider: "second" }).where("id", "=", seedIds.t1Series).execute()).rejects.toThrow(unauthorizedUpdate);
    });
    expect((await series())!.provider).toBe("first");
    expect(await rows("select state from fact_mutation_authorizations")).toEqual([{ state: "consumed" }]);
    expect(await count("fact_mutation_audits")).toBe(1);
  });

  it("rejects every authorization row change except active to consumed, and every delete", async () => {
    await withWriteTransaction(db, (trx) => changePlayedAt(trx, "2024-11-03T12:00:00.000000Z"));
    await withHistoricalImport(db, (trx) => insertAuthorization(trx, { ...activeRow(), state: "historical", legacy_transaction_id: 1, legacy_backend_pid: 2 }));
    const before = await rows("select * from fact_mutation_authorizations order by rowid");
    const [consumed, historical] = before.map((row) => String(row.id));
    const attempts: Array<[string, string]> = [
      ["consumed to active", `update fact_mutation_authorizations set state = 'active' where id = '${consumed}'`],
      ["consumed fact_id", `update fact_mutation_authorizations set fact_id = '${seedIds.incompleteSeries}' where id = '${consumed}'`],
      ["consumed provenance", `update fact_mutation_authorizations set provenance_id = '${seedIds.sourceObjectTwo}' where id = '${consumed}'`],
      ["historical state", `update fact_mutation_authorizations set state = 'consumed' where id = '${historical}'`],
      ["historical legacy", `update fact_mutation_authorizations set legacy_backend_pid = 3 where id = '${historical}'`],
      ["historical created_at", `update fact_mutation_authorizations set created_at = '${time}' where id = '${historical}'`],
    ];
    for (const [name, statement] of attempts) {
      await expect(sql.raw(statement).execute(db), name).rejects.toThrow(authorizationMessages.invalidTransition);
      await expect(withWriteTransaction(db, (trx) => sql.raw(statement).execute(trx)), name).rejects.toThrow(authorizationMessages.invalidTransition);
    }
    for (const id of [consumed, historical]) {
      await expect(sql.raw(`delete from fact_mutation_authorizations where id = '${id}'`).execute(db)).rejects.toThrow(authorizationMessages.deleted);
    }
    // 交易內的 active 列：改寫 fact／provenance、同時改狀態與其他欄位、DELETE 都被拒
    await withWriteTransaction(db, async (trx) => {
      const active = activeRow({ fact_id: seedIds.incompleteSeries });
      await insertActiveAuthorization(trx, active);
      for (const assignment of [`fact_id = '${seedIds.t1Series}'`, `provenance_kind = 'override_application'`, `provenance_id = '${seedIds.sourceObjectTwo}'`,
        `state = 'consumed', fact_id = '${seedIds.t1Series}'`, `state = 'active'`, `created_at = '2025-01-01T00:00:00.000000Z'`]) {
        await expect(sql.raw(`update fact_mutation_authorizations set ${assignment} where id = '${active.id}'`).execute(trx), assignment)
          .rejects.toThrow(authorizationMessages.invalidTransition);
      }
      await expect(sql.raw(`delete from fact_mutation_authorizations where id = '${active.id}'`).execute(trx)).rejects.toThrow(authorizationMessages.deleted);
      await trx.updateTable("series_facts").set({ provider: "consumes it" }).where("id", "=", seedIds.incompleteSeries).execute();
    });
    expect(await rows(`select * from fact_mutation_authorizations where id in ('${consumed}', '${historical}') order by rowid`)).toEqual(before);
  });

  it.each([
    ["CHECK", { best_of: 4 }, "CHECK constraint failed: series_facts_best_of_check"],
    ["UNIQUE", { source_key: "incomplete" }, "UNIQUE constraint failed: series_facts.provider, series_facts.source_key"],
  ] as const)("poisons the scope when the authorized UPDATE fails on %s, so the leftover authorization cannot be consumed", async (_kind, values, message) => {
    const before = await snapshot();
    const mutate = (trx: Kysely<SqliteSchema>) => authorizeFactMutation(trx, {
      factTable: "series_facts", factId: seedIds.t1Series, provenanceKind: "source_object", provenanceId: seedIds.sourceObject, values,
    });
    // fn 沒有捕捉：原始錯誤照常拋出
    await expect(withWriteTransaction(db, mutate)).rejects.toThrow(message);
    const caught: Record<string, unknown> = {};
    await expect(withWriteTransaction(db, async (trx) => {
      await mutate(trx).catch((error: unknown) => { caught.update = error; });
      // 未授權的直接 UPDATE 不得消費殘留的授權；以合法值重試也被拒
      await trx.updateTable("series_facts").set({ provider: "unauthorized" }).where("id", "=", seedIds.t1Series).execute().catch((error: unknown) => { caught.direct = error; });
      await changePlayedAt(trx, "2024-11-03T12:00:00.000000Z").catch((error: unknown) => { caught.retry = error; });
      return "returned normally";
    })).rejects.toThrow("SQLite write scope was poisoned and has been rolled back.");
    expect((caught.update as Error).message).toBe(message);
    expect(caught.direct).toBeInstanceOf(SqliteScopeError);
    expect(caught.retry).toBeInstanceOf(SqliteScopeError);
    expect(await snapshot()).toEqual(before);
  });

  it("poisons the scope when authorizeFactMutation fails while inserting the authorization or before it", async () => {
    const before = await snapshot();
    const missing = randomUUID();
    const attempts: ReadonlyArray<readonly [string, (trx: Kysely<SqliteSchema>) => Promise<unknown>, string]> = [
      // 授權列 INSERT 本身失敗：同一 fact 已有交易內的 active 授權
      ["authorization insert", async (trx) => {
        await insertActiveAuthorization(trx, activeRow());
        await changePlayedAt(trx, "2024-11-03T12:00:00.000000Z");
      }, "UNIQUE constraint failed: fact_mutation_authorizations.fact_table, fact_mutation_authorizations.fact_id"],
      ["missing provenance", (trx) => authorizeFactMutation(trx, {
        factTable: "series_facts", factId: seedIds.t1Series, provenanceKind: "source_object", provenanceId: missing, values: { provider: "x" },
      }), `Fact update provenance does not exist: source_object ${missing}`],
      ["missing fact", (trx) => changePlayedAt(trx, "2024-11-03T12:00:00.000000Z", missing), `Fact does not exist: series_facts.${missing}`],
    ];
    for (const [name, attempt, message] of attempts) {
      let caught: unknown;
      let later: unknown;
      await expect(withWriteTransaction(db, async (trx) => {
        await attempt(trx).catch((error: unknown) => { caught = error; });
        await trx.insertInto("source_objects").values(newSource()).execute().catch((error: unknown) => { later = error; });
      }), name).rejects.toThrow("SQLite write scope was poisoned and has been rolled back.");
      expect((caught as Error).message, name).toBe(message);
      expect(later, name).toBeInstanceOf(SqliteScopeError);
    }
    expect(await snapshot()).toEqual(before);
  });

  it("leaves two consumed authorizations and two audits when one transaction changes a fact twice", async () => {
    const results = await withWriteTransaction(db, async (trx) => [
      await changePlayedAt(trx, "2024-11-03T12:00:00.000000Z"),
      await changePlayedAt(trx, "2024-11-04T12:00:00.000000Z"),
    ]);
    expect(results.map((result) => result.status)).toEqual(["updated", "updated"]);
    expect(await rows("select state from fact_mutation_authorizations")).toEqual([{ state: "consumed" }, { state: "consumed" }]);
    const audits = await rows("select old_payload, new_payload from fact_mutation_audits order by audit_id");
    expect(audits.map((audit) => [JSON.parse(String(audit.old_payload)).played_at, JSON.parse(String(audit.new_payload)).played_at])).toEqual([
      ["2024-11-02T12:00:00.000000Z", "2024-11-03T12:00:00.000000Z"],
      ["2024-11-03T12:00:00.000000Z", "2024-11-04T12:00:00.000000Z"],
    ]);
  });

  // ---- 精確比對 ----

  it("rejects provenance of the wrong kind, missing provenance and missing facts", async () => {
    const before = await snapshot();
    const mutation = (overrides: Partial<Parameters<typeof authorizeFactMutation>[1]>) => withWriteTransaction(db, (trx) => authorizeFactMutation(trx, {
      factTable: "series_facts", factId: seedIds.t1Series, provenanceKind: "source_object", provenanceId: seedIds.sourceObject, values: { provider: "x" }, ...overrides,
    }));
    await expect(mutation({ provenanceId: seedIds.overrideApplication })).rejects.toThrow(`Fact update provenance does not exist: source_object ${seedIds.overrideApplication}`);
    await expect(mutation({ provenanceKind: "override_application" })).rejects.toThrow(`Fact update provenance does not exist: override_application ${seedIds.sourceObject}`);
    const missing = randomUUID();
    await expect(mutation({ provenanceId: missing })).rejects.toThrow(`Fact update provenance does not exist: source_object ${missing}`);
    await expect(mutation({ factId: missing })).rejects.toThrow(`Fact does not exist: series_facts.${missing}`);
    // 繞過 authorizeFactMutation、直接走 ticket 路徑時，授權表 trigger 同樣拒絕
    for (const [overrides, message] of [
      [{ provenance_id: seedIds.overrideApplication }, authorizationMessages.missingProvenance],
      [{ provenance_kind: "override_application" }, authorizationMessages.missingProvenance],
      [{ provenance_id: missing }, authorizationMessages.missingProvenance],
      [{ fact_id: missing }, authorizationMessages.missingFact],
      [{ fact_table: "game_facts" }, authorizationMessages.missingFact],
    ] as const) {
      await expect(withWriteTransaction(db, (trx) => insertActiveAuthorization(trx, activeRow(overrides)))).rejects.toThrow(message);
    }
    expect(await snapshot()).toEqual(before);
  });

  it("rejects an authorization whose fact_table differs from the updated table", async () => {
    // 讓 game_facts 有一列與 t1Series 同 id，(game_facts, 該 id) 的授權因此合法
    await db.insertInto("game_facts").values({
      id: seedIds.t1Series, provider: "fixture", source_key: "same-id", series_id: seedIds.t1Series, game_number: 2, played_at: time,
      side_a_team_id: seedIds.t1, side_b_team_id: seedIds.weibo, publication_generation: 1n,
    }).execute();
    const before = await snapshot();
    await expect(withWriteTransaction(db, async (trx) => {
      await insertActiveAuthorization(trx, activeRow({ fact_table: "game_facts" }));
      await trx.updateTable("series_facts").set({ provider: "x" }).where("id", "=", seedIds.t1Series).execute();
    })).rejects.toThrow(unauthorizedUpdate);
    expect(await snapshot()).toEqual(before);
  });

  it("rejects a fact update without an active authorization even when matching provenance exists", async () => {
    const before = await snapshot();
    expect(await rows(`select id from source_objects where id = '${seedIds.sourceObject}'`)).toHaveLength(1);
    await expect(withWriteTransaction(db, (trx) => trx.updateTable("series_facts").set({ provider: "x" }).where("id", "=", seedIds.t1Series).execute()))
      .rejects.toThrow(unauthorizedUpdate);
    expect(await snapshot()).toEqual(before);
  });

  it("rolls back the whole multi-row update, including the consumed authorization, when one row is unauthorized", async () => {
    // 記錄連線本地函式的呼叫，證明有授權的那一列確實先走完 trigger（消費授權）後，整個 statement 才被拒
    const calls: string[] = [];
    const register = DatabaseSync.prototype.function;
    vi.spyOn(DatabaseSync.prototype, "function").mockImplementation(function (this: DatabaseSync, name: string, ...rest: unknown[]) {
      const implementation = rest.at(-1) as (...args: unknown[]) => unknown;
      const wrapped = (...args: unknown[]) => { calls.push(name); return implementation(...args); };
      // 驅動依 length 決定參數個數
      Object.defineProperty(wrapped, "length", { value: implementation.length });
      (register as (...args: unknown[]) => void).call(this, name, ...rest.slice(0, -1), wrapped);
    });
    const probed = createSqliteDb({ path: join(directory, "probed.sqlite"), mode: "writer" });
    extra.push(probed);
    await migrateSqliteToLatest(probed);
    await seedSqliteFacts(probed);
    await withWriteTransaction(probed, async (trx) => {
      const active = activeRow();
      await insertActiveAuthorization(trx, active);
      calls.length = 0;
      // 不加 WHERE：依 rowid（seed 插入順序）掃描，有授權的 t1Series 先處理
      await expect(trx.updateTable("series_facts").set({ provider: "both" }).execute()).rejects.toThrow(unauthorizedUpdate);
      expect(calls).toEqual(["riftversus_assert_write_transaction", "riftversus_assert_current_authorization", "riftversus_assert_write_transaction"]);
      expect(await trx.selectFrom("fact_mutation_authorizations").select("state").where("id", "=", active.id).executeTakeFirst()).toEqual({ state: "active" });
      expect(await trx.selectFrom("series_facts").select("provider").where("provider", "=", "both").execute()).toEqual([]);
      expect((await sql<{ n: number }>`select count(*) as n from fact_mutation_audits`.execute(trx)).rows[0]!.n).toBe(0);
      await trx.updateTable("series_facts").set({ provider: "single" }).where("id", "=", seedIds.t1Series).execute();
    });
    expect((await sql`select provider from series_facts order by rowid`.execute(probed)).rows).toEqual([{ provider: "single" }, { provider: "fixture" }]);
    expect((await sql`select count(*) as n from fact_mutation_audits`.execute(probed)).rows).toEqual([{ n: 1 }]);
  });

  // ---- 自我檢查：不經 UPDATE 改寫 fact 的路徑（SQLite 專用的 *_reject_delete） ----

  const replaceSeries = (verb: string, provider: string) => sql`${sql.raw(verb)} into series_facts select id, ${provider}, source_key, tournament_id, played_at, best_of, completed,
    side_a_team_id, side_a_era_id, side_a_region_id, side_b_team_id, side_b_era_id, side_b_region_id, side_a_score, side_b_score, winner_team_id,
    publication_generation, retired_generation from series_facts where id = ${seedIds.incompleteSeries}`;

  it("rejects REPLACE, DELETE and DELETE plus INSERT on facts, which would bypass the update trigger and its audit", async () => {
    const before = await snapshot();
    for (const verb of ["insert or replace", "replace"]) {
      await expect(replaceSeries(verb, "replaced").execute(db), verb).rejects.toThrow(authorizationMessages.factDeleted);
      await expect(withWriteTransaction(db, (trx) => replaceSeries(verb, "replaced").execute(trx)), verb).rejects.toThrow(authorizationMessages.factDeleted);
    }
    for (const table of ["series_facts", "game_facts"] as const) {
      const id = table === "series_facts" ? seedIds.incompleteSeries : seedIds.t1Game;
      await expect(db.deleteFrom(table).where("id", "=", id).execute(), table).rejects.toThrow(authorizationMessages.factDeleted);
    }
    await expect(withWriteTransaction(db, async (trx) => {
      const row = await trx.selectFrom("series_facts").selectAll().where("id", "=", seedIds.incompleteSeries).executeTakeFirstOrThrow();
      await trx.deleteFrom("series_facts").where("id", "=", seedIds.incompleteSeries).execute();
      await trx.insertInto("series_facts").values({ ...row, provider: "reinserted" }).execute();
    })).rejects.toThrow(authorizationMessages.factDeleted);
    // 有授權的 UPDATE OR REPLACE 撞到他列的唯一鍵時，會刪除那一列
    await expect(withWriteTransaction(db, async (trx) => {
      await insertActiveAuthorization(trx, activeRow());
      await sql`update or replace series_facts set source_key = 'incomplete' where id = ${seedIds.t1Series}`.execute(trx);
    })).rejects.toThrow(authorizationMessages.factDeleted);
    // 衝突時忽略不刪除，照常放行
    await replaceSeries("insert or ignore", "ignored").execute(db);
    expect(await snapshot()).toEqual(before);
  });

  // ---- WHEN 子句涵蓋 ----

  const changedValues: Record<"series_facts" | "game_facts", Record<string, string | number | bigint | null>> = {
    series_facts: {
      id: "99999999-9999-4999-8999-999999999991", provider: "changed", source_key: "changed", tournament_id: seedIds.worlds, played_at: "2024-07-03T12:00:00.000000Z",
      best_of: 5, completed: 1, side_a_team_id: seedIds.weibo, side_a_era_id: seedIds.t1Era, side_a_region_id: seedIds.lck,
      side_b_team_id: seedIds.weibo, side_b_era_id: seedIds.t1Era, side_b_region_id: seedIds.lpl, side_a_score: 1, side_b_score: 1,
      winner_team_id: seedIds.t1, publication_generation: 2n, retired_generation: 3n,
    },
    game_facts: {
      id: "99999999-9999-4999-8999-999999999992", provider: "changed", source_key: "changed", series_id: seedIds.incompleteSeries, game_number: 2,
      played_at: "2024-11-03T12:00:00.000000Z", side_a_team_id: seedIds.genG, side_a_era_id: null, side_a_region_id: null,
      side_b_team_id: seedIds.genG, side_b_era_id: seedIds.t1Era, side_b_region_id: seedIds.lck, winner_team_id: seedIds.weibo,
      publication_generation: 2n, retired_generation: 3n,
    },
  };
  const baseFact = { series_facts: seedIds.incompleteSeries, game_facts: seedIds.t1Game } as const;
  const jsonValue = (value: string | number | bigint | null) => (typeof value === "bigint" ? Number(value) : value);

  it.each(["series_facts", "game_facts"] as const)("fires the %s trigger for a change in every column and audits it", async (table) => {
    const columns = (await rows(`select name from pragma_table_info('${table}') order by cid`)).map((row) => String(row.name));
    expect(columns).toEqual(baselineTables[table].columns.map((column) => column.name));
    expect(Object.keys(changedValues[table]).sort()).toEqual([...columns].sort());
    const factId = baseFact[table];
    const original = (await rows(`select * from ${table} where id = '${factId}'`))[0]!;
    // 主鍵 id 不可更新，由下一個測試涵蓋
    for (const column of columns.filter((name) => name !== "id")) {
      const value = changedValues[table][column]!;
      expect(value === null ? original[column] !== null : original[column] !== value, column).toBe(true);
      await inRollback(db, async (trx) => {
        // 單欄改動常違反跨欄 CHECK；本測試只驗證 WHEN 子句，故暫停 CHECK（交易回滾後恢復）
        await sql`pragma ignore_check_constraints = on`.execute(trx);
        try {
          const direct = sql`update ${sql.table(table)} set ${sql.ref(column)} = ${value} where id = ${factId}`;
          await expect(direct.execute(trx), column).rejects.toThrow(unauthorizedUpdate);
          const result = await authorizeFactMutation(trx, { factTable: table, factId, provenanceKind: "override_application", provenanceId: seedIds.overrideApplication, values: { [column]: value } });
          expect(result.status, column).toBe("updated");
          const audits = (await sql<{ fact_id: string; override_application_id: string; old_payload: string; new_payload: string }>`select * from fact_mutation_audits`.execute(trx)).rows;
          expect(audits, column).toHaveLength(1);
          const [audit] = audits;
          const [before, after] = [JSON.parse(audit!.old_payload) as Record<string, unknown>, JSON.parse(audit!.new_payload) as Record<string, unknown>];
          expect({ fact: audit!.fact_id, provenance: audit!.override_application_id }).toEqual({ fact: factId, provenance: seedIds.overrideApplication });
          expect(Object.keys(before)).toEqual([...columns].sort());
          expect(Object.keys(after)).toEqual([...columns].sort());
          expect([before[column], after[column]], column).toEqual([jsonValue(original[column] as string | number | bigint | null), jsonValue(value)]);
          expect(Object.entries(after).filter(([name, item]) => name !== column && item !== before[name])).toEqual([]);
        } finally {
          await sql`pragma ignore_check_constraints = off`.execute(trx);
        }
      }, "write");
    }
    expect(await count("fact_mutation_audits")).toBe(0);
  });

  it.each(["series_facts", "game_facts"] as const)("rejects changing the %s primary key id directly, with an authorization and through authorizeFactMutation", async (table) => {
    const factId = baseFact[table];
    const newId = changedValues[table].id as string;
    const before = await snapshot();
    const changeId = sql`update ${sql.table(table)} set id = ${newId} where id = ${factId}`;
    // 範圍外與範圍內、沒有授權時
    await expect(changeId.execute(db)).rejects.toThrow(authorizationMessages.factIdImmutable);
    await expect(withWriteTransaction(db, (trx) => changeId.execute(trx))).rejects.toThrow(authorizationMessages.factIdImmutable);
    // 經 ticket 路徑取得該 fact 的授權後直接改 id：trigger 同樣拒絕，授權仍是 active
    await inRollback(db, async (trx) => {
      const active = activeRow({ fact_table: table, fact_id: factId });
      await insertActiveAuthorization(trx, active);
      await expect(changeId.execute(trx)).rejects.toThrow(authorizationMessages.factIdImmutable);
      expect(await trx.selectFrom("fact_mutation_authorizations").select("state").where("id", "=", active.id).executeTakeFirst()).toEqual({ state: "active" });
    }, "write");
    // authorizeFactMutation 在授權前就拒絕（型別也排除 id）
    const values = { id: newId } as Record<string, unknown>;
    await expect(withWriteTransaction(db, (trx) => authorizeFactMutation(trx, {
      factTable: table, factId, provenanceKind: "override_application", provenanceId: seedIds.overrideApplication, values,
    }))).rejects.toThrow(authorizationMessages.factIdImmutable);
    expect(await snapshot()).toEqual(before);
  });

  it("lets unchanged updates and same-value upserts through without consuming or auditing", async () => {
    const original = (await series())!;
    // 範圍外也放行：WHEN 子句為假，trigger 不觸發
    await sql`update series_facts set provider = provider, played_at = played_at where id = ${seedIds.t1Series}`.execute(db);
    await inRollback(db, async (trx) => {
      const active = activeRow();
      await insertActiveAuthorization(trx, active);
      await trx.updateTable("series_facts").set({ provider: String(original.provider), best_of: 5, completed: 1 }).where("id", "=", seedIds.t1Series).execute();
      const columns = Object.keys(original);
      const rest = columns.filter((name) => name !== "id");
      await sql`insert into series_facts (${sql.join(columns.map((name) => sql.ref(name)))}) values (${sql.join(columns.map((name) => original[name]))})
        on conflict (id) do update set ${sql.join(rest.map((name) => sql`${sql.ref(name)} = excluded.${sql.ref(name)}`))}`.execute(trx);
      expect(await trx.selectFrom("fact_mutation_authorizations").select("state").where("id", "=", active.id).executeTakeFirst()).toEqual({ state: "active" });
      expect((await sql<{ n: number }>`select count(*) as n from fact_mutation_audits`.execute(trx)).rows[0]!.n).toBe(0);
    }, "write");
    expect(await series()).toEqual(original);
  });

  // ---- primitive 層的 no-op、稽核時間、連線設定 ----

  it("does not authorize or update when authorizeFactMutation is called with identical content", async () => {
    const original = (await series())!;
    const result = await withWriteTransaction(db, (trx) => authorizeFactMutation(trx, {
      factTable: "series_facts", factId: seedIds.t1Series, provenanceKind: "source_object", provenanceId: seedIds.sourceObject,
      values: { played_at: String(original.played_at), best_of: 5, publication_generation: 1n, side_b_era_id: null },
    }));
    expect(result).toEqual({ status: "unchanged" });
    expect(await count("fact_mutation_authorizations")).toBe(0);
    expect(await count("fact_mutation_audits")).toBe(0);
    expect(await series()).toEqual(original);
    await expect(authorizeFactMutation(db, { factTable: "series_facts", factId: seedIds.t1Series, provenanceKind: "source_object", provenanceId: seedIds.sourceObject, values: {} }))
      .rejects.toThrow("This operation must run inside the open withWriteTransaction scope.");
  });

  it("stamps the trigger audit with the authorization created_at, which is the transaction txNow", async () => {
    const { txNow, result } = await withWriteTransaction(db, async (trx, context) => ({ txNow: context.txNow, result: await changePlayedAt(trx, "2024-11-03T12:00:00.000000Z") }));
    expect(txNow).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/u);
    expect(result.status).toBe("updated");
    const [row] = await rows("select audit.changed_at, authorization_row.created_at, audit.source_object_id from fact_mutation_audits audit join fact_mutation_authorizations authorization_row on authorization_row.fact_id = audit.fact_id");
    expect(row).toEqual({ changed_at: txNow, created_at: txNow, source_object_id: seedIds.sourceObject });
  });

  it("fails closed when the writer's trusted_schema is turned off", async () => {
    const before = await snapshot();
    await sql`pragma trusted_schema = off`.execute(db);
    // 授權表的 INSERT trigger 在 prepare 時一起檢查，回報第一個不安全的函式呼叫
    await expect(withWriteTransaction(db, (trx) => changePlayedAt(trx, "2024-11-03T12:00:00.000000Z"))).rejects.toThrow(/^unsafe use of riftversus_\w+\(\)$/u);
    await expect(withWriteTransaction(db, (trx) => trx.updateTable("series_facts").set({ provider: "x" }).execute())).rejects.toThrow("unsafe use of riftversus_assert_write_transaction()");
    expect(await snapshot()).toEqual(before);
    await sql`pragma trusted_schema = on`.execute(db);
  });

  // ---- 驗收：baseline 的 trigger 與匯入範圍 ----

  it("creates the authorization table INSERT, UPDATE and DELETE triggers and the fact BEFORE UPDATE triggers in the baseline", async () => {
    const triggers = await rows("select name, tbl_name, sql from sqlite_schema where type = 'trigger' order by name");
    // 其餘 trigger 屬任務 4b；baseline 不得有兩者以外的 trigger
    expect(triggers.map((trigger) => trigger.name)).toEqual([...authorizationTriggerNames, ...integrityTriggerNames].sort());
    const authorization = new Set<string>(authorizationTriggerNames);
    const events = (table: string) => triggers.filter((trigger) => trigger.tbl_name === table && authorization.has(String(trigger.name)))
      .map((trigger) => /BEFORE (INSERT|UPDATE|DELETE) ON/u.exec(String(trigger.sql))![1]);
    expect(new Set(events("fact_mutation_authorizations"))).toEqual(new Set(["INSERT", "UPDATE", "DELETE"]));
    expect(events("series_facts").sort()).toEqual(["DELETE", "UPDATE"]);
    expect(events("game_facts").sort()).toEqual(["DELETE", "UPDATE"]);
  });

  it("imports only modules below the database layer", () => {
    const source = readFileSync(new URL(import.meta.url), "utf8");
    expect(source.match(/from "[^"]*(?:repositories|sqlite\/index)[^"]*"/gu)).toBeNull();
  });
});
