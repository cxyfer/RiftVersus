// canonical repository 介面（§5.3）：apps/data 只經這個介面讀寫 canonical，PG 與 SQLite 各有一個 adapter
// （pg-adapter.ts、sqlite/canonical-repository.ts）。本檔只有型別，不載入任何驅動。
// 方法的輸入與輸出沿用 PG repository 的形狀（generation 與 bigint 為十進位字串、時間為毫秒精度 ISO 文字），
// 兩個 adapter 對同一份資料必須產生相同的輸出（golden 比對，§9.1）。
import type { ComparisonQuery, ComparisonResponse, EntityKind } from "@riftversus/contracts";

import type { SnapshotProjection } from "./repositories/snapshot.js";
import type { SyncStatusSnapshot } from "./repositories/sync-status.js";
import type {
  AcceptanceDatasetEvidence, AcceptanceFactAudit, AcceptanceGameFact, AcceptanceMediaObjectMetadata, AcceptanceMediaOwner,
  AcceptanceSeriesFact, AcceptanceSourceObjectMetadata, AcceptanceSourceRecord, BeginSyncRunInput, CompleteUnchangedSyncRunInput,
  DatasetStatus, DatasetVersion, EntitySearchQuery, EntitySearchResponse, FailSyncRunInput, FilterOptions, LatestDatasetVersion,
  MediaAsset, PublishDatasetInput, SourceObjectInput, SyncRun,
} from "./repositories/types.js";

export type CanonicalEngine = "postgres" | "sqlite";

/** 唯讀操作；SQLite 以 mode=ro 連線即可提供。 */
export interface CanonicalReader {
  readonly engine: CanonicalEngine;
  /**
   * 公開成品的 projection。PG 版在交易內配置缺少的 public ID（§5.3 凍結）；
   * SQLite 版唯讀、不配置，任何主體缺少 public ID 時以 `public ID missing` 拒絕。
   */
  exportSnapshotFacts(): Promise<SnapshotProjection>;
  compareHeadToHead(query: ComparisonQuery): Promise<ComparisonResponse>;
  searchEntities(query: EntitySearchQuery): Promise<EntitySearchResponse>;
  listAvailableFilters(): Promise<FilterOptions>;
  getDatasetStatus(): Promise<DatasetStatus | null>;
  /** freshness（sync-health）的輸入；只統計 provider = 'leaguepedia'。 */
  getSyncStatus(): Promise<SyncStatusSnapshot>;
  getMediaByKey(key: string): Promise<MediaAsset | null>;
  getAvatarIdentity(kind: EntityKind, id: string): Promise<{ kind: EntityKind; id: string; label: string } | null>;
  findDatasetVersion(version: string): Promise<DatasetVersion | null>;
  findSourceObjectMetadataByKey(objectKey: string): Promise<AcceptanceSourceObjectMetadata[]>;
  findMediaObjectMetadataByKey(objectKey: string): Promise<AcceptanceMediaObjectMetadata | null>;
  findAcceptanceDatasetEvidence(version: string, seriesIds: readonly string[]): Promise<AcceptanceDatasetEvidence>;
  /** current snapshot acceptance：generation 最大的 dataset version。 */
  findLatestDatasetVersion(): Promise<LatestDatasetVersion | null>;
  /** current snapshot acceptance：指定 id 的 fact 列，不判斷可見性；順序不保證。 */
  findAcceptanceFacts(seriesIds: readonly string[], gameIds: readonly string[]): Promise<{ series: AcceptanceSeriesFact[]; games: AcceptanceGameFact[] }>;
  /** current snapshot acceptance：指定 fact 的稽核列，依 audit_id 由大到小。 */
  listFactAudits(factIds: readonly string[]): Promise<AcceptanceFactAudit[]>;
  /** current snapshot acceptance：指定 id 的 source object；順序不保證。 */
  findSourceObjectsByIds(ids: readonly string[]): Promise<AcceptanceSourceRecord[]>;
  /** current snapshot acceptance：目前（is_current）使用該物件的媒體列；順序不保證。 */
  listCurrentMediaOwners(objectKey: string): Promise<AcceptanceMediaOwner[]>;
  /** reviewed media 綁定（media-service）：某 provider 的 alias source key。順序不保證。 */
  listAliasSourceKeys(provider: string): Promise<Array<{ entityId: string; sourceKey: string }>>;
  /** reviewed media 綁定（media-service）：全部 team era。順序不保證。 */
  listTeamEras(): Promise<Array<{ id: string; teamEntityId: string; displayName: string }>>;
  /** 關閉 adapter 擁有的連線。 */
  close(): Promise<void>;
}

/** 寫入操作；SQLite 只有 writer 連線提供。每個方法各自是一個原子交易。 */
export interface CanonicalWriter {
  /**
   * provider 層級的互斥（PG：pg_try_advisory_lock；SQLite：由呼叫端注入，P1 預設行程內鎖，P3 換成 flock）。
   * 已被持有時不執行 operation，回傳 locked。
   */
  withLock<T>(key: string, operation: () => Promise<T>): Promise<"ran" | "locked">;
  beginSyncRun(input: BeginSyncRunInput): Promise<SyncRun>;
  recordSourceObject(input: SourceObjectInput): Promise<"inserted" | "existing">;
  recordSourceObjectWithId(input: SourceObjectInput): Promise<{ id: string; status: "inserted" | "existing" }>;
  failSyncRun(input: FailSyncRunInput): Promise<void>;
  completeUnchangedSyncRun(input: CompleteUnchangedSyncRunInput): Promise<void>;
  publishDataset(input: PublishDatasetInput): Promise<DatasetVersion>;
}

export interface CanonicalRepository extends CanonicalReader, CanonicalWriter {}
