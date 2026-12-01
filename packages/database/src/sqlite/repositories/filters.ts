// 對應 PG repositories/filters.ts。
import type { Kysely } from "kysely";

import type { FilterOptions } from "../../repositories/types.js";
import type { SqliteSchema } from "../types.js";
import { visibleFact } from "./shared.js";

export async function listAvailableFilters(db: Kysely<SqliteSchema>): Promise<FilterOptions> {
  const tournaments = await db.selectFrom("tournaments as tournament").innerJoin("series_facts as series", "series.tournament_id", "tournament.id")
    .select(["tournament.id", "tournament.name", "tournament.category"]).where(visibleFact("series"))
    .distinct().orderBy("tournament.name").execute();
  const series = await db.selectFrom("series_facts as series").select("series.best_of").where(visibleFact("series"))
    .distinct().orderBy("series.best_of").execute();
  return { eventCategories: [...new Set(tournaments.map((row) => row.category))], tournaments, bestOf: series.map((row) => row.best_of) };
}
