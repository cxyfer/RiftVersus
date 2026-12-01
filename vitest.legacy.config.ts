import { defineConfig } from "vitest/config";

// legacy 匯入與 parity（P1 計畫任務 9）：只在 legacy 證據與 CI 的 legacy job 執行，P5 整組移除。
// 兩個 CHECKPOINT_TEST_* DB 與 postgres-checkpoint integration 共用，檔案之間必須序列化。
// env 檢查放在 setup file：本檔會被 unit 測試匯入，不能在頂層讀取 env。
export default defineConfig({
  test: {
    fileParallelism: false,
    include: ["apps/data/test/legacy-*.integration.test.ts"],
    setupFiles: ["apps/data/test/support/legacy-env.ts"],
    testTimeout: 600_000,
    hookTimeout: 600_000,
  },
});
