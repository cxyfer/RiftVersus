// `@riftversus/database/sqlite` 的唯一入口。主入口不 re-export 這裡，PG 消費端不會載入 node:sqlite。
export { createSqliteDb, finalizeSingleFile, sqliteRawConnection, SqliteScopeError } from "./db.js";
export type { CreateSqliteDbOptions, SqliteMode, SqliteRawConnection, SqliteWriterStatement } from "./db.js";
export { migrateSqliteToLatest } from "./migrator.js";
// 任務 4a：寫入範圍與事實修改授權（withSchemaTransaction、ticket 與測試 hook 刻意不匯出）
export { withHistoricalImport, withWriteTransaction } from "./write-transaction.js";
export type { WriteScopeContext, WriteScopeWork } from "./write-transaction.js";
export { authorizeFactMutation } from "./authorize.js";
export type { FactMutation, FactMutationResult, FactTable, ProvenanceKind } from "./authorize.js";
export {
  decodeJson,
  encodeBoolean,
  encodeDate,
  encodeGeneration,
  encodeInteger,
  encodeJson,
  encodeTimestamp,
  encodeUuid,
  maxGeneration,
} from "./codec.js";
export { fold } from "./fold.js";
export type * from "./types.js";
// 任務 5、6：SQLite repositories、CanonicalRepository adapter 與 legacy 欄位映射
export { createSqliteCanonicalRepository } from "./canonical-repository.js";
export type { SqliteCanonicalReaderOptions, SqliteCanonicalWriterOptions } from "./canonical-repository.js";
export {
  derivedColumns as legacyDerivedColumns, insertLegacyRows, legacySourceColumns, legacySourceColumnTypes, legacyTables, loadLegacyRows, mapLegacyRow,
  sourceOnlyColumns as legacySourceOnlyColumns, sqliteOnlyTables,
} from "./legacy-row-map.js";
export type { LegacyLoadReport, LegacyRow, LegacyRows, LegacyTable } from "./legacy-row-map.js";
export type { BaselineColumnType } from "./migrations/001_baseline.js";
// 任務 10：R-DATA-46 的合法變更清單與 audit 比較欄位清單
export { successorRules, successorRulesIdentity } from "./successor-rules.js";
export type { SuccessorAuditRule, SuccessorCategory, SuccessorField, SuccessorFieldType, SuccessorRules, SuccessorSource, SuccessorTableRule } from "./successor-rules.js";
export { compareHeadToHead } from "./repositories/comparison.js";
export { findAcceptanceFacts, findLatestDatasetVersion, findSourceObjectsByIds, listCurrentMediaOwners, listFactAudits } from "./repositories/current-acceptance.js";
export { getDatasetStatus } from "./repositories/dataset.js";
export { searchEntities } from "./repositories/entities.js";
export { listAvailableFilters } from "./repositories/filters.js";
export { getMediaByKey } from "./repositories/media.js";
export { getAvatarIdentity } from "./repositories/presentation.js";
export { checkPublicIdBindings, ensurePublicIds, loadPublicIdBindings, PublicIdConflictError } from "./repositories/public-ids.js";
export type { PublicIdBinding, PublicIdBindingCheck, PublicIdConflict, PublicIdSources, PublicIdSubject } from "./repositories/public-ids.js";
export { exportSnapshotFacts, findMissingPublicIds, PublicIdMissingError } from "./repositories/snapshot.js";
export { getSyncStatus } from "./repositories/sync-status.js";
export {
  beginSyncRun, completeUnchangedSyncRun, createInProcessLock, failSyncRun, findAcceptanceDatasetEvidence, findDatasetVersion,
  findMediaObjectMetadataByKey, findSourceObjectMetadataByKey, publishDataset, recordSourceObject, recordSourceObjectWithId,
} from "./repositories/sync.js";
export type { WithLock } from "./repositories/sync.js";
