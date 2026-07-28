import { describe, it, expect } from "vitest";
import { firstNonEmptyLine, pickLoginTokenSource, readAllStdin, readTokenFromStdin } from "./secretInput.js";

/** 把字串切成多個 chunk 餵進去，模擬真實 stdin 的分段到達。 */
async function* chunks(...parts: (string | Buffer)[]): AsyncIterable<Buffer | string> {
  for (const p of parts) yield p;
}

describe("pickLoginTokenSource（憑證從哪來）", () => {
  it("--token-stdin → stdin（CI 首選）", () => {
    expect(pickLoginTokenSource({ tokenStdin: true, isTTY: true })).toBe("stdin");
    expect(pickLoginTokenSource({ tokenStdin: true, isTTY: false })).toBe("stdin");
  });

  it("只給 --token → flag（相容保留）", () => {
    expect(pickLoginTokenSource({ tokenFlag: "t", tokenStdin: false, isTTY: true })).toBe("flag");
    expect(pickLoginTokenSource({ tokenFlag: "t", tokenStdin: false, isTTY: false })).toBe("flag");
  });

  it("兩個都給 → conflict（不猜，由呼叫端報錯）", () => {
    expect(pickLoginTokenSource({ tokenFlag: "t", tokenStdin: true, isTTY: true })).toBe("conflict");
  });

  it("什麼都沒給：TTY → 互動提示；非 TTY（管線）→ stdin", () => {
    expect(pickLoginTokenSource({ tokenStdin: false, isTTY: true })).toBe("prompt");
    expect(pickLoginTokenSource({ tokenStdin: false, isTTY: false })).toBe("stdin");
  });

  it("空白的 --token 不算給了（視同沒給）", () => {
    expect(pickLoginTokenSource({ tokenFlag: "   ", tokenStdin: false, isTTY: true })).toBe("prompt");
    expect(pickLoginTokenSource({ tokenFlag: "   ", tokenStdin: true, isTTY: true })).toBe("stdin");
  });
});

describe("firstNonEmptyLine", () => {
  it("取第一個非空行、去空白", () => {
    expect(firstNonEmptyLine("tok\n")).toBe("tok");
    expect(firstNonEmptyLine("\n\n  tok  \n其他\n")).toBe("tok");
    expect(firstNonEmptyLine("tok\r\n")).toBe("tok"); // Windows 換行
  });
  it("全空 → 空字串（呼叫端據此報錯）", () => {
    expect(firstNonEmptyLine("")).toBe("");
    expect(firstNonEmptyLine("\n \t \n")).toBe("");
  });
});

describe("readAllStdin / readTokenFromStdin", () => {
  it("跨 chunk 拼接（含 Buffer 與字串）", async () => {
    expect(await readAllStdin(chunks("ab", Buffer.from("cd"), "ef\n"))).toBe("abcdef\n");
  });

  it("多位元組字元被 chunk 切斷也不亂碼", async () => {
    const full = Buffer.from("測試\n", "utf8");
    const text = await readAllStdin(chunks(full.subarray(0, 4), full.subarray(4)));
    expect(text).toBe("測試\n");
  });

  it("讀 token：只取第一行，忽略後續內容", async () => {
    expect(await readTokenFromStdin(chunks("my-token\n垃圾\n"))).toBe("my-token");
  });

  it("空管線 → 空字串", async () => {
    expect(await readTokenFromStdin(chunks(""))).toBe("");
  });
});
