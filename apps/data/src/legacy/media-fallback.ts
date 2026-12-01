// R-DATA-41 第 5 步（P1 計畫任務 9 步驟 3 第 6 小步）：驗證被引用的媒體，並從私有 media Release 補取缺少的審閱媒體。
// - 驗證只依遷移輸入自身的 media_objects／media_assets，不讀目前的 data/overrides/media.json，也不連 CDN。
// - 位元組存在但不符時直接失敗，不以補取掩蓋損毀。
// - 只有實際需要補取時才建立 ReleaseStore（因此才需要 token）。
import { createHash } from "node:crypto";

import { MediaRightsBasisSchema } from "@riftversus/contracts";
import type { ObjectStore } from "@riftversus/sync";

import { downloadReviewedMedia } from "../media-archive.js";
import { ReviewedMediaManifestSchema, type ReviewedMediaManifest } from "../media-service.js";
import type { ReleaseStore } from "../release-store.js";

const REVIEWED_MEDIA_SOURCE_PREFIX = "reviewed-media:sha256:";
const MAX_MEDIA_BYTES = 10_000_000;
const MAX_MANIFEST_BYTES = 10_000_000;

/** 一筆 media_assets 與其引用的 media_objects。 */
export interface MediaAssetRecord {
  assetId: string;
  objectKey: string;
  checksum: string;
  byteSize: number;
  contentType: string;
  sourceUrl: string;
  /** media_assets.rights_basis 的 JSON 文字；null 代表非審閱媒體 */
  rightsBasis: string | null;
  isCurrent: boolean;
}

export interface SourceObjectRecord {
  sourceKey: string;
  objectKey: string;
}

export interface MediaRecoveryInput {
  media: readonly MediaAssetRecord[];
  sources: readonly SourceObjectRecord[];
  store: ObjectStore;
  /** 只在需要補取時呼叫一次 */
  releaseStore: () => ReleaseStore;
}

export interface MediaRecoveryResult {
  verified: string[];
  recovered: Array<{ key: string; releaseTag: string }>;
}

export class MediaRecoveryError extends Error {
  override name = "MediaRecoveryError";
  constructor(readonly problems: readonly string[]) {
    super(`Media verification failed:\n- ${problems.join("\n- ")}`);
  }
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function readAll(stream: AsyncIterable<Uint8Array | string>, limit: number, label: string): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of stream) {
    const part = Buffer.from(chunk);
    length += part.length;
    if (length > limit) throw new Error(`${label} exceeds ${limit} bytes.`);
    chunks.push(part);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

function rightsChecksum(record: MediaAssetRecord): string | null {
  if (record.rightsBasis === null) return null;
  return MediaRightsBasisSchema.parse(JSON.parse(record.rightsBasis)).fileChecksum;
}

/** 同一物件的所有 asset 都必須與 media_objects 一致；rights_basis 不為 null 時 fileChecksum 必須等於 checksum。 */
function rightsProblems(records: readonly MediaAssetRecord[]): string[] {
  const problems: string[] = [];
  for (const record of records) {
    try {
      const fileChecksum = rightsChecksum(record);
      if (fileChecksum !== null && fileChecksum !== record.checksum) problems.push(`${record.objectKey}: media_assets ${record.assetId} rights_basis.fileChecksum ${fileChecksum} != ${record.checksum}`);
    } catch (error) {
      problems.push(`${record.objectKey}: media_assets ${record.assetId} rights_basis is invalid (${error instanceof Error ? error.message : String(error)})`);
    }
  }
  return problems;
}

function verifyBytes(record: MediaAssetRecord, bytes: Uint8Array, contentType: string | null): string[] {
  const problems: string[] = [];
  if (sha256(bytes) !== record.checksum) problems.push(`${record.objectKey}: bytes sha256 ${sha256(bytes)} != media_objects.checksum ${record.checksum}`);
  if (bytes.byteLength !== record.byteSize) problems.push(`${record.objectKey}: byte size ${bytes.byteLength} != media_objects.byte_size ${record.byteSize}`);
  if (contentType !== record.contentType) problems.push(`${record.objectKey}: content type ${String(contentType)} != media_objects.content_type ${record.contentType}`);
  return problems;
}

async function readManifests(input: MediaRecoveryInput): Promise<{ manifests: Array<{ sourceKey: string; manifest: ReviewedMediaManifest }>; problems: string[] }> {
  const manifests: Array<{ sourceKey: string; manifest: ReviewedMediaManifest }> = [];
  const problems: string[] = [];
  for (const source of [...input.sources].filter((item) => item.sourceKey.startsWith(REVIEWED_MEDIA_SOURCE_PREFIX)).sort((left, right) => (left.sourceKey < right.sourceKey ? -1 : 1))) {
    const stream = await input.store.get(source.objectKey);
    if (stream === null) { problems.push(`reviewed media manifest source object is missing: ${source.objectKey} (${source.sourceKey})`); continue; }
    try {
      const bytes = await readAll(stream, MAX_MANIFEST_BYTES, source.objectKey);
      manifests.push({ sourceKey: source.sourceKey, manifest: ReviewedMediaManifestSchema.parse(JSON.parse(Buffer.from(bytes).toString("utf8"))) });
    } catch (error) {
      problems.push(`reviewed media manifest ${source.objectKey} is invalid: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { manifests, problems };
}

export async function verifyAndRecoverMedia(input: MediaRecoveryInput): Promise<MediaRecoveryResult> {
  const byKey = new Map<string, MediaAssetRecord[]>();
  for (const record of input.media) byKey.set(record.objectKey, [...(byKey.get(record.objectKey) ?? []), record]);
  const problems: string[] = [];
  const verified: string[] = [];
  const missing: MediaAssetRecord[][] = [];
  for (const [key, records] of [...byKey].sort(([left], [right]) => (left < right ? -1 : 1))) {
    problems.push(...rightsProblems(records));
    let metadata;
    try {
      metadata = await input.store.head(key);
    } catch (error) {
      problems.push(`${key}: stored object is corrupt (${error instanceof Error ? error.message : String(error)})`);
      continue;
    }
    if (metadata === null) {
      const unreviewed = records.filter((record) => record.rightsBasis === null);
      if (unreviewed.length > 0) problems.push(`${key}: missing media object has no rights_basis (media_assets ${unreviewed.map((record) => record.assetId).join(", ")}) and cannot be recovered`);
      else missing.push(records);
      continue;
    }
    const stream = await input.store.get(key);
    if (stream === null) { problems.push(`${key}: stored object disappeared`); continue; }
    const bytes = await readAll(stream, MAX_MEDIA_BYTES, key);
    const byteProblems = verifyBytes(records[0]!, bytes, metadata.contentType);
    problems.push(...byteProblems);
    if (byteProblems.length === 0) verified.push(key);
  }
  // 任何既有物件的問題都直接失敗，不進入補取
  if (problems.length > 0) throw new MediaRecoveryError(problems);
  if (missing.length === 0) return { verified, recovered: [] };

  const { manifests, problems: manifestProblems } = await readManifests(input);
  const plans = new Map<ReviewedMediaManifest, MediaAssetRecord[]>();
  for (const records of missing) {
    const match = manifests.find(({ manifest }) => records.some((record) => manifest.assets.some((asset) => asset.sourceUrl === record.sourceUrl && asset.rightsBasis.fileChecksum === record.checksum)));
    if (match === undefined) { problems.push(`${records[0]!.objectKey}: no reviewed media manifest in the migration input covers this object`); continue; }
    plans.set(match.manifest, [...(plans.get(match.manifest) ?? []), ...records]);
  }
  // 輸入內任一份 reviewed-media manifest 缺少或無法解析都不補取，即使其他份已涵蓋缺漏
  if (manifestProblems.length > 0 || problems.length > 0) throw new MediaRecoveryError([...manifestProblems, ...problems]);

  let releaseStore: ReleaseStore;
  try {
    releaseStore = input.releaseStore();
  } catch (error) {
    throw new MediaRecoveryError([`${error instanceof Error ? error.message : String(error)} Missing reviewed media: ${missing.map((records) => records[0]!.objectKey).join(", ")}`]);
  }
  const recovered: MediaRecoveryResult["recovered"] = [];
  for (const [manifest, records] of plans) {
    let downloads;
    try {
      // archive 必須以完整的 assets 呼叫：ZIP 條目集合必須與清單完全相同
      downloads = await downloadReviewedMedia(manifest.archive, manifest.assets, releaseStore);
    } catch (error) {
      problems.push(`${manifest.archive.tag}: ${error instanceof Error ? error.message : String(error)} (missing ${[...new Set(records.map((record) => record.objectKey))].join(", ")})`);
      continue;
    }
    for (const key of [...new Set(records.map((record) => record.objectKey))]) {
      const keyed = records.filter((record) => record.objectKey === key);
      const record = keyed.find((item) => downloads.has(item.sourceUrl)) ?? keyed[0]!;
      const download = downloads.get(record.sourceUrl);
      if (download === undefined) { problems.push(`${key}: ${manifest.archive.tag} does not contain ${record.sourceUrl}`); continue; }
      const byteProblems = verifyBytes(record, download.bytes, download.contentType ?? null);
      if (byteProblems.length > 0) { problems.push(...byteProblems.map((problem) => `${problem} (from ${manifest.archive.tag})`)); continue; }
      await input.store.putImmutable({ key, bytes: download.bytes, checksum: record.checksum, contentType: record.contentType });
      recovered.push({ key, releaseTag: manifest.archive.tag });
    }
  }
  if (problems.length > 0) throw new MediaRecoveryError(problems);
  return { verified, recovered: recovered.sort((left, right) => (left.key < right.key ? -1 : 1)) };
}
