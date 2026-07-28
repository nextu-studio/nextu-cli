import { describe, it, expect } from "vitest";
import {
  resolveConfig,
  maskToken,
  DEFAULT_BASE_URL,
  isTokenHostAllowed,
  icaclsPath,
  aclUserName,
  buildIcaclsArgs,
  hardenConfigFilePermissions,
} from "./config.js";

const env = (o: Record<string, string>) => o as unknown as NodeJS.ProcessEnv;

describe("resolveConfig 優先序 flag > env > config > default", () => {
  it("全空 → 預設", () => {
    const r = resolveConfig({}, env({}), {});
    expect(r.baseUrl).toBe(DEFAULT_BASE_URL);
    expect(r.token).toBe("");
    expect(r.baseUrlSource).toBe("default");
    expect(r.tokenSource).toBe("none");
  });

  it("config 檔提供", () => {
    const r = resolveConfig({}, env({}), { baseUrl: "https://c.example", token: "ct" });
    expect(r.baseUrl).toBe("https://c.example");
    expect(r.token).toBe("ct");
    expect(r.baseUrlSource).toBe("config");
    expect(r.tokenSource).toBe("config");
  });

  it("env 蓋過 config", () => {
    const r = resolveConfig(
      {},
      env({ NEXTU_BASE_URL: "https://e.example", NEXTU_API_TOKEN: "et" }),
      { baseUrl: "https://c", token: "ct" },
    );
    expect(r.baseUrl).toBe("https://e.example");
    expect(r.token).toBe("et");
    expect(r.baseUrlSource).toBe("env");
    expect(r.tokenSource).toBe("env");
  });

  it("flag 蓋過所有；baseUrl 去尾斜線", () => {
    const r = resolveConfig({ url: "https://f.example/", token: "ft" }, env({ NEXTU_API_TOKEN: "et" }), { token: "ct" });
    expect(r.baseUrl).toBe("https://f.example");
    expect(r.token).toBe("ft");
    expect(r.tokenSource).toBe("flag");
  });

  // MCP_API_TOKEN 屬於伺服器端設定，不是使用者的個人 token → 不採用，只警告。
  it("MCP_API_TOKEN 不是 token 來源，只發警告", () => {
    const r = resolveConfig({}, env({ MCP_API_TOKEN: "server-side-value" }), {});
    expect(r.token).toBe("");
    expect(r.tokenSource).toBe("none");
    expect(r.warnings.join()).toContain("MCP_API_TOKEN");
  });

  it("MCP_API_TOKEN 不會蓋掉已登入的個人 PAT", () => {
    const r = resolveConfig({}, env({ MCP_API_TOKEN: "server-side-value" }), { token: "my-pat" });
    expect(r.token).toBe("my-pat");
    expect(r.tokenSource).toBe("config");
    expect(r.warnings).toHaveLength(1);
  });

  it("NEXTU_API_TOKEN 仍是合法 env 來源，且不觸發警告", () => {
    const r = resolveConfig({}, env({ NEXTU_API_TOKEN: "et" }), { token: "ct" });
    expect(r.token).toBe("et");
    expect(r.tokenSource).toBe("env");
    expect(r.warnings).toEqual([]);
  });

  it("兩個都設：仍只採用 NEXTU_API_TOKEN，並警告共用 token 被忽略", () => {
    const r = resolveConfig({}, env({ NEXTU_API_TOKEN: "mine", MCP_API_TOKEN: "server-side-value" }), {});
    expect(r.token).toBe("mine");
    expect(r.warnings.join()).toContain("忽略");
  });

  it("空字串的 MCP_API_TOKEN 不算設定，不發警告", () => {
    expect(resolveConfig({}, env({ MCP_API_TOKEN: "   " }), {}).warnings).toEqual([]);
  });
});

describe("maskToken", () => {
  it("遮罩顯示", () => {
    expect(maskToken("")).toContain("未設定");
    expect(maskToken("short")).toBe("***");
    expect(maskToken("abcdef1234567890")).toBe("abcdef…7890");
  });
});

describe("isTokenHostAllowed（token 只送可信主機）", () => {
  it("本機任何 scheme 皆可（dev）", () => {
    expect(isTokenHostAllowed("http://localhost:3000", env({}))).toBe(true);
    expect(isTokenHostAllowed("http://127.0.0.1:3000", env({}))).toBe(true);
  });

  it("nextu.studio / 子網域須 https", () => {
    expect(isTokenHostAllowed("https://nextu.studio", env({}))).toBe(true);
    expect(isTokenHostAllowed("https://api.nextu.studio", env({}))).toBe(true);
    expect(isTokenHostAllowed("http://nextu.studio", env({}))).toBe(false); // 明文拒絕
  });

  it("任意主機拒絕，除非 https + 列入 NEXTU_ALLOWED_HOSTS", () => {
    expect(isTokenHostAllowed("https://evil.example", env({}))).toBe(false);
    expect(isTokenHostAllowed("http://evil.example", env({}))).toBe(false);
    expect(isTokenHostAllowed("https://my.host", env({ NEXTU_ALLOWED_HOSTS: "my.host" }))).toBe(true);
    expect(isTokenHostAllowed("http://my.host", env({ NEXTU_ALLOWED_HOSTS: "my.host" }))).toBe(false); // 仍要 https
  });

  it("壞 URL → false", () => {
    expect(isTokenHostAllowed("not a url", env({}))).toBe(false);
  });

  it("後綴混淆擋掉（比對含點界）", () => {
    expect(isTokenHostAllowed("https://nextu.studio.evil.com", env({}))).toBe(false);
    expect(isTokenHostAllowed("https://xnextu.studio", env({}))).toBe(false);
    expect(isTokenHostAllowed("https://nextu.studio@evil.com/", env({}))).toBe(false);
  });
});

// ── Windows 上 0600/0700 是空頭支票 ──────────────────────────────────────────

describe("設定檔權限收緊（Windows ACL）", () => {
  const env = (o: Record<string, string> = {}) => o as unknown as NodeJS.ProcessEnv;

  it("非 Windows：靠 writeFile 的 0600，不呼叫外部程式", async () => {
    let called = false;
    const r = await hardenConfigFilePermissions("/home/me/.nextu/config.json", "linux", env(), async () => {
      called = true;
    });
    expect(r.hardened).toBe(true);
    expect(called).toBe(false);
    expect(r.note).toContain("0600");
  });

  it("Windows：呼叫 icacls 斷繼承並只授權本人", async () => {
    const calls: { exe: string; args: string[] }[] = [];
    const r = await hardenConfigFilePermissions(
      "C:\\Users\\me\\.nextu\\config.json",
      "win32",
      env({ SystemRoot: "C:\\Windows", USERNAME: "me", USERDOMAIN: "LAPTOP" }),
      async (exe: string, args: string[]) => {
        calls.push({ exe, args });
      },
    );
    expect(r.hardened).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].exe).toBe("C:\\Windows\\System32\\icacls.exe");
    expect(calls[0].args).toEqual([
      "C:\\Users\\me\\.nextu\\config.json",
      "/inheritance:r",
      "/grant:r",
      "LAPTOP\\me:F",
    ]);
  });

  it("Windows：icacls 失敗 → 明確警告使用者（不假裝已保護）", async () => {
    const r = await hardenConfigFilePermissions(
      "C:\\Users\\me\\.nextu\\config.json",
      "win32",
      env({ USERNAME: "me" }),
      async () => {
        throw new Error("Access is denied");
      },
    );
    expect(r.hardened).toBe(false);
    expect(r.note).toContain("Access is denied");
    expect(r.note).toContain("icacls");
  });

  it("Windows：抓不到 %USERNAME% → 不執行、明確警告", async () => {
    let called = false;
    const r = await hardenConfigFilePermissions("C:\\x\\config.json", "win32", env(), async () => {
      called = true;
    });
    expect(called).toBe(false);
    expect(r.hardened).toBe(false);
    expect(r.note).toContain("0600 檔案權限無效");
  });

  it("icaclsPath 用絕對路徑（不靠 PATH 搜尋，避免同名執行檔劫持）", () => {
    expect(icaclsPath(env({ SystemRoot: "D:\\Win" }))).toBe("D:\\Win\\System32\\icacls.exe");
    expect(icaclsPath(env({ windir: "D:\\Win\\" }))).toBe("D:\\Win\\System32\\icacls.exe");
    expect(icaclsPath(env())).toBe("C:\\Windows\\System32\\icacls.exe");
  });

  it("aclUserName：有網域帶網域、無網域只帶帳號、沒帳號回 null", () => {
    expect(aclUserName(env({ USERNAME: "me", USERDOMAIN: "LAPTOP" }))).toBe("LAPTOP\\me");
    expect(aclUserName(env({ USERNAME: "me" }))).toBe("me");
    expect(aclUserName(env({ USERNAME: "  " }))).toBeNull();
    expect(aclUserName(env())).toBeNull();
  });

  it("buildIcaclsArgs：以陣列傳參（不經 shell，帳號含空白也安全）", () => {
    expect(buildIcaclsArgs("C:\\a b\\config.json", "DOM\\First Last")).toEqual([
      "C:\\a b\\config.json",
      "/inheritance:r",
      "/grant:r",
      "DOM\\First Last:F",
    ]);
  });
});
