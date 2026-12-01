// successor-check 的判定核心（R-DATA-46 第 1 步的四個條件；P1 計畫任務 10）。不連資料庫：
// 輸入是兩邊的 PG 欄位形狀列、本機封存的物件目錄與審閱輸入查詢。預設拒絕：任何一項未通過就是分岔。
import { legacySourceColumnTypes, successorRules, type LegacyTable, type SuccessorTableRule } from "@riftversus/database/sqlite";

import { normalizeTable, parityTables, type NormalizedTable, type NormalizedValue } from "./normalize.js";
import { collectObjectReferences, reconcileObjects } from "./objects.js";
import { normalizePayload, type PayloadRecord } from "./successor-payload.js";

export type SuccessorRows = Readonly<Record<string, ReadonlyArray<Readonly<Record<string, unknown>>>>>;

/**
 * 判定項目。basis 為規格的條件編號；stricter 是本工具加嚴的項目（超出條文，docs/sqlite-successor-rules.md），
 * 分開列出，讓核准者看得出分岔是哪一條造成的。
 */
export const successorChecks = {
  "input": "precondition",
  "append-only": "condition-1",
  "dataset-generations": "condition-2",
  "insert-only": "condition-3",
  "mutable-columns": "condition-3",
  "game-players": "condition-3",
  "fact-audit-chain": "condition-4",
  "fact-provenance": "condition-4",
  "checkpoint-history": "stricter",
  "unexpected-tables": "stricter",
  "audit-id-order": "stricter",
  "audit-authorization": "stricter",
  "source-metadata": "stricter",
  "added-objects": "stricter",
  "added-override-inputs": "stricter",
} as const;

export type SuccessorCheckId = keyof typeof successorChecks;

export interface SuccessorCheckResult {
  id: SuccessorCheckId;
  basis: (typeof successorChecks)[SuccessorCheckId];
  status: "passed" | "failed" | "not-run";
  findings: string[];
}

export interface SuccessorTableDifference {
  category: string;
  rows: { checkpoint: number; local: number };
  sha256: { checkpoint: string; local: string };
  added: string[];
  removed: string[];
  changed: Array<{ key: string; columns: string[] }>;
}

export interface SuccessorFactEvidence {
  table: string;
  factId: string;
  status: "proven" | "failed";
  audits: Array<{ auditId: string; kind: "insert" | "update"; provenance: string }>;
}

export interface SuccessorComparison {
  verdict: "successor" | "diverged";
  label: "同源後繼" | "分岔";
  checks: SuccessorCheckResult[];
  facts: SuccessorFactEvidence[];
  tables: Record<string, SuccessorTableDifference>;
}

export interface SuccessorCompareInput {
  checkpoint: SuccessorRows;
  local: SuccessorRows;
  /** 本機封存物件的 filesystem object store 根目錄 */
  localObjects: string;
  /** 封存中某一審閱輸入所有版本的 checksum（`sha256:<hex>`） */
  reviewedChecksums(overrideFile: string): Promise<readonly string[]>;
  /** 任一邊 schema 中 canonical 與 migration 紀錄以外的資料表 */
  unexpectedTables?: readonly string[];
}

type Row = Readonly<Record<string, NormalizedValue>>;
type Report = (id: SuccessorCheckId, finding: string) => void;

interface TableState {
  checkpoint: ReadonlyMap<string, Row>;
  local: ReadonlyMap<string, Row>;
  difference: SuccessorTableDifference;
}

type Tables = Readonly<Record<LegacyTable, TableState>>;

const categoryChecks = { A: "append-only", B: "insert-only", C: "mutable-columns", D: "fact-audit-chain", E: "game-players" } as const;

// 浮點數在正規化時會經過 double，兩個不同的值可能折疊成相同；canonical 的 JSON 欄位沒有浮點數，出現就拒絕
const jsonStrings = /"(?:[^"\\]|\\.)*"/gu;
const inexactNumber = /\d[.eE]/u;

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function records(table: NormalizedTable): Map<string, Row> {
  return new Map(table.rows.map((row) => [row.key, Object.fromEntries(table.columns.map((column, index) => [column, row.values[index] ?? null]))]));
}

function changedColumns(left: Row, right: Row): string[] {
  return [...new Set([...Object.keys(left), ...Object.keys(right)])].filter((column) => left[column] !== right[column]).sort();
}

/** 兩邊都必須恰好有 21 張表且每個值可正規化；否則回傳 null，後續判定不執行。 */
function readTables(input: SuccessorCompareInput, report: Report): Tables | null {
  let readable = true;
  const normalized = (["checkpoint", "local"] as const).map((side) => {
    const rows = input[side];
    for (const table of Object.keys(rows)) {
      if (!(parityTables as readonly string[]).includes(table)) report("input", `${side}: unexpected table ${table}`);
    }
    const output = new Map<LegacyTable, NormalizedTable>();
    for (const table of parityTables) {
      const source = Object.hasOwn(rows, table) ? rows[table] : undefined;
      if (!Array.isArray(source)) {
        report("input", `${side}: missing table ${table}`);
        readable = false;
        continue;
      }
      const types = legacySourceColumnTypes(table);
      try {
        const result = normalizeTable(table, types, source as ReadonlyArray<Record<string, unknown>>);
        for (const error of result.errors) report("input", `${side}: ${error}`);
        output.set(table, result);
      } catch (error) {
        report("input", `${side}: ${message(error)}`);
        readable = false;
        continue;
      }
      for (const [column, type] of Object.entries(types)) {
        if (type !== "json") continue;
        for (const row of source as ReadonlyArray<Record<string, unknown>>) {
          const value = row[column];
          if (typeof value === "string" && inexactNumber.test(value.replace(jsonStrings, "\"\""))) {
            report("input", `${side}: ${table}.${column} contains a non-integer number and cannot be compared without loss`);
          }
        }
      }
    }
    return output;
  });
  if (!readable) return null;
  const [checkpoint, local] = normalized as [Map<LegacyTable, NormalizedTable>, Map<LegacyTable, NormalizedTable>];
  return Object.fromEntries(parityTables.map((table) => {
    const before = checkpoint.get(table)!;
    const after = local.get(table)!;
    const left = records(before);
    const right = records(after);
    const difference: SuccessorTableDifference = {
      category: successorRules.tables[table]?.category ?? "unclassified",
      rows: { checkpoint: before.count, local: after.count },
      sha256: { checkpoint: before.sha256, local: after.sha256 },
      added: [...right.keys()].filter((key) => !left.has(key)),
      removed: [...left.keys()].filter((key) => !right.has(key)),
      changed: [...left].flatMap(([key, row]) => {
        const other = right.get(key);
        const columns = other === undefined ? [] : changedColumns(row, other);
        return columns.length === 0 ? [] : [{ key, columns }];
      }),
    };
    return [table, { checkpoint: left, local: right, difference }];
  })) as unknown as Tables;
}

/** 清單的通用部分：刪除與欄位變更預設拒絕；沒有歸類的表一律不可變。 */
function checkTableRules(tables: Tables, report: Report): void {
  for (const table of parityTables) {
    const rule: SuccessorTableRule | undefined = successorRules.tables[table];
    const { difference } = tables[table];
    if (rule === undefined) {
      if (difference.added.length + difference.removed.length + difference.changed.length > 0) report("input", `${table} is not classified and must be unchanged`);
      continue;
    }
    const check = categoryChecks[rule.category];
    if (!rule.deletable) for (const key of difference.removed) report(check, `${table} ${key}: checkpoint row was deleted`);
    for (const { key, columns } of difference.changed) {
      const forbidden = columns.filter((column) => !rule.mutableColumns.includes(column));
      if (forbidden.length > 0) report(check, `${table} ${key}: ${forbidden.join(", ")} may not change`);
    }
  }
}

function checkSyncRuns(tables: Tables, report: Report): void {
  const { checkpoint, local, difference } = tables.sync_runs;
  const transitions: Readonly<Record<string, readonly string[]>> = successorRules.tables.sync_runs.transitions;
  for (const { key, columns } of difference.changed) {
    const before = checkpoint.get(key)!;
    const after = local.get(key)!;
    const allowed = Object.hasOwn(transitions, String(after.status)) ? transitions[String(after.status)] : undefined;
    if (before.status !== "running" || allowed === undefined) {
      report("mutable-columns", `sync_runs ${key}: a ${String(before.status)} run may not change to ${String(after.status)} (${columns.join(", ")})`);
      continue;
    }
    const forbidden = columns.filter((column) => !allowed.includes(column));
    if (forbidden.length > 0) report("mutable-columns", `sync_runs ${key}: running to ${String(after.status)} may not change ${forbidden.join(", ")}`);
    if (after.finished_at === null) report("mutable-columns", `sync_runs ${key}: a finished run requires finished_at`);
  }
}

function checkEntities(tables: Tables, report: Report): void {
  const { checkpoint, local, difference } = tables.entities;
  for (const { key, columns } of difference.changed) {
    const before = checkpoint.get(key)!;
    const after = local.get(key)!;
    if (columns.includes("player_id") && !(after.kind === "player" && before.player_id === null && after.player_id !== null)) {
      report("mutable-columns", `entities ${key}: player_id may only be filled from null on a player`);
    }
    if (columns.includes("canonical_name") && !(after.kind === "player" && after.player_id !== null)) {
      report("mutable-columns", `entities ${key}: canonical_name may only change for a player with a player_id`);
    }
  }
}

function addedRows(tables: Tables, table: LegacyTable): Row[] {
  const { local, difference } = tables[table];
  return difference.added.map((key) => local.get(key)!);
}

function checkGenerations(tables: Tables, report: Report): void {
  const { checkpoint, local } = tables.dataset_versions;
  if (checkpoint.size === 0) report("checkpoint-history", "the checkpoint has no dataset_versions row, so no common publication history can be established");
  let latest = 0n;
  const byGeneration = new Map<string, Array<[string, Row]>>();
  for (const [key, row] of local) byGeneration.set(row.generation!, [...(byGeneration.get(row.generation!) ?? []), [key, row]]);
  for (const [generation, rows] of byGeneration) if (rows.length > 1) report("dataset-generations", `generation ${generation} has ${rows.length} versions in the local database`);
  for (const [key, row] of checkpoint) {
    const generation = BigInt(row.generation!);
    if (generation > latest) latest = generation;
    for (const [otherKey, other] of byGeneration.get(row.generation!) ?? []) {
      if (otherKey !== key || changedColumns(row, other).length > 0) report("dataset-generations", `generation ${row.generation!} has a different version in the local database: ${String(other.version)} != ${String(row.version)}`);
    }
    if (!byGeneration.has(row.generation!)) report("dataset-generations", `generation ${row.generation!} (${String(row.version)}) is missing from the local database`);
  }
  const added = addedRows(tables, "dataset_versions").map((row) => BigInt(row.generation!)).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  for (const [index, generation] of added.entries()) {
    const expected = latest + BigInt(index) + 1n;
    if (generation !== expected) {
      report("dataset-generations", `new generation ${generation.toString()} does not continue the checkpoint (expected ${expected.toString()})`);
      break;
    }
  }
}

// 整份替換的條件在兩個狀態的差異中恆成立：被刪除的列依定義不在本機的 roster 內。
function checkGamePlayers(tables: Tables, report: Report): void {
  const { checkpoint, local, difference } = tables.game_players;
  const changed = new Set([
    ...difference.added.map((key) => local.get(key)!),
    ...difference.removed.map((key) => checkpoint.get(key)!),
    ...difference.changed.map(({ key }) => local.get(key)!),
  ].map((row) => row.game_id!));
  if (changed.size === 0) return;
  const games = new Map([...tables.game_facts.local.values()].map((row) => [row.id!, row]));
  const entities = new Map([...tables.entities.local.values()].map((row) => [row.id!, row]));
  const runs = new Map([...tables.sync_runs.local.values()].map((row) => [row.id!, row]));
  const published = new Set(addedRows(tables, "dataset_versions").map((row) => runs.get(row.sync_run_id!)?.provider));
  const rosters = new Map<string, Row[]>();
  for (const row of local.values()) rosters.set(row.game_id!, [...(rosters.get(row.game_id!) ?? []), row]);
  for (const gameId of changed) {
    const game = games.get(gameId);
    if (game === undefined) {
      report("game-players", `game_players ${gameId}: the game does not exist in game_facts`);
      continue;
    }
    if (!published.has(game.provider)) report("game-players", `game_players ${gameId}: no publication after the checkpoint by provider ${String(game.provider)}`);
    for (const row of rosters.get(gameId) ?? []) {
      const team = row.side === "a" ? game.side_a_team_id : row.side === "b" ? game.side_b_team_id : undefined;
      if (row.team_entity_id !== team) report("game-players", `game_players ${gameId} ${row.player_entity_id!}: team_entity_id does not match side ${String(row.side)}`);
      if (entities.get(row.player_entity_id!)?.kind !== "player") report("game-players", `game_players ${gameId} ${row.player_entity_id!}: the entity is not a player`);
    }
  }
}

interface ProvenanceRequests {
  sources: Set<string>;
  overrides: Set<string>;
}

const compareAuditIds = (left: Row, right: Row) => {
  const difference = BigInt(left.audit_id!) - BigInt(right.audit_id!);
  return difference < 0n ? -1 : difference > 0n ? 1 : 0;
};

const authorizationKey = (table: NormalizedValue, factId: NormalizedValue, kind: string, provenanceId: NormalizedValue) => JSON.stringify([table, factId, kind, provenanceId]);

/** 第 4 個條件：每個 fact 差異（以及每一筆新增 audit）都要由 checkpoint 到現值的 audit 鏈逐筆證明。 */
function checkFacts(tables: Tables, report: Report): { evidence: SuccessorFactEvidence[]; requests: ProvenanceRequests } {
  const evidence: SuccessorFactEvidence[] = [];
  const requests: ProvenanceRequests = { sources: new Set(), overrides: new Set() };
  const factTables = Object.keys(successorRules.audits) as Array<keyof typeof successorRules.audits>;
  const added = addedRows(tables, "fact_mutation_audits");
  const lastCheckpointId = [...tables.fact_mutation_audits.checkpoint.values()].reduce((max, row) => (BigInt(row.audit_id!) > max ? BigInt(row.audit_id!) : max), 0n);
  const audited = new Set([...tables.fact_mutation_audits.checkpoint.values()].map((row) => JSON.stringify([row.fact_table, row.fact_id])));
  // 授權列與 audit 在同一交易寫入，新增 audit 的授權列因此也是 checkpoint 沒有的新列
  const authorizations = new Set(addedRows(tables, "fact_mutation_authorizations").map((row) => authorizationKey(row.fact_table!, row.fact_id!, row.provenance_kind!, row.provenance_id!)));
  const groups = new Map<string, Row[]>();
  for (const audit of added) {
    if (BigInt(audit.audit_id!) <= lastCheckpointId) report("audit-id-order", `audit ${audit.audit_id!}: a new audit_id must be greater than the checkpoint maximum ${lastCheckpointId.toString()}`);
    if (audit.source_object_id !== null) requests.sources.add(audit.source_object_id!);
    if (audit.override_application_id !== null) requests.overrides.add(audit.override_application_id!);
    if (!(factTables as string[]).includes(audit.fact_table!)) report("fact-audit-chain", `audit ${audit.audit_id!}: unknown fact table ${String(audit.fact_table)}`);
    const key = JSON.stringify([audit.fact_table, audit.fact_id]);
    groups.set(key, [...(groups.get(key) ?? []), audit]);
  }

  for (const table of factTables) {
    const fields = successorRules.audits[table].compare;
    const names = fields.map((field) => field.name).sort();
    const byId = (rows: ReadonlyMap<string, Row>) => new Map([...rows.values()].map((row) => [row.id!, row]));
    const checkpoint = byId(tables[table].checkpoint);
    const local = byId(tables[table].local);
    const auditedIds = added.filter((audit) => audit.fact_table === table).map((audit) => audit.fact_id!);
    for (const factId of new Set([...checkpoint.keys(), ...local.keys(), ...auditedIds])) {
      const before = checkpoint.get(factId);
      const after = local.get(factId);
      const chain = [...(groups.get(JSON.stringify([table, factId])) ?? [])].sort(compareAuditIds);
      const unchanged = before !== undefined && after !== undefined && changedColumns(before, after).length === 0;
      if (unchanged && chain.length === 0) continue;
      let proven = true;
      const fail = (finding: string) => { proven = false; report("fact-audit-chain", `${table} ${factId}: ${finding}`); };
      const entry: SuccessorFactEvidence = { table, factId, status: "failed", audits: [] };
      evidence.push(entry);

      if (after === undefined) fail(before === undefined ? "a new audit references a fact that does not exist" : "the fact was deleted");
      else if (JSON.stringify(Object.keys(after).sort()) !== JSON.stringify(names)) fail("the comparison list does not cover exactly the fact columns");
      if (after !== undefined && chain.length === 0) fail(before === undefined ? "new fact without any new audit" : `differs from the checkpoint without any new audit (${changedColumns(before, after).join(", ")})`);
      if (before === undefined && audited.has(JSON.stringify([table, factId]))) fail("the checkpoint has audits for a fact it does not contain");

      let previous: PayloadRecord | undefined = before;
      for (const [index, audit] of chain.entries()) {
        const auditId = audit.audit_id!;
        const kinds = ([["source_object", audit.source_object_id!], ["override_application", audit.override_application_id!]] as const).filter((item) => item[1] !== null);
        const provenance = kinds.map(([kind, id]) => `${kind}:${id}`).join(",");
        if (kinds.length !== 1) fail(`audit ${auditId} must reference exactly one provenance`);
        // 只有 checkpoint 沒有的 fact，其第一筆可以（且必須）是 old_payload 為 {} 的新增 audit
        const insert = index === 0 && before === undefined;
        entry.audits.push({ auditId, kind: insert ? "insert" : "update", provenance });
        let oldPayload: PayloadRecord | null;
        let newPayload: PayloadRecord | null;
        try {
          oldPayload = normalizePayload(audit.old_payload, fields);
          newPayload = normalizePayload(audit.new_payload, fields);
        } catch (error) {
          fail(`audit ${auditId}: ${message(error)}`);
          previous = undefined;
          continue;
        }
        if (insert) {
          if (oldPayload !== null) fail(`audit ${auditId}: the first audit of a new fact must have an empty old_payload`);
          if (audit.source_object_id === null) fail(`audit ${auditId}: an insert audit is written with source object provenance`);
        } else {
          if (oldPayload === null) fail(`audit ${auditId}: an empty old_payload is only valid as the first audit of a new fact`);
          else if (previous !== undefined) {
            const columns = changedColumns(previous, oldPayload);
            if (columns.length > 0) fail(`audit ${auditId}: old_payload does not continue ${index === 0 ? "the checkpoint row" : "the previous new_payload"} (${columns.join(", ")})`);
          }
          if (!kinds.some(([kind, id]) => authorizations.has(authorizationKey(table, factId, kind, id)))) {
            report("audit-authorization", `${table} ${factId}: audit ${auditId} has no fact_mutation_authorizations row for ${provenance}`);
            proven = false;
          }
        }
        if (newPayload === null) fail(`audit ${auditId}: new_payload is empty`);
        for (const payload of [oldPayload, newPayload]) if (payload !== null && payload.id !== factId) fail(`audit ${auditId}: payload id ${String(payload.id)} is not the audited fact`);
        previous = newPayload ?? undefined;
      }
      if (after !== undefined && chain.length > 0 && previous !== undefined) {
        const columns = changedColumns(previous, after);
        if (columns.length > 0) fail(`the current row does not equal the last new_payload (${columns.join(", ")})`);
      }
      if (proven) entry.status = "proven";
    }
  }
  return { evidence, requests };
}

const reviewedChecksum = /^sha256:[a-f0-9]{64}$/u;

/** audit 引用的來源（第 4 個條件），以及加嚴的「checkpoint 之後新增的來源與物件」。 */
async function checkProvenance(input: SuccessorCompareInput, tables: Tables, requests: ProvenanceRequests, report: Report): Promise<Set<string>> {
  const failed = new Set<string>();
  const sources = new Map([...tables.source_objects.local.values()].map((row) => [row.id!, row]));
  const addedSources = new Set(addedRows(tables, "source_objects").map((row) => row.id!));
  const referencedKeys = new Set<string>();
  const addedKeys = new Set(addedRows(tables, "media_objects").map((row) => row.object_key!));
  for (const id of new Set([...requests.sources, ...addedSources])) {
    const row = sources.get(id);
    if (row === undefined) {
      report("fact-provenance", `source_objects ${id}: referenced by a new audit but missing from the local database`);
      failed.add(`source_object:${id}`);
      continue;
    }
    if (row.byte_size === null || row.content_type === null) {
      report("source-metadata", `source_objects ${id}: byte_size and content_type are required to verify the object`);
      failed.add(`source_object:${id}`);
    }
    (requests.sources.has(id) ? referencedKeys : addedKeys).add(row.object_key!);
  }
  for (const key of referencedKeys) addedKeys.delete(key);

  // R-DATA-41 第 4 步：key、checksum、大小與類型；filesystem store 讀取時另以位元組核對 checksum
  const { references, conflicts } = collectObjectReferences({ source_objects: input.local.source_objects!, media_objects: input.local.media_objects! });
  for (const [check, keys] of [["fact-provenance", referencedKeys], ["added-objects", addedKeys]] as const) {
    const wanted = references.filter((reference) => keys.has(reference.key));
    if (wanted.length === 0) continue;
    const result = await reconcileObjects({
      references: wanted, conflicts: conflicts.filter((conflict) => [...keys].some((key) => conflict.startsWith(`${key}: `))),
      root: input.localObjects, allowlist: [],
    });
    for (const key of result.missing) report(check, `missing object ${key}`);
    for (const item of result.mismatched) report(check, `mismatched object ${item}`);
    if (check === "fact-provenance") {
      for (const [id, row] of sources) {
        if (result.missing.includes(row.object_key!) || result.mismatched.some((item) => item.startsWith(`${row.object_key!}: `))) failed.add(`source_object:${id}`);
      }
    }
  }

  const overrides = new Map([...tables.override_applications.local.values()].map((row) => [row.id!, row]));
  const addedOverrides = addedRows(tables, "override_applications").map((row) => row.id!);
  for (const id of new Set([...requests.overrides, ...addedOverrides])) {
    const check = requests.overrides.has(id) ? "fact-provenance" : "added-override-inputs";
    const row = overrides.get(id);
    const problem = row === undefined ? "referenced by a new audit but missing from the local database"
      : !reviewedChecksum.test(row.checksum!) ? `checksum ${row.checksum!} is not a sha256 reviewed input checksum`
        : (await input.reviewedChecksums(row.override_file!)).includes(row.checksum!) ? null
          : `no archived reviewed input ${row.override_file!} has checksum ${row.checksum!}`;
    if (problem !== null) {
      report(check, `override_applications ${id}: ${problem}`);
      failed.add(`override_application:${id}`);
    }
  }
  return failed;
}

export async function compareSuccessor(input: SuccessorCompareInput): Promise<SuccessorComparison> {
  const findings = new Map<SuccessorCheckId, string[]>();
  const report: Report = (id, finding) => { findings.set(id, [...(findings.get(id) ?? []), finding]); };
  for (const table of input.unexpectedTables ?? []) report("unexpected-tables", `table outside the canonical set: ${table}`);
  const tables = readTables(input, report);
  let facts: SuccessorFactEvidence[] = [];
  if (tables !== null) {
    checkTableRules(tables, report);
    checkSyncRuns(tables, report);
    checkEntities(tables, report);
    checkGenerations(tables, report);
    checkGamePlayers(tables, report);
    const result = checkFacts(tables, report);
    const failed = await checkProvenance(input, tables, result.requests, report);
    facts = result.evidence.map((entry) => (entry.audits.some((audit) => failed.has(audit.provenance)) ? { ...entry, status: "failed" as const } : entry));
  }
  const checks = (Object.keys(successorChecks) as SuccessorCheckId[]).map((id): SuccessorCheckResult => {
    const found = findings.get(id) ?? [];
    const notRun = tables === null && id !== "input" && id !== "unexpected-tables";
    return { id, basis: successorChecks[id], status: found.length > 0 ? "failed" : notRun ? "not-run" : "passed", findings: found };
  });
  const successor = tables !== null && checks.every((check) => check.status === "passed");
  return {
    verdict: successor ? "successor" : "diverged",
    label: successor ? "同源後繼" : "分岔",
    checks,
    facts,
    tables: tables === null ? {} : Object.fromEntries(parityTables.map((table) => [table, tables[table].difference])),
  };
}
