import { packageName as contractsPackageName } from "@riftversus/contracts";
import { packageName as databasePackageName } from "@riftversus/database";
import {
  createSqliteDb,
  encodeGeneration,
  type CreateSqliteDbOptions,
  type SqliteSchema,
} from "@riftversus/database/sqlite";
import { packageName as domainPackageName } from "@riftversus/domain";
import {
  createLeaguepediaProvider,
  loadOverrides,
  packageName as syncPackageName,
  type LeaguepediaProviderOptions,
  type LeaguepediaSnapshot,
  type StagedDimensions,
} from "@riftversus/sync";

const packageNames: readonly string[] = [
  contractsPackageName,
  domainPackageName,
  databasePackageName,
  syncPackageName,
];

void packageNames;
void createLeaguepediaProvider;
void loadOverrides;
void (undefined as LeaguepediaProviderOptions | LeaguepediaSnapshot | StagedDimensions | undefined);

// SQLite 子路徑的型別必須由 dist 的 .d.ts 提供
const openSqlite: (options: CreateSqliteDbOptions) => ReturnType<typeof createSqliteDb> = createSqliteDb;
const generation: SqliteSchema["dataset_versions"]["generation"]["__select__"] = encodeGeneration("1");

void openSqlite;
void generation;
