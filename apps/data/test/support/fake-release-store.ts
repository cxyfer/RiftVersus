// legacy 測試用的記憶體 ReleaseStore（沿用 site-bundle.test.ts 的寫法）；不連 GitHub、不需要 token。
import type { CreateDraftInput, Release, ReleaseAsset, ReleaseStore, UploadAssetInput } from "../../src/release-store.js";

export class FakeReleaseStore implements ReleaseStore {
  readonly releases: Release[] = [];
  readonly assetBytes = new Map<number, Uint8Array>();
  private readonly assets = new Map<number, ReleaseAsset>();
  private readonly releaseAssets = new Map<number, number[]>();
  private nextReleaseId = 1;
  private nextAssetId = 1;

  async listReleases(): Promise<Release[]> { return this.releases.map((release) => ({ ...release })); }
  async getRelease(tag: string): Promise<Release | null> { return this.releases.find((release) => release.tag_name === tag) ?? null; }
  async createDraft(input: CreateDraftInput): Promise<Release> {
    const release: Release = { id: this.nextReleaseId++, tag_name: input.tag, draft: true };
    this.releases.push(release);
    return release;
  }
  async listAssets(releaseId: number): Promise<ReleaseAsset[]> {
    return (this.releaseAssets.get(releaseId) ?? []).map((id) => this.assets.get(id)!);
  }
  async uploadAsset(releaseId: number, input: UploadAssetInput): Promise<ReleaseAsset> {
    const asset: ReleaseAsset = { id: this.nextAssetId++, name: input.name, size: input.bytes.byteLength, content_type: input.contentType };
    this.assets.set(asset.id, asset);
    this.assetBytes.set(asset.id, new Uint8Array(input.bytes));
    this.releaseAssets.set(releaseId, [...(this.releaseAssets.get(releaseId) ?? []), asset.id]);
    return asset;
  }
  async downloadAsset(assetId: number): Promise<Uint8Array> {
    const stored = this.assetBytes.get(assetId);
    if (stored === undefined) throw new Error(`missing asset ${assetId}`);
    return new Uint8Array(stored);
  }
  async publishDraft(releaseId: number): Promise<Release> {
    const release = this.releases.find((candidate) => candidate.id === releaseId);
    if (release === undefined) throw new Error(`missing release ${releaseId}`);
    release.draft = false;
    return { ...release };
  }
  remove(tag: string): void {
    const index = this.releases.findIndex((release) => release.tag_name === tag);
    if (index >= 0) this.releases.splice(index, 1);
  }
}
