// import-postgres 的媒體驗證與補取（R-DATA-41 第 5 步；P1 計畫任務 9 步驟 3 第 6 小步）。不需要 PG；
// fake ReleaseStore 沿用 media-archive.test.ts 的寫法。遷移輸入自備 reviewed-media: manifest source object。
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createFilesystemObjectStore, type ObjectStore } from "@riftversus/sync";
import JSZip from "jszip";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { reviewedImageFilename } from "../src/media-archive.js";
import { verifyAndRecoverMedia, type MediaAssetRecord, type SourceObjectRecord } from "../src/legacy/media-fallback.js";
import { collectObjectReferences, reconcileObjects } from "../src/legacy/objects.js";
import { createLegacyReleaseStore } from "../src/legacy/release-env.js";
import type { ReleaseStore } from "../src/release-store.js";

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const image = new TextEncoder().encode("reviewed portrait bytes");
const checksum = sha256(image);
const key = `media/${checksum}.png`;
const sourceUrl = "https://static.wikia.nocookie.net/legacy/portrait.png";
const rightsBasis = (fileChecksum = checksum) => ({
  kind: "editorial-use", policy: "leaguepedia-editorial-v1", sourcePageUrl: "https://lol.fandom.com/wiki/File:Legacy_portrait.png", revisionId: 7,
  fileChecksum, statement: "Fixture source has no explicit license.", reviewedNote: "Fixture exact owner reviewed.",
});
const reviewed = (overrides: Partial<MediaAssetRecord> = {}): MediaAssetRecord => ({
  assetId: "88888888-8888-4888-8888-000000000001", objectKey: key, checksum, byteSize: image.byteLength, contentType: "image/png",
  sourceUrl, rightsBasis: JSON.stringify(rightsBasis()), isCurrent: true, ...overrides,
});

let root: string;
let store: ObjectStore;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "riftversus-legacy-media-"));
  store = createFilesystemObjectStore(join(root, "objects"));
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

/** media Release（ZIP）與放在遷移輸入中的 reviewed-media manifest source object。 */
async function mediaRelease(options: { zipBody?: Uint8Array; release?: { draft?: boolean; immutable?: boolean }; assetContentType?: "image/png" | "image/jpeg"; fileChecksum?: string } = {}) {
  const zip = new JSZip();
  const fileChecksum = options.fileChecksum ?? checksum;
  zip.file(reviewedImageFilename(fileChecksum, options.assetContentType ?? "image/png"), options.zipBody ?? image);
  const bundle = await zip.generateAsync({ type: "nodebuffer" });
  const digest = sha256(bundle);
  const archive = { tag: `media-reviewed-${digest}`, checksum: digest, byteSize: bundle.length };
  const manifest = {
    version: 1, status: "reviewed", archive,
    assets: [{ sourceUrl, attribution: "Legacy fixture", byteSize: image.byteLength, contentType: options.assetContentType ?? "image/png", rightsBasis: rightsBasis(fileChecksum),
      owners: [{ id: "11111111-1111-4111-8111-111111111111", kind: "player", sourceKey: "Legacy" }] }],
  };
  const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));
  const manifestChecksum = sha256(manifestBytes);
  const manifestKey = `sources/leaguepedia/${manifestChecksum}`;
  const sources: SourceObjectRecord[] = [{ sourceKey: `reviewed-media:sha256:${manifestChecksum}`, objectKey: manifestKey }];
  const releaseStore: ReleaseStore = {
    getRelease: vi.fn(async () => ({ id: 1, tag_name: archive.tag, draft: options.release?.draft ?? false, immutable: options.release?.immutable ?? true })),
    listAssets: vi.fn(async () => [{ id: 2, name: `media-${digest}.zip`, size: bundle.length }]),
    downloadAsset: vi.fn(async () => bundle), listReleases: vi.fn(), createDraft: vi.fn(), publishDraft: vi.fn(), uploadAsset: vi.fn(),
  };
  return { archive, sources, releaseStore, manifestKey, manifestBytes, manifestChecksum };
}

async function putManifest(release: Awaited<ReturnType<typeof mediaRelease>>): Promise<void> {
  await store.putImmutable({ key: release.manifestKey, bytes: release.manifestBytes, checksum: release.manifestChecksum, contentType: "application/json" });
}

const unusedFactory = () => vi.fn((): ReleaseStore => { throw new Error("ReleaseStore must not be created"); });

describe("legacy media verification and recovery", () => {
  it("recovers missing reviewed bytes from the media Release named by the input's own manifest", async () => {
    const release = await mediaRelease();
    await putManifest(release);
    const factory = vi.fn(() => release.releaseStore);
    const result = await verifyAndRecoverMedia({ media: [reviewed()], sources: release.sources, store, releaseStore: factory });
    expect(result).toEqual({ verified: [], recovered: [{ key, releaseTag: release.archive.tag }] });
    expect(factory).toHaveBeenCalledTimes(1);
    expect(await store.head(key)).toEqual({ checksum, contentType: "image/png", byteSize: image.byteLength });
    // 補取後重跑雙向對帳：沒有缺漏也沒有孤兒
    const { references, conflicts } = collectObjectReferences({
      source_objects: [{ object_key: release.manifestKey, checksum: release.manifestChecksum, content_type: "application/json", byte_size: String(release.manifestBytes.byteLength) }],
      media_objects: [{ object_key: key, checksum, content_type: "image/png", byte_size: String(image.byteLength) }],
    });
    expect(await reconcileObjects({ references, conflicts, root: join(root, "objects"), allowlist: [] })).toMatchObject({ ok: true, missing: [], orphans: [] });
  });

  it("verifies retained, non-current media outside the current media.json from the input alone", async () => {
    const retained = new TextEncoder().encode("superseded logo bytes");
    const retainedChecksum = sha256(retained);
    const retainedKey = `media/${retainedChecksum}.png`;
    await store.putImmutable({ key: retainedKey, bytes: retained, checksum: retainedChecksum, contentType: "image/png" });
    await store.putImmutable({ key, bytes: image, checksum, contentType: "image/png" });
    const factory = unusedFactory();
    const result = await verifyAndRecoverMedia({
      media: [reviewed({ isCurrent: false }), { assetId: "88888888-8888-4888-8888-000000000006", objectKey: retainedKey, checksum: retainedChecksum, byteSize: retained.byteLength, contentType: "image/png",
        sourceUrl: "https://static.wikia.nocookie.net/legacy/superseded.png", rightsBasis: null, isCurrent: false }],
      sources: [], store, releaseStore: factory,
    });
    expect(result).toEqual({ verified: [key, retainedKey].sort(), recovered: [] });
    expect(factory).not.toHaveBeenCalled();
  });

  it("imports without RIFTVERSUS_DATA_TOKEN when nothing is missing", async () => {
    await store.putImmutable({ key, bytes: image, checksum, contentType: "image/png" });
    const factory = vi.fn(() => createLegacyReleaseStore({}, "recover reviewed media"));
    await expect(verifyAndRecoverMedia({ media: [reviewed()], sources: [], store, releaseStore: factory })).resolves.toEqual({ verified: [key], recovered: [] });
    expect(factory).not.toHaveBeenCalled();
  });

  it("fails on present bytes that do not match without asking the Release", async () => {
    const wrong = new TextEncoder().encode("corrupted portrait bytes");
    await store.putImmutable({ key, bytes: wrong, checksum: sha256(wrong), contentType: "image/png" });
    const factory = unusedFactory();
    await expect(verifyAndRecoverMedia({ media: [reviewed()], sources: [], store, releaseStore: factory })).rejects.toThrow(`${key}: bytes sha256 ${sha256(wrong)} != media_objects.checksum ${checksum}`);
    expect(factory).not.toHaveBeenCalled();
  });

  it("fails when the Release bytes do not match media_objects, rights_basis or content_type", async () => {
    // ZIP 內的位元組與 checksum 不符
    const tampered = await mediaRelease({ zipBody: new TextEncoder().encode("reviewed portrait BYTES") });
    await putManifest(tampered);
    await expect(verifyAndRecoverMedia({ media: [reviewed()], sources: tampered.sources, store, releaseStore: () => tampered.releaseStore })).rejects.toThrow(/Reviewed image checksum\/size mismatch/u);
    // content_type 與 media_objects 不符
    const jpeg = await mediaRelease({ assetContentType: "image/jpeg" });
    await putManifest(jpeg);
    await expect(verifyAndRecoverMedia({ media: [reviewed()], sources: jpeg.sources, store, releaseStore: () => jpeg.releaseStore })).rejects.toThrow(`content type image/jpeg != media_objects.content_type image/png`);
    // rights_basis.fileChecksum 與 media_objects.checksum 不符
    const factory = unusedFactory();
    await expect(verifyAndRecoverMedia({ media: [reviewed({ rightsBasis: JSON.stringify(rightsBasis("a".repeat(64))) })], sources: jpeg.sources, store, releaseStore: factory }))
      .rejects.toThrow(`rights_basis.fileChecksum ${"a".repeat(64)} != ${checksum}`);
    expect(factory).not.toHaveBeenCalled();
    expect(await store.head(key)).toBeNull();
  });

  it("refuses a draft or mutable media Release", async () => {
    for (const state of [{ draft: true }, { immutable: false }]) {
      const release = await mediaRelease({ release: state });
      await putManifest(release);
      await expect(verifyAndRecoverMedia({ media: [reviewed()], sources: release.sources, store, releaseStore: () => release.releaseStore })).rejects.toThrow(/published and immutable/u);
      expect(release.releaseStore.downloadAsset).not.toHaveBeenCalled();
    }
  });

  it("does not fall back to the current media.json when the input lacks its reviewed-media source object", async () => {
    const release = await mediaRelease();
    const factory = unusedFactory();
    // source_objects 列存在但物件不在遷移輸入中
    await expect(verifyAndRecoverMedia({ media: [reviewed()], sources: release.sources, store, releaseStore: factory }))
      .rejects.toThrow(`reviewed media manifest source object is missing: ${release.manifestKey}`);
    // 遷移輸入根本沒有 reviewed-media: source object
    await expect(verifyAndRecoverMedia({ media: [reviewed()], sources: [], store, releaseStore: factory }))
      .rejects.toThrow(`${key}: no reviewed media manifest in the migration input covers this object`);
    expect(factory).not.toHaveBeenCalled();
  });

  it("fails recovery when any reviewed-media manifest in the input cannot be parsed, even if another covers the object", async () => {
    const release = await mediaRelease();
    await putManifest(release);
    const broken = new TextEncoder().encode("{not a manifest");
    const brokenKey = `sources/leaguepedia/${sha256(broken)}`;
    await store.putImmutable({ key: brokenKey, bytes: broken, checksum: sha256(broken), contentType: "application/json" });
    const factory = unusedFactory();
    const sources = [...release.sources, { sourceKey: `reviewed-media:sha256:${sha256(broken)}`, objectKey: brokenKey }];
    await expect(verifyAndRecoverMedia({ media: [reviewed()], sources, store, releaseStore: factory }))
      .rejects.toThrow(`reviewed media manifest ${brokenKey} is invalid`);
    expect(factory).not.toHaveBeenCalled();
  });

  it("does not recover a missing object whose rights_basis is null", async () => {
    const factory = unusedFactory();
    await expect(verifyAndRecoverMedia({ media: [reviewed({ rightsBasis: null })], sources: [], store, releaseStore: factory }))
      .rejects.toThrow(`${key}: missing media object has no rights_basis`);
    expect(factory).not.toHaveBeenCalled();
  });

  it("names the token when recovery is needed but RIFTVERSUS_DATA_TOKEN is absent", async () => {
    const release = await mediaRelease();
    await putManifest(release);
    await expect(verifyAndRecoverMedia({ media: [reviewed()], sources: release.sources, store, releaseStore: () => createLegacyReleaseStore({ DATA_REPOSITORY: "owner/archive" }, "recover missing reviewed media") }))
      .rejects.toThrow(`RIFTVERSUS_DATA_TOKEN is required to recover missing reviewed media; inject it only for this run (docker compose run -e RIFTVERSUS_DATA_TOKEN ...). Missing reviewed media: ${key}`);
  });
});
