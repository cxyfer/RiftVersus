// 任務 5：public ID 配置器與跨表雙向唯一檢查（R-DATA-12、R-DATA-16）。不需要 PG；每個測試使用獨立的暫存 DB 檔。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Kysely } from "kysely";
import { afterEach, beforeEach, expect, it } from "vitest";

import { createSqliteDb, SqliteScopeError } from "../src/sqlite/db.js";
import { fold } from "../src/sqlite/fold.js";
import { migrateSqliteToLatest } from "../src/sqlite/migrator.js";
import { checkPublicIdBindings, ensurePublicIds, PublicIdConflictError } from "../src/sqlite/repositories/public-ids.js";
import type { SqliteSchema } from "../src/sqlite/types.js";
import { withHistoricalImport, withWriteTransaction } from "../src/sqlite/write-transaction.js";
import { describeSqlite } from "./support/sqlite-suite.js";

const first = "11111111-1111-4111-8111-111111111111";
const second = "22222222-2222-4222-8222-222222222222";
const late = "33333333-3333-4333-8333-333333333333";
const gone = "44444444-4444-4444-8444-444444444444";
const team = "55555555-5555-4555-8555-555555555555";
const otherTeam = "66666666-6666-4666-8666-666666666666";
const era = "77777777-7777-4777-8777-777777777771";
const laterEra = "77777777-7777-4777-8777-777777777772";
const goneEra = "77777777-7777-4777-8777-777777777773";
const reserved_at = "2026-01-01T00:00:00.000000Z";

describeSqlite("sqlite durable public IDs", () => {
  let directory: string;
  let db: Kysely<SqliteSchema>;

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), "riftversus-sqlite-public-ids-"));
    db = createSqliteDb({ path: join(directory, "canonical.sqlite"), mode: "writer" });
    await migrateSqliteToLatest(db);
  });

  afterEach(async () => {
    await db.destroy();
    rmSync(directory, { recursive: true, force: true });
  });

  const addEntity = (id: string, kind: "player" | "team" | "region", canonical_name: string, player_id: string | null = null) =>
    db.insertInto("entities").values({
      id, kind, canonical_name, slug: id, player_id, canonical_name_fold: fold(canonical_name), slug_fold: id, player_id_fold: player_id === null ? null : fold(player_id),
    }).execute();
  const addPlayer = (id: string, name: string, playerId = "Benny") => addEntity(id, "player", name, playerId);
  const addEra = (id: string, team_entity_id: string, display_name: string, valid_from: string | null = null) =>
    db.insertInto("team_eras").values({ id, team_entity_id, display_name, slug: id, valid_from }).execute();
  const reserveEntity = (entity_id: string, public_id: string, kind: "player" | "team" | "region" = "player") =>
    db.insertInto("entity_public_id_reservations").values({ entity_id, kind, public_id, reserved_at, source: "restore" }).execute();
  const reserveEra = (team_era_id: string, entity_id: string, public_id: string) =>
    db.insertInto("team_era_public_id_reservations").values({ team_era_id, entity_id, public_id, reserved_at, source: "restore" }).execute();

  const ensure = () => withWriteTransaction(db, (trx) => ensurePublicIds(trx));
  const entityIds = () => db.selectFrom("entity_public_ids").selectAll().orderBy("entity_id").execute();
  const eraIds = () => db.selectFrom("team_era_public_ids").selectAll().orderBy("team_era_id").execute();
  const entityKey = async (id: string) => (await db.selectFrom("entity_public_ids").select("public_id").where("entity_id", "=", id).executeTakeFirst())?.public_id;
  const eraKey = async (id: string) => (await db.selectFrom("team_era_public_ids").select("public_id").where("team_era_id", "=", id).executeTakeFirst())?.public_id;
  const everything = async () => ({
    entities: await entityIds(), eras: await eraIds(),
    entityReservations: await db.selectFrom("entity_public_id_reservations").selectAll().orderBy("entity_id").execute(),
    eraReservations: await db.selectFrom("team_era_public_id_reservations").selectAll().orderBy("team_era_id").execute(),
    datasetVersions: await db.selectFrom("dataset_versions").selectAll().execute(),
  });
  const addDatasetVersion = async () => {
    await db.insertInto("sync_runs").values({ id: late, provider: "fixture", mode: "sync", status: "succeeded", parser_version: "1", finished_at: reserved_at }).execute();
    await db.insertInto("dataset_versions").values({ id: late, version: "v1", sync_run_id: late, generation: 1n }).execute();
  };

  // 移植 public-ids.integration.test.ts（對照表 P04）
  it("backfills collisions and preserves their ownership after later arrivals", async () => {
    await addPlayer(first, "Benny Hung");
    await addPlayer(second, "Lien Hsiu-Chi");
    await ensure();
    const original = await entityIds();
    expect(original.map((row) => row.public_id)).toEqual(["benny--benny-hung", "benny--lien-hsiu-chi"]);
    await addPlayer(late, "Other Benny");
    await ensure();
    const afterArrival = await entityIds();
    await ensure();
    expect(await entityIds()).toEqual(afterArrival);
    expect(afterArrival.filter((row) => row.entity_id !== late)).toEqual(original);
    expect(await entityKey(late)).toBe("benny");
  });

  it("allocates by player ID or name and disambiguates same-named eras by validity within each team", async () => {
    await addEntity(team, "team", "T1");
    await addEntity(otherTeam, "team", "Other");
    await addEntity(first, "region", "LCK");
    await addEra(era, team, "SK Telecom T1", "2013-01-01");
    await addEra(laterEra, team, "SK Telecom T1", "2019-01-01");
    await addEra(goneEra, otherTeam, "SK Telecom T1");
    await ensure();
    expect([await entityKey(team), await entityKey(otherTeam), await entityKey(first)]).toEqual(["t1", "other", "lck"]);
    expect(await eraIds()).toEqual([
      { team_era_id: era, entity_id: team, public_id: "sk-telecom-t1--2013-01-01-open" },
      { team_era_id: laterEra, entity_id: team, public_id: "sk-telecom-t1--2019-01-01-open" },
      { team_era_id: goneEra, entity_id: otherTeam, public_id: "sk-telecom-t1" },
    ]);
  });

  it("returns the same key after a subject is renamed", async () => {
    await addEntity(team, "team", "Old Team");
    await addEra(era, team, "Old Era");
    // 只存在於 reservation 的綁定（例如回溯還原後）：主體以新名稱出現
    await addEntity(first, "player", "New Name", "NewName");
    await reserveEntity(first, "old-name");
    await addEra(laterEra, team, "New Era");
    await reserveEra(laterEra, team, "reserved-era");
    await ensure();
    await db.updateTable("entities").set({ canonical_name: "Renamed Team", canonical_name_fold: "renamed team" }).where("id", "=", team).execute();
    await db.updateTable("team_eras").set({ display_name: "Renamed Era" }).where("id", "=", era).execute();
    await ensure();
    expect([await entityKey(team), await entityKey(first)]).toEqual(["old-team", "old-name"]);
    expect([await eraKey(era), await eraKey(laterEra)]).toEqual(["old-era", "reserved-era"]);
    expect(await entityIds()).toHaveLength(2);
    expect(await eraIds()).toHaveLength(2);
  });

  it("never gives a reserved key to a new subject with the same name", async () => {
    await addEntity(team, "team", "T1");
    await reserveEntity(gone, "benny");
    await reserveEntity(otherTeam, "benny--benny-hung");
    await reserveEra(goneEra, team, "t1");
    await addPlayer(first, "Benny Hung");
    await addEra(era, team, "T1", "2020-01-01");
    await ensure();
    // 基本 key 與第一個候選都屬於其他 UUID，改用下一個候選
    expect(await entityKey(first)).toBe("benny--11111111");
    expect(await eraKey(era)).toBe("t1--2020-01-01-open");
    expect(await entityIds()).toHaveLength(2);
  });

  it("lets a reappearing subject claim its reserved key and keeps the reservation", async () => {
    await addEntity(team, "team", "T1");
    await reserveEntity(gone, "benny");
    await reserveEra(goneEra, team, "t1");
    await ensure();
    expect(await entityKey(gone)).toBeUndefined();
    expect(await eraKey(goneEra)).toBeUndefined();
    const reservations = await everything();
    await addPlayer(gone, "Returned Player", "Returned");
    await addEra(goneEra, team, "Returned Era");
    await ensure();
    await ensure();
    expect(await entityKey(gone)).toBe("benny");
    expect(await eraKey(goneEra)).toBe("t1");
    const claimed = await everything();
    expect([claimed.entityReservations, claimed.eraReservations]).toEqual([reservations.entityReservations, reservations.eraReservations]);
  });

  // ---- 雙向唯一（*_public_ids 與 reservation 合起來） ----

  async function expectConflict(reason: "key" | "subject", subject: "entity" | "team_era"): Promise<void> {
    // 另有一個尚未配置的主體：衝突時它也不得被寫入
    await addEntity(late, "region", "Pending");
    await addEra(laterEra, team, "Pending Era");
    await addDatasetVersion();
    const before = await everything();
    // 呼叫端即使吞掉錯誤並提交，也沒有任何寫入
    const failure = await withWriteTransaction(db, (trx) => ensurePublicIds(trx).then(() => undefined, (thrown: unknown) => thrown));
    expect(failure).toBeInstanceOf(PublicIdConflictError);
    expect(failure).toMatchObject({ subject, conflicts: [{ reason }], message: expect.stringMatching(new RegExp(`^Conflicting ${subject} public ID bindings: ${reason}: `)) });
    expect(await everything()).toEqual(before);
  }

  const publishEntity = async (entity_id: string, public_id: string) => {
    await db.insertInto("entity_public_ids").values({ entity_id, kind: "player", public_id }).execute();
  };
  const publishEra = async (team_era_id: string, public_id: string) => {
    await db.insertInto("team_era_public_ids").values({ team_era_id, entity_id: team, public_id }).execute();
  };

  it("rejects one entity key owned by two subjects", async () => {
    await addEntity(team, "team", "T1");
    await addPlayer(first, "Benny Hung");
    await publishEntity(first, "benny");
    await reserveEntity(gone, "benny");
    await expectConflict("key", "entity");
  });

  it("rejects one entity bound to two keys", async () => {
    await addEntity(team, "team", "T1");
    await addPlayer(first, "Benny Hung");
    await publishEntity(first, "benny");
    await reserveEntity(first, "benny-hung");
    await expectConflict("subject", "entity");
  });

  it("rejects one team era key owned by two eras", async () => {
    await addEntity(team, "team", "T1");
    await addEra(era, team, "T1");
    await publishEra(era, "t1");
    await reserveEra(goneEra, team, "t1");
    await expectConflict("key", "team_era");
  });

  it("rejects one team era bound to two keys", async () => {
    await addEntity(team, "team", "T1");
    await addEra(era, team, "T1");
    await publishEra(era, "t1");
    await reserveEra(era, team, "skt");
    await expectConflict("subject", "team_era");
  });

  it.each([
    ["entity kind", () => reserveEntity(first, "benny", "team")],
    ["team scope", async () => {
      await addEntity(otherTeam, "team", "Other");
      await addEra(era, team, "T1");
      await reserveEra(era, otherTeam, "t1");
    }],
  ])("fails closed without writing when a reservation has a different %s", async (_name, reserve) => {
    await addEntity(team, "team", "T1");
    await addPlayer(first, "Benny Hung");
    await reserve();
    await addDatasetVersion();
    const before = await everything();
    await expect(ensure()).rejects.toThrow("Public ID namespace is immutable.");
    expect(await everything()).toEqual(before);
  });

  it("merges identical bindings and reports both directions of a conflict", () => {
    const binding = { id: first, namespace: "player", publicId: "benny" };
    expect(checkPublicIdBindings([binding, { ...binding }])).toEqual({ bindings: [binding], conflicts: [] });
    // 不同 namespace 的相同文字是不同的 key
    const region = { id: second, namespace: "region", publicId: "benny" };
    expect(checkPublicIdBindings([binding, region])).toEqual({ bindings: [binding, region], conflicts: [] });
    const stolen = { ...binding, id: second };
    const moved = { ...binding, publicId: "benny-hung" };
    const rescoped = { ...binding, namespace: "team" };
    expect(checkPublicIdBindings([binding, stolen, moved, rescoped])).toEqual({
      bindings: [binding],
      conflicts: [
        { reason: "key", existing: binding, incoming: stolen },
        { reason: "subject", existing: binding, incoming: moved },
        { reason: "subject", existing: binding, incoming: rescoped },
      ],
    });
  });

  it("only allocates inside withWriteTransaction", async () => {
    await addEntity(team, "team", "T1");
    await expect(ensurePublicIds(db)).rejects.toThrow(SqliteScopeError);
    await expect(withHistoricalImport(db, (trx) => ensurePublicIds(trx))).rejects.toThrow(SqliteScopeError);
    expect(await entityIds()).toEqual([]);
  });
});
