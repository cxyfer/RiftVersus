// 對應 PG repositories/sync-status.ts。只統計 provider = 'leaguepedia'。
import { sql, type Kysely } from "kysely";

import type { SyncStatusSnapshot } from "../../repositories/sync-status.js";
import type { SqliteSchema } from "../types.js";
import { nullableIsoMillis } from "./shared.js";

export async function getSyncStatus(db: Kysely<SqliteSchema>): Promise<SyncStatusSnapshot> {
  // 時間是固定格式的 UTC 文字，max() 與比較的字典序等於時間先後；PG 的 '-infinity' 改為 IS NULL 分支
  const runs = await sql<{ mode: string; last_success: string | null; failures: number }>`
    with successes as (
      select mode, max(finished_at) as last_success from sync_runs
      where provider = 'leaguepedia' and status = 'succeeded' group by mode
    )
    select modes.mode, successes.last_success,
      (select count(*) from sync_runs r where r.provider = 'leaguepedia'
        and r.mode = modes.mode and r.status = 'failed'
        and (successes.last_success is null or r.finished_at > successes.last_success)) as failures
    from (select 'sync' as mode union all select 'backfill') as modes
    left join successes on successes.mode = modes.mode
  `.execute(db);
  // PG 的 DISTINCT ON (competition, season_year) ... ORDER BY generation DESC
  const scopes = await sql<{ competition: string; season_year: number; status: string; checked_at: string | null }>`
    select competition, season_year, status, checked_at from (
      select c.competition, c.season_year, c.status,
        (select max(r.finished_at) from sync_runs r where r.provider = 'leaguepedia'
          and r.status = 'succeeded'
          and (r.id = d.sync_run_id or r.reused_dataset_version_id = d.id)) as checked_at,
        row_number() over (partition by c.competition, c.season_year order by d.generation desc) as scope_rank
      from coverage_status c join dataset_versions d on d.id = c.dataset_version_id
      where c.provider = 'leaguepedia'
    ) where scope_rank = 1
    order by competition, season_year
  `.execute(db);
  return {
    runs: runs.rows.map((row) => ({ mode: row.mode, lastSuccessfulSyncAt: nullableIsoMillis(row.last_success), consecutiveFailures: row.failures })),
    scopes: scopes.rows.map((row) => ({ competition: row.competition, seasonYear: row.season_year, status: row.status, checkedAt: nullableIsoMillis(row.checked_at) })),
  };
}
