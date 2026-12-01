import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const source = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  resolve: {
    // Vite 的字串 alias 以前綴比對，子路徑會被改寫；一律精確比對
    alias: [
      { find: /^@riftversus\/database\/sqlite$/, replacement: source("./packages/database/src/sqlite/index.ts") },
      { find: /^@riftversus\/contracts$/, replacement: source("./packages/contracts/src/index.ts") },
      { find: /^@riftversus\/domain$/, replacement: source("./packages/domain/src/index.ts") },
      { find: /^@riftversus\/database$/, replacement: source("./packages/database/src/index.ts") },
      { find: /^@riftversus\/sync$/, replacement: source("./packages/sync/src/index.ts") },
    ],
  },
  test: {
    exclude: ["test/**/*.integration.test.ts"],
    include: ["test/**/*.test.ts"],
  },
});
