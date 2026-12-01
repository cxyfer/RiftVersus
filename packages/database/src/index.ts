export const packageName = "@riftversus/database";
export { assertSchemaName, createDb, destroyDb } from "./db.js";
export { createMigrator, migrateToLatest } from "./migrator.js";
export type { CreateDbOptions } from "./db.js";
export type { MigrationOptions } from "./migrator.js";
export type {
  CompetitiveSide,
  Database,
  EntityKind,
  TournamentCategory,
} from "./types.js";
export * from "./repositories/index.js";
// canonical repository 介面與 PG adapter（任務 6）；SQLite adapter 只經 @riftversus/database/sqlite 匯出
export type { CanonicalEngine, CanonicalReader, CanonicalRepository, CanonicalWriter } from "./port.js";
export { createPostgresCanonicalRepository } from "./pg-adapter.js";
export type { PostgresCanonicalRepositoryOptions } from "./pg-adapter.js";
