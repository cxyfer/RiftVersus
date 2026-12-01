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
