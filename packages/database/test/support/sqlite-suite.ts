// SQLite suite 的共用 gate。node:sqlite 仍是 experimental（R-DATA-03），行為只在鎖定的
// Node 小版本上保證；P1 的 publish.yml 仍以浮動的 24.x 執行 pnpm test，其他小版本整組
// skip，避免舊發布路徑因此失敗。ci.yml 與本機證據在鎖定版本上執行，skipped 必須為 0。
import { readFileSync } from "node:fs";

import { describe } from "vitest";

export const pinnedNodeVersion = readFileSync(new URL("../../../../.node-version", import.meta.url), "utf8").trim();

const minorOf = (version: string) => version.split(".").slice(0, 2).join(".");

export const isPinnedNode = minorOf(process.versions.node) === minorOf(pinnedNodeVersion);

export const describeSqlite = isPinnedNode ? describe : describe.skip;
