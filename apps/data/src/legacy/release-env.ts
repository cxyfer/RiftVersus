// legacy 工具的 ReleaseStore 只從執行當下的 env 建立（R-DATA-40）：不讀檔案、不接受參數傳入 token。
import { createReleaseStore, type ReleaseStore } from "../release-store.js";

export type LegacyEnvironment = Readonly<Record<string, string | undefined>>;

export function createLegacyReleaseStore(env: LegacyEnvironment, purpose: string): ReleaseStore {
  const repository = env.DATA_REPOSITORY?.trim();
  const token = env.RIFTVERSUS_DATA_TOKEN?.trim();
  if (!repository) throw new Error(`DATA_REPOSITORY is required to ${purpose}.`);
  if (!token) throw new Error(`RIFTVERSUS_DATA_TOKEN is required to ${purpose}; inject it only for this run (docker compose run -e RIFTVERSUS_DATA_TOKEN ...).`);
  return createReleaseStore({ repository, token });
}
