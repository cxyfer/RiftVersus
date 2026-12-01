// golden 案例清單。只走讀取路徑；引擎差異全部收斂在 GoldenReader，PG 與 SQLite 共用同一份案例。
import type { ComparisonQuery, ComparisonResponse, EntityKind, SubjectRef } from "@riftversus/contracts";

import type { SnapshotProjection } from "../../src/repositories/snapshot.js";
import type { SyncStatusSnapshot } from "../../src/repositories/sync-status.js";
import type { DatasetStatus, EntitySearchQuery, EntitySearchResponse, FilterOptions } from "../../src/repositories/types.js";
import { goldenIds as ids } from "./fixture.js";

export interface PublicIdRows {
  entities: Array<{ entityId: string; kind: EntityKind; publicId: string }>;
  teamEras: Array<{ teamEraId: string; entityId: string; publicId: string }>;
}

export interface GoldenReader {
  exportSnapshotFacts(): Promise<SnapshotProjection>;
  compareHeadToHead(query: ComparisonQuery): Promise<ComparisonResponse>;
  searchEntities(query: EntitySearchQuery): Promise<EntitySearchResponse>;
  listAvailableFilters(): Promise<FilterOptions>;
  getSyncStatus(): Promise<SyncStatusSnapshot>;
  getDatasetStatus(): Promise<DatasetStatus | null>;
  /** 兩張 public ID 表的全部列，順序不拘。 */
  listPublicIds(): Promise<PublicIdRows>;
}

export type GoldenDataset = "synthetic" | "leaguepedia-small";

export interface GoldenCase {
  /** golden 目錄下的檔名。 */
  file: string;
  dataset: GoldenDataset;
  /** 非 DB 的固定輸入；其中的識別值與日期視為常數。 */
  inputs: unknown;
  run(reader: GoldenReader): Promise<unknown>;
}

// --- 宣告為無序的欄位（清單同步列在 README） ---------------------------------

const compareText = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

/** getSyncStatus().runs：SQL 沒有 ORDER BY，依 mode 排序。 */
function orderSyncStatus(status: SyncStatusSnapshot): SyncStatusSnapshot {
  return { ...status, runs: [...status.runs].sort((left, right) => compareText(left.mode, right.mode)) };
}

/**
 * searchEntities().entities：只依 canonical_name 排序，同一主體的多個歷史隊名沒有 tie-breaker。
 * 只重排「相鄰且 id 相同」的區段（依 teamEraId），主體之間的順序維持原樣。
 */
function orderSearch(response: EntitySearchResponse): EntitySearchResponse {
  const groups: EntitySearchResponse["entities"][] = [];
  for (const entity of response.entities) {
    const group = groups.at(-1);
    if (group?.[0]?.id === entity.id) group.push(entity);
    else groups.push([entity]);
  }
  return { entities: groups.flatMap((group) => group.sort((left, right) => compareText(left.teamEraId ?? "", right.teamEraId ?? ""))) };
}

/** listPublicIds()：資料表沒有順序，依主體 id 排序。 */
function orderPublicIds(rows: PublicIdRows): PublicIdRows {
  return {
    entities: [...rows.entities].sort((left, right) => compareText(left.entityId, right.entityId)),
    teamEras: [...rows.teamEras].sort((left, right) => compareText(left.teamEraId, right.teamEraId)),
  };
}

// --- 查詢輸入 ------------------------------------------------------------------

type Extra = Partial<Omit<ComparisonQuery, "left" | "right">>;
interface NamedQuery { name: string; query: ComparisonQuery }
interface NamedSearch { name: string; query: EntitySearchQuery }

const compare = (name: string, left: SubjectRef, right: SubjectRef, extra: Extra = {}): NamedQuery =>
  ({ name, query: { left, right, eventCategories: [], leagues: [], bestOf: [], tournamentIds: [], limit: 50, ...extra } });
const team = (id: string, teamEraId?: string): SubjectRef => ({ kind: "team", id, ...(teamEraId === undefined ? {} : { teamEraId }) });
const player = (id: string): SubjectRef => ({ kind: "player", id });
const region = (id: string): SubjectRef => ({ kind: "region", id });

const t1 = team(ids.t1);
const weibo = team(ids.weibo);
const genG = team(ids.genG);

const syntheticSubjects: NamedQuery[] = [
  // snapshot.integration.test.ts 的 9 種組合
  ...([["team T1", t1], ["player Faker", player(ids.faker)], ["region LCK", region(ids.lck)]] as const).flatMap(([leftName, left]) =>
    ([["team Weibo", weibo], ["player Xiaohu", player(ids.xiaohu)], ["region LPL", region(ids.lpl)]] as const)
      .map(([rightName, right]) => compare(`${leftName} vs ${rightName}`, left, right))),
  compare("SKT era vs Weibo", team(ids.t1, ids.sktEra), weibo),
  compare("T1 era vs Weibo", team(ids.t1, ids.t1Era), weibo),
  compare("Weibo vs T1 era", weibo, team(ids.t1, ids.t1Era)),
  compare("side B player orientation", player(ids.xiaohu), player(ids.faker)),
  compare("BO2 draw, BO1 and incomplete game details", t1, genG),
  compare("Gen.G side orientation", genG, t1),
  compare("absent player: Substitute only", player(ids.substitute), player(ids.xiaohu)),
  compare("absent player: teammates never face each other", player(ids.faker), player(ids.substitute)),
  compare("player vs team", player(ids.faker), weibo),
  compare("team vs player", t1, player(ids.xiaohu)),
  compare("region vs team", region(ids.lck), weibo),
  compare("team vs region", t1, region(ids.lpl)),
];

const syntheticFilters: NamedQuery[] = [
  // snapshot.integration.test.ts 的三組篩選
  compare("league lck and best of 3", t1, genG, { leagues: ["lck"], bestOf: [3] }),
  compare("until 2023-12-31", t1, weibo, { to: "2023-12-31" }),
  compare("regions within 2024 LCK tournament", region(ids.lpl), region(ids.lck), { from: "2024-01-01", to: "2024-12-31", tournamentIds: [ids.lckTournament] }),
  compare("single UTC day boundary", t1, genG, { from: "2024-06-02", to: "2024-06-02" }),
  compare("day after boundary", t1, genG, { from: "2024-06-03" }),
  compare("category msi awarded without games", t1, weibo, { eventCategories: ["msi"] }),
  compare("category ewc with partial games", t1, weibo, { eventCategories: ["ewc"] }),
  compare("categories league and worlds", t1, genG, { eventCategories: ["league", "worlds"] }),
  compare("best of 2 draw", t1, genG, { bestOf: [2] }),
  compare("best of 1 and 2", t1, genG, { bestOf: [1, 2] }),
  compare("league without matches", t1, genG, { leagues: ["lec"] }),
  compare("tournament ids", t1, weibo, { tournamentIds: [ids.worlds, ids.msiTournament] }),
  compare("player filters", player(ids.faker), player(ids.xiaohu), { from: "2024-01-01", bestOf: [5], eventCategories: ["worlds"] }),
  compare("player with awarded series only", player(ids.faker), weibo, { eventCategories: ["msi"] }),
];

const syntheticWalks: NamedQuery[] = [
  compare("team walk limit 1 with identical timestamps", t1, weibo, { limit: 1 }),
  compare("era walk limit 2", team(ids.t1, ids.t1Era), weibo, { limit: 2 }),
  compare("player walk limit 1", player(ids.faker), player(ids.xiaohu), { limit: 1 }),
  compare("region walk limit 3", region(ids.lck), region(ids.lpl), { limit: 3 }),
];

const search = (name: string, query: EntitySearchQuery): NamedSearch => ({ name, query });
const terms = (values: readonly string[]) => values.map((value) => search(`term ${JSON.stringify(value)}`, { query: value }));

// 名稱排序依 DB collation；案例只涵蓋 binary 與 en_US 順序一致的結果（golden 測試會檢查）
const syntheticSearches: NamedSearch[] = [
  ...terms(["skt", "Faker", "Lee Sang-hyeok", "Weibo", "LCK", "%", "_", "이상혁", "  fAkEr  ", "t1", "T1 Hidden Alias", "Zed", "no-such-entity"]),
  search("regions only", { query: "l", kinds: ["region"] }),
  search("players only", { query: "u", kinds: ["player"] }),
  search("players limit 1", { query: "u", kinds: ["player"], limit: 1 }),
  search("kind excludes match", { query: "Weibo", kinds: ["player"] }),
];

const rep = {
  t1: "11111111-1111-5111-8111-111111111111",
  t1Era: "6f94592c-191f-526a-8d8b-8915c255e5dc",
  blg: "7578e6eb-747f-53f0-8fa7-ad0cc301dbf6",
  blgEra: "c95dd038-a15c-5e45-8ca6-750b09dd9248",
  faker: "d8cb93fd-d4b3-5716-88a7-96ae583f3a7c",
  knight: "cfaa64b1-e5e0-5a16-80db-bd58e3db33c6",
  bin: "300bae2c-87a2-55fc-8711-fc1b552cdc91",
  lck: "44444444-4444-5444-8444-444444444444",
  lpl: "33333333-3333-5333-8333-333333333333",
  tournament: "e964cc20-1429-5853-8c60-44c5d3005a25",
};

const representativeSubjects: NamedQuery[] = [
  compare("T1 vs BLG", team(rep.t1), team(rep.blg)),
  compare("BLG vs T1", team(rep.blg), team(rep.t1)),
  compare("T1 era vs BLG era", team(rep.t1, rep.t1Era), team(rep.blg, rep.blgEra)),
  compare("Faker vs knight", player(rep.faker), player(rep.knight)),
  compare("Bin vs T1", player(rep.bin), team(rep.t1)),
  compare("LCK vs LPL", region(rep.lck), region(rep.lpl)),
  compare("region LPL vs player Faker", region(rep.lpl), player(rep.faker)),
];

const representativeFilters: NamedQuery[] = [
  compare("matching filters", team(rep.t1), team(rep.blg), { from: "2024-11-02", to: "2024-11-02", eventCategories: ["worlds"], bestOf: [5], tournamentIds: [rep.tournament] }),
  compare("after the final", team(rep.t1), team(rep.blg), { from: "2024-11-03" }),
  compare("league without matches", team(rep.t1), team(rep.blg), { leagues: ["lck"] }),
];

const representativeSearches: NamedSearch[] = [
  ...terms(["T1", "Faker", "Unkillable", "Bilibili", "BLG", "LPL", "knight", "%", "_"]),
  search("players only", { query: "in", kinds: ["player"] }),
];

// --- 案例 -----------------------------------------------------------------------

function datasetCases(dataset: GoldenDataset, subjects: NamedQuery[], filters: NamedQuery[], walks: NamedQuery[], searches: NamedSearch[]): GoldenCase[] {
  const entry = (category: string, inputs: unknown, run: GoldenCase["run"]): GoldenCase => ({ file: `${dataset}.${category}.json`, dataset, inputs, run });
  // 依序執行，不依賴並行查詢的完成順序
  const responses = (queries: NamedQuery[]) => async (reader: GoldenReader) => {
    const results = [];
    for (const item of queries) results.push({ name: item.name, response: await reader.compareHeadToHead(item.query) });
    return results;
  };
  return [
    entry("projection", [], (reader) => reader.exportSnapshotFacts()),
    entry("comparison-subjects", subjects, responses(subjects)),
    entry("comparison-filters", filters, responses(filters)),
    entry("comparison-cursor", walks, async (reader) => {
      const results = [];
      for (const item of walks) {
        const pages: ComparisonResponse[] = [];
        let cursor: string | undefined;
        do {
          const page = await reader.compareHeadToHead({ ...item.query, ...(cursor === undefined ? {} : { cursor }) });
          pages.push(page);
          cursor = page.nextCursor;
          if (pages.length > 20) throw new Error(`Cursor walk did not terminate: ${item.name}`);
        } while (cursor !== undefined);
        results.push({ name: item.name, pages });
      }
      return results;
    }),
    entry("search", searches, async (reader) => {
      const results = [];
      for (const item of searches) results.push({ name: item.name, query: item.query, response: orderSearch(await reader.searchEntities(item.query)) });
      return results;
    }),
    entry("filters", [], (reader) => reader.listAvailableFilters()),
    entry("sync-status", [], async (reader) => orderSyncStatus(await reader.getSyncStatus())),
    entry("dataset-status", [], (reader) => reader.getDatasetStatus()),
    entry("public-ids", [], async (reader) => orderPublicIds(await reader.listPublicIds())),
  ];
}

export const goldenCases: GoldenCase[] = [
  ...datasetCases("synthetic", syntheticSubjects, syntheticFilters, syntheticWalks, syntheticSearches),
  ...datasetCases("leaguepedia-small", representativeSubjects, representativeFilters,
    [compare("single page walk", team(rep.t1), team(rep.blg), { limit: 1 })], representativeSearches),
];
