// legacy 測試的 setup file：缺少 PG env 時直接失敗，不 describe.skip（P1 計畫任務 9 步驟 5）。
for (const name of ["CHECKPOINT_TEST_SOURCE_DATABASE_URL", "CHECKPOINT_TEST_TARGET_DATABASE_URL"] as const) {
  if (!process.env[name]?.trim()) throw new Error(`${name} is required for the legacy import and parity suites.`);
}
