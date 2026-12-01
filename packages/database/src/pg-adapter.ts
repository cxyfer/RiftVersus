// 以現有 PG repositories 實作 CanonicalRepository。只做轉接，不改任何查詢與輸出（§5.3 PG 路徑凍結）。
import type { Kysely } from "kysely";

import type { CanonicalRepository } from "./port.js";
import {
  beginSyncRun, compareHeadToHead, completeUnchangedSyncRun, exportSnapshotFacts, failSyncRun, findAcceptanceDatasetEvidence,
  findDatasetVersion, findMediaObjectMetadataByKey, findSourceObjectMetadataByKey, getAvatarIdentity, getDatasetStatus,
  getMediaByKey, getSyncStatus, listAvailableFilters, publishDataset, recordSourceObject, recordSourceObjectWithId,
  searchEntities, withSyncAdvisoryLock,
} from "./repositories/index.js";
import type { Database } from "./types.js";

export interface PostgresCanonicalRepositoryOptions {
  /** close() 的行為；預設 db.destroy()。 */
  close?: () => Promise<void>;
}

export function createPostgresCanonicalRepository(db: Kysely<Database>, options: PostgresCanonicalRepositoryOptions = {}): CanonicalRepository {
  return {
    engine: "postgres",
    exportSnapshotFacts: () => exportSnapshotFacts(db),
    compareHeadToHead: (query) => compareHeadToHead(query, db),
    searchEntities: (query) => searchEntities(query, db),
    listAvailableFilters: () => listAvailableFilters(db),
    getDatasetStatus: () => getDatasetStatus(db),
    getSyncStatus: () => getSyncStatus(db),
    getMediaByKey: (key) => getMediaByKey(key, db),
    getAvatarIdentity: (kind, id) => getAvatarIdentity(kind, id, db),
    findDatasetVersion: (version) => findDatasetVersion(version, db),
    findSourceObjectMetadataByKey: (objectKey) => findSourceObjectMetadataByKey(objectKey, db),
    findMediaObjectMetadataByKey: (objectKey) => findMediaObjectMetadataByKey(objectKey, db),
    findAcceptanceDatasetEvidence: (version, seriesIds) => findAcceptanceDatasetEvidence(version, seriesIds, db),
    // 與 media-service.ts 現行的查詢相同
    listAliasSourceKeys: async (provider) => (await db.selectFrom("entity_aliases").select(["entity_id", "source_key"]).where("provider", "=", provider).execute())
      .map((row) => ({ entityId: row.entity_id, sourceKey: row.source_key })),
    listTeamEras: async () => (await db.selectFrom("team_eras").select(["id", "team_entity_id", "display_name"]).execute())
      .map((row) => ({ id: row.id, teamEntityId: row.team_entity_id, displayName: row.display_name })),
    withLock: (key, operation) => withSyncAdvisoryLock(key, operation, db),
    beginSyncRun: (input) => beginSyncRun(input, db),
    recordSourceObject: (input) => recordSourceObject(input, db),
    recordSourceObjectWithId: (input) => recordSourceObjectWithId(input, db),
    failSyncRun: (input) => failSyncRun(input, db),
    completeUnchangedSyncRun: (input) => completeUnchangedSyncRun(input, db),
    publishDataset: (input) => publishDataset(input, db),
    close: options.close ?? (() => db.destroy()),
  };
}
