// `@riftversus/database/sqlite` 的唯一入口。主入口不 re-export 這裡，PG 消費端不會載入 node:sqlite。
export { createSqliteDb, finalizeSingleFile } from "./db.js";
export type { CreateSqliteDbOptions, SqliteMode } from "./db.js";
export { migrateSqliteToLatest } from "./migrator.js";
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
