// 對應 PG repositories/comparison.ts。SQL 逐段移植，PG 專屬語法的替代：
//   ::date → substr(played_at, 1, 10)（儲存為 UTC 文字，等同 PG session 時區為 UTC）；= any(array) → IN (...)；
//   count(*)::int → count(*)；布林參數（SQLite 無法綁定）→ 依 teamEraId 是否存在產生不同的條件；
//   (played_at, id) < (cursor) 的 row value 比較以儲存形式（6 位小數）比對。
// 查詢之後的組裝與 PG 共用 assembleComparisonResponse。
import type { ComparisonQuery, ComparisonResponse, SubjectRef } from "@riftversus/contracts";
import { sql, type Kysely, type RawBuilder } from "kysely";

import {
  assembleComparisonResponse, decodeCursor,
  type CandidateRow, type DirectGameRow, type PresentedSubject, type SummaryCandidateRow,
} from "../../repositories/comparison.js";
import { entityPresentation, presentationImageUrl } from "../../repositories/presentation.js";
import { encodeTimestamp, encodeUuid } from "../codec.js";
import type { SqliteSchema } from "../types.js";
import { getDatasetStatus } from "./dataset.js";
import { publishedEntityVisibility, storedDate, visibleFact } from "./shared.js";

type Side = "a" | "b";
type Stored<T extends { played_at: Date }> = Omit<T, "played_at"> & { played_at: string };

function sideMatch(subject: SubjectRef, alias: "s" | "g", side: Side): RawBuilder<boolean> {
  const team = sql.ref(`${alias}.side_${side}_team_id`);
  const era = sql.ref(`${alias}.side_${side}_era_id`);
  const region = sql.ref(`${alias}.side_${side}_region_id`);
  const id = encodeUuid(subject.id);
  if (subject.kind === "team") {
    return subject.teamEraId === undefined ? sql<boolean>`(${team} = ${id})` : sql<boolean>`(${team} = ${id} and ${era} = ${encodeUuid(subject.teamEraId)})`;
  }
  if (subject.kind === "region") return sql<boolean>`${region} = ${id}`;
  return sql<boolean>`exists (select 1 from game_players player where player.game_id = ${sql.ref(`${alias}.id`)} and player.player_entity_id = ${id} and player.side = ${side})`;
}

function assignment(left: SubjectRef, right: SubjectRef, alias: "s" | "g"): RawBuilder<boolean> {
  return sql<boolean>`((${sideMatch(left, alias, "a")} and ${sideMatch(right, alias, "b")}) or (${sideMatch(left, alias, "b")} and ${sideMatch(right, alias, "a")}))`;
}

const inList = (values: readonly (string | number)[]) => sql.join(values.map((value) => sql`${value}`));

/** 與 PG buildComparisonQueryPlan 相同的三個查詢。 */
export function buildComparisonQueryPlan(query: ComparisonQuery) {
  const candidateAssignment = assignment(query.left, query.right, "s");
  const directAssignment = assignment(query.left, query.right, "g");
  const requiresDirectGame = query.left.kind === "player" || query.right.kind === "player";
  const candidateMatch = requiresDirectGame ? sql<boolean>`exists (select 1 from game_facts g where g.series_id = s.id and ${directAssignment})` : candidateAssignment;
  const cursor = decodeCursor(query.cursor);
  const filters = [
    sql<boolean>`${visibleFact("s")} and s.completed = 1 and s.side_a_score is not null and s.side_b_score is not null`, candidateMatch,
    query.from === undefined ? sql<boolean>`1` : sql<boolean>`substr(s.played_at, 1, 10) >= ${query.from}`,
    query.to === undefined ? sql<boolean>`1` : sql<boolean>`substr(s.played_at, 1, 10) <= ${query.to}`,
    query.eventCategories.length === 0 ? sql<boolean>`1` : sql<boolean>`t.category in (${inList(query.eventCategories)})`,
    query.leagues.length === 0 ? sql<boolean>`1` : sql<boolean>`t.league_slug in (${inList(query.leagues)})`,
    query.bestOf.length === 0 ? sql<boolean>`1` : sql<boolean>`s.best_of in (${inList(query.bestOf)})`,
    query.tournamentIds.length === 0 ? sql<boolean>`1` : sql<boolean>`s.tournament_id in (${inList(query.tournamentIds.map(encodeUuid))})`,
    cursor === null ? sql<boolean>`1` : sql<boolean>`(s.played_at, s.id) < (${encodeTimestamp(cursor.playedAt)}, ${encodeUuid(cursor.id)})`,
  ];
  const summaryFilters = filters.slice(0, 8);
  const gameDetailCount = sql<number>`(select count(*) from game_facts detail where detail.series_id = s.id and ${visibleFact("detail")})`;
  const visibleGame = visibleFact("g");
  const leftTeam = sql`case when ${sideMatch(query.left, "g", "a")} and ${sideMatch(query.right, "g", "b")} then g.side_a_team_id else g.side_b_team_id end`;
  const seriesColumns = sql`s.id, s.played_at, s.tournament_id, t.name as tournament_name, t.category, s.best_of, s.side_a_team_id, s.side_a_era_id, s.side_a_region_id, s.side_b_team_id, s.side_b_era_id, s.side_b_region_id, s.side_a_score, s.side_b_score, s.winner_team_id, ${gameDetailCount} as game_detail_count`;
  const teamNames = sql`coalesce(side_a_era.display_name, side_a_team.canonical_name) as side_a_team_name, coalesce(side_b_era.display_name, side_b_team.canonical_name) as side_b_team_name`;
  const teamJoins = sql`join entities side_a_team on side_a_team.id = s.side_a_team_id join entities side_b_team on side_b_team.id = s.side_b_team_id left join team_eras side_a_era on side_a_era.id = s.side_a_era_id and side_a_era.team_entity_id = s.side_a_team_id left join team_eras side_b_era on side_b_era.id = s.side_b_era_id and side_b_era.team_entity_id = s.side_b_team_id`;
  if (!requiresDirectGame) {
    const candidateSql = sql<Stored<CandidateRow>>`with candidate_series as (select ${seriesColumns}, ${teamNames} from series_facts s join tournaments t on t.id = s.tournament_id ${teamJoins} where ${sql.join(filters, sql` and `)}) select * from candidate_series order by played_at desc, id desc limit ${query.limit + 1}`;
    const summarySql = sql<Stored<SummaryCandidateRow>>`with candidate_series as (select ${seriesColumns} from series_facts s join tournaments t on t.id = s.tournament_id where ${sql.join(summaryFilters, sql` and `)}) select * from candidate_series`;
    const directSql = sql<Stored<DirectGameRow>>`with candidate_series as (select s.id from series_facts s join tournaments t on t.id = s.tournament_id where ${sql.join(summaryFilters, sql` and `)}), direct_games as (select distinct g.id, g.series_id, g.played_at, g.winner_team_id, ${leftTeam} as left_team_id from game_facts g join candidate_series candidate on candidate.id = g.series_id where ${visibleGame} and ${directAssignment}) select * from direct_games`;
    return { candidateSql, summarySql, directSql };
  }

  const leftId = encodeUuid(query.left.id);
  const rightId = encodeUuid(query.right.id);
  const participantGames = query.left.kind === "player" && query.right.kind === "player"
    ? sql`select left_player.game_id from game_players left_player join game_players right_player on right_player.game_id = left_player.game_id and right_player.side <> left_player.side where left_player.player_entity_id = ${leftId} and right_player.player_entity_id = ${rightId}`
    : query.left.kind === "player"
      ? sql`select player.game_id from game_players player where player.player_entity_id = ${leftId}`
      : sql`select player.game_id from game_players player where player.player_entity_id = ${rightId}`;
  const playerCandidateFilters = [filters[0]!, ...filters.slice(2)];
  const playerSummaryFilters = [summaryFilters[0]!, ...summaryFilters.slice(2)];
  // SQLite 的 CROSS JOIN 固定由 participant_games 驅動；沒有統計資訊時 planner 會改成整表掃描 game_facts
  const matchedSeries = sql`select distinct g.series_id from participant_games participant cross join game_facts g where g.id = participant.game_id and ${visibleGame} and ${directAssignment}`;
  const ctes = sql`participant_games as materialized (${participantGames}), matched_series as materialized (${matchedSeries})`;
  const candidateSql = sql<Stored<CandidateRow>>`with ${ctes}, candidate_series as (select ${seriesColumns}, ${teamNames} from matched_series matched join series_facts s on s.id = matched.series_id join tournaments t on t.id = s.tournament_id ${teamJoins} where ${sql.join(playerCandidateFilters, sql` and `)}) select * from candidate_series order by played_at desc, id desc limit ${query.limit + 1}`;
  const summarySql = sql<Stored<SummaryCandidateRow>>`with ${ctes}, candidate_series as (select ${seriesColumns} from matched_series matched join series_facts s on s.id = matched.series_id join tournaments t on t.id = s.tournament_id where ${sql.join(playerSummaryFilters, sql` and `)}) select * from candidate_series`;
  const directSql = sql<Stored<DirectGameRow>>`with ${ctes}, candidate_series as (select s.id from matched_series matched join series_facts s on s.id = matched.series_id join tournaments t on t.id = s.tournament_id where ${sql.join(playerSummaryFilters, sql` and `)}), direct_games as (select distinct g.id, g.series_id, g.played_at, g.winner_team_id, ${leftTeam} as left_team_id from participant_games participant join game_facts g on g.id = participant.game_id join candidate_series candidate on candidate.id = g.series_id where ${visibleGame} and ${directAssignment}) select * from direct_games`;
  return { candidateSql, summarySql, directSql };
}

async function resolveSubject(subject: SubjectRef, db: Kysely<SqliteSchema>): Promise<PresentedSubject> {
  const id = encodeUuid(subject.id);
  const eraId = subject.teamEraId === undefined ? undefined : encodeUuid(subject.teamEraId);
  const row = await db.selectFrom("entities as entity")
    // PG 版在沒有 teamEraId 時以永遠不成立的條件 left join team_eras，等同沒有 era
    .leftJoin("team_eras as era", (join) => eraId === undefined ? join.on(sql<boolean>`0 = 1`) : join.on("era.id", "=", eraId))
    .leftJoin("media_assets as media", (join) => eraId === undefined
      ? join.onRef("media.entity_id", "=", "entity.id").on("media.is_current", "=", 1)
      : join.on("media.team_era_id", "=", eraId).on("media.is_current", "=", 1))
    .select(["entity.id", "entity.kind", "entity.canonical_name", "entity.player_id", "era.display_name as era_label", "media.object_key as media_key"])
    .where("entity.id", "=", id)
    .where(publishedEntityVisibility(sql`${id}`))
    .executeTakeFirst();
  if (row === undefined || row.kind !== subject.kind) throw new Error(`Unknown ${subject.kind} subject: ${subject.id}`);
  if (eraId !== undefined) {
    const validEra = await db.selectFrom("team_eras").select("id").where("id", "=", eraId).where("team_entity_id", "=", id).executeTakeFirst();
    if (validEra === undefined) throw new Error("Team era does not belong to the selected team.");
  }
  const presentation = entityPresentation({ kind: row.kind, canonicalName: row.canonical_name, playerId: row.player_id });
  return {
    kind: subject.kind, id: subject.id, ...presentation, displayName: row.era_label ?? presentation.displayName,
    ...(subject.teamEraId === undefined ? {} : { teamEraId: subject.teamEraId, eraLabel: row.era_label ?? row.canonical_name }),
    mediaUrl: presentationImageUrl({ kind: subject.kind, entityId: subject.id, retainedObjectKey: row.media_key }),
  };
}

const withDate = <T extends { played_at: string }>(row: T): Omit<T, "played_at"> & { played_at: Date } => ({ ...row, played_at: storedDate(row.played_at) });

export async function compareHeadToHead(query: ComparisonQuery, db: Kysely<SqliteSchema>): Promise<ComparisonResponse> {
  const { candidateSql, summarySql, directSql } = buildComparisonQueryPlan(query);
  const candidates = (await candidateSql.execute(db)).rows.map(withDate);
  const summaryCandidates = (await summarySql.execute(db)).rows.map(withDate);
  const directGames = (await directSql.execute(db)).rows.map(withDate);
  const left = await resolveSubject(query.left, db);
  const right = await resolveSubject(query.right, db);
  const status = await getDatasetStatus(db);
  return assembleComparisonResponse({ query, candidates, summaryCandidates, directGames, left, right, status });
}
