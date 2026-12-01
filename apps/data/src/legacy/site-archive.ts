// R-DEP-43 的 site-download：包裝既有的 site download，並提供封存 site 的驗證
// （bundle manifest 與各檔 checksum、site-manifest.json、snapshot verify）。P5 刪除被包裝模組前的保留方式見 P1 計畫 §0.1。
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { downloadSiteBundle, SiteBundleManifestSchema, verifySiteDirectory } from "../site-bundle.js";
import type { ReleaseStore } from "../release-store.js";

export const SITE_DIRECTORY = "site";
export const BUNDLE_MANIFEST_FILE = "site-bundle-manifest.json";

export interface ArchivedSiteReport {
  status: "verified";
  siteId: string;
  checkpointId: string;
  snapshotId: string;
  files: number;
  directory: string;
}

/** 輸出目錄：site/（還原的 site）與 site-bundle-manifest.json（之後重新驗證的依據）。 */
export async function downloadArchivedSite(input: { releaseStore: ReleaseStore; tag: string; directory: string }): Promise<ArchivedSiteReport> {
  const root = resolve(input.directory);
  await mkdir(root, { recursive: true });
  const manifest = await downloadSiteBundle({ tag: input.tag, releaseStore: input.releaseStore, directory: join(root, SITE_DIRECTORY) });
  await writeFile(join(root, BUNDLE_MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" });
  return verifyArchivedSite(root);
}

export async function verifyArchivedSite(directory: string): Promise<ArchivedSiteReport> {
  const root = resolve(directory);
  const manifest = SiteBundleManifestSchema.parse(JSON.parse(await readFile(join(root, BUNDLE_MANIFEST_FILE), "utf8")));
  const snapshot = await verifySiteDirectory(join(root, SITE_DIRECTORY), manifest);
  return { status: "verified", siteId: manifest.siteId, checkpointId: manifest.checkpointId, snapshotId: snapshot.snapshotId, files: manifest.files.length, directory: root };
}
