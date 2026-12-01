import { describe, expect, it } from "vitest";

import integrationConfig from "../vitest.integration.config.js";
import legacyConfig from "../vitest.legacy.config.js";

describe("integration test harness", () => {
  it("serializes schema-isolated files around Kysely's database-global migration lock", () => {
    expect(integrationConfig.test?.fileParallelism).toBe(false);
  });

  it("serializes the legacy suites that share the two checkpoint databases", () => {
    expect(legacyConfig.test?.fileParallelism).toBe(false);
    expect(legacyConfig.test?.include).toEqual(["apps/data/test/legacy-*.integration.test.ts"]);
  });

  it("leaves the legacy import and parity suites to the legacy config", () => {
    expect(integrationConfig.test?.exclude).toContain("apps/data/test/legacy-*.integration.test.ts");
  });
});
