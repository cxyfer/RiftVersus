// media-era.integration.test.ts 的 SQLite 對照（§9.1，計畫附錄 B）：兩個 era logo 各自 current、editorial 證據保留。
// 變更 rights basis 的拒絕（E01）在 sqlite-repository-rejections.test.ts；downgrade 案例排除（R-DATA-01）。
// 不需要 PG；每個測試使用獨立的暫存 DB 檔。
import { randomUUID } from "node:crypto";

import type { Kysely } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";

import { inspectLeaguepediaMedia } from "../../sync/src/providers/leaguepedia/media.js";
import { decodeJson } from "../src/sqlite/codec.js";
import { beginSyncRun, publishDataset } from "../src/sqlite/repositories/sync.js";
import type { SqliteSchema } from "../src/sqlite/types.js";
import { createSqliteSandbox, type SqliteSandbox } from "./support/sqlite-database.js";
import { describeSqlite } from "./support/sqlite-suite.js";

describeSqlite("sqlite historical logo publication", () => {
  const team = randomUUID(); const oldEra = randomUUID(); const newEra = randomUUID();
  let sandbox: SqliteSandbox;
  let template: string;
  let db: Kysely<SqliteSchema>;

  /** 一支有兩個 era 的隊伍，各自以 provider 判定出的 logo 發布。 */
  async function publishEraLogos(target: Kysely<SqliteSchema>) {
    const images = ["Old", "New"].map((name) => ({ sourceKey: `${name}.png`, entityKey: name, sourceUrl: `https://example.test/${name}.png`, contentType: "image/png", license: "CC BY", attribution: "Fixture owner" }));
    const media = inspectLeaguepediaMedia(images, new Map([["Old", team], ["New", team]]), new Map([["Old", oldEra], ["New", newEra]])).media;
    const run = await beginSyncRun({ provider: "fixture", mode: "sync", parserVersion: "test" }, target);
    await publishDataset({
      syncRunId: run.id, version: "era-logos", coverage: [],
      dimensions: {
        entities: [{ id: team, provider: "fixture", sourceKeys: ["Era Team"], kind: "team", canonicalName: "Era Team", aliases: [] }], regions: [], tournaments: [],
        teamEras: [
          { id: oldEra, provider: "fixture", sourceKey: "Old", teamEntityId: team, displayName: "Old", regionId: null, validFrom: "2010-01-01", validTo: "2019-12-31" },
          { id: newEra, provider: "fixture", sourceKey: "New", teamEntityId: team, displayName: "New", regionId: null, validFrom: "2020-01-01", validTo: null },
        ],
      },
      media: media.map((item, index) => ({ ...item, provider: "fixture", objectKey: `media/era-${index}.png`, checksum: `sha256:fixture-${index}`, contentType: "image/png", byteSize: "3" })),
    }, target);
  }

  beforeAll(async () => {
    sandbox = createSqliteSandbox("media-era");
    template = await sandbox.build(publishEraLogos);
  });
  beforeEach(() => {
    db = sandbox.open(sandbox.copy(template));
  });
  afterEach(() => db.destroy());
  afterAll(() => sandbox.dispose());

  it("keeps two era logos current independently through provider-to-database publication", async () => {
    const owners = await db.selectFrom("media_assets").select(["entity_id", "team_era_id", "is_current"]).orderBy("team_era_id").execute();
    expect(owners).toEqual([oldEra, newEra].sort().map((id) => ({ entity_id: null, team_era_id: id, is_current: 1 })));
  });

  it("retains null-license editorial evidence across an unchanged republication", async () => {
    const rightsBasis = { kind: "editorial-use" as const, policy: "leaguepedia-editorial-v1" as const, sourcePageUrl: "https://lol.fandom.com/wiki/File:Old.png", revisionId: 12, fileChecksum: "a".repeat(64), statement: "Source has no explicit license.", reviewedNote: "Exact old era logo reviewed." };
    const item = { provider: "fixture", teamEraId: oldEra, sourceUrl: "https://static.wikia.nocookie.net/old.png", objectKey: `media/${rightsBasis.fileChecksum}.png`, checksum: rightsBasis.fileChecksum, contentType: "image/png", byteSize: "3", attribution: "Leaguepedia source", license: null, rightsBasis };
    for (const version of ["editorial-media", "editorial-media-again"]) {
      const run = await beginSyncRun({ provider: "fixture", mode: "sync", parserVersion: "media" }, db);
      await publishDataset({ syncRunId: run.id, version, coverage: [], media: [item] }, db);
    }
    const rows = await db.selectFrom("media_assets").select(["license", "rights_basis", "is_current"]).where("object_key", "=", item.objectKey).execute();
    expect(rows.map((row) => ({ ...row, rights_basis: decodeJson(row.rights_basis!) }))).toEqual([{ license: null, rights_basis: rightsBasis, is_current: 1 }]);
    // 另一個 era 的 current logo 不受影響
    expect(await db.selectFrom("media_assets").select("is_current").where("team_era_id", "=", newEra).execute()).toEqual([{ is_current: 1 }]);
  });
});
