// archival acceptance 的輸入解析（P1 計畫任務 8a、R-DATA-43）：只讀 CLI 實際用到的參數，不讀任何 PostgreSQL 設定。
// - synthetic（不帶參數）：repo 內的 fixture，endpoint 與上限取自 fixture.json，不讀 LEAGUEPEDIA_*。
// - gen-4（帶 --canonical）：維運者提供的 SQLite 檔與物件目錄。
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { LeaguepediaEndpointSchema } from "@riftversus/sync";
import { z } from "zod";

const pinnedSnapshot = fileURLToPath(new URL("../../../data/acceptance/leaguepedia-t1-lpl-worlds-bo5.json", import.meta.url));
export const syntheticFixtureDirectory = fileURLToPath(new URL("../../../data/fixtures/archival-gen4-synthetic", import.meta.url));

const maxBytes = z.number().int().positive().max(500_000_000);
// 範圍與預設值同 @riftversus/sync 設定的 LEAGUEPEDIA_MAX_BYTES
const MaxBytesEnvironmentSchema = z.coerce.number().int().positive().max(500_000_000).default(100_000_000);
// files 是 fixture 的完整性清單，由測試核對；執行時不比對，讓內容錯誤由驗收規則本身指出
const FixtureSchema = z.object({
  approvedLeaguepediaEndpoint: LeaguepediaEndpointSchema,
  maxRawObjectBytes: maxBytes,
  files: z.record(z.string(), z.string().regex(/^[a-f0-9]{64}$/u)),
}).strict();

interface CommonConfig {
  objectsDirectory: string;
  snapshotPath: string;
  approvedLeaguepediaEndpoint: string;
  maxRawObjectBytes: number;
}

export type ArchivalAcceptanceConfig =
  | CommonConfig & { kind: "synthetic"; rowsPath: string }
  | CommonConfig & { kind: "gen-4"; canonicalPath: string };

const flags = ["--canonical", "--objects", "--snapshot"] as const;
type Flag = (typeof flags)[number];

function parseArguments(argv: readonly string[]): Map<Flag, string> {
  const values = new Map<Flag, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const flag = flags.find((item) => item === argv[index]);
    if (flag === undefined) throw new Error(`Unknown acceptance argument: ${argv[index]}.`);
    const value = argv[index + 1];
    if (value === undefined || !value.trim() || value.startsWith("--")) throw new Error(`Missing value for ${flag}.`);
    if (values.has(flag)) throw new Error(`Duplicate acceptance argument: ${flag}.`);
    values.set(flag, resolve(value));
  }
  return values;
}

export async function loadArchivalAcceptanceConfig(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  fixtureDirectory: string = syntheticFixtureDirectory,
): Promise<ArchivalAcceptanceConfig> {
  const values = parseArguments(argv);
  if (values.size === 0) {
    const fixture = FixtureSchema.parse(JSON.parse(await readFile(join(fixtureDirectory, "fixture.json"), "utf8")));
    return {
      kind: "synthetic",
      rowsPath: join(fixtureDirectory, "canonical-rows.json"),
      objectsDirectory: join(fixtureDirectory, "objects"),
      snapshotPath: join(fixtureDirectory, "reviewed-snapshot.json"),
      approvedLeaguepediaEndpoint: fixture.approvedLeaguepediaEndpoint,
      maxRawObjectBytes: fixture.maxRawObjectBytes,
    };
  }
  const canonicalPath = values.get("--canonical");
  const objectsDirectory = values.get("--objects");
  if (canonicalPath === undefined || objectsDirectory === undefined) throw new Error("Archival acceptance of a converted checkpoint requires both --canonical and --objects.");
  if (!env.LEAGUEPEDIA_ENDPOINT) throw new Error("LEAGUEPEDIA_ENDPOINT is required with --canonical.");
  return {
    kind: "gen-4",
    canonicalPath,
    objectsDirectory,
    snapshotPath: values.get("--snapshot") ?? pinnedSnapshot,
    approvedLeaguepediaEndpoint: LeaguepediaEndpointSchema.parse(env.LEAGUEPEDIA_ENDPOINT),
    maxRawObjectBytes: MaxBytesEnvironmentSchema.parse(env.LEAGUEPEDIA_MAX_BYTES),
  };
}
