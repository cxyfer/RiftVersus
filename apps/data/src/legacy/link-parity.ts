// R-DATA-42「public ID」的連結解析（P1 計畫任務 9 步驟 4 第 4 項）：在 PG 與 SQLite 兩條路徑匯出的公開 DB 上，
// 以 resolvePublicSubject 解析 legacy UUID 與 readable 輸入，兩邊結果逐欄相等且解析到同一個主體。
// UUID fallback 另以刻意省略一筆 public_ids 的公開成品驗證，不從正常成品選取。
import type { PublicSnapshot, RouteSubjectRef } from "@riftversus/contracts";
import { resolvePublicSubject, UnknownPublicSubjectError, type SqliteExecutor } from "@riftversus/domain";

import { verifyPublicSnapshot, writeSnapshotData } from "../export-snapshot.js";
import { openPublicSqlite } from "../sqlite-reader.js";

interface PublicIdRow extends Record<string, unknown> { kind: string; public_id: string; entity_id: string }
interface PublicEraRow extends Record<string, unknown> { entity_id: string; public_id: string; team_era_id: string }

interface LinkCase {
  label: string;
  input: RouteSubjectRef;
  expected: { id: string; teamEraId?: string };
}

export interface LinkParityResult {
  status: "passed" | "failed";
  cases: number;
  differences: string[];
}

async function resolveOutcome(executor: SqliteExecutor, input: RouteSubjectRef): Promise<unknown> {
  try {
    return await resolvePublicSubject(executor, input);
  } catch (error) {
    if (error instanceof UnknownPublicSubjectError) return { error: "UnknownPublicSubjectError" };
    throw error;
  }
}

const stable = (value: unknown) => JSON.stringify(value, (_key, item: unknown) => (item !== null && typeof item === "object" && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, (item as Record<string, unknown>)[key]]))
  : item));

function rowsKey(rows: readonly Record<string, unknown>[], columns: readonly string[]): string[] {
  return rows.map((row) => JSON.stringify(columns.map((column) => row[column]))).sort();
}

/** pgDirectory／sqliteDirectory 是兩條路徑的公開匯出目錄（含 data/manifest.json）。 */
export async function compareLinkResolution(pgDirectory: string, sqliteDirectory: string): Promise<LinkParityResult> {
  const pg = await openPublicSqlite(pgDirectory);
  const sqlite = await openPublicSqlite(sqliteDirectory);
  try {
    const differences: string[] = [];
    const read = async (executor: SqliteExecutor) => ({
      ids: await executor.all<PublicIdRow>("SELECT kind, public_id, entity_id FROM public_ids ORDER BY kind, public_id", []),
      eras: await executor.all<PublicEraRow>("SELECT entity_id, public_id, team_era_id FROM public_era_ids ORDER BY entity_id, public_id", []),
    });
    const left = await read(pg.executor);
    const right = await read(sqlite.executor);
    if (JSON.stringify(rowsKey(left.ids, ["kind", "public_id", "entity_id"])) !== JSON.stringify(rowsKey(right.ids, ["kind", "public_id", "entity_id"]))) {
      differences.push("public_ids rows differ between the PostgreSQL and SQLite exports");
    }
    if (JSON.stringify(rowsKey(left.eras, ["entity_id", "public_id", "team_era_id"])) !== JSON.stringify(rowsKey(right.eras, ["entity_id", "public_id", "team_era_id"]))) {
      differences.push("public_era_ids rows differ between the PostgreSQL and SQLite exports");
    }
    // 輸入取自 PG 路徑的匯出（legacy 的正確答案）
    const cases: LinkCase[] = [];
    for (const row of left.ids) {
      const kind = row.kind as RouteSubjectRef["kind"];
      cases.push({ label: `${kind} ${row.entity_id} by legacy UUID`, input: { kind, id: row.entity_id }, expected: { id: row.entity_id } });
      cases.push({ label: `${kind} ${row.entity_id} by readable ${row.public_id}`, input: { kind, id: row.public_id }, expected: { id: row.entity_id } });
    }
    for (const era of left.eras) {
      const owner = left.ids.find((row) => row.kind === "team" && row.entity_id === era.entity_id);
      if (owner === undefined) { differences.push(`team era ${era.team_era_id}: owner ${era.entity_id} has no public_ids row`); continue; }
      cases.push({ label: `team era ${era.team_era_id} by readable ${owner.public_id}/${era.public_id}`, input: { kind: "team", id: owner.public_id, teamEraId: era.public_id }, expected: { id: era.entity_id, teamEraId: era.team_era_id } });
      cases.push({ label: `team era ${era.team_era_id} by legacy UUID`, input: { kind: "team", id: era.entity_id, teamEraId: era.team_era_id }, expected: { id: era.entity_id, teamEraId: era.team_era_id } });
    }
    for (const item of cases) {
      const expected = await resolveOutcome(pg.executor, item.input);
      const actual = await resolveOutcome(sqlite.executor, item.input);
      if (stable(expected) !== stable(actual)) differences.push(`${item.label}: PostgreSQL ${stable(expected)} != SQLite ${stable(actual)}`);
      for (const [engine, outcome] of [["PostgreSQL", expected], ["SQLite", actual]] as const) {
        const resolved = outcome as { id?: string; teamEraId?: string };
        if (resolved.id !== item.expected.id || resolved.teamEraId !== item.expected.teamEraId) {
          differences.push(`${item.label}: ${engine} resolved to ${stable(outcome)}, expected ${stable(item.expected)}`);
        }
      }
    }
    return { status: differences.length === 0 ? "passed" : "failed", cases: cases.length, differences };
  } finally {
    pg.close();
    sqlite.close();
  }
}

export interface UuidFallbackResult {
  status: "passed" | "failed";
  subject: string | null;
  differences: string[];
}

/** 以匯出成品重建一份刻意省略某主體 public_ids 的公開 DB，確認 UUID 輸入仍解析到該主體（public-route.ts 的 fallback）。 */
export async function verifyUuidFallback(exportDirectory: string, fixtureDirectory: string): Promise<UuidFallbackResult> {
  let snapshot: PublicSnapshot;
  try {
    snapshot = await verifyPublicSnapshot(exportDirectory);
  } catch (error) {
    return { status: "failed", subject: null, differences: [`UUID fallback fixture could not be built from the export: ${error instanceof Error ? error.message : String(error)}`] };
  }
  const target = [...snapshot.entities].filter((entity) => entity.publicId !== undefined && entity.teamEraId === undefined).sort((left, right) => (left.id < right.id ? -1 : 1))[0];
  if (target === undefined) return { status: "failed", subject: null, differences: ["export has no entity with a public ID to omit"] };
  const { snapshotId, ...content } = snapshot;
  void snapshotId;
  const entities = content.entities.map((entity) => {
    if (entity.id !== target.id) return entity;
    const { publicId, ...rest } = entity;
    void publicId;
    return rest;
  });
  await writeSnapshotData(fixtureDirectory, { ...content, entities } as Omit<PublicSnapshot, "snapshotId">);
  const fixture = await openPublicSqlite(fixtureDirectory);
  const differences: string[] = [];
  try {
    const omitted = await fixture.executor.all<PublicIdRow>("SELECT kind, public_id, entity_id FROM public_ids WHERE entity_id = ?", [target.id]);
    if (omitted.length !== 0) differences.push(`fixture still maps ${target.id} in public_ids`);
    const byUuid = await resolveOutcome(fixture.executor, { kind: target.kind, id: target.id }) as { id?: string; publicId?: string };
    if (byUuid.id !== target.id || byUuid.publicId !== undefined) differences.push(`UUID fallback for ${target.id} resolved to ${stable(byUuid)}`);
    const byReadable = await resolveOutcome(fixture.executor, { kind: target.kind, id: target.publicId! });
    if (stable(byReadable) !== stable({ error: "UnknownPublicSubjectError" })) differences.push(`readable ${target.publicId} still resolves without its public_ids row: ${stable(byReadable)}`);
  } finally {
    fixture.close();
  }
  return { status: differences.length === 0 ? "passed" : "failed", subject: target.id, differences };
}
