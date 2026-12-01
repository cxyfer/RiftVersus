// R-DATA-15 的 fail-closed gate 走 SQLite 寫入路徑（P1 計畫任務 6）：與現有測試相同的輸入得到相同的 blocker，
// 且已發布的 canonical 內容不變。gate 都在 provider／組合層，兩個引擎共用同一段程式碼。
import { readFile } from "node:fs/promises";

import type { SqliteSchema } from "@riftversus/database/sqlite";
import { fetchLeaguepediaRawInput, type LeaguepediaRawInput, type LeaguepediaReadClient, type SyncRequest } from "@riftversus/sync";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { describeSqlite } from "../../../packages/database/test/support/sqlite-suite.js";
import { executeLeaguepediaSync, type LeaguepediaSyncCompositionDependencies } from "../src/sync-service.js";
import { createSqliteSyncHarness, rootDir, syncConfig, type SqliteSyncHarness } from "./support/sqlite-sync.js";

type Row = Record<string, unknown>;

/** gate 失敗時不得改動的資料表；sync_runs 與保留的原始證據（source_objects）除外。 */
const canonicalTables = [
  "entities", "entity_aliases", "entity_public_ids", "team_eras", "team_era_public_ids", "team_region_history", "tournaments",
  "media_objects", "media_assets", "dataset_versions", "series_facts", "game_facts", "game_players", "coverage_status",
  "fact_mutation_authorizations", "fact_mutation_audits", "override_applications", "override_application_runs",
] as const satisfies readonly (keyof SqliteSchema)[];

/** leaguepedia-small 改標為 live 輸入，再依案例改寫某些 Cargo 表的列。 */
async function liveInput(rewrite: (table: string | undefined, rows: Row[]) => Row[] = (_table, rows) => rows): Promise<LeaguepediaRawInput> {
  const fixture = JSON.parse(await readFile(`${rootDir}/data/fixtures/leaguepedia-small.json`, "utf8")) as LeaguepediaRawInput;
  return {
    ...fixture,
    provenance: { kind: "live" },
    // 只留 Cargo 證據：live 路徑會真的下載媒體，測試不連網
    rawEvidence: fixture.rawEvidence.filter((evidence) => evidence.action === "cargoexport")
      .map((evidence) => ({ ...evidence, response: rewrite(evidence.table, evidence.response as Row[]) })),
  };
}

/** historical-formats.test.ts 的 BO2 1:1 輸入。 */
const bestOfTwo = (extra: (table: string | undefined, rows: Row[]) => Row[]) => liveInput((table, rows) => {
  const gameIds = ["WORLD24-FINAL-G1", "WORLD24-FINAL-G2"];
  const base = table === "ScoreboardGames" ? rows.slice(0, 2)
    : table === "ScoreboardPlayers" ? rows.filter((row) => gameIds.includes(String(row.GameId)))
      : table === "MatchSchedule" ? rows.map((row) => ({ ...row, BestOf: 2, Team1Score: 1, Team2Score: 1, Winner: 0 }))
        : rows;
  return extra(table, base);
});

const only = (target: string, change: (row: Row) => Row) => (table: string | undefined, rows: Row[]) => (table === target ? rows.map(change) : rows);

describeSqlite("R-DATA-15 publication gates on SQLite", () => {
  let harness: SqliteSyncHarness;
  beforeEach(async () => { harness = await createSqliteSyncHarness(); });
  afterEach(() => harness?.dispose());

  const sync = (input: { fixture?: "leaguepedia-small"; request?: SyncRequest; requireComplete?: boolean }, dependencies: LeaguepediaSyncCompositionDependencies) =>
    executeLeaguepediaSync({
      config: syncConfig(), objectStore: harness.objectStore, request: input.request ?? { mode: "sync-once" },
      fixture: input.fixture ?? null, ...(input.requireComplete === undefined ? {} : { requireComplete: input.requireComplete }),
    }, dependencies);

  /** 先發布一版，再斷言失敗的同步只留下 failed run，已發布內容完全不變。 */
  async function expectBlocked(operation: () => Promise<unknown>, blocker: RegExp) {
    expect((await sync({ fixture: "leaguepedia-small" }, harness.dependencies)).status).toBe("published");
    const before = await harness.contents(canonicalTables);
    await expect(operation()).rejects.toThrow(blocker);
    expect(await harness.contents(canonicalTables)).toEqual(before);
    const failed = await harness.db.selectFrom("sync_runs").select(["status", "error", "reused_dataset_version_id"]).where("status", "<>", "succeeded").execute();
    expect(failed).toEqual([{ status: "failed", error: expect.stringMatching(blocker), reused_dataset_version_id: null }]);
  }
  const expectBlockedInput = (input: () => Promise<LeaguepediaRawInput>, blocker: RegExp) =>
    expectBlocked(async () => sync({}, { ...harness.dependencies, loadLive: async () => input() }), blocker);

  it("accepts the unchanged live input that the blocked cases are derived from", async () => {
    await expect(sync({}, { ...harness.dependencies, loadLive: async () => liveInput() })).resolves.toMatchObject({ status: "published" });
  });

  it("blocks a missing year mapping before any SQLite repository is opened", async () => {
    const openRepository = vi.fn(harness.dependencies.openRepository);
    await expect(sync({ request: { mode: "backfill", years: [2025], competitions: ["Worlds"] } }, { rootDir, openRepository })).rejects.toThrow(/Worlds.*2025/);
    expect(openRepository).not.toHaveBeenCalled();
    expect(await harness.count("sync_runs")).toBe(0);
  });

  it("blocks a game team without a unique TeamRedirects mapping", async () => {
    // 走 live fetch：移除某一隊的 redirect 列
    await expectBlocked(async () => {
      const source = await liveInput();
      const rows = (table: string) => source.rawEvidence.filter((item) => item.table === table).flatMap((item) => item.response as Row[]);
      const page = (table: string, response: Row[]) => async ({ offset }: { offset: number }) =>
        ({ offset, rows: response, rawEvidence: { requestId: `${table}:${offset}`, action: "cargoexport" as const, table, offset, sourceUrl: `https://lol.example/wiki/Special:CargoExport?tables=${table}`, response, revisionIds: [] } });
      const client = {
        fetchTeamsPage: page("Teams", [{ OverviewPage: "Alpha Page", Name: "Alpha" }]),
        fetchTeamRedirectsPage: page("TeamRedirects", [{ _pageName: "Alpha Page", AllName: "Alpha" }]),
        fetchPlayersPage: page("Players", []), fetchPlayerRedirectsPage: page("PlayerRedirects", rows("PlayerRedirects")),
        fetchTournamentsPage: page("Tournaments", [{ OverviewPage: "Worlds", Name: "Worlds" }]),
        fetchMatchSchedulesPage: page("MatchSchedule", []),
        fetchGamesPage: page("ScoreboardGames", [{ GameId: "G1", MatchId: "M1", Tournament: "Worlds", DateTime_UTC: "2024-10-01T00:00:00Z", BestOf: 1, N_GameInMatch: 1, Team1: "Alpha", Team2: "Missing", Team1Score: 1, Team2Score: 0, Winner: 1 }]),
        fetchGamePlayersPage: page("ScoreboardPlayers", []),
        fetchImageInfoWithEvidence: async () => ({ data: {}, rawEvidence: [] }),
        fetchKnownPagesWithEvidence: async () => ({ data: {}, rawEvidence: [] }),
      } as unknown as LeaguepediaReadClient;
      return sync({}, { ...harness.dependencies, loadLive: async () => fetchLeaguepediaRawInput(client, { sourceUrl: "https://lol.example/api.php", slices: [{ competition: "Worlds", seasonYear: 2024, from: "2024-01-01", to: "2025-01-01" }] }) });
    }, /Missing.*unique TeamRedirects AllName/i);
  });

  it("blocks a player redirect target without a player dimension", async () => {
    await expectBlockedInput(() => liveInput((table, rows) => (table === "Players" ? rows.filter((row) => row.ID !== "Faker") : rows)),
      /Player Faker lacks exactly one valid PlayerRedirects target/);
  });

  it("blocks a referenced player dimension without a player ID", async () => {
    await expectBlockedInput(() => liveInput(only("Players", (row) => (row.ID === "Faker" ? { ...row, ID: undefined } : row))),
      /player Faker \(Player\) ID is required/i);
  });

  it.each([
    ["a draw reported as a side victory", () => bestOfTwo(only("MatchSchedule", (row) => ({ ...row, Winner: 1 }))), /winner conflicts/],
    ["game results beyond the scheduled score", () => bestOfTwo(only("ScoreboardGames", (row) => ({ ...row, Winner: 1 }))), /game rows conflict with final score/],
    ["an unsupported series format", () => bestOfTwo(only("MatchSchedule", (row) => ({ ...row, BestOf: 4 }))), /BestOf must be 1, 2, 3, or 5/],
    ["a score that the format cannot produce", () => bestOfTwo(only("MatchSchedule", (row) => ({ ...row, Team1Score: 2, Team2Score: 1, Winner: 1 }))), /score is inconsistent with BestOf/],
  ] as const)("blocks %s", async (_label, input, blocker) => {
    await expectBlockedInput(input, blocker);
  });

  it("blocks partial coverage when complete coverage is required", async () => {
    await expectBlocked(() => sync({ fixture: "leaguepedia-small", requireComplete: true }, harness.dependencies),
      /Publication requires complete coverage for every requested scope\./);
  });

  // awarded score：賽程比分為準，不為缺少的比賽造出紀錄；比分以外的比賽列由上面的 conflict gate 拒絕
  it("keeps the scheduled score without inventing games when played rows are fewer", async () => {
    const missing = "WORLD24-FINAL-G1";
    const input = await bestOfTwo((table, rows) => (table === "ScoreboardGames" || table === "ScoreboardPlayers" ? rows.filter((row) => row.GameId !== missing) : rows));
    await expect(sync({}, { ...harness.dependencies, loadLive: async () => input })).resolves.toMatchObject({ status: "published" });
    expect(await harness.count("game_facts")).toBe(1);
    const series = await harness.db.selectFrom("series_facts").select(["side_a_team_id", "side_b_team_id", "side_a_score", "side_b_score"]).executeTakeFirstOrThrow();
    expect([series.side_a_score, series.side_b_score]).toEqual([1, 1]);
    const comparison = await harness.canonical.compareHeadToHead({
      left: { kind: "team", id: series.side_a_team_id }, right: { kind: "team", id: series.side_b_team_id },
      eventCategories: [], leagues: [], bestOf: [], tournamentIds: [], limit: 50,
    });
    expect(comparison.rows).toEqual([expect.objectContaining({ leftScore: 1, rightScore: 1, gameDetailsComplete: false })]);
    expect(comparison.gameSummary.total).toBe(2);
  });
});
