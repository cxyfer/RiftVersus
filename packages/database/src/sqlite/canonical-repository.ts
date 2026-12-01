// SQLite 版 CanonicalRepository。writer 模式提供讀寫，readonly 模式只提供 CanonicalReader。
//
// 同一個連線上，寫入範圍開著時其他 statement 一律被拒（不排隊），所以 adapter 把每個操作串成單一佇列；
// withLock 是另一層、以 key 區分的互斥，不佔用佇列，operation 內可以照常呼叫其他方法。
import type { Kysely } from "kysely";

import type { CanonicalReader, CanonicalRepository } from "../port.js";
import { createSqliteDb } from "./db.js";
import { compareHeadToHead } from "./repositories/comparison.js";
import { findAcceptanceFacts, findLatestDatasetVersion, findSourceObjectsByIds, listCurrentMediaOwners, listFactAudits } from "./repositories/current-acceptance.js";
import { getDatasetStatus } from "./repositories/dataset.js";
import { searchEntities } from "./repositories/entities.js";
import { listAvailableFilters } from "./repositories/filters.js";
import { getMediaByKey } from "./repositories/media.js";
import { getAvatarIdentity } from "./repositories/presentation.js";
import { exportSnapshotFacts } from "./repositories/snapshot.js";
import { getSyncStatus } from "./repositories/sync-status.js";
import {
  beginSyncRun, completeUnchangedSyncRun, createInProcessLock, failSyncRun, findAcceptanceDatasetEvidence, findDatasetVersion,
  findMediaObjectMetadataByKey, findSourceObjectMetadataByKey, publishDataset, recordSourceObject, recordSourceObjectWithId,
  type WithLock,
} from "./repositories/sync.js";
import type { SqliteSchema } from "./types.js";

export interface SqliteCanonicalWriterOptions {
  path: string;
  mode: "writer";
  /** provider 鎖（§5.3 由呼叫端注入）。預設為行程內鎖；P3 換成 writer.lock 的 flock。 */
  withLock?: WithLock;
}

export interface SqliteCanonicalReaderOptions {
  path: string;
  mode: "readonly";
}

function serialQueue() {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    run<T>(work: () => Promise<T>): Promise<T> {
      const result = tail.then(work, work);
      tail = result.catch(() => undefined);
      return result;
    },
    idle: () => tail,
  };
}

function reader(db: Kysely<SqliteSchema>, path: string, readonly: boolean, run: <T>(work: () => Promise<T>) => Promise<T>): Omit<CanonicalReader, "close"> {
  return {
    engine: "sqlite",
    // projection 只在 readonly 連線以讀取交易產生；writer 模式另開一條暫時的 readonly 連線，不經寫入範圍
    exportSnapshotFacts: () => run(async () => {
      if (readonly) return exportSnapshotFacts(db);
      const snapshotDb = createSqliteDb({ path, mode: "readonly" });
      try {
        return await exportSnapshotFacts(snapshotDb);
      } finally {
        await snapshotDb.destroy();
      }
    }),
    compareHeadToHead: (query) => run(() => compareHeadToHead(query, db)),
    searchEntities: (query) => run(() => searchEntities(query, db)),
    listAvailableFilters: () => run(() => listAvailableFilters(db)),
    getDatasetStatus: () => run(() => getDatasetStatus(db)),
    getSyncStatus: () => run(() => getSyncStatus(db)),
    getMediaByKey: (key) => run(() => getMediaByKey(key, db)),
    getAvatarIdentity: (kind, id) => run(() => getAvatarIdentity(kind, id, db)),
    findDatasetVersion: (version) => run(() => findDatasetVersion(version, db)),
    findSourceObjectMetadataByKey: (objectKey) => run(() => findSourceObjectMetadataByKey(objectKey, db)),
    findMediaObjectMetadataByKey: (objectKey) => run(() => findMediaObjectMetadataByKey(objectKey, db)),
    findAcceptanceDatasetEvidence: (version, seriesIds) => run(() => findAcceptanceDatasetEvidence(version, seriesIds, db)),
    findLatestDatasetVersion: () => run(() => findLatestDatasetVersion(db)),
    findAcceptanceFacts: (seriesIds, gameIds) => run(() => findAcceptanceFacts(seriesIds, gameIds, db)),
    listFactAudits: (factIds) => run(() => listFactAudits(factIds, db)),
    findSourceObjectsByIds: (ids) => run(() => findSourceObjectsByIds(ids, db)),
    listCurrentMediaOwners: (objectKey) => run(() => listCurrentMediaOwners(objectKey, db)),
    listAliasSourceKeys: (provider) => run(async () => (await db.selectFrom("entity_aliases").select(["entity_id", "source_key"]).where("provider", "=", provider).execute())
      .map((row) => ({ entityId: row.entity_id, sourceKey: row.source_key }))),
    listTeamEras: () => run(async () => (await db.selectFrom("team_eras").select(["id", "team_entity_id", "display_name"]).execute())
      .map((row) => ({ id: row.id, teamEntityId: row.team_entity_id, displayName: row.display_name }))),
  };
}

export function createSqliteCanonicalRepository(options: SqliteCanonicalWriterOptions): CanonicalRepository;
export function createSqliteCanonicalRepository(options: SqliteCanonicalReaderOptions): CanonicalReader;
export function createSqliteCanonicalRepository(options: SqliteCanonicalWriterOptions | SqliteCanonicalReaderOptions): CanonicalRepository | CanonicalReader {
  const db = createSqliteDb({ path: options.path, mode: options.mode });
  const queue = serialQueue();
  const run = <T>(work: () => Promise<T>) => queue.run(work);
  const close = async () => {
    await queue.idle();
    await db.destroy();
  };
  if (options.mode === "readonly") return { ...reader(db, options.path, true, run), close };
  const withLock = options.withLock ?? createInProcessLock();
  return {
    ...reader(db, options.path, false, run),
    withLock: (key, operation) => withLock(key, operation),
    beginSyncRun: (input) => run(() => beginSyncRun(input, db)),
    recordSourceObject: (input) => run(() => recordSourceObject(input, db)),
    recordSourceObjectWithId: (input) => run(() => recordSourceObjectWithId(input, db)),
    failSyncRun: (input) => run(() => failSyncRun(input, db)),
    completeUnchangedSyncRun: (input) => run(() => completeUnchangedSyncRun(input, db)),
    publishDataset: (input) => run(() => publishDataset(input, db)),
    close,
  };
}
