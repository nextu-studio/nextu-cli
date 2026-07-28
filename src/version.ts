import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * CLI 版本號 —— 一律從 package.json 讀，**不要**在任何地方硬編。
 *
 * 為什麼要有這支模組：原本 index.ts 寫著 `const VERSION = "0.1.0"`，於是版本號有兩份真相。
 * 發佈 0.1.1 後實測 `npm i -g nextu-cli@0.1.1 && nextu --version` 仍印 `0.1.0`——已經漂了。
 * 使用者回報問題時講的版本是錯的，支援就從錯的前提開始查。
 *
 * 路徑在三種情境都成立，因為 `src/` 與 `dist/` 都在套件根的下一層：
 *   · dev（tsx 跑 src/index.ts）→ cli/src/../package.json
 *   · 建置後（node dist/index.js）→ cli/dist/../package.json
 *   · 發佈後（全域安裝）→ <pkgroot>/dist/../package.json
 * npm 打包一律含 package.json（不受 `files` 白名單影響），故發佈產物裡必定存在。
 *
 * 讀不到時回 "unknown" 而非 throw：版本號印不出來是小事，整支 CLI 用不了是大事。
 * 但 "unknown" 代表路徑解析壞了（例如有人改了 build 的 outDir），由單元測試盯住。
 */
export function resolveVersion(moduleUrl: string = import.meta.url): string {
  try {
    const pkgPath = join(dirname(fileURLToPath(moduleUrl)), "..", "package.json");
    const v = (JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: unknown }).version;
    return typeof v === "string" && v ? v : "unknown";
  } catch {
    return "unknown";
  }
}

export const VERSION: string = resolveVersion();
