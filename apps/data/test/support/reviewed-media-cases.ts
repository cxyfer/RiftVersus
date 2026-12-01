// publishReviewedMedia 的引擎中立情境：canonical 須已完成一次 leaguepedia-small fixture 同步。
import type { CanonicalRepository } from "@riftversus/database";
import type { ObjectStore } from "@riftversus/sync";
import { expect } from "vitest";

import { publishReviewedMedia } from "../../src/media-service.js";
import { writeReviewedMedia } from "./canonical-services.js";

export async function expectReviewedMediaPublication(canonical: CanonicalRepository, objectStore: ObjectStore, directory: string): Promise<void> {
  const before = await canonical.findLatestDatasetVersion();

  // 主體不符：在開啟任何 sync run 前拒絕
  const mismatched = await writeReviewedMedia(canonical, directory, "Nobody");
  await expect(publishReviewedMedia(canonical, mismatched.config, objectStore, mismatched.releaseStore()))
    .rejects.toThrow("Reviewed image source does not match its published entity");

  const media = await writeReviewedMedia(canonical, directory);
  const publish = (immutable = true) => publishReviewedMedia(canonical, media.config, objectStore, media.releaseStore(immutable));

  await expect(publish(false)).rejects.toThrow("Reviewed media release must be published and immutable.");
  await expect(canonical.findLatestDatasetVersion()).resolves.toEqual(before);

  await expect(canonical.withLock("leaguepedia", async () => { await publish(); }))
    .rejects.toThrow("Media publication could not acquire the publication lock.");
  await expect(canonical.findLatestDatasetVersion()).resolves.toEqual(before);

  await expect(publish()).resolves.toEqual({ status: "published", version: media.version, reviewedAssets: 3, reviewedOwners: 3 });
  const published = await canonical.exportSnapshotFacts();
  expect(published.dataset.version).toBe(media.version);
  for (const owner of media.owners) {
    const entity = published.entities.find((item) => (owner.kind === "team-era" ? item.teamEraId === owner.id : item.id === owner.id && item.teamEraId === undefined));
    expect(entity?.retainedObjectKey, owner.kind).toBe(owner.objectKey);
    await expect(canonical.listCurrentMediaOwners(owner.objectKey)).resolves.toEqual([expect.objectContaining({
      entityId: owner.kind === "team-era" ? null : owner.id,
      teamEraId: owner.kind === "team-era" ? owner.id : null,
      license: null,
      attribution: "Leaguepedia fixture",
    })]);
  }

  await expect(publish()).resolves.toEqual({ status: "unchanged", version: media.version, reviewedAssets: 3, reviewedOwners: 3 });
}
