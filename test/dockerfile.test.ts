// Dockerfile 與 .dockerignore 的靜態守門：本機秘密不得進入 build context 或 image，非 root 的工作目錄必須可寫。
// 實際 build 的驗證不在 unit 測試範圍。
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "..");
const read = (file: string) => readFile(resolve(root, file), "utf8");

/** .dockerignore 的比對（本 repo 用到的語法：`**\/`、`*`、`!`）：最後符合的規則生效，目錄符合時含其內容。 */
function ignored(rules: string, path: string): boolean {
  let result = false;
  for (const line of rules.split("\n").map((value) => value.trim()).filter((value) => value !== "" && !value.startsWith("#"))) {
    const negated = line.startsWith("!");
    const source = (negated ? line.slice(1) : line).split("**/").map((part) => part.replace(/[.+?^${}()|[\]\\]/gu, "\\$&").replaceAll("*", "[^/]*")).join("(?:.*/)?");
    if (new RegExp(`^${source}(?:/.*)?$`, "u").test(path)) result = !negated;
  }
  return result;
}

/** COPY 指令的來源路徑（不含 --from 的跨 stage 複製）。 */
function copySources(dockerfile: string): string[] {
  return dockerfile.replace(/\\\n/gu, " ").split("\n").flatMap((line) => {
    const [instruction, ...args] = line.trim().split(/\s+/u);
    if (instruction?.toUpperCase() !== "COPY" && instruction?.toUpperCase() !== "ADD") return [];
    if (args.some((argument) => argument.startsWith("--from="))) return [];
    return args.filter((argument) => !argument.startsWith("--")).slice(0, -1);
  });
}

describe("container build inputs", () => {
  it("excludes local environment files at every depth from the build context", async () => {
    const rules = await read(".dockerignore");
    for (const directory of ["", "apps/data/", "apps/web/", "apps/data/src/legacy/", "packages/database/", "data/acceptance/", "data/fixtures/archival-gen4-synthetic/"]) {
      for (const name of [".env", ".env.local", ".env.production", ".env.development.local"]) {
        expect(ignored(rules, `${directory}${name}`), `${directory}${name}`).toBe(true);
      }
    }
    expect(ignored(rules, ".env.example")).toBe(false);
    expect(ignored(rules, "apps/data/src/legacy/cli.ts")).toBe(false);
  });

  it("copies only build and runtime inputs, never a whole workspace directory", async () => {
    const sources = copySources(await read("Dockerfile"));
    const allowed = [
      /^(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|tsconfig\.base\.json)$/u,
      /^(?:apps|packages)\/[a-z-]+\/(?:package\.json|tsconfig\.json|src)$/u,
      /^data\/acceptance\/[a-z0-9-]+\.json$/u,
      /^data\/fixtures\/archival-gen4-synthetic$/u,
    ];
    expect(sources.filter((source) => !allowed.some((pattern) => pattern.test(source)))).toEqual([]);
    expect(sources).toContain("apps/data/src");
  });

  it("creates a node-owned /work before dropping root", async () => {
    const dockerfile = await read("Dockerfile");
    const created = dockerfile.indexOf("install -d -o node -g node /work");
    expect(created).toBeGreaterThan(-1);
    expect(created).toBeLessThan(dockerfile.indexOf("\nUSER node"));
  });
});
