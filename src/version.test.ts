import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveVersion, VERSION } from "./version.js";

const pkg = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8"),
) as { version: string };

describe("版本號單一真相（不得硬編）", () => {
  it("VERSION 等於 package.json 的 version", () => {
    expect(VERSION).toBe(pkg.version);
  });

  // 這條才是重點：路徑解析壞掉時 resolveVersion 會靜默回 "unknown"（刻意不 throw，
  // 免得版本號印不出來就讓整支 CLI 掛掉）。沒有這條斷言，那個靜默失敗不會有人發現。
  it("解析得到真實版本，不是 fallback 的 unknown", () => {
    expect(VERSION).not.toBe("unknown");
    expect(VERSION).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("路徑解析不到 package.json 時回 unknown 而非拋錯", () => {
    // 假裝模組被放在一個上層沒有 package.json 的地方。
    expect(resolveVersion("file:///nonexistent-dir-xyz/deep/mod.js")).toBe("unknown");
  });
});
