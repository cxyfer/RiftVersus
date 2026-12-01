// 對應 PG repositories/dataset.ts。
import { DateSchema } from "@riftversus/contracts";
import { sql, type Kysely } from "kysely";

import type { DatasetStatus } from "../../repositories/types.js";
import type { SqliteSchema } from "../types.js";
import { isoMillis } from "./shared.js";

interface CoverageRow {
  provider: string;
  competition: string;
  season_year: number;
  earliest_date: string | null;
  latest_date: string | null;
  status: string;
  detail: string | null;
}

export async function getDatasetStatus(db: Kysely<SqliteSchema>): Promise<DatasetStatus | null> {
  const version = await db.selectFrom("dataset_versions")
    .innerJoin("sync_runs", "sync_runs.id", "dataset_versions.sync_run_id")
    .select(["dataset_versions.id", "dataset_versions.version", "dataset_versions.generation", "dataset_versions.published_at", "sync_runs.finished_at"])
    .orderBy("dataset_versions.generation", "desc")
    .orderBy("dataset_versions.id", "desc")
    .executeTakeFirst();
  if (version === undefined) return null;
  // PG 的 DISTINCT ON：每個 scope 取 generation 最大（且不新於該版本）的列
  const coverage = (await sql<CoverageRow>`
    select provider, competition, season_year, earliest_date, latest_date, status, detail from (
      select c.provider, c.competition, c.season_year, c.earliest_date, c.latest_date, c.status, c.detail,
        row_number() over (partition by c.provider, c.competition, c.season_year order by d.generation desc) as scope_rank
      from coverage_status c join dataset_versions d on d.id = c.dataset_version_id
      where d.generation <= ${version.generation}
    ) where scope_rank = 1
    order by provider, competition, season_year`.execute(db)).rows;
  const normalizedCoverage = coverage.map((item) => ({
    ...item,
    earliest_date: item.earliest_date === null ? null : DateSchema.parse(item.earliest_date),
    latest_date: item.latest_date === null ? null : DateSchema.parse(item.latest_date),
  }));
  const dates = normalizedCoverage.flatMap((item) => [item.earliest_date, item.latest_date].filter((date): date is string => date !== null));
  const sortedDates = [...dates].sort();
  return {
    version: version.version,
    lastSuccessfulSyncAt: isoMillis(version.finished_at ?? version.published_at),
    coverage: { from: sortedDates[0] ?? "1970-01-01", to: sortedDates.at(-1) ?? "1970-01-01" },
    coverageStatus: normalizedCoverage.map((item) => ({
      provider: item.provider, competition: item.competition, seasonYear: item.season_year,
      earliestDate: item.earliest_date, latestDate: item.latest_date,
      status: item.status as "complete" | "partial" | "missing", detail: item.detail,
    })),
  };
}
