// publishReviewedMedia 與 readCanonicalSyncHealth 的直接測試共用輸入；PG 與 SQLite 以同一組期望值比對。
// 不得匯入任何資料庫驅動或讀取環境變數。
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { CanonicalReader } from "@riftversus/database";
import { loadSyncConfig, type SyncConfig } from "@riftversus/sync";
import JSZip from "jszip";

import type { ReleaseStore } from "../../src/release-store.js";

const environment = {
  DATABASE_URL: "postgresql://fixture.invalid/riftversus",
  LEAGUEPEDIA_ENDPOINT: "https://leaguepedia.acme.org/api.php",
  LEAGUEPEDIA_USER_AGENT: "RiftVersus/0.1 (+https://riftversus.acme.org; ops@acme.org)",
  LEAGUEPEDIA_MEDIA_HOSTS: "static.acme.org",
};

// --- sync health：golden synthetic 資料 ---------------------------------------

export const healthConfig: SyncConfig = loadSyncConfig({
  ...environment,
  SYNC_HISTORY_ENABLED: "false", SYNC_MAX_AGE_HOURS: "36", SYNC_FAILURE_THRESHOLD: "3",
  LEAGUEPEDIA_SYNC_YEARS: "2024", LEAGUEPEDIA_SYNC_COMPETITIONS: "MSI",
});

/** 最後一次成功同步之後 12 小時。 */
export const healthNow = Date.parse("2026-07-14T12:00:00Z");
const checkedAt = "2026-07-14T00:00:00.500Z";

export const expectedHealth = {
  status: "healthy",
  failureThreshold: 3,
  runs: [{ mode: "sync", lastSuccessfulSyncAt: checkedAt, consecutiveFailures: 2 }],
  scopes: [{ competition: "MSI", seasonYear: 2024, maxAgeHours: 36, coverage: "complete", checkedAt, fresh: true }],
};

// --- reviewed media：fixture 同步後的主體 --------------------------------------

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const sha = (bytes: Uint8Array, algorithm = "sha256") => createHash(algorithm).update(bytes).digest("hex");

/**
 * 依 canonical 現有的 player、team 與 team era 寫出 media.json，並回傳對應的假 release store。
 * ownerSourceKey 用來讓第一個主體的 source key 不符。
 */
export async function writeReviewedMedia(canonical: CanonicalReader, directory: string, ownerSourceKey?: string) {
  const entities = (await canonical.exportSnapshotFacts()).entities.filter((item) => item.teamEraId === undefined);
  const aliases = await canonical.listAliasSourceKeys("leaguepedia");
  const era = [...await canonical.listTeamEras()].sort((left, right) => left.id.localeCompare(right.id))
    .find((item) => entities.some((entity) => entity.id === item.teamEntityId));
  const hasAlias = (entityId: string, sourceKey: string) => aliases.some((item) => item.entityId === entityId && item.sourceKey === sourceKey);
  const player = entities.find((item) => item.kind === "player" && hasAlias(item.id, "Faker (Player)"));
  const team = entities.find((item) => item.kind === "team" && hasAlias(item.id, item.canonicalName));
  if (player === undefined || team === undefined || era === undefined) throw new Error("Fixture lacks a reviewed media owner.");
  const owners = [
    { id: player.id, kind: "player" as const, sourceKey: ownerSourceKey ?? "Faker (Player)" },
    { id: team.id, kind: "team" as const, sourceKey: team.canonicalName },
    { id: era.id, kind: "team-era" as const, sourceKey: era.displayName },
  ];
  const images = owners.map((_, index) => Buffer.concat([png, Buffer.from([index])]));
  const zip = new JSZip();
  for (const body of images) zip.file(`${sha(body)}.png`, body);
  const archive = await zip.generateAsync({ type: "nodebuffer" });
  const checksum = sha(archive);
  const manifest = JSON.stringify({
    version: 1, status: "reviewed",
    archive: { tag: `media-reviewed-${checksum}`, checksum, byteSize: archive.byteLength },
    assets: owners.map((owner, index) => ({
      sourceUrl: `https://static.wikia.nocookie.net/reviewed/${index}.png`,
      attribution: "Leaguepedia fixture", byteSize: images[index]!.byteLength, contentType: "image/png",
      rightsBasis: {
        kind: "editorial-use", policy: "leaguepedia-editorial-v1", sourcePageUrl: `https://lol.fandom.com/wiki/File:Reviewed_${index}.png`,
        revisionId: index + 1, fileChecksum: sha(images[index]!), sourceFileSha1: sha(images[index]!, "sha1"), variant: "original",
        statement: "Fixture source rights statement.", reviewedNote: "Fixture exact owner reviewed.",
      },
      owners: [owner],
    })),
  });
  await writeFile(join(directory, "media.json"), manifest);
  const config = loadSyncConfig({ ...environment, LEAGUEPEDIA_OVERRIDES_DIR: directory });
  const releaseStore = (immutable = true) => ({
    getRelease: async () => ({ id: 1, draft: false, immutable }),
    listAssets: async () => [{ id: 2, name: `media-${checksum}.zip`, size: archive.byteLength }],
    downloadAsset: async () => archive,
  }) as unknown as ReleaseStore;
  return {
    config,
    releaseStore,
    version: `leaguepedia-media-${sha(Buffer.from(manifest))}`,
    owners: owners.map((owner, index) => ({ ...owner, objectKey: `media/${sha(images[index]!)}.png` })),
  };
}
