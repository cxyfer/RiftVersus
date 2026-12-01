// 產生 data/fixtures/archival-gen4-synthetic/（P1 計畫任務 8a）。所有 UUID、名稱、raw source 與圖片都是虛構值。
// 用法（repo 根目錄）：pnpm build && node scripts/build-archival-fixture.mjs
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import process from "node:process";
import { fileURLToPath, URLSearchParams } from "node:url";
import { crc32, deflateSync } from "node:zlib";

const rootDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outputDirectory = join(rootDirectory, "data", "fixtures", "archival-gen4-synthetic");
const { createFilesystemObjectStore, encodeLeaguepediaRawInput } = await import("../packages/sync/dist/index.js");
const { generateCanonicalAvatar } = await import("../apps/data/dist/avatar.js");

const endpoint = "https://lol.fandom.com/api.php";
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const id = (group) => (value) => `${group}-0000-4000-8000-${String(value).padStart(12, "0")}`;
const entityId = id("a4000001");
const eraId = id("a4000002");
const aliasId = id("a4000003");
const assetId = id("a4000004");
const tournamentId = id("a4000005");
const runId = id("a4000006");
const sourceId = id("a4000007");
const overrideId = id("a4000008");
const seriesId = id("a4000009");
const gameId = id("a400000a");
const versionId = id("a400000b");
const coverageId = id("a400000c");

const ids = {
  falcons: entityId(1), herons: entityId(2), otters: entityId(3),
  homeRegion: entityId(4), rivalRegion: entityId(5),
  alpha: entityId(6), bravo: entityId(7),
  classicEra: eraId(1), modernEra: eraId(2),
};
const names = {
  falcons: "Synthetic Falcons", classic: "Synthetic Falcons Classic", herons: "Synthetic Herons", otters: "Synthetic Otters",
  homeRegion: "Synthetic Home Region", rivalRegion: "Synthetic Rival Region", alpha: "Synthetic Alpha", bravo: "Synthetic Bravo",
};

await rm(outputDirectory, { recursive: true, force: true });
await mkdir(outputDirectory, { recursive: true });
const store = createFilesystemObjectStore(join(outputDirectory, "objects"));

async function storeObject(key, bytes, contentType) {
  await store.putImmutable({ key, bytes, checksum: sha256(bytes), contentType });
}

/** 8x8 單色 PNG。 */
function png([red, green, blue]) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const frame = Buffer.alloc(12 + data.length);
    frame.writeUInt32BE(data.length, 0);
    body.copy(frame, 4);
    frame.writeUInt32BE(crc32(body), 8 + data.length);
    return frame;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(8, 0);
  header.writeUInt32BE(8, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const line = Buffer.from([0, ...Array.from({ length: 8 }, () => [red, green, blue]).flat()]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(Array.from({ length: 8 }, () => line)))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

async function media(color) {
  const bytes = png(color);
  const checksum = sha256(bytes);
  const object_key = `media/${checksum}.png`;
  await storeObject(object_key, bytes, "image/png");
  return { object_key, checksum, content_type: "image/png", byte_size: String(bytes.byteLength) };
}

const logo = await media([24, 96, 168]);
const classicLogo = await media([168, 96, 24]);
const supersededLogo = await media([96, 96, 96]);

/** canonical Leaguepedia raw wrapper；每個 title 是同一個 query response 中的一頁。 */
async function source(value, key, requestId, retrievedAt, pages) {
  const query = new URLSearchParams({ action: "query", prop: "info|revisions", rvprop: "ids|timestamp", titles: pages.map((page) => page.title).join("|"), format: "json", formatversion: "2" });
  const requestUrl = `${endpoint}?${query}`;
  const bytes = Buffer.from(encodeLeaguepediaRawInput({
    provenance: { kind: "live" },
    sourceUrl: endpoint,
    slices: [],
    rawEvidence: [{
      requestId, action: "query", sourceUrl: requestUrl, revisionIds: pages.map((page) => page.revisionId),
      response: { query: { pages: pages.map((page) => ({ pageid: page.pageId, title: page.title, revisions: [{ revid: page.revisionId }] })) } },
    }],
  }));
  const checksum = sha256(bytes);
  const objectKey = `sources/leaguepedia/${checksum}`;
  await storeObject(objectKey, bytes, "application/json");
  return {
    row: { id: sourceId(value), provider: "leaguepedia", source_key: key, source_url: endpoint, object_key: objectKey, checksum, content_type: "application/json", byte_size: String(bytes.byteLength), retrieved_at: `${retrievedAt}.000000Z`, parser_version: "synthetic-v1" },
    reviewed: pages.map((page) => ({ ...page, retrievedAt: `${retrievedAt}.000Z`, objectKey, rawObjectChecksum: checksum, requestId, requestUrl })),
  };
}

const historySource = await source(1, "synthetic-history", "query:mediawiki:0:synthetic-history", "2026-01-10T08:00:00",
  [{ pageId: 9001, revisionId: 90001, title: names.herons }]);
const reviewedSource = await source(2, "synthetic-reviewed", "query:mediawiki:0:synthetic-reviewed", "2026-04-10T08:00:00",
  [{ pageId: 9002, revisionId: 90002, title: names.falcons }, { pageId: 9003, revisionId: 90003, title: names.classic }]);

const createdAt = "2026-01-01T00:00:00.000001Z";
const entity = (key, kind, slug, playerId = null) => ({ id: ids[key], kind, canonical_name: names[key], player_id: playerId, slug, created_at: createdAt, updated_at: createdAt });
const entities = [
  entity("falcons", "team", "synthetic-falcons"), entity("herons", "team", "synthetic-herons"), entity("otters", "team", "synthetic-otters"),
  entity("homeRegion", "region", "synthetic-home-region"), entity("rivalRegion", "region", "synthetic-rival-region"),
  entity("alpha", "player", "synthetic-alpha", "SynAlpha"), entity("bravo", "player", "synthetic-bravo", "SynBravo"),
];
const alias = (value, entity_id, source_key, display_name) => ({ id: aliasId(value), entity_id, provider: "leaguepedia", source_key, display_name, valid_from: null, valid_to: null, searchable: 1 });
const asset = (value, owner, object, attribution, extra) => ({
  id: assetId(value), entity_id: owner.entity ?? null, team_era_id: owner.era ?? null, kind: "logo", provider: "leaguepedia",
  source_url: `https://static.wikia.nocookie.net/synthetic/${object.checksum.slice(0, 16)}.png`, object_key: object.object_key,
  attribution, license: "CC BY-SA 4.0", rights_basis: null, is_current: 1, ...extra,
});
const editorialUse = JSON.stringify({
  kind: "editorial-use", policy: "leaguepedia-editorial-v1", sourcePageUrl: "https://lol.fandom.com/wiki/File:Synthetic_Falcons_logo.png",
  revisionId: 90100, fileChecksum: logo.checksum, statement: "Synthetic fixture image without an explicit license.", reviewedNote: "Synthetic fixture owner review.",
});

const sides = (a, b) => ({
  side_a_team_id: a.team, side_a_era_id: a.era, side_a_region_id: a.region,
  side_b_team_id: b.team, side_b_era_id: b.era, side_b_region_id: b.region,
});
const classic = { team: ids.falcons, era: ids.classicEra, region: ids.homeRegion };
const modern = { team: ids.falcons, era: ids.modernEra, region: ids.homeRegion };
const herons = { team: ids.herons, era: null, region: ids.rivalRegion };
const otters = { team: ids.otters, era: null, region: ids.rivalRegion };

// winners 依序是每一局的勝方
const seriesSpecs = [
  { value: 1, tournament: tournamentId(1), playedAt: "2023-11-02T12:00:00", a: classic, b: herons, winners: "abaa", generation: "4" },
  { value: 2, tournament: tournamentId(2), playedAt: "2024-11-02T12:00:00", a: modern, b: otters, winners: "abbaa", generation: "4" },
  { value: 3, tournament: tournamentId(3), playedAt: "2025-11-09T12:00:00", a: modern, b: herons, winners: "babb", generation: "4" },
  // 非 Worlds：不在 reviewed 比較範圍
  { value: 4, tournament: tournamentId(4), playedAt: "2024-05-12T09:00:00", a: modern, b: herons, winners: "aaa", generation: "2" },
  // 第 3 版退役
  { value: 5, tournament: tournamentId(1), playedAt: "2023-10-25T09:00:00", a: classic, b: otters, winners: "aaa", generation: "1", retired: "3" },
];

const seriesFacts = [];
const gameFacts = [];
const gamePlayers = [];
for (const item of seriesSpecs) {
  const score = { a: [...item.winners].filter((winner) => winner === "a").length, b: [...item.winners].filter((winner) => winner === "b").length };
  const generations = { publication_generation: item.generation, retired_generation: item.retired ?? null };
  seriesFacts.push({
    id: seriesId(item.value), provider: "leaguepedia", source_key: `synthetic-series-${item.value}`, tournament_id: item.tournament,
    played_at: `${item.playedAt}.000000Z`, best_of: 5, completed: 1, ...sides(item.a, item.b), side_a_score: score.a, side_b_score: score.b,
    winner_team_id: score.a > score.b ? item.a.team : item.b.team, ...generations,
  });
  for (const [index, winner] of [...item.winners].entries()) {
    const game = gameId(item.value * 10 + index + 1);
    gameFacts.push({
      id: game, provider: "leaguepedia", source_key: `synthetic-series-${item.value}-game-${index + 1}`, series_id: seriesId(item.value), game_number: index + 1,
      played_at: `${item.playedAt.slice(0, 14)}${String(index + 1).padStart(2, "0")}:00.000000Z`, ...sides(item.a, item.b),
      winner_team_id: item[winner].team, ...generations,
    });
    gamePlayers.push(
      { game_id: game, player_entity_id: ids.alpha, side: "a", team_entity_id: item.a.team },
      { game_id: game, player_entity_id: ids.bravo, side: "b", team_entity_id: item.b.team },
    );
  }
}

const changedAt = "2026-04-10T08:05:00.000000Z";
const facts = [...seriesFacts.map((fact) => ["series_facts", fact]), ...gameFacts.map((fact) => ["game_facts", fact])];
const audit = (value, fact_table, fact_id, source_object_id, extra = {}) => ({
  audit_id: String(value), fact_table, fact_id, source_object_id, override_application_id: null, changed_at: changedAt,
  old_payload: "{}", new_payload: JSON.stringify({ id: fact_id }), ...extra,
});
const audits = [
  // 第 1 個 series 先由舊來源建立，較新的 audit 才指向 reviewed 來源
  audit(1, "series_facts", seriesId(1), historySource.row.id),
  ...facts.map(([table, fact], index) => audit(index + 2, table, fact.id, fact.publication_generation === "4" ? reviewedSource.row.id : historySource.row.id)),
];

const run = (value, mode, finished, extra = {}) => ({
  id: runId(value), provider: "leaguepedia", mode, status: "succeeded", parser_version: "synthetic-v1",
  started_at: `${finished}:00.000000Z`, finished_at: `${finished}:30.000000Z`,
  source_count: 1, inserted_count: 0, updated_count: 0, warning_count: 0, error: null, reused_dataset_version_id: null, ...extra,
});
const reviewedVersion = "synthetic-gen-4";
const datasetVersion = (value, version, runValue, publishedAt) => ({ id: versionId(value), version, published_at: `${publishedAt}:31.000000Z`, sync_run_id: runId(runValue), generation: String(value) });

const worlds = [
  [2013, "2013-09-15", "2013-10-05"], [2014, "2014-09-18", "2014-10-19"], [2015, "2015-10-01", "2015-10-31"],
  [2016, "2016-09-29", "2016-10-30"], [2017, "2017-10-05", "2017-11-04"], [2018, "2018-10-10", "2018-11-03"],
  [2019, "2019-10-12", "2019-11-10"], [2020, "2020-10-03", "2020-10-31"], [2021, "2021-10-11", "2021-11-06"],
  [2022, "2022-10-07", "2022-11-06"], [2023, "2023-10-19", "2023-11-19"], [2024, "2024-10-03", "2024-11-02"],
  [2025, "2025-10-15", "2025-11-09"],
];
const coverageRow = (value, version, [season_year, earliest_date, latest_date], status = "complete") => ({
  id: coverageId(value), dataset_version_id: versionId(version), provider: "leaguepedia", competition: "Worlds", season_year, earliest_date, latest_date, status, detail: null,
});

const rows = {
  entities,
  entity_aliases: [
    alias(1, ids.falcons, "synthetic-falcons-classic", names.classic),
    alias(2, ids.falcons, "synthetic-falcons", names.falcons),
    alias(3, ids.alpha, "synthetic-alpha", "SynAlpha"),
  ],
  team_eras: [
    { id: ids.classicEra, team_entity_id: ids.falcons, display_name: names.classic, slug: "classic", valid_from: "2013-01-01", valid_to: "2023-12-31" },
    { id: ids.modernEra, team_entity_id: ids.falcons, display_name: names.falcons, slug: "modern", valid_from: "2024-01-01", valid_to: null },
  ],
  entity_public_ids: entities.map((item) => ({ entity_id: item.id, kind: item.kind, public_id: item.slug })),
  team_era_public_ids: [
    { team_era_id: ids.classicEra, entity_id: ids.falcons, public_id: "synthetic-falcons-classic" },
    { team_era_id: ids.modernEra, entity_id: ids.falcons, public_id: "synthetic-falcons" },
  ],
  media_objects: [logo, classicLogo, supersededLogo],
  media_assets: [
    // 目前的審閱媒體（editorial-use）、一個 team era 媒體與一個已被取代的舊版
    asset(1, { entity: ids.falcons }, logo, "Synthetic fixture contributors", { license: null, rights_basis: editorialUse }),
    asset(2, { era: ids.classicEra }, classicLogo, "Synthetic fixture contributors"),
    asset(3, { entity: ids.falcons }, supersededLogo, "Synthetic fixture contributors", { is_current: 0 }),
  ],
  tournaments: [
    ...[2023, 2024, 2025].map((year, index) => ({ id: tournamentId(index + 1), provider: "leaguepedia", source_key: `synthetic-worlds-${year}`, name: `Synthetic World Championship ${year}`, league_slug: null, category: "worlds", tier: null, start_date: `${year}-10-01`, end_date: `${year}-11-30` })),
    { id: tournamentId(4), provider: "leaguepedia", source_key: "synthetic-msi-2024", name: "Synthetic Mid-Season Invitational 2024", league_slug: null, category: "msi", tier: null, start_date: "2024-05-01", end_date: "2024-05-31" },
  ],
  sync_runs: [
    run(1, "backfill", "2026-01-10T08:10"),
    run(2, "backfill", "2026-02-10T08:10"),
    run(3, "sync", "2026-03-10T08:10"),
    run(4, "sync", "2026-04-10T08:10"),
    // 沒有變更的 run 沿用最新版本
    run(5, "sync", "2026-04-11T08:10", { reused_dataset_version_id: versionId(4) }),
  ],
  source_objects: [historySource.row, reviewedSource.row],
  override_applications: [{ id: overrideId(1), override_file: "data/overrides/identities.yaml", checksum: `sha256:${sha256("synthetic override")}`, applied_at: "2026-04-10T08:00:00.000002Z" }],
  series_facts: seriesFacts,
  game_facts: gameFacts,
  game_players: gamePlayers,
  team_region_history: [{ team_entity_id: ids.falcons, region_entity_id: ids.homeRegion, valid_from: "2013-01-01", valid_to: null, provider: "leaguepedia", source_key: "synthetic-falcons" }],
  source_cursors: [{ provider: "leaguepedia", cursor_key: "synthetic", cursor_value: "4", updated_at: changedAt }],
  dataset_versions: [
    datasetVersion(1, "synthetic-gen-1", 1, "2026-01-10T08:10"),
    datasetVersion(2, "synthetic-gen-2", 2, "2026-02-10T08:10"),
    datasetVersion(3, "synthetic-gen-3", 3, "2026-03-10T08:10"),
    datasetVersion(4, reviewedVersion, 4, "2026-04-10T08:10"),
  ],
  coverage_status: [
    ...worlds.slice(0, 11).map((item, index) => coverageRow(index + 1, 1, item)),
    // 之後被第 4 版同一 scope 的 complete 列取代
    coverageRow(12, 3, [2025, "2025-10-15", "2025-10-31"], "partial"),
    ...worlds.map((item, index) => coverageRow(index + 21, 4, item)),
  ],
  override_application_runs: [{ override_application_id: overrideId(1), sync_run_id: runId(4) }],
  fact_mutation_authorizations: [
    { transaction_id: "1001", backend_pid: 2001, fact_table: "series_facts", fact_id: seriesId(1), provenance_kind: "source_object", provenance_id: reviewedSource.row.id, created_at: changedAt },
    { transaction_id: "1001", backend_pid: 2001, fact_table: "game_facts", fact_id: gameId(11), provenance_kind: "source_object", provenance_id: reviewedSource.row.id, created_at: changedAt },
  ],
  fact_mutation_audits: audits,
};

const avatar = (kind, entity, label) => {
  const generated = generateCanonicalAvatar({ kind, id: entity, label });
  return { kind: "generated-avatar", entityKind: kind, entityId: entity, label, abbreviation: generated.abbreviation, algorithm: generated.algorithm, checksum: generated.checksum, contentType: generated.contentType };
};

/** 依時間由新到舊的 reviewed 列；左方固定是 Falcons（各場的 a 側）。 */
const reviewedRows = [3, 2, 1].map((value) => {
  const series = seriesFacts.find((fact) => fact.id === seriesId(value));
  const eraName = series.side_a_era_id === ids.classicEra ? names.classic : names.falcons;
  return {
    id: series.id, gameIds: gameFacts.filter((game) => game.series_id === series.id).map((game) => game.id),
    date: series.played_at.slice(0, 10), leftName: eraName, rightName: series.side_b_team_id === ids.herons ? names.herons : names.otters,
    leftScore: series.side_a_score, rightScore: series.side_b_score, winner: series.side_a_score > series.side_b_score ? "left" : "right",
  };
});
const total = (select) => reviewedRows.reduce((sum, row) => sum + select(row), 0);

const reviewedSnapshot = {
  schemaVersion: 2,
  status: "reviewed",
  comparison: { left: { kind: "team", id: ids.falcons }, right: { kind: "region", id: ids.rivalRegion } },
  datasetVersion: reviewedVersion,
  attribution: { provider: "Leaguepedia", url: "https://lol.fandom.com/wiki/Leaguepedia:Copyrights" },
  sources: reviewedSource.reviewed,
  coverage: {
    status: "complete", unresolvedSeries: 0, from: "2013-09-15", to: "2025-11-09", note: "Synthetic Worlds coverage for every season from 2013 through 2025.",
    rows: worlds.map(([seasonYear, earliestDate, latestDate]) => ({ provider: "leaguepedia", competition: "Worlds", seasonYear, earliestDate, latestDate, status: "complete" })),
  },
  expected: {
    leftDisplayName: names.falcons, rightDisplayName: names.rivalRegion,
    seriesWins: total((row) => (row.winner === "left" ? 1 : 0)), seriesLosses: total((row) => (row.winner === "right" ? 1 : 0)),
    gameWins: total((row) => row.leftScore), gameLosses: total((row) => row.rightScore),
    media: {
      left: { ...avatar("team", ids.falcons, names.falcons), retainedPreference: { checksum: logo.checksum, contentType: logo.content_type } },
      right: avatar("region", ids.rivalRegion, names.rivalRegion),
    },
    rows: reviewedRows,
  },
  review: { reviewedAt: "2026-04-12T00:00:00.000Z", reviewer: "synthetic-fixture" },
};

const writeJson = (file, value) => writeFile(join(outputDirectory, file), `${JSON.stringify(value, null, 2)}\n`);
await writeJson("canonical-rows.json", rows);
await writeJson("reviewed-snapshot.json", reviewedSnapshot);

async function checksums() {
  const entries = await readdir(outputDirectory, { recursive: true, withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile())
    .map((entry) => relative(outputDirectory, join(entry.parentPath, entry.name)).split(sep).join("/"))
    .filter((file) => file !== "README.md").sort();
  return Promise.all(files.map(async (file) => [file, sha256(await readFile(join(outputDirectory, file)))]));
}

await writeJson("fixture.json", { approvedLeaguepediaEndpoint: endpoint, maxRawObjectBytes: 1_000_000, files: Object.fromEntries(await checksums()) });

const table = (await checksums()).map(([file, checksum]) => `| \`${file}\` | \`${checksum}\` |`).join("\n");
await writeFile(join(outputDirectory, "README.md"), `# archival acceptance 的 synthetic fixture

\`pnpm acceptance:archival\`（不帶參數）使用的輸入（P1 計畫任務 8a、R-DATA-43）。形狀與真實 gen-4 checkpoint 的轉換結果相同，
但 UUID、名稱、raw source 與圖片全部是虛構值，不含任何私有資料。**這裡的通過結果不是真實 gen-4 的 archival 證據。**

| 路徑 | 內容 |
| --- | --- |
| \`canonical-rows.json\` | canonical 的 21 張表，PG 欄位形狀，依 R-DATA-42 正規化；每個主體都自帶 public ID |
| \`objects/\` | raw source 與審閱媒體的位元組及 \`metadata.json\` |
| \`reviewed-snapshot.json\` | \`schemaVersion: 2\` 的 reviewed snapshot，archival 與 current snapshot acceptance 共用 |
| \`fixture.json\` | 核准的 endpoint、raw object 上限與各檔 sha256 |

## 產生方式

不要手改本目錄。修改 \`scripts/build-archival-fixture.mjs\` 後在 repo 根目錄執行，整個目錄（含本檔）會重新產生：

\`\`\`sh
pnpm build && node scripts/build-archival-fixture.mjs
\`\`\`

## sha256

| 檔案 | sha256 |
| --- | --- |
${table}
`);
process.stdout.write(`Wrote ${outputDirectory}\n`);
