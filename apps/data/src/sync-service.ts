import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Buffer } from "node:buffer";

import { createDb, createPostgresCanonicalRepository, type CanonicalRepository } from "@riftversus/database";
import {
  LeaguepediaClient, createLeaguepediaProvider, downloadBounded, fetchLeaguepediaRawInput, loadOverrides, runSync,
  type LeaguepediaRawInput, type LeaguepediaReadClient, type ObjectStore, type SnapshotRequest, type StagedSyncBatch, type SyncRepository, type SyncRequest,
} from "@riftversus/sync";
import type { SyncConfig as Config } from "@riftversus/sync";

export function createCanonicalSyncRepository(canonical: CanonicalRepository): SyncRepository {
  return {
    withLock: (provider, operation) => canonical.withLock(provider, operation),
    beginRun: (input) => canonical.beginSyncRun(input),
    failRun: (input) => canonical.failSyncRun(input),
    recordSource: async (input) => ({ id: (await canonical.recordSourceObjectWithId(input)).id }),
    findPublication: async (version) => {
      const found = await canonical.findDatasetVersion(version);
      return found === null ? null : { version: found.version };
    },
    completeUnchanged: (input) => canonical.completeUnchangedSyncRun(input),
    publish: (input) => canonical.publishDataset({
      syncRunId: input.syncRunId,
      version: input.version,
      sourceObjectId: input.sourceObjectId,
      coverage: input.coverage,
      dimensions: input.dimensions,
      media: input.media,
      facts: input.facts,
      rosterGameIds: input.rosterGameIds,
      publicationScopes: input.publicationScopes,
      overrideApplications: input.provenance.overrideFiles.map(({ file, checksum }) => ({ overrideFile: file, checksum })),
    }),
  };
}

export function createDatabaseSyncRepository(db: ReturnType<typeof createDb>): SyncRepository {
  return createCanonicalSyncRepository(createPostgresCanonicalRepository(db));
}

export function buildLeaguepediaSlices(config: Config, request: SyncRequest) {
  const years = request.mode === "backfill" ? request.years : config.leaguepedia.syncYears;
  const competitions = request.mode === "backfill" ? request.competitions : config.leaguepedia.syncCompetitions;
  return competitions.flatMap((competition) => years.flatMap((year) => {
    const mapped = config.leaguepedia.competitionMap[competition]?.[String(year)];
    if (mapped === undefined) throw new Error(`No exact Leaguepedia source mapping exists for ${competition} ${year}.`);
    const sourceCompetitions = Array.isArray(mapped) ? mapped : [mapped];
    return sourceCompetitions.map((sourceCompetition) => ({ competition, sourceCompetition, seasonYear: year, from: `${year}-01-01`, to: `${year + 1}-01-01` }));
  }));
}

async function loadFixture(config: Config, rootDir: string): Promise<LeaguepediaRawInput> {
  const input = JSON.parse(await readFile(resolve(rootDir, config.leaguepedia.fixturePath), "utf8")) as LeaguepediaRawInput;
  if (input.provenance?.kind !== "synthetic-fixture" || input.provenance.name !== "leaguepedia-small") throw new Error("Leaguepedia fixture path must contain leaguepedia-small synthetic fixture provenance.");
  return input;
}

interface OpenRepository { repository: SyncRepository; close(): Promise<void> }
export function requireCompleteCoverage(coverage: readonly { status: string }[]): void {
  if (coverage.length === 0 || coverage.some(scope => scope.status !== "complete")) throw new Error("Publication requires complete coverage for every requested scope.");
}
export interface LeaguepediaSyncCompositionDependencies {
  rootDir?: string;
  openRepository?(databaseUrl: string): Promise<OpenRepository>;
  loadLive?(client: LeaguepediaReadClient, request: SnapshotRequest): Promise<LeaguepediaRawInput>;
  observeBatch?(batch: StagedSyncBatch): void;
}

async function openDatabaseRepository(databaseUrl: string): Promise<OpenRepository> {
  const canonical = createPostgresCanonicalRepository(createDb({ databaseUrl }));
  return { repository: createCanonicalSyncRepository(canonical), close: () => canonical.close() };
}

export async function executeLeaguepediaSync(input: {
  config: Config;
  objectStore: ObjectStore;
  request: SyncRequest;
  fixture: "leaguepedia-small" | null;
  requireComplete?: boolean;
}, dependencies: LeaguepediaSyncCompositionDependencies = {}): Promise<{ status: "locked" | "published" | "unchanged"; version?: string }> {
  const rootDir = dependencies.rootDir ?? process.cwd();
  // Build and validate every live slice before a sync run is opened.
  const liveRequest = input.fixture === null ? { sourceUrl: input.config.leaguepedia.endpoint, slices: buildLeaguepediaSlices(input.config, input.request), resourceLimits: input.config.leaguepedia.resourceLimits } : null;
  const opened = await (dependencies.openRepository ?? openDatabaseRepository)(input.config.databaseUrl);
  try {
    const overridesDir = resolve(rootDir, input.config.leaguepedia.overridesDir);
    const overrides = await loadOverrides({
      identities: resolve(overridesDir, "identities.yaml"), tournaments: resolve(overridesDir, "tournaments.yaml"),
      regions: resolve(overridesDir, "regions.yaml"),
      logicalFiles: { identities: "data/overrides/identities.yaml", tournaments: "data/overrides/tournaments.yaml", regions: "data/overrides/regions.yaml" },
    });
    const client = new LeaguepediaClient({ endpoint: input.config.leaguepedia.endpoint, userAgent: input.config.leaguepedia.userAgent, requestIntervalMs: input.config.leaguepedia.requestIntervalMs });
    const provider = createLeaguepediaProvider({
      overrides,
      loadRawInput: input.fixture === "leaguepedia-small"
        ? () => loadFixture(input.config, rootDir)
        : async () => {
          const loaded = dependencies.loadLive
            ? await dependencies.loadLive(client, liveRequest!)
            : await fetchLeaguepediaRawInput(client, liveRequest!, overrides.sourceCorrections);
          if (loaded.provenance?.kind !== "live") throw new Error("Leaguepedia live loader must return live provenance.");
          return loaded;
        },
    });
    return await runSync(provider, input.request, {
      objectStore: input.objectStore,
      repository: opened.repository,
      validate(batch) {
        dependencies.observeBatch?.(batch);
        if (input.requireComplete) requireCompleteCoverage(batch.coverage);
        if (batch.coverage.length === 0) throw new Error("Leaguepedia publication requires explicit bounded coverage evidence.");
        if (batch.coverage.some((item) => item.status === "complete" && item.earliestDate === null && item.latestDate === null)) throw new Error("Zero-row coverage cannot be complete.");
      },
      downloadMedia: input.fixture === "leaguepedia-small"
        ? async () => ({ bytes: new Uint8Array(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64")), contentType: "image/png", finalUrl: "https://fixture.riftversus.invalid/media/t1.png" })
        : (sourceUrl) => downloadBounded({ url: sourceUrl, allowedHosts: input.config.leaguepedia.mediaHosts, allowedContentTypes: ["image/png", "image/jpeg", "image/webp", "image/gif"], maxBytes: 10_000_000, timeoutMs: 20_000 }),
    });
  } finally {
    await opened.close();
  }
}
