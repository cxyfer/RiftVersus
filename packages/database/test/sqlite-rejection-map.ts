// PG integration suite 的拒絕案例到 SQLite 測試的逐案對照（計畫 §0.3、附錄 A；R-DATA-14）。
// 由根目錄 test/sqlite-rejection-map.test.ts 以靜態解析守門。本模組是純資料，不匯入任何模組。

/** 盤點範圍：08c2f88 既有的 12 個 PG integration 檔。固定清單，不以 glob 掃描。 */
export const pgIntegrationFiles = [
  "packages/database/test/comparison.integration.test.ts",
  "packages/database/test/historical-formats.integration.test.ts",
  "packages/database/test/media-era.integration.test.ts",
  "packages/database/test/migrations.integration.test.ts",
  "packages/database/test/presentation.integration.test.ts",
  "packages/database/test/public-ids.integration.test.ts",
  "packages/database/test/query-plan.integration.test.ts",
  "packages/database/test/snapshot.integration.test.ts",
  "packages/database/test/sync-publication.integration.test.ts",
  "packages/database/test/sync-status.integration.test.ts",
  "apps/data/test/postgres-checkpoint.integration.test.ts",
  "apps/data/test/sync-service.integration.test.ts",
] as const;

export type PgFile = (typeof pgIntegrationFiles)[number];

/** SQLite 案例沒有 id，以檔案（相對 repo 根目錄）加 it 標題指出。 */
export interface SqliteTestReference { sqliteFile: string; sqliteTest: string }

export interface RejectionRow {
  id: string;
  pgFile: PgFile;
  pgTest: string;
  /** 該 PG 標題內 `.rejects.` 與 `toThrow(` 的出現次數；同標題的各列同值 */
  assertions: number;
  task: "4b" | "5" | "6" | "n/a";
  disposition: "ported" | "replaced" | "not-applicable" | "pending";
  sqliteFile?: string;
  sqliteTest?: string;
  reason?: string;
  replacedBy?: readonly SqliteTestReference[];
}

type Outcome = Omit<RejectionRow, "id" | "pgFile" | "pgTest" | "assertions">;

/** 同一個 PG 標題的各列。 */
const pgTest = (pgFile: PgFile, title: string, assertions: number, cases: ReadonlyArray<readonly [id: string, outcome: Outcome]>): RejectionRow[] =>
  cases.map(([id, outcome]) => ({ id, pgFile, pgTest: title, assertions, ...outcome }));

const databaseTests = "packages/database/test";
const rejections = `${databaseTests}/sqlite-rejections.test.ts`;
const writeGuarantees = `${databaseTests}/sqlite-write-guarantees.test.ts`;

const ported = (sqliteTest: string, reason?: string): Outcome =>
  ({ task: "4b", disposition: "ported", sqliteFile: rejections, sqliteTest, ...(reason === undefined ? {} : { reason }) });
const replaced = (reason: string, ...titles: string[]): Outcome =>
  ({ task: "4b", disposition: "replaced", reason, replacedBy: titles.map((sqliteTest) => ({ sqliteFile: writeGuarantees, sqliteTest })) });
const publicIds = (sqliteTest: string, reason: string): Outcome =>
  ({ task: "5", disposition: "ported", sqliteFile: `${databaseTests}/sqlite-public-ids.test.ts`, sqliteTest, reason });
const repository = (sqliteTest: string, reason?: string): Outcome =>
  ({ task: "6", disposition: "ported", sqliteFile: `${databaseTests}/sqlite-repository-rejections.test.ts`, sqliteTest, ...(reason === undefined ? {} : { reason }) });
const notApplicable = (reason: string): Outcome => ({ task: "n/a", disposition: "not-applicable", reason });

const downgrade = notApplicable("PG migration 的 downgrade 行為：SQLite 只有單一 001_baseline（R-DATA-01），沒有 down migration，之後的 phase 也不需處理。");
const positive = (handledBy: string): Outcome => notApplicable(`標題內沒有拒絕斷言；${handledBy}`);
/** SQLite 對照的檔案；測試標題與 PG 不同時另外寫明。 */
const counterpart = (sqliteFile: string, sqliteTitle?: string): Outcome =>
  positive(`SQLite 對照在 ${sqliteFile}${sqliteTitle === undefined ? "" : `「${sqliteTitle}」`}（計畫附錄 B）。`);
const sharedPure = positive("純函式測試，不涉及 DB，SQLite 路徑共用同一段程式碼。");

const comparison = "packages/database/test/comparison.integration.test.ts";
const historical = "packages/database/test/historical-formats.integration.test.ts";
const mediaEra = "packages/database/test/media-era.integration.test.ts";
const migrations = "packages/database/test/migrations.integration.test.ts";
const presentation = "packages/database/test/presentation.integration.test.ts";
const publicIdSuite = "packages/database/test/public-ids.integration.test.ts";
const queryPlan = "packages/database/test/query-plan.integration.test.ts";
const snapshot = "packages/database/test/snapshot.integration.test.ts";
const publication = "packages/database/test/sync-publication.integration.test.ts";
const syncStatus = "packages/database/test/sync-status.integration.test.ts";
const checkpoint = "apps/data/test/postgres-checkpoint.integration.test.ts";
const syncService = "apps/data/test/sync-service.integration.test.ts";

export const rejectionMap: readonly RejectionRow[] = [
  // ---- migrations ----
  ...pgTest(migrations, "creates the canonical schema idempotently and enforces fact integrity", 54, [
    ["M01", ported("rejects an entity kind outside player, team and region")],
    ["M02", ported("rejects a canonical name longer than 120 characters")],
    ["M03", ported("rejects a canonical name containing a control character")],
    ["M04", ported("rejects updating a player ID to padded, empty or blank text")],
    ["M05", ported("rejects inserting a player with a padded, empty or blank player ID")],
    ["M06", ported("rejects a player ID on a team entity")],
    ["M07", ported("rejects a team era owned by a player")],
    ["M08", ported("rejects an unknown tournament category")],
    ["M09", ported("rejects a completed best-of-two series with a 1:0 score", "013 之後 best_of=2 合法，實際拒絕的是 series_facts_completed_result。")],
    ["M10", ported("rejects impossible best-of-one, best-of-three and best-of-five scores")],
    ["M11", ported("rejects a series side that is a player")],
    ["M12", ported("rejects a team region history whose region is a team")],
    ["M13", ported("rejects a series region that is a team")],
    ["M14", ported("rejects a second alias with the same provider and source key")],
    ["M15", ported("rejects an unauthorized series fact update inside a write transaction")],
    ["M16", ported("rejects updating a source object")],
    ["M17", ported("rejects deleting a source object")],
    ["M18", ported("rejects updating an override application")],
    ["M19", ported("rejects deleting an override application")],
    ["M20", replaced("PG 的 schema／regclass 授權是 PG 專屬；SQLite 以「授權的 fact_table 與 trigger 所屬表不符」取代。",
      "rejects an authorization whose fact_table differs from the updated table")],
    ["M21", replaced("PG 的 session GUC 偽造是 PG 專屬；SQLite 以「沒有授權列」與「跨交易殘留授權」取代。",
      "rejects a fact update without an active authorization even when matching provenance exists",
      "does not let a committed authorization left by a previous transaction be used")],
    ["M22", ported("rejects updating a fact mutation audit")],
    ["M23", ported("rejects deleting a fact mutation audit")],
    ["M24", ported("rejects a winner that contradicts the score")],
    ["M25", ported("rejects a game winner that is not a participant")],
    ["M26", ported("rejects an unknown game player side", "PG 案例以隊伍作為選手，實際由 entity kind trigger 拒絕；SQLite 用合法選手斷言 side 的 CHECK。")],
    ["M27", ported("rejects a team listed as a game player")],
  ]),
  ...pgTest(migrations, "refuses a lossy downgrade and preserves the player identity", 0, [["M28", downgrade]]),
  ...pgTest(migrations, "downgrades when every player ID is null and rebuilds the schema", 0, [["Z01", downgrade]]),
  ...pgTest(migrations, "waits for a concurrent player ID write and then refuses the lossy downgrade", 0, [["M29", downgrade]]),
  ...pgTest(migrations, "refuses a lossy downgrade and leaves migration 005 state intact", 0, [["M30", downgrade]]),
  ...pgTest(migrations, "downgrades one association without changing its legacy run identity", 0, [["Z02", downgrade]]),
  ...pgTest(migrations, "refuses a lossy downgrade when one immutable object has multiple owners", 0, [["M31", downgrade]]),
  ...pgTest(migrations, "restores immutable metadata to a sole legacy owner", 0, [["Z03", downgrade]]),
  ...pgTest(migrations, "rejects direct immutable metadata updates and deletion", 8, [
    ["M32", ported("rejects direct media object metadata updates and deletion")],
  ]),
  ...pgTest(migrations, "refuses a lossy downgrade for retired %s facts and preserves migration metadata, column, and value", 0, [["M33", downgrade]]),
  ...pgTest(migrations, "drops retirement columns when no fact has retirement metadata", 0, [["Z04", downgrade]]),

  // ---- historical formats ----
  ...pgTest(historical, "keeps a completed draw visible in league queries and exported facts", 0, [["Z05", counterpart("sqlite-historical-formats.test.ts")]]),
  ...pgTest(historical, "rejects impossible completed BO2 scores at the persistence boundary", 2, [
    ["H01", ported("rejects a completed best-of-two series with a 2:1 score")],
  ]),
  ...pgTest(historical, "refuses a lossy downgrade while BO2 facts exist", 0, [["H02", downgrade]]),

  // ---- media era ----
  ...pgTest(mediaEra, "keeps two era logos current independently through provider-to-database publication", 0, [["Z06", counterpart("sqlite-media-era.test.ts")]]),
  ...pgTest(mediaEra, "retains null-license editorial evidence and blocks changed metadata and lossy downgrade", 2, [
    ["E01", repository("rejects a changed rights basis for the same media object and owner")],
    ["E02", downgrade],
  ]),

  // ---- presentation ----
  ...pgTest(presentation, "treats PostgreSQL LIKE metacharacters as literal search input", 0, [["Z07", counterpart("sqlite-presentation.test.ts", "treats SQLite LIKE metacharacters as literal search input")]]),
  ...pgTest(presentation, "presents a distinct player ID and real name as typed fields", 0, [["Z08", sharedPure]]),
  ...pgTest(presentation, "keeps legacy and unchanged %s presentation compact", 0, [["Z09", sharedPure]]),
  ...pgTest(presentation, "generates a canonical %s avatar URL", 0, [["Z10", sharedPure]]),
  ...pgTest(presentation, "prefers a retained media object key", 0, [["Z11", sharedPure]]),
  ...pgTest(presentation, "rejects an invalid UUID when generating an avatar URL", 1, [
    ["R01", notApplicable("presentationImageUrl 是純函式（不在 describeWithDatabase 內），SQLite 路徑共用同一段程式碼，現有測試已涵蓋。")],
  ]),
  ...pgTest(presentation, "follows publication visibility while using shared canonical labels", 0, [["R02", repository("hides avatar identities that are staged, unknown, of the wrong kind or retired")]]),

  // ---- public IDs ----
  ...pgTest(publicIdSuite, "backfills collisions and preserves their ownership after later arrivals", 4, [
    ["P01", ported("rejects updating a published entity public ID")],
    ["P02", ported("rejects deleting a published entity public ID")],
    ["P03", downgrade],
    ["P04", publicIds("backfills collisions and preserves their ownership after later arrivals",
      "正例：backfill 碰撞、後來者不改變既有擁有權、重複呼叫冪等。")],
  ]),

  // ---- query plan、snapshot ----
  ...pgTest(queryPlan, "keeps %s entity search selective and within the CI budget", 0, [["Z12", counterpart("sqlite-query-plan.test.ts")]]),
  ...pgTest(queryPlan, "keeps avatar identity resolution on the entity PK with publication visibility", 0, [["Z13", counterpart("sqlite-query-plan.test.ts")]]),
  ...pgTest(queryPlan, "keeps the production player comparison joins selective and within CI budgets", 0, [["Z14", counterpart("sqlite-query-plan.test.ts")]]),
  ...pgTest(snapshot, "exports a schema-valid projection and preserves the SQL dataset identity", 0, [["Z15", counterpart("sqlite-snapshot-artifact.test.ts")]]),
  ...pgTest(snapshot, "matches SQL comparison semantics for players, regions, teams, and exact team eras", 0, [["Z16", counterpart("sqlite-snapshot-artifact.test.ts")]]),
  ...pgTest(snapshot, "matches SQL league, date, and best-of filters", 0, [["Z17", counterpart("sqlite-snapshot-artifact.test.ts")]]),
  ...pgTest(snapshot, "matches SQL entity search including player real names and historical team eras", 0, [["Z18", counterpart("sqlite-snapshot-artifact.test.ts")]]),
  ...pgTest(snapshot, "walks SQL and snapshot cursors with equal rows and summaries but different cursor bindings", 0, [["Z19", counterpart("sqlite-snapshot-artifact.test.ts")]]),

  // ---- sync publication ----
  ...pgTest(publication, "is idempotent for source objects and publishes append-only dataset versions", 2, [["S01", repository("rejects a source object that reuses a source key with a different checksum")]]),
  ...pgTest(publication, "normalizes PostgreSQL date scalars before deriving dataset coverage bounds", 0, [["Z20", counterpart("sqlite-sync-publication.test.ts", "keeps date text unchanged when deriving dataset coverage bounds")]]),
  ...pgTest(publication, "re-publishes identical dated dimensions without false conflicts or duplicate identities", 0, [["Z21", counterpart("sqlite-sync-publication.test.ts")]]),
  ...pgTest(publication, "keeps distinct same-name players queryable across publication batches", 0, [["Z22", counterpart("sqlite-sync-publication.test.ts")]]),
  ...pgTest(publication, "keeps timestamp and timestamptz codecs delegated to the PostgreSQL defaults", 0, [
    ["Z23", positive("PG 型別 parser 專屬；SQLite 的時間編碼由 sqlite-codec.test.ts 涵蓋。")],
  ]),
  ...pgTest(publication, "returns retained source identity and completes unchanged runs without publishing", 0, [["Z24", counterpart("sqlite-sync-publication.test.ts")]]),
  ...pgTest(publication, "reuses a retained content-addressed object under a retry source key", 0, [["Z25", counterpart("sqlite-sync-publication.test.ts")]]),
  ...pgTest(publication, "publishes dimensions, media and coverage in the canonical transaction", 4, [
    ["S02", repository("rejects reusing a media object key with a different checksum")],
    ["S03", ported("rejects deleting an override application run")],
  ]),
  ...pgTest(publication, "publishes duplicate canonical player rows order-independently: %s", 0, [["Z26", counterpart("sqlite-sync-publication.test.ts")]]),
  ...pgTest(publication, "rejects conflicting player IDs before an initial publication in either order: %s then %s", 2, [["S04", repository("rejects conflicting player IDs before an initial publication in either order: %s then %s")]]),
  ...pgTest(publication, "rejects conflicting canonical identity fields before initial publication in either order", 2, [["S05", repository("rejects conflicting canonical identity fields before initial publication in either order")]]),
  ...pgTest(publication, "validates player ID publication and rejects inconsistent batches before mutation", 4, [
    ["S06", repository("rejects an inconsistent player ID batch in preflight without keeping any change")],
    ["S07", repository("rejects a team that carries a player ID", "兩個引擎都由 entities_player_id_owner CHECK 拒絕；PG 案例只斷言 rejects。")],
  ]),
  ...pgTest(publication, "rejects a conflicting player ID against the existing database row without changing state", 2, [["S08", repository("rejects a conflicting player ID against the existing database row without changing state")]]),
  ...pgTest(publication, "adopts a corrected upstream player real name without moving the published slug or route ID", 0, [["Z27", counterpart("sqlite-sync-publication.test.ts")]]),
  ...pgTest(publication, "adopts a corrected real name that cannot be romanized into a slug", 0, [["Z28", counterpart("sqlite-sync-publication.test.ts")]]),
  ...pgTest(publication, "detects a staged conflict when two entity ids differ only in case", 2, [["S09", repository("detects a staged conflict when two entity ids differ only in case", "codec 把 UUID 正規化為小寫（PG uuid 不分大小寫），訊息相同。")]]),
  ...pgTest(publication, "keeps a team canonical name conflict fail-closed", 2, [["S10", repository("keeps a team canonical name conflict fail-closed")]]),
  ...pgTest(publication, "keeps a player real-name change fail-closed for a %s", 2, [["S11", repository("keeps a player real-name change fail-closed for a %s")]]),
  ...pgTest(publication, "retires only complete exact scopes, preserves other years, and restores reappearing facts", 0, [["Z29", counterpart("sqlite-sync-publication.test.ts")]]),
  ...pgTest(publication, "rejects every cross-provider publication surface", 2, [["S12", repository("rejects every cross-provider publication surface")]]),
  ...pgTest(publication, "rejects mismatched team-era facts before mutating any fact in the batch", 4, [["S13", repository("rejects mismatched team-era facts before mutating any fact in the batch")]]),
  ...pgTest(publication, "atomically upserts canonical facts and rolls staged changes back on validation failure", 8, [
    ["S14", repository("rejects a roster publication without a source object")],
    ["S15", repository("rejects game players that are not listed in rosterGameIds")],
    ["S16", repository("rejects a source object from another provider")],
    ["S17", repository("rolls the whole batch back when one game is invalid, keeping the generation and current media")],
  ]),
  ...pgTest(publication, "rejects a roster that lists the same player twice in one game", 1, [["S22", repository("rejects a roster that lists the same player twice in one game",
    "PG 由單一 INSERT … ON CONFLICT DO UPDATE 以 21000（cannot affect row a second time）拒絕；SQLite 分批 upsert，改在 upsert 前整份檢查，訊息不同。")]]),
  ...pgTest(publication, "reuses an existing game identity when an upstream source key replaces a reviewed row", 2, [["S18", repository("rejects an upstream game identity that conflicts with an existing game")]]),
  ...pgTest(publication, "does not publish a failed run and excludes concurrent provider work", 2, [
    ["S19", repository("does not publish a failed run")],
    ["S20", {
      task: "6", disposition: "replaced",
      reason: "withSyncAdvisoryLock 不移植（§5.3 由呼叫端注入鎖）；以注入的行程內 withLock 取代：同一個 key 持有期間回傳 locked，釋放後可以再次取得（§7.2 advisory lock 列的併發測試）。",
      replacedBy: [
        { sqliteFile: `${databaseTests}/sqlite-sync-publication.test.ts`, sqliteTest: "excludes concurrent provider work through the injected in-process lock" },
        { sqliteFile: `${databaseTests}/sqlite-canonical-repository.test.ts`, sqliteTest: "returns locked while the same provider key is held" },
      ],
    }],
  ]),
  ...pgTest(publication, "records durable provenance audits for newly inserted canonical facts", 0, [["Z30", counterpart("sqlite-sync-publication.test.ts")]]),
  ...pgTest(publication, "returns explicit empty acceptance evidence for an unknown dataset", 0, [["Z31", counterpart("sqlite-sync-publication.test.ts")]]),
  ...pgTest(publication, "returns acceptance coverage only from the requested dataset version", 0, [["Z32", counterpart("sqlite-sync-publication.test.ts")]]),
  ...pgTest(publication, "rejects direct mutation of append-only dataset versions", 4, [
    ["S21", ported("rejects updating and deleting a dataset version")],
  ]),

  // ---- sync status、comparison ----
  ...pgTest(syncStatus, "retains historical coverage and counts unchanged checks without treating history as current", 0, [["Z33", counterpart("sqlite-sync-status.test.ts")]]),
  ...pgTest(comparison, "matches the domain reference for all nine subject-kind combinations", 0, [["Z34", counterpart("sqlite-comparison.test.ts")]]),
  ...pgTest(comparison, "orients player rows from physical side B without changing scores or winner", 0, [["Z35", counterpart("sqlite-comparison.test.ts")]]),
  ...pgTest(comparison, "uses MatchSchedule scores for team game totals and marks missing game detail", 0, [["Z36", counterpart("sqlite-comparison.test.ts")]]),
  ...pgTest(comparison, "marks game detail complete when every scored game has a fact", 0, [["Z37", counterpart("sqlite-comparison.test.ts")]]),
  ...pgTest(comparison, "does not present an era that belongs to a different side team", 1, [["C01", repository("does not present an era that belongs to a different side team", "PG 在交易內建立 fixture 後 rollback；SQLite 以獨立暫存 DB 建立同一個不一致的 fact。")]]),
  ...pgTest(comparison, "keeps independent team lineage/era and applies filters plus keyset pagination", 0, [["Z38", counterpart("sqlite-comparison.test.ts")]]),
  ...pgTest(comparison, "uses alias search, derived filters, current media, and coverage warnings", 0, [["Z39", counterpart("sqlite-comparison.test.ts")]]),
  ...pgTest(comparison, "resolves visible player and exact-era media and rejects invalid subject input", 4, [
    ["C02", repository("rejects an invalid comparison cursor")],
    ["C03", repository("rejects a team era that does not belong to the selected team")],
  ]),
  ...pgTest(comparison, "returns canonical presentation URLs from entity search", 0, [["Z40", counterpart("sqlite-comparison.test.ts")]]),
  ...pgTest(comparison, "keeps exact-era presentation URLs consistent between search and comparison", 0, [["Z41", counterpart("sqlite-comparison.test.ts")]]),

  // ---- apps/data ----
  ...pgTest(checkpoint, "packs one snapshot, restores bytes and schema, and refuses a populated target", 4, [
    ["K01", notApplicable("P1 不適用：PG pg_dump checkpoint 的 size／checksum 驗證；SQLite 備份驗證由 P3 處理（規格 §7.7）。")],
    ["K02", notApplicable("P1 不適用：PG staging DB 非空時拒絕還原；SQLite 還原的 gating 由 P3 處理。")],
  ]),
  ...pgTest(syncService, "publishes the deployable fixture once and records the unchanged replay", 0, [
    ["Z42", counterpart("apps/data/test/sync-service.sqlite.test.ts")],
  ]),
];
