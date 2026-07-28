/**
 * 設定解析 —— 有效設定 = flag > 環境變數 > ~/.nextu/config.json > 預設。
 * token 是機密：POSIX 上 config 檔以 0600 寫入；Windows 上 mode 無效，改由
 * `hardenConfigFilePermissions()` 用 icacls 收緊（見下方說明）。
 */
import { readFile, writeFile, mkdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface NextuConfig {
  baseUrl?: string;
  token?: string;
}

export const DEFAULT_BASE_URL = "https://nextu.studio";
const CONFIG_DIR = join(homedir(), ".nextu");
const CONFIG_FILE = join(CONFIG_DIR, "config.json");

export function configPath(): string {
  return CONFIG_FILE;
}

export async function readConfigFile(): Promise<NextuConfig> {
  try {
    const raw = await readFile(CONFIG_FILE, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object") return parsed as NextuConfig;
  } catch {
    /* 檔案不存在 / 壞掉 → 視為空設定 */
  }
  return {};
}

export async function writeConfigFile(cfg: NextuConfig): Promise<string> {
  await mkdir(CONFIG_DIR, { recursive: true, mode: 0o700 });
  await writeFile(CONFIG_FILE, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  return CONFIG_FILE;
}

// ── 設定檔權限：Windows 上 0600 是空頭支票 ────────────────────────────────────
//
// `writeFile(..., { mode: 0o600 })` 與 `mkdir(..., { mode: 0o700 })` 在 Windows 上
// **完全沒有效果**（Node 只把 mode 映到唯讀旗標，NTFS ACL 一動也不動）→ ~/.nextu/config.json
// 會直接繼承使用者目錄的 ACL，同機其他帳號（含服務帳號 / 其他登入者）可能讀得到裡面的 token。
// 本專案主要開發環境就是 Windows，所以不能只留一句 JSDoc 說「0600」。
// 作法：Windows 上寫完檔案主動用 icacls 斷繼承並只留本人 Full Control；做不到就明確告知使用者。

/** icacls 的絕對路徑 —— 不靠 PATH 搜尋（Windows 的 CreateProcess 會先找目前目錄，可被同名執行檔劫持）。 */
export function icaclsPath(env: NodeJS.ProcessEnv = process.env): string {
  const root = (env.SystemRoot || env.windir || "C:\\Windows").trim() || "C:\\Windows";
  return `${root.replace(/[\\/]+$/, "")}\\System32\\icacls.exe`;
}

/** 目前帳號的 ACL 主體名稱（DOMAIN\\USER）。抓不到 → null（呼叫端改為警告）。 */
export function aclUserName(env: NodeJS.ProcessEnv = process.env): string | null {
  const user = (env.USERNAME || "").trim();
  if (!user) return null;
  const domain = (env.USERDOMAIN || "").trim();
  return domain ? `${domain}\\${user}` : user;
}

/** icacls 參數：斷掉繼承（/inheritance:r）＋只授予本人完全控制（/grant:r）。以陣列傳入、不經 shell。 */
export function buildIcaclsArgs(file: string, user: string): string[] {
  return [file, "/inheritance:r", "/grant:r", `${user}:F`];
}

export interface PermissionNote {
  /** 檔案是否確實已收緊到「僅本人可讀」。false = 需要使用者自己處理。 */
  hardened: boolean;
  /** 給使用者看的一行說明（login 會印出來）。 */
  note: string;
}

/**
 * 寫檔後收緊權限。POSIX 靠 writeFile 的 0600 即可；Windows 走 icacls。
 * platform / env / runner 皆可注入，便於單測（不真的去動使用者機器的 ACL）。
 */
export async function hardenConfigFilePermissions(
  file: string = CONFIG_FILE,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  runner: (exe: string, args: string[]) => Promise<void> = async (exe, args) => {
    await execFileAsync(exe, args, { timeout: 10_000, windowsHide: true });
  },
): Promise<PermissionNote> {
  if (platform !== "win32") {
    return { hardened: true, note: "檔案權限：0600（僅本人可讀寫）。" };
  }
  const user = aclUserName(env);
  if (!user) {
    return {
      hardened: false,
      note: `⚠️ Windows 上 0600 檔案權限無效，且讀不到 %USERNAME% 無法自動收緊 ACL。請自行執行：icacls "${file}" /inheritance:r /grant:r "%USERNAME%":F`,
    };
  }
  try {
    await runner(icaclsPath(env), buildIcaclsArgs(file, user));
    return { hardened: true, note: `檔案權限：已用 icacls 斷繼承並只授權 ${user}（Windows 不支援 0600）。` };
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    return {
      hardened: false,
      note: `⚠️ Windows 上 0600 檔案權限無效，且自動收緊 ACL 失敗（${reason}）。token 目前沿用家目錄權限，同機其他帳號可能讀得到。請自行執行：icacls "${file}" /inheritance:r /grant:r "${user}":F`,
    };
  }
}

export async function clearConfigFile(): Promise<boolean> {
  try {
    await rm(CONFIG_FILE);
    return true;
  } catch {
    return false;
  }
}

type Source = "flag" | "env" | "config" | "default" | "none";

export interface ResolvedConfig {
  baseUrl: string;
  token: string;
  tokenSource: Source;
  baseUrlSource: Source;
  /** 設定解析過程中要提醒使用者的事（由 index.ts 印到 stderr）。 */
  warnings: string[];
}

/**
 * ⛔ `MCP_API_TOKEN` **不是**本 CLI 的 token 來源。
 *
 * 那個環境變數屬於伺服器端的部署設定，代表站台層級的服務身分，不是任何人的個人 token。
 * 若把它列為 CLI 的來源，只要機器的 shell 曾匯出過伺服器設定，`nextu` 就會**靜默**
 * 改用它、還蓋掉使用者已登入的個人 PAT——使用者以為在用自己的身分，實際上不是，
 * 且完全沒有提示。伺服器端的身分不該滲進使用者工具。
 *
 * 個人 token 請用 `nextu login`（存 ~/.nextu/config.json）或 `NEXTU_API_TOKEN`。
 * 這裡只保留「偵測到就明講」——不採用、但也不要讓使用者對著 401 猜半天。
 */
const SERVER_SHARED_TOKEN_ENV = "MCP_API_TOKEN";

/** 解析有效設定。env 與 fileCfg 由呼叫端注入（利於單測）。 */
export function resolveConfig(
  flags: { url?: string; token?: string },
  env: NodeJS.ProcessEnv,
  fileCfg: NextuConfig,
): ResolvedConfig {
  let baseUrl = DEFAULT_BASE_URL;
  let baseUrlSource: Source = "default";
  if (fileCfg.baseUrl && fileCfg.baseUrl.trim()) {
    baseUrl = fileCfg.baseUrl.trim();
    baseUrlSource = "config";
  }
  const envUrl = (env.NEXTU_BASE_URL || "").trim();
  if (envUrl) {
    baseUrl = envUrl;
    baseUrlSource = "env";
  }
  if (flags.url && flags.url.trim()) {
    baseUrl = flags.url.trim();
    baseUrlSource = "flag";
  }
  baseUrl = baseUrl.replace(/\/+$/, "");

  let token = "";
  let tokenSource: Source = "none";
  if (fileCfg.token && fileCfg.token.trim()) {
    token = fileCfg.token.trim();
    tokenSource = "config";
  }
  const envToken = (env.NEXTU_API_TOKEN || "").trim();
  if (envToken) {
    token = envToken;
    tokenSource = "env";
  }
  if (flags.token && flags.token.trim()) {
    token = flags.token.trim();
    tokenSource = "flag";
  }

  const warnings: string[] = [];
  if ((env[SERVER_SHARED_TOKEN_ENV] || "").trim()) {
    warnings.push(
      `偵測到環境變數 ${SERVER_SHARED_TOKEN_ENV}——那是伺服器端的服務身分（權限遠大於個人帳號），不是你的個人 token，本 CLI 一律忽略它。要用個人身分請執行 \`nextu login\`，或改設 NEXTU_API_TOKEN。`,
    );
  }

  return { baseUrl, token, tokenSource, baseUrlSource, warnings };
}

/** 遮罩 token 顯示（只露前 6 後 4）。 */
export function maskToken(token: string): string {
  if (!token) return "（未設定）";
  if (token.length <= 12) return "***";
  return `${token.slice(0, 6)}…${token.slice(-4)}`;
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/**
 * 是否允許「把存取 token 送往這個 baseUrl」。這是防 token 外洩的守門：
 * `--url` / NEXTU_BASE_URL 可指向任意主機，但存取 token 只該送往可信主機。
 *   • 本機（localhost/127.0.0.1/[::1]）：任何 scheme（dev 用 http://localhost:3000）。
 *   • 其他主機：必須 https（禁明文送 token），且 host 為 nextu.studio / *.nextu.studio，
 *     或明示列入環境變數 NEXTU_ALLOWED_HOSTS（逗號分隔，供自架正式網域）。
 */
export function isTokenHostAllowed(baseUrl: string, env: NodeJS.ProcessEnv = process.env): boolean {
  let u: URL;
  try {
    u = new URL(baseUrl);
  } catch {
    return false;
  }
  const host = u.hostname.toLowerCase();
  if (LOCAL_HOSTS.has(host)) return true; // 本機任何 scheme
  if (u.protocol !== "https:") return false; // 非本機一律要 https（避免明文外洩）
  if (host === "nextu.studio" || host.endsWith(".nextu.studio")) return true;
  const extra = (env.NEXTU_ALLOWED_HOSTS || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return extra.includes(host);
}
