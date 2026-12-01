// 以子行程執行 apps/data 的既有指令（與正式發布使用的指令相同）。env 一律明確組裝，不繼承呼叫端的
// DATABASE_URL、CANONICAL_SQLITE_PATH 或 token。
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const dataCli = fileURLToPath(new URL("../cli.js", import.meta.url));

export interface DataCommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
  /** stdout 最後一行可解析的 JSON */
  json: unknown;
}

export function runDataCommand(args: readonly string[], env: Record<string, string>): Promise<DataCommandResult> {
  const childEnv: Record<string, string> = { ...(process.env.PATH === undefined ? {} : { PATH: process.env.PATH }), NODE_NO_WARNINGS: "1", ...env };
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [dataCli, ...args], { env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => {
      let json: unknown = null;
      for (const line of stdout.trim().split("\n").reverse()) {
        try { json = JSON.parse(line); break; } catch { /* 不是 JSON 的輸出行 */ }
      }
      resolvePromise({ code, stdout, stderr, json });
    });
  });
}
