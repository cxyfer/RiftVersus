import { readFile } from "node:fs/promises";

import { describe, expect, it } from "vitest";

describe("root verification scripts", () => {
  it("runs root and every workspace unit suite without recursive self-invocation", async () => {
    const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")) as { scripts: Record<string, string> };
    expect(manifest.scripts.test).toBe("pnpm test:consumer && pnpm test:unit && pnpm test:workspace");
    expect(manifest.scripts["test:workspace"]).toContain("@riftversus/contracts");
    expect(manifest.scripts["test:workspace"]).toContain("@riftversus/domain");
    expect(manifest.scripts["test:workspace"]).toContain("@riftversus/database");
    expect(manifest.scripts["test:workspace"]).toContain("@riftversus/data");
    expect(manifest.scripts["test:workspace"]).toContain("@riftversus/sync");
    expect(manifest.scripts["test:workspace"]).toContain("@riftversus/web");
    expect(manifest.scripts["test:workspace"]).not.toMatch(/(?:^|&&\s*)pnpm test(?:\s|$)/u);
  });

  it("keeps CI on the pinned Node version so gated SQLite suites are not skipped there", async () => {
    const read = (path: string) => readFile(new URL(path, import.meta.url), "utf8");
    const pinned = (await read("../.node-version")).trim();
    const manifest = JSON.parse(await read("../package.json")) as { engines: { node: string } };
    expect(manifest.engines.node).toBe(`${pinned.split(".").slice(0, 2).join(".")}.x`);
    const versions = [...(await read("../.github/workflows/ci.yml")).matchAll(/node-version:\s*(\S+)/gu)].map((match) => match[1]);
    expect(versions.length).toBeGreaterThan(0);
    expect(new Set(versions)).toEqual(new Set([pinned]));
  });

  it("runs the real Playwright suite from the root e2e command", async () => {
    const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")) as { scripts: Record<string, string> };
    expect(manifest.scripts["test:e2e"]).toBe("pnpm --filter @riftversus/web test:e2e");
    expect(manifest.scripts["test:e2e"]).not.toContain("vitest");
  });
});
