// 讓 import-postgres 停在「已檢查 --out 不存在」之後、取得輸出目錄之前：allowlist 指向 FIFO，
// 讀取端在寫入端寫入並關閉前不會完成。只供需要固定並行順序的測試使用。
import { execFileSync } from "node:child_process";
import { open } from "node:fs/promises";

export async function holdImportAtAllowlist<T>(
  fifo: string,
  start: (allowlistPath: string) => Promise<T>,
): Promise<{ release: () => Promise<{ value: T } | { error: unknown }> }> {
  execFileSync("mkfifo", [fifo]);
  const outcome = start(fifo).then((value) => ({ value }), (error: unknown) => ({ error }));
  // 寫入端在讀取端開啟 FIFO 後才開啟成功
  const writer = await open(fifo, "w");
  return {
    async release() {
      await writer.writeFile("[]");
      await writer.close();
      return outcome;
    },
  };
}
