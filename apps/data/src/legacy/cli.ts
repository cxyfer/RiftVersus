// legacy 工具的指令入口（R-DATA-40～42、R-DATA-46、R-DEP-43；P1 計畫任務 9、10）。image 內以 riftversus-legacy 包裝本檔。
// token 只從執行當下的 env 讀取，且只在實際需要 Release 時讀取；不接受以參數傳入。
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { LeaguepediaEndpointSchema } from "@riftversus/sync";

import { fetchCheckpoint } from "./checkpoint-fetch.js";
import { pinnedReviewedSnapshot } from "./gen4-input.js";
import { importPostgres, type LegacySource } from "./import-postgres.js";
import { runParity } from "./parity.js";
import { createLegacyReleaseStore, type LegacyEnvironment } from "./release-env.js";
import { downloadArchivedSite, verifyArchivedSite } from "./site-archive.js";
import { runSuccessorCheck } from "./successor-input.js";
import { loadSuccessorDatabase } from "./successor-postgres.js";

export const legacyUsage = `Usage:
  riftversus-legacy fetch-checkpoint --out DIR [--id CHECKPOINT_TAG]
  riftversus-legacy import-postgres --source checkpoint|local --input DIR --out DIR [--allowlist FILE] [--gen-4 | --archival-snapshot FILE]
  riftversus-legacy parity --source checkpoint|local --imported DIR [--reviewed FILE] [--pages-manifest FILE] [--allowlist FILE] [--report FILE]
  riftversus-legacy successor-check --checkpoint DIR --archive DIR [--report FILE]
  riftversus-legacy site-download --id SITE_TAG --out DIR
  riftversus-legacy site-download --verify DIR

Environment (read at run time only):
  DATABASE_URL            empty PostgreSQL 17 staging DB (import-postgres, parity; checkpoint side of successor-check)
  SUCCESSOR_DATABASE_URL  second empty PostgreSQL 17 staging DB (local side of successor-check)
  DATA_REPOSITORY         private archive repository (fetch-checkpoint, site-download, media recovery)
  RIFTVERSUS_DATA_TOKEN   inject only for the run that needs a Release; import-postgres reads it only to recover missing reviewed media
  LEAGUEPEDIA_ENDPOINT    approved endpoint for the clean-directory acceptance (parity)

--input is a checkpoint directory (fetch-checkpoint output, or a verified local DB packed with "data checkpoint pack").
parity --source checkpoint requires --pages-manifest: site-manifest.json of the Pages site built from the same checkpoint.
successor-check --archive is backups/pre-cutover-local-<ts>/ (database/ in checkpoint format, reviewed-inputs/<snapshot>/<override file>);
it exits 0 only when the local database is a same-origin successor of the checkpoint (docs/sqlite-successor-rules.md).`;

export type LegacyCommand =
  | { kind: "help" }
  | { kind: "fetch-checkpoint"; out: string; id?: string }
  | { kind: "import-postgres"; source: LegacySource; input: string; out: string; allowlist?: string; archivalSnapshot?: string }
  | { kind: "parity"; source: LegacySource; imported: string; reviewed?: string; pagesManifest?: string; allowlist?: string; report?: string }
  | { kind: "successor-check"; checkpoint: string; archive: string; report?: string }
  | { kind: "site-download"; id: string; out: string }
  | { kind: "site-verify"; directory: string };

function parseFlags(args: readonly string[], valued: readonly string[], booleans: readonly string[] = []): Map<string, string> {
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index]!;
    if (values.has(flag)) throw new Error(`Duplicate option ${flag}.`);
    if (booleans.includes(flag)) { values.set(flag, "true"); continue; }
    if (!valued.includes(flag)) throw new Error(`Unknown option ${flag}.`);
    const value = args[index + 1];
    if (value === undefined || !value.trim() || value.startsWith("--")) throw new Error(`Missing value for ${flag}.`);
    values.set(flag, value);
    index += 1;
  }
  return values;
}

function required(values: Map<string, string>, flag: string, command: string): string {
  const value = values.get(flag);
  if (value === undefined) throw new Error(`${command} requires ${flag}.`);
  return value;
}

function source(values: Map<string, string>, command: string): LegacySource {
  const value = required(values, "--source", command);
  if (value !== "checkpoint" && value !== "local") throw new Error(`${command} --source must be checkpoint or local.`);
  return value;
}

const optional = <K extends string>(key: K, value: string | undefined): { [P in K]?: string } => (value === undefined ? {} : { [key]: value }) as { [P in K]?: string };

export function parseLegacyCommand(argv: readonly string[]): LegacyCommand {
  const [command, ...args] = argv;
  if (command === undefined || command === "--help" || command === "-h") return { kind: "help" };
  if (command === "fetch-checkpoint") {
    const values = parseFlags(args, ["--out", "--id"]);
    return { kind: "fetch-checkpoint", out: required(values, "--out", command), ...optional("id", values.get("--id")) };
  }
  if (command === "import-postgres") {
    const values = parseFlags(args, ["--source", "--input", "--out", "--allowlist", "--archival-snapshot"], ["--gen-4"]);
    if (values.has("--gen-4") && values.has("--archival-snapshot")) throw new Error("import-postgres accepts --gen-4 or --archival-snapshot, not both.");
    const archivalSnapshot = values.has("--gen-4") ? pinnedReviewedSnapshot : values.get("--archival-snapshot");
    return {
      kind: "import-postgres", source: source(values, command), input: required(values, "--input", command), out: required(values, "--out", command),
      ...optional("allowlist", values.get("--allowlist")), ...optional("archivalSnapshot", archivalSnapshot),
    };
  }
  if (command === "parity") {
    const values = parseFlags(args, ["--source", "--imported", "--reviewed", "--pages-manifest", "--allowlist", "--report"]);
    const parsed = source(values, command);
    if (parsed === "checkpoint" && !values.has("--pages-manifest")) throw new Error("parity --source checkpoint requires --pages-manifest.");
    if (parsed === "local" && values.has("--pages-manifest")) throw new Error("parity --source local compares with the legacy export, not Pages; omit --pages-manifest.");
    return {
      kind: "parity", source: parsed, imported: required(values, "--imported", command),
      ...optional("reviewed", values.get("--reviewed")), ...optional("pagesManifest", values.get("--pages-manifest")),
      ...optional("allowlist", values.get("--allowlist")), ...optional("report", values.get("--report")),
    };
  }
  if (command === "successor-check") {
    const values = parseFlags(args, ["--checkpoint", "--archive", "--report"]);
    return { kind: "successor-check", checkpoint: required(values, "--checkpoint", command), archive: required(values, "--archive", command), ...optional("report", values.get("--report")) };
  }
  if (command === "site-download") {
    const values = parseFlags(args, ["--id", "--out", "--verify"]);
    if (values.has("--verify")) {
      if (values.size !== 1) throw new Error("site-download --verify does not accept other options.");
      return { kind: "site-verify", directory: values.get("--verify")! };
    }
    return { kind: "site-download", id: required(values, "--id", command), out: required(values, "--out", command) };
  }
  throw new Error(`Unknown legacy command: ${command}.`);
}

function requiredEnv(env: LegacyEnvironment, name: string, purpose: string): string {
  const value = env[name];
  if (!value?.trim()) throw new Error(`${name} is required to ${purpose}.`);
  return value;
}

/** 回傳指令輸出；status 不是成功時以非 0 結束。 */
export async function runLegacyCli(argv: readonly string[], env: LegacyEnvironment = process.env): Promise<{ output: unknown; ok: boolean }> {
  const command = parseLegacyCommand(argv);
  switch (command.kind) {
    case "help":
      return { output: legacyUsage, ok: true };
    case "fetch-checkpoint":
      return { output: await fetchCheckpoint({ releaseStore: createLegacyReleaseStore(env, "fetch a checkpoint"), directory: command.out, ...optional("id", command.id) }), ok: true };
    case "site-download":
      return { output: await downloadArchivedSite({ releaseStore: createLegacyReleaseStore(env, "download an archived site"), tag: command.id, directory: command.out }), ok: true };
    case "site-verify":
      return { output: await verifyArchivedSite(command.directory), ok: true };
    case "import-postgres": {
      const report = await importPostgres({
        source: command.source, input: command.input, out: command.out, databaseUrl: requiredEnv(env, "DATABASE_URL", "restore the legacy dump"),
        releaseStore: () => createLegacyReleaseStore(env, "recover missing reviewed media from the private media Release"),
        ...optional("allowlistPath", command.allowlist), ...optional("archivalSnapshot", command.archivalSnapshot),
      });
      return { output: report, ok: report.status === "imported" };
    }
    case "parity": {
      const report = await runParity({
        source: command.source, imported: command.imported, databaseUrl: requiredEnv(env, "DATABASE_URL", "compare with the legacy PostgreSQL path"),
        leaguepediaEndpoint: LeaguepediaEndpointSchema.parse(requiredEnv(env, "LEAGUEPEDIA_ENDPOINT", "run the clean-directory acceptance")),
        ...optional("reviewed", command.reviewed), ...optional("pagesManifest", command.pagesManifest), ...optional("allowlistPath", command.allowlist),
      });
      if (command.report !== undefined) await writeFile(resolve(command.report), `${JSON.stringify(report, null, 2)}\n`, { flag: "wx" });
      return { output: report, ok: report.status === "passed" };
    }
    case "successor-check": {
      const checkpointUrl = requiredEnv(env, "DATABASE_URL", "restore the checkpoint dump");
      const localUrl = requiredEnv(env, "SUCCESSOR_DATABASE_URL", "restore the archived local dump");
      const report = await runSuccessorCheck({
        checkpoint: command.checkpoint, archive: command.archive,
        loadDatabase: (side, pack) => loadSuccessorDatabase(side === "checkpoint" ? checkpointUrl : localUrl, pack),
      });
      if (command.report !== undefined) await writeFile(resolve(command.report), `${JSON.stringify(report, null, 2)}\n`, { flag: "wx" });
      return { output: report, ok: report.verdict === "successor" };
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runLegacyCli(process.argv.slice(2)).then(({ output, ok }) => {
    console.log(typeof output === "string" ? output : JSON.stringify(output));
    if (!ok) process.exitCode = 1;
  }).catch((error: unknown) => {
    console.error(error instanceof Error ? `${error.name}: ${error.message}` : error);
    process.exitCode = 1;
  });
}
