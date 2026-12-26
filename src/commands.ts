/**
 * 指令處理器 —— 每個對應一個既有 `/api/mcp/*`（或公開 /api/health）端點。薄殼、無商業邏輯。
 * 與 stdio MCP server 的差異：CLI **保留** `attach`（讀本機硬碟上傳）——本機圖進場天生是 CLI 的活。
 */
import { readFileSync } from "node:fs";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { apiGet, apiPost, apiPatch, type ApiOptions, type ApiResult } from "./http.js";
import {
  writeConfigFile,
  clearConfigFile,
  configPath,
  maskToken,
  isTokenHostAllowed,
  hardenConfigFilePermissions,
  type NextuConfig,
  type ResolvedConfig,
} from "./config.js";
import { pickLoginTokenSource, readTokenFromStdin, readAllStdin, promptHiddenToken } from "./secretInput.js";
import { strFlag, boolFlag, numFlag } from "./args.js";

export interface CmdResult {
  text: string;
  exitCode: number;
  /** --json 模式下輸出的原始資料（未設則 --json 回退印 text）。 */
  json?: unknown;
}

type Flags = Record<string, string | boolean>;
export type Handler = (positionals: string[], flags: Flags, rc: ResolvedConfig) => Promise<CmdResult>;

// ── 共用小工具 ────────────────────────────────────────────────────────────

function opts(rc: ResolvedConfig): ApiOptions {
  return { baseUrl: rc.baseUrl, token: rc.token };
}

function noToken(): CmdResult {
  return {
    text: "❌ 尚未登入。執行 `nextu login`（會提示你貼上 token，不回顯）；CI 用 `echo \"$TOKEN\" | nextu login --token-stdin`，或設環境變數 NEXTU_API_TOKEN。",
    exitCode: 1,
  };
}

function formatError(res: ApiResult): string {
  const d = (res.data ?? {}) as { error?: string; details?: string[] };
  if (res.status === 0) return `❌ ${d?.error ?? "無法連線到伺服器。"}`;
  if (res.status === 401) return "❌ 未授權（401）。token 不正確——重新執行 `nextu login`。";
  if (res.status === 403) return "❌ 禁止（403）。";
  if (res.status === 404) return "❌ 找不到（404）。用 `nextu projects` 確認專案 id。";
  if (res.status === 409) return "❌ 更新衝突（409），請再試一次。";
  if (res.status === 413) return "❌ 內容過大（413）。";
  if (res.status === 429) return `❌ ${d?.error ?? "已達上限"}（429）。`;
  if (res.status === 422 && Array.isArray(d?.details) && d.details.length > 0) {
    return `❌ 參數/格式不符：\n${d.details.map((x) => `  · ${x}`).join("\n")}\n（用 \`nextu options\` 查合法值）`;
  }
  // 503 有兩種：端點未啟用、以及「暫時無法確認帳號狀態」（伺服器 fail-closed）。
  // 有伺服器訊息就照實轉述，別一律歸因到同一個猜測。
  if (res.status === 503)
    return d?.error
      ? `❌ ${d.error}（503）`
      : "❌ 該站的 API 端點目前未啟用（503）。這是站台端的設定，與你的 token 無關；請稍後再試或聯絡站台管理者。";
  if (d?.error) return `❌ ${d.error}（HTTP ${res.status}）`;
  return `❌ 失敗（HTTP ${res.status}）`;
}

function fmtTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "?";
  try {
    return new Date(ms).toISOString().replace("T", " ").slice(0, 16) + " UTC";
  } catch {
    return String(ms);
  }
}

/**
 * 摘要 data 的單一頂層鍵。
 *
 * 短純量（boolean / number / ≤40 字的字串）**直接印值**——設定類欄位（videoModel、musicProvider、
 * imageResolution…）全都落在這個範圍。只印型別等於讀不回來，agent 只能靠 plan_pipeline 的價格
 * 反推自己設了什麼，那既繞路又容易猜錯。長字串與陣列/物件仍只報規模，維持本函式的原意：
 * 不把整包 data 灌進上下文。
 *
 * ⚠️ 這不是安全邊界：GET /api/mcp/projects/{id} 本來就整包回傳 data，越權由該端點的
 * user_id 綁定擋下。此處只負責可讀性，不承擔保密職責。
 */
function describeVal(v: unknown): string {
  if (v === null) return "null";
  if (v === undefined) return "undefined";
  if (Array.isArray(v)) return `array(${v.length})`;
  if (typeof v === "object") return `object(${Object.keys(v as object).length} keys)`;
  if (typeof v === "boolean" || typeof v === "number") return String(v);
  if (typeof v === "string") return v.length <= 40 ? JSON.stringify(v) : `string(len ${v.length})`;
  return String(typeof v);
}

function summarizeData(data: unknown): string {
  if (data == null) return "（無內容 data）";
  let json = "";
  try {
    json = JSON.stringify(data);
  } catch {
    return "（data 無法序列化）";
  }
  const sizeKB = (Buffer.byteLength(json, "utf8") / 1024).toFixed(1);
  if (typeof data === "object" && !Array.isArray(data)) {
    const keys = Object.keys(data as Record<string, unknown>);
    const shown = keys.slice(0, 40);
    const lines = shown.map((k) => `    - ${k}: ${describeVal((data as Record<string, unknown>)[k])}`).join("\n");
    const more = keys.length > shown.length ? `\n    …（還有 ${keys.length - shown.length} 個鍵）` : "";
    return `data 約 ${sizeKB} KB，頂層 ${keys.length} 個鍵：\n${lines}${more}`;
  }
  return `data 約 ${sizeKB} KB`;
}

function mimeToExt(mime: string): string {
  if (/png/i.test(mime)) return "png";
  if (/jpe?g/i.test(mime)) return "jpg";
  if (/webp/i.test(mime)) return "webp";
  if (/gif/i.test(mime)) return "gif";
  return "img";
}

// stdin 讀取統一收在 secretInput.ts（login 的機密輸入與 save 的內容輸入共用同一份實作，
// 避免兩套 chunk 拼接邏輯各自漂移）。

// ── 認證 / 狀態 ──────────────────────────────────────────────────────────

const LOGIN_USAGE =
  "用法：nextu login [--token-stdin] [--url <baseUrl，預設 https://nextu.studio>]\n" +
  "  • 互動輸入（推薦）：nextu login            → 會提示你貼上 token（不回顯）\n" +
  "  • 管線 / CI（推薦）：echo \"$NEXTU_TOKEN\" | nextu login --token-stdin\n" +
  "  • 相容舊法（不建議）：nextu login --token <token>  ← token 會留在 shell history / ps / CI log";

const ARGV_TOKEN_WARNING =
  "⚠️ 以 --token 傳憑證會把它留在 shell history、`ps` 的命令列與 CI log 裡（刪設定檔也收不回來）。\n" +
  "   下次請改用：`nextu login`（互動輸入）或 `echo \"$TOKEN\" | nextu login --token-stdin`。";

const cmdLogin: Handler = async (_pos, flags, rc) => {
  const url = strFlag(flags, "url");
  const tokenFlag = strFlag(flags, "token");
  const source = pickLoginTokenSource({
    tokenFlag,
    tokenStdin: boolFlag(flags, "token-stdin") === true,
    isTTY: process.stdin.isTTY === true,
  });
  if (source === "conflict") {
    return { text: "❌ --token 與 --token-stdin 只能擇一。\n\n" + LOGIN_USAGE, exitCode: 1 };
  }
  // 憑證取得：flag（相容、會警告）/ stdin（管線）/ prompt（TTY，不回顯）。
  let token = "";
  const notices: string[] = [];
  if (source === "flag") {
    token = (tokenFlag ?? "").trim();
    // 走 stderr 而非 notices：notices 只會進 result.text，而 `--json` 模式不印 text
    // → 用 `--token --json` 的腳本（最可能把憑證寫死在 CI 設定裡的那群人）永遠看不到
    // 這則警告，正好漏掉最需要被提醒的對象。stderr 不污染 `--json` 的 stdout。
    process.stderr.write(ARGV_TOKEN_WARNING + "\n");
  } else if (source === "stdin") {
    token = await readTokenFromStdin();
  } else {
    token = await promptHiddenToken();
  }
  if (!token) {
    const why =
      source === "stdin"
        ? "❌ stdin 沒有讀到 token（管線是空的？）。\n\n"
        : source === "prompt"
          ? "❌ 沒有輸入 token。\n\n"
          : "";
    return { text: why + LOGIN_USAGE, exitCode: 1 };
  }
  const cfg: NextuConfig = { token };
  const effUrl = (url || rc.baseUrl).replace(/\/+$/, "");
  // 不把 token 存去、也不探測「未信任 / 非加密」主機（避免 token 外洩並防被釘死壞 baseUrl）。
  if (!isTokenHostAllowed(effUrl)) {
    let host = effUrl;
    try {
      host = new URL(effUrl).host;
    } catch {
      /* 用原字串 */
    }
    return {
      text: `❌ 拒絕登入到未信任或非加密的主機「${host}」（避免 token 外洩）。本機用 http://localhost:3000；自訂正式主機請用 https 並設 NEXTU_ALLOWED_HOSTS=${host}。`,
      exitCode: 1,
    };
  }
  if (url) cfg.baseUrl = effUrl;
  const saved = await writeConfigFile(cfg);
  // ⚠️ writeConfigFile 的 0600 在 Windows 上無效 → 主動收緊 ACL，做不到就明講（見 config.ts）。
  const perm = await hardenConfigFilePermissions(saved);
  const probe = await apiGet("/api/mcp/options", { baseUrl: effUrl, token });
  const probeErr = (probe.data as { error?: string } | null)?.error;
  let verdict: string;
  if (probe.ok) verdict = "✅ token 有效，已可使用。";
  else if (probe.status === 401) verdict = "⚠️ 已存檔，但伺服器回 401：token 不正確。";
  // 503 有兩種：端點未啟用、以及伺服器暫時無法確認帳號狀態 → 有訊息就照實轉述。
  else if (probe.status === 503)
    verdict = probeErr
      ? `⚠️ 已存檔，但伺服器回 503：${probeErr}`
      : "⚠️ 已存檔，但該站的 API 端點目前未啟用（503）：這是站台端的設定，與你的 token 無關。";
  else if (probe.status === 0) verdict = `⚠️ 已存檔，但連不上 ${effUrl}。`;
  else verdict = `⚠️ 已存檔，但驗證回 HTTP ${probe.status}。`;
  const lines = [
    `已寫入設定：${saved}`,
    `• 站點：${effUrl}`,
    `• token：${maskToken(token)}`,
    `• ${perm.note}`,
    verdict,
    ...notices,
  ];
  return {
    text: lines.join("\n"),
    exitCode: 0,
    json: {
      configFile: saved,
      baseUrl: effUrl,
      verified: probe.ok,
      status: probe.status,
      tokenSource: source,
      permissionsHardened: perm.hardened,
    },
  };
};

const cmdLogout: Handler = async () => {
  const removed = await clearConfigFile();
  return {
    text: removed ? `已登出（刪除 ${configPath()}）。` : "（本來就沒有已存的設定。）",
    exitCode: 0,
    json: { removed },
  };
};

const cmdStatus: Handler = async (_pos, _flags, rc) => {
  const health = await apiGet<{ ok?: boolean }>("/api/health", opts(rc));
  let armed = "（未設 token，先 `nextu login`）";
  if (rc.token) {
    const probe = await apiGet("/api/mcp/options", opts(rc));
    armed = probe.ok
      ? "✅ 已啟用（token 有效）"
      : probe.status === 401
        ? "❌ token 無效（401）"
        : probe.status === 503
          ? "😴 休眠（伺服器端未設 token）"
          : probe.status === 0
            ? "⚠️ 連不上"
            : `HTTP ${probe.status}`;
  }
  const lines = [
    `站點：${rc.baseUrl}（來源：${rc.baseUrlSource}）`,
    `token：${maskToken(rc.token)}（來源：${rc.tokenSource}）`,
    `設定檔：${configPath()}`,
    `健康：${health.ok ? "✅ 正常" : `⚠️ HTTP ${health.status}`}`,
    `MCP 端點：${armed}`,
  ];
  return { text: lines.join("\n"), exitCode: 0, json: { ...rc, token: maskToken(rc.token) } };
};

const cmdHealth: Handler = async (_pos, _flags, rc) => {
  const res = await apiGet<{
    ok?: boolean;
    backend?: boolean;
    fx?: { source: string; fresh: boolean; ageHours: number | null } | null;
    time?: string;
  }>("/api/health", opts(rc));
  if (res.status === 0) return { text: formatError(res), exitCode: 1, json: res.data };
  const d = res.data ?? {};
  const lines = [
    res.ok ? "✅ 服務正常" : `⚠️ 服務回應異常（HTTP ${res.status}）`,
    // `backend` 的語意已從「env 有沒有填」改成「後端實際連不連得通」（真探測）。
    // 舊字串「已設定／未設定」會把一次停機說成設定錯誤——那是使用者最不需要的誤導。
    `• 後端連線：${d.backend ? "正常" : "連不上"}`,
    d.fx ? `• 匯率：${d.fx.fresh ? "新鮮" : "已過期"}（${d.fx.source}）` : "• 匯率：無法取得",
    d.time ? `• 伺服器時間：${d.time}` : "",
  ].filter(Boolean);
  return { text: lines.join("\n"), exitCode: res.ok ? 0 : 1, json: res.data };
};

// ── 專案讀取 ──────────────────────────────────────────────────────────────

interface ProjectSummary {
  id: string;
  title: string | null;
  outputFunction: string | null;
  currentStep: number | null;
  pinned: boolean | null;
  createdAt: number;
  updatedAt: number;
}

const cmdProjects: Handler = async (_pos, _flags, rc) => {
  if (!rc.token) return noToken();
  const res = await apiGet<{ projects?: ProjectSummary[] }>("/api/mcp/projects", opts(rc));
  if (!res.ok) return { text: formatError(res), exitCode: 1, json: res.data };
  const projects = res.data.projects ?? [];
  if (projects.length === 0) return { text: "（目前沒有任何專案）", exitCode: 0, json: res.data };
  const lines = projects.map((p, i) => {
    const pin = p.pinned ? "📌 " : "";
    return `${i + 1}. ${pin}${p.title || "(未命名)"}  ·  ${p.outputFunction ?? "?"}  ·  第 ${p.currentStep ?? "?"} 步  ·  更新 ${fmtTime(p.updatedAt)}\n    id: ${p.id}`;
  });
  return { text: `共 ${projects.length} 個專案：\n\n${lines.join("\n")}`, exitCode: 0, json: res.data };
};

const cmdProject: Handler = async (positionals, _flags, rc) => {
  if (!rc.token) return noToken();
  const [id] = positionals;
  if (!id) return { text: "用法：nextu project <專案id>", exitCode: 1 };
  const res = await apiGet<{ project?: ProjectSummary & { data: unknown } }>(
    `/api/mcp/projects/${encodeURIComponent(id)}`,
    opts(rc),
  );
  if (!res.ok) return { text: formatError(res), exitCode: 1, json: res.data };
  const p = res.data.project;
  if (!p) return { text: "❌ 回應缺少專案內容。", exitCode: 1, json: res.data };
  const meta = [
    `專案：${p.title || "(未命名)"}`,
    `• id：${p.id}`,
    `• 輸出功能：${p.outputFunction ?? "?"}`,
    `• 目前步驟：第 ${p.currentStep ?? "?"} 步`,
    `• 釘選：${p.pinned ? "是" : "否"}`,
    `• 建立：${fmtTime(p.createdAt)}`,
    `• 更新：${fmtTime(p.updatedAt)}`,
  ].join("\n");
  return { text: `${meta}\n\n${summarizeData(p.data)}`, exitCode: 0, json: res.data };
};

const cmdOptions: Handler = async (_pos, _flags, rc) => {
  if (!rc.token) return noToken();
  const res = await apiGet("/api/mcp/options", opts(rc));
  if (!res.ok) return { text: formatError(res), exitCode: 1, json: res.data };
  return { text: JSON.stringify(res.data, null, 2), exitCode: 0, json: res.data };
};

// ── 建立 / 設定輸入 ────────────────────────────────────────────────────────

const cmdCreate: Handler = async (_pos, flags, rc) => {
  if (!rc.token) return noToken();
  const title = strFlag(flags, "title");
  const output = strFlag(flags, "output");
  const body: { title?: string; inputs?: Record<string, unknown> } = {};
  if (title) body.title = title;
  if (output) body.inputs = { outputFunction: output };
  const res = await apiPost<{ id?: string; title?: string }>("/api/mcp/projects", opts(rc), body);
  if (!res.ok) return { text: formatError(res), exitCode: 1, json: res.data };
  return { text: `✅ 已建立專案「${res.data.title}」\n    id: ${res.data.id}`, exitCode: 0, json: res.data };
};

const cmdSetInputs: Handler = async (positionals, flags, rc) => {
  if (!rc.token) return noToken();
  const [id] = positionals;
  if (!id) return { text: "用法：nextu set-inputs <專案id> [--output copy|photo|video] [--category N] [--name ...] [--desc ...] [--kol|--no-kol] [--kol-name ...] [--kol-style ...] [--kol-notes ...]", exitCode: 1 };
  const inputs: Record<string, unknown> = {};
  const of = strFlag(flags, "output");
  if (of) inputs.outputFunction = of;
  const cat = numFlag(flags, "category");
  if (typeof cat === "number") inputs.categoryId = cat;
  const name = strFlag(flags, "name");
  if (name !== undefined) inputs.productName = name;
  const desc = strFlag(flags, "desc", "description");
  if (desc !== undefined) inputs.productDescription = desc;
  const kol = boolFlag(flags, "kol");
  if (kol !== undefined) inputs.hasKOL = kol;
  const kolName = strFlag(flags, "kol-name");
  if (kolName !== undefined) inputs.kolName = kolName;
  const kolStyle = strFlag(flags, "kol-style");
  if (kolStyle !== undefined) inputs.kolStyle = kolStyle;
  const kolNotes = strFlag(flags, "kol-notes");
  if (kolNotes !== undefined) inputs.kolNotes = kolNotes;
  if (Object.keys(inputs).length === 0) return { text: "沒有可更新的欄位。", exitCode: 1 };
  const res = await apiPatch<{ updated?: string[] }>(`/api/mcp/projects/${encodeURIComponent(id)}`, opts(rc), { inputs });
  if (!res.ok) return { text: formatError(res), exitCode: 1, json: res.data };
  return { text: `✅ 已更新輸入：${(res.data.updated ?? []).join(", ") || "（無）"}`, exitCode: 0, json: res.data };
};

const cmdSetSettings: Handler = async (positionals, flags, rc) => {
  if (!rc.token) return noToken();
  const [id] = positionals;
  if (!id) return { text: "用法：nextu set-settings <專案id> [--video-model grok|grok15|seedance|seedance25|happywan|muse2] [--direction oneShot|imagePromo|unboxing] [--unboxing-person|--no-unboxing-person] [--image-ar 1:1] [--video-ar 9:16] [--image-res 2K] [--video-res 720p|1080p]（Muse Video 2.0 僅 720p） [--duration N|null] [--mode manual|auto] [--music-provider suno|minimax] [--captions-file <檔>] [--subtitles|--no-subtitles]", exitCode: 1 };
  const settings: Record<string, unknown> = {};
  const vm = strFlag(flags, "video-model");
  if (vm) settings.videoModel = vm;
  // 以伺服器的可用模型與解析度規則為準，省略解析度時不覆寫專案的其他設定。
  if (flags["video-model"] !== undefined && !vm) {
    return { text: "請在 --video-model 後填入 nextu options 所列的代號，例如 happywan 或 muse2。", exitCode: 1 };
  }
  const dir = strFlag(flags, "direction");
  if (dir) settings.videoDirectionStyle = dir;
  const up = boolFlag(flags, "unboxing-person");
  if (up !== undefined) settings.unboxingShowPerson = up;
  const iar = strFlag(flags, "image-ar");
  if (iar) settings.imageAspectRatio = iar;
  const var_ = strFlag(flags, "video-ar");
  if (var_) settings.videoAspectRatio = var_;
  const ires = strFlag(flags, "image-res");
  if (ires) settings.imageResolution = ires;
  const vres = strFlag(flags, "video-res");
  if (flags["video-res"] !== undefined && !vres) {
    return { text: "請在 --video-res 後填入該模型支援的解析度，詳見 nextu options。", exitCode: 1 };
  }
  if (vres) settings.videoResolution = vres;
  const dur = numFlag(flags, "duration");
  if (dur !== undefined) settings.videoDurationSec = dur; // 可為 null 清除
  const mode = strFlag(flags, "mode");
  if (mode) settings.workflowMode = mode;
  // 配樂供應商：suno 20 點/首、minimax 50 點/首。合法值不在 CLI 白名單裡擋——
  // 權威是伺服器（mapSettings），這裡擋只會多一份會走鐘的清單（見 0.1.4 的註）。
  const mp = strFlag(flags, "music-provider");
  if (mp) settings.musicProvider = mp;
  // 字幕：一行一幕，行序＝場景序；空行＝該幕不上字幕但**仍佔時間軸**。
  // 形象片／無對白專案沒有台詞可抽 → 這裡就是唯一的字幕來源。
  // ⚙️ 刷檔而不是直接帶文字：繁中字幕常含標點與空白，經 shell 引號極易被吃掉。
  const capFile = strFlag(flags, "captions-file");
  if (capFile) {
    let raw: string;
    try {
      raw = readFileSync(capFile, "utf8");
    } catch {
      return { text: `讀不到字幕檔：${capFile}`, exitCode: 1 };
    }
    const lines = raw.split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
    while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop(); // 只去尾端空行
    settings.sceneSubtitles = lines;
    settings.subtitleEnabled = true; // 供了字幕卻靜默不燒，是最難查的失敗形式。
  }
  const subs = boolFlag(flags, "subtitles");
  if (subs !== undefined) settings.subtitleEnabled = subs;
  if (Object.keys(settings).length === 0) return { text: "沒有可更新的欄位。", exitCode: 1 };
  const res = await apiPatch<{ updated?: string[] }>(`/api/mcp/projects/${encodeURIComponent(id)}`, opts(rc), { settings });
  if (!res.ok) return { text: formatError(res), exitCode: 1, json: res.data };
  return { text: `✅ 已更新設定：${(res.data.updated ?? []).join(", ") || "（無）"}`, exitCode: 0, json: res.data };
};

// ── 影像進場 ──────────────────────────────────────────────────────────────

const cmdExtract: Handler = async (positionals, _flags, rc) => {
  if (!rc.token) return noToken();
  const [id, url] = positionals;
  if (!id || !url) return { text: "用法：nextu extract <專案id> <商品網址>", exitCode: 1 };
  const res = await apiPost<{
    note?: string;
    applied?: string[];
    extracted?: { title?: string | null; description?: string | null; imageCount?: number; hasLogo?: boolean };
  }>(`/api/mcp/projects/${encodeURIComponent(id)}/extract`, opts(rc), { url });
  if (!res.ok) return { text: formatError(res), exitCode: 1, json: res.data };
  if (res.data.note) return { text: `ℹ️ ${res.data.note}`, exitCode: 0, json: res.data };
  const ex = res.data.extracted ?? {};
  const lines = [
    "✅ 已從網址匯入：",
    ex.title ? `• 名稱：${ex.title}` : null,
    ex.description ? `• 描述：${ex.description}` : null,
    `• 商品圖：${ex.imageCount ?? 0} 張`,
    `• Logo：${ex.hasLogo ? "有" : "無"}`,
    `（實際套用欄位：${(res.data.applied ?? []).join(", ") || "無（可能都已有值）"}）`,
  ].filter(Boolean) as string[];
  return { text: lines.join("\n"), exitCode: 0, json: res.data };
};

const IMG_EXT_RE = /\.(jpe?g|png|webp|gif)$/i;

/** ★ 本機圖進場 —— CLI 的招牌能力：讀本機硬碟檔 → base64 → 上傳。遠端 MCP 做不到（碰不到硬碟）。 */
const cmdAttach: Handler = async (positionals, flags, rc) => {
  if (!rc.token) return noToken();
  const [id, filePath] = positionals;
  const role = strFlag(flags, "role");
  if (!id || !filePath) return { text: "用法：nextu attach <專案id> <本機圖片路徑> --role product|kol|logo", exitCode: 1 };
  if (role !== "product" && role !== "kol" && role !== "logo") {
    return { text: "--role 必須是 product（商品圖·附加）/ kol（代言人照·取代）/ logo（品牌 logo·取代）", exitCode: 1 };
  }
  if (!IMG_EXT_RE.test(filePath)) return { text: "只接受圖片檔（.jpg / .png / .webp / .gif）。", exitCode: 1 };
  let bytes: Buffer;
  try {
    bytes = await readFile(filePath);
  } catch (e) {
    return { text: `❌ 讀不到檔案：${filePath}（${e instanceof Error ? e.message : String(e)}）`, exitCode: 1 };
  }
  if (bytes.length === 0) return { text: "❌ 檔案是空的。", exitCode: 1 };
  if (bytes.length > 10_000_000) return { text: "❌ 檔案過大（上限 10MB）。", exitCode: 1 };
  const filename = basename(filePath);
  const res = await apiPost<{ url?: string }>(`/api/mcp/projects/${encodeURIComponent(id)}/attach`, opts(rc), {
    role,
    filename,
    dataBase64: bytes.toString("base64"),
  });
  if (!res.ok) return { text: formatError(res), exitCode: 1, json: res.data };
  return {
    text: `✅ 已上傳（${role}）：${filename}${res.data.url ? `\n    ${res.data.url}` : ""}`,
    exitCode: 0,
    json: res.data,
  };
};

// ── 文字生成反轉（prepare → 你自己生成 → save） ──────────────────────────────

const cmdPrepare: Handler = async (positionals, flags, rc) => {
  if (!rc.token) return noToken();
  const [id, step] = positionals;
  if (!id || !step) {
    // 四語與伺服器的 GenLang 同一組（zh-TW / en / ja / ko）。此處刻意不做白名單驗證——
    // 語言集合的權威在伺服器，CLI 若自帶一份就會在伺服器加語言時變成過期的閘。
    return { text: "用法：nextu prepare <專案id> <s6_copy|s7_script|s8_product_prompt|s12_scene_photo> [--language zh-TW|en|ja|ko] [--concept <概念>] [--save-images <資料夾>]", exitCode: 1 };
  }
  const language = strFlag(flags, "language", "lang");
  const concept = strFlag(flags, "concept");
  const body: Record<string, unknown> = { step };
  if (language) body.language = language;
  if (concept) body.concept = concept;
  const res = await apiPost<{
    instructions?: string;
    contract?: string;
    prompt?: string;
    images?: { mimeType: string; dataBase64: string }[];
    appliedConcept?: { key: string; type: string; zh: string; en: string } | null;
    conceptOptions?: { key: string; type: string; zh: string; en: string }[];
  }>(`/api/mcp/projects/${encodeURIComponent(id)}/prepare-generation`, opts(rc), body);
  if (!res.ok) return { text: formatError(res), exitCode: 1, json: res.data };
  const d = res.data;

  let imgNote = "";
  const images = d.images ?? [];
  const saveDir = strFlag(flags, "save-images");
  if (images.length > 0 && saveDir) {
    await mkdir(saveDir, { recursive: true });
    const paths: string[] = [];
    for (let i = 0; i < images.length; i++) {
      const p = join(saveDir, `image_${i + 1}.${mimeToExt(images[i].mimeType)}`);
      await writeFile(p, Buffer.from(images[i].dataBase64, "base64"));
      paths.push(p);
    }
    imgNote = `\n\n🖼️ 已存 ${images.length} 張參考圖：\n${paths.map((p) => "  " + p).join("\n")}`;
  } else if (images.length > 0) {
    imgNote = `\n\n🖼️ 有 ${images.length} 張參考圖（加 --save-images <資料夾> 存出來看）。`;
  }

  let conceptText = "";
  if (step === "s6_copy" || step === "s7_script") {
    const applied = d.appliedConcept ? `${d.appliedConcept.zh}（${d.appliedConcept.en}）` : "（未指定→用專案現值/無概念）";
    const optsList = (d.conceptOptions ?? []).map((o) => `${o.key}=${o.zh}/${o.en}`).join("、");
    conceptText = `\n\n【行銷概念】目前：${applied}` + (optsList ? `\n可選：${optsList}\n（想換→加 --concept <概念> 再跑一次）` : "");
  }

  const text =
    `${d.instructions ?? ""}${conceptText}\n\n【回存合約】\n${d.contract ?? ""}\n\n—— 生成提示 ——\n${d.prompt ?? ""}${imgNote}\n\n👉 產生內容後回存：nextu save ${id} ${step} --file <你的結果檔>   （或 --stdin）`;
  return { text, exitCode: 0, json: res.data };
};

const cmdSave: Handler = async (positionals, flags, rc) => {
  if (!rc.token) return noToken();
  const [id, step, inlineResult] = positionals;
  if (!id || !step) {
    return { text: "用法：nextu save <專案id> <s6_copy|s7_script|s8_product_prompt|s12_scene_photo> <result>   或   --file <路徑>   或   --stdin", exitCode: 1 };
  }
  let result = "";
  const file = strFlag(flags, "file");
  const useStdin = boolFlag(flags, "stdin");
  if (file) {
    try {
      result = await readFile(file, "utf8");
    } catch (e) {
      return { text: `❌ 讀不到檔案：${file}（${e instanceof Error ? e.message : String(e)}）`, exitCode: 1 };
    }
  } else if (useStdin) {
    result = await readAllStdin();
  } else if (inlineResult) {
    result = inlineResult;
  } else {
    return { text: "缺少 result（第三個參數，或 --file <路徑>，或 --stdin）。", exitCode: 1 };
  }
  result = result.trim();
  if (!result) return { text: "result 是空的。", exitCode: 1 };
  const res = await apiPost<{ applied?: string[] }>(
    `/api/mcp/projects/${encodeURIComponent(id)}/save-generation`,
    opts(rc),
    { step, result },
  );
  if (!res.ok) return { text: formatError(res), exitCode: 1, json: res.data };
  return { text: `✅ 已回存（${step}）：${(res.data.applied ?? []).join(", ") || "完成"}`, exitCode: 0, json: res.data };
};

// ── 確定性衍生（非生成）：從腳本算出後續步驟欄位 ────────────────────────────────

// S21 的讀取只顯示剪輯摘要，避免把整個專案和素材網址輸出給代理。
type Timeline = { expectedUpdatedAt: number; clips: unknown[] };

function isTimeline(value: unknown): value is Timeline {
  const snapshot = value as Partial<Timeline> | null;
  return Number.isSafeInteger(snapshot?.expectedUpdatedAt) && Array.isArray(snapshot?.clips);
}

function timelineError(error: string): CmdResult {
  return { text: `❌ ${error}`, exitCode: 1, json: { error } };
}

async function readTimeline(id: string, rc: ResolvedConfig): Promise<CmdResult> {
  const res = await apiGet<{ project?: { timeline?: unknown } }>(
    `/api/mcp/projects/${encodeURIComponent(id)}`,
    opts(rc),
  );
  if (!res.ok) return { text: formatError(res), exitCode: 1, json: res.data };
  const timeline = res.data?.project?.timeline;
  if (timeline === null) return timelineError("專案尚無時間軸。請先完成影片分鏡。");
  if (!isTimeline(timeline)) return timelineError("伺服器未回傳有效的 S21 時間軸，請確認站台已更新。");
  return { text: JSON.stringify(timeline, null, 2), exitCode: 0, json: timeline };
}

const cmdTimeline: Handler = async (positionals, _flags, rc) => {
  if (!rc.token) return noToken();
  if (positionals.length !== 1 || !positionals[0]) return timelineError("用法：nextu timeline <專案id> [--json]");
  return readTimeline(positionals[0], rc);
};

const TIMELINE_CONFLICT = "時間軸版本已變更（409）。請重新執行 nextu timeline，核對位置後再編輯。";

async function editTimeline(id: string, value: string | boolean, rc: ResolvedConfig): Promise<CmdResult> {
  if (typeof value !== "string" || !value.trim()) return timelineError("--timeline 需要 JSON 物件或 @檔案路徑。");
  let raw = value;
  if (value.startsWith("@")) {
    try {
      raw = await readFile(value.slice(1), "utf8");
    } catch {
      return timelineError("無法讀取 --timeline 指定的檔案。");
    }
  }
  let timeline: unknown;
  try {
    timeline = JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch {
    return timelineError("--timeline 的內容必須是有效的 JSON。");
  }
  if (!timeline || typeof timeline !== "object" || Array.isArray(timeline) ||
      !("expectedUpdatedAt" in timeline) || !Number.isSafeInteger(timeline.expectedUpdatedAt)) {
    return timelineError("請傳入含 expectedUpdatedAt 的 JSON 物件，版本值由 nextu timeline 取得。");
  }

  // 舊版 derive 會忽略多餘欄位而寫入預設值。先確認站台支援時間軸，最後由伺服器做版本檢查。
  const current = await readTimeline(id, rc);
  if (current.exitCode !== 0) return current;
  if (!isTimeline(current.json) || current.json.expectedUpdatedAt !== timeline.expectedUpdatedAt) {
    return timelineError(TIMELINE_CONFLICT);
  }
  const res = await apiPost<{ timeline?: unknown }>(
    `/api/mcp/projects/${encodeURIComponent(id)}/derive`,
    opts(rc),
    { step: "s21_edit", timeline },
  );
  if (res.status === 409) return timelineError(TIMELINE_CONFLICT);
  if (!res.ok) return { text: formatError(res), exitCode: 1, json: res.data };
  const updated = res.data?.timeline;
  if (!isTimeline(updated) || updated.expectedUpdatedAt <= current.json.expectedUpdatedAt) {
    return timelineError("無法確認修改結果。請重新執行 nextu timeline 核對，避免重複套用。");
  }
  return { text: JSON.stringify(updated, null, 2), exitCode: 0, json: res.data };
};

const cmdDerive: Handler = async (positionals, flags, rc) => {
  if (!rc.token) return noToken();
  const [id, step] = positionals;
  if (!id || !step) {
    return {
      text: "用法：nextu derive <專案id> <s14_starting_frames|s16_video_prompts|s18_music|s10_person_photo|s11a_outfit|s21_edit> [--bg <背景>] [--angles 微笑,開心] [--accessories|--no-accessories] [--timeline <JSON|@檔案>]（確定性衍生，不需生成）",
      exitCode: 1,
    };
  }
  if (flags.timeline !== undefined) {
    if (step !== "s21_edit" || positionals.length !== 2) {
      return timelineError("--timeline 僅適用於 nextu derive <專案id> s21_edit。");
    }
    return editTimeline(id, flags.timeline, rc);
  }
  const body: Record<string, unknown> = { step };
  // s10：--bg 背景、--angles 逗號分隔表情（"" ＝無表情）。s11a：--accessories / --no-accessories。
  const bg = strFlag(flags, "bg");
  if (bg) body.bg = bg;
  const angles = strFlag(flags, "angles");
  if (angles !== undefined) body.angles = angles.split(",").map((a) => a.trim()).filter(Boolean);
  const accessories = boolFlag(flags, "accessories");
  if (accessories !== undefined) body.hasAccessories = accessories;
  const res = await apiPost<{ applied?: string[] }>(
    `/api/mcp/projects/${encodeURIComponent(id)}/derive`,
    opts(rc),
    body,
  );
  if (!res.ok) return { text: formatError(res), exitCode: 1, json: res.data };
  return { text: `✅ 已衍生（${step}）：${(res.data.applied ?? []).join(", ") || "完成"}`, exitCode: 0, json: res.data };
};

const IMAGE_STEPS = new Set(["9", "11", "13", "15", "112"]);

const cmdGenerateImage: Handler = async (positionals, flags, rc) => {
  if (!rc.token) return noToken();
  const [id, step] = positionals;
  if (!id || !step || !IMAGE_STEPS.has(step)) {
    return {
      text: "用法：nextu generate-image <專案id> <9|11|13|15|112> [--scene N]（付費·扣點；15 需 --scene）。回 jobId 後用 nextu generation <id> <jobId> 輪詢。",
      exitCode: 1,
    };
  }
  const body: Record<string, unknown> = { step: Number(step) };
  const scene = strFlag(flags, "scene");
  if (scene !== undefined) body.sceneIndex = Number(scene);
  const res = await apiPost<{ jobId?: string; status?: string; cost?: number; balance?: number; slotKey?: string; idempotent?: boolean; url?: string }>(
    `/api/mcp/projects/${encodeURIComponent(id)}/generate-image`,
    opts(rc),
    body,
  );
  if (!res.ok) return { text: formatError(res), exitCode: 1, json: res.data };
  const d = res.data;
  if (d.idempotent && d.url) {
    return { text: `✅ 已有成品（冪等命中，未重扣點）· 槽位 ${d.slotKey}：${d.url}（餘 ${d.balance ?? "?"} 點）`, exitCode: 0, json: d };
  }
  return {
    text:
      `🎬 已開始生成（槽位 ${d.slotKey}）· 本次扣 ${d.cost ?? "?"} 點，餘 ${d.balance ?? "?"} 點。\n` +
      `jobId=${d.jobId} → 用「nextu generation ${id} ${d.jobId}」輪詢至 done。`,
    exitCode: 0,
    json: d,
  };
};

const cmdGenerateMusic: Handler = async (positionals, _flags, rc) => {
  if (!rc.token) return noToken();
  const [id] = positionals;
  if (!id) {
    return { text: "用法：nextu generate-music <專案id>（付費·扣點；前提已 derive s18_music）。回 jobId 後用 nextu generation 輪詢。", exitCode: 1 };
  }
  const res = await apiPost<{ jobId?: string; cost?: number; balance?: number; idempotent?: boolean; url?: string }>(
    `/api/mcp/projects/${encodeURIComponent(id)}/generate-music`,
    opts(rc),
    {},
  );
  if (!res.ok) return { text: formatError(res), exitCode: 1, json: res.data };
  const d = res.data;
  if (d.idempotent && d.url) return { text: `✅ 已有配樂（冪等命中，未重扣點）：${d.url}（餘 ${d.balance ?? "?"} 點）`, exitCode: 0, json: d };
  return {
    text: `🎵 已開始生成配樂 · 本次扣 ${d.cost ?? "?"} 點，餘 ${d.balance ?? "?"} 點。\njobId=${d.jobId} → 用「nextu generation ${id} ${d.jobId}」輪詢至 done。`,
    exitCode: 0,
    json: d,
  };
};

const cmdGenerateVideo: Handler = async (positionals, flags, rc) => {
  if (!rc.token) return noToken();
  const [id, scene] = positionals;
  if (!id || scene === undefined) {
    return { text: "用法：nextu generate-video <專案id> <sceneIndex>（付費·扣點；前提已 derive s16_video_prompts）。依序 0,1,2… 生成；回 jobId 後用 nextu generation 輪詢。", exitCode: 1 };
  }
  const sceneIndex = Number(scene);
  if (!Number.isInteger(sceneIndex) || sceneIndex < 0) {
    return { text: "sceneIndex 必須是 ≥0 的整數。", exitCode: 1 };
  }
  const res = await apiPost<{ jobId?: string; cost?: number; balance?: number; slotKey?: string; idempotent?: boolean; url?: string }>(
    `/api/mcp/projects/${encodeURIComponent(id)}/generate-video`,
    opts(rc),
    { sceneIndex },
  );
  if (!res.ok) return { text: formatError(res), exitCode: 1, json: res.data };
  const d = res.data;
  if (d.idempotent && d.url) return { text: `✅ 已有此場景影片（冪等命中，未重扣點）· ${d.slotKey}：${d.url}（餘 ${d.balance ?? "?"} 點）`, exitCode: 0, json: d };
  return {
    text: `🎬 已開始生成影片場景（${d.slotKey}）· 本次扣 ${d.cost ?? "?"} 點，餘 ${d.balance ?? "?"} 點。\njobId=${d.jobId} → 用「nextu generation ${id} ${d.jobId}」輪詢至 done 再生成下一場景。`,
    exitCode: 0,
    json: d,
  };
};

const cmdGeneration: Handler = async (positionals, _flags, rc) => {
  if (!rc.token) return noToken();
  const [id, jobId] = positionals;
  if (!id || !jobId) {
    return { text: "用法：nextu generation <專案id> <jobId>（輪詢生成任務；done=true 時回 URL 並寫回專案）", exitCode: 1 };
  }
  const res = await apiGet<{ status?: string; done?: boolean; written?: boolean; url?: string; slotKey?: string; balance?: number; error?: string }>(
    `/api/mcp/projects/${encodeURIComponent(id)}/generation/${encodeURIComponent(jobId)}`,
    opts(rc),
  );
  if (!res.ok) return { text: formatError(res), exitCode: 1, json: res.data };
  const d = res.data;
  if (d.done && d.url && d.written === false) {
    return { text: `✅ 已生成：${d.url}\n⚠️ 未寫回專案（場景可能已變動 / 已重新衍生 S16）· 成品 URL 見上 · 餘 ${d.balance ?? "?"} 點。`, exitCode: 0, json: d };
  }
  if (d.done && d.url) return { text: `✅ 完成（槽位 ${d.slotKey}）：${d.url}\n已寫回專案 · 餘 ${d.balance ?? "?"} 點。`, exitCode: 0, json: d };
  if (d.status === "failed" || d.status === "canceled") {
    return { text: `❌ 生成失敗：${d.error ?? "未知錯誤"}（點數已退回）· 餘 ${d.balance ?? "?"} 點。`, exitCode: 1, json: d };
  }
  if (d.status === "succeeded" && d.written === false) {
    // url 缺席＝成品已保存、只是這輪沒簽出讀取連結（暫時性，伺服器下輪重簽）→ 再輪詢一次。
    if (!d.url) {
      return { text: `⏳ 已生成並保存，但暫時取不到讀取連結（稍後會自動重簽）…請再執行一次 nextu generation。`, exitCode: 0, json: d };
    }
    return { text: `⏳ 已生成（${d.url}），正在寫回專案…請再執行一次 nextu generation 完成寫回。`, exitCode: 0, json: d };
  }
  return { text: `⏳ ${d.status ?? "處理中"}…（jobId ${jobId}）稍候再執行 nextu generation 輪詢。`, exitCode: 0, json: d };
};

const cmdPlan: Handler = async (positionals, _flags, rc) => {
  if (!rc.token) return noToken();
  const [id] = positionals;
  if (!id) return { text: "用法：nextu plan <專案id>（一條龍計劃 + 成本估價·不扣點）", exitCode: 1 };
  const res = await apiGet<{
    outputFunction?: string;
    sceneCount?: number | null;
    steps?: Array<{ step: string; tool: string; count?: number; costPoints: number; paid: boolean; note?: string }>;
    totalCostPoints?: number;
    balance?: number;
    sufficient?: boolean;
    warnings?: string[];
  }>(`/api/mcp/projects/${encodeURIComponent(id)}/plan`, opts(rc));
  if (!res.ok) return { text: formatError(res), exitCode: 1, json: res.data };
  const d = res.data;
  const paidLines = (d.steps ?? [])
    .filter((s) => s.paid)
    .map((s) => `  · ${s.step}（${s.tool}）${s.count !== undefined ? ` ×${s.count}` : ""} = ${s.costPoints} 點${s.note ? `（${s.note}）` : ""}`);
  const freeLines = (d.steps ?? []).filter((s) => !s.paid).map((s) => s.step === "S14/S15" ? s.tool : s.step);
  const text = [
    `📋 一條龍計劃（${d.outputFunction ?? "?"}${d.sceneCount != null ? ` · ${d.sceneCount} 分鏡` : ""}）`,
    paidLines.length ? `付費步驟：\n${paidLines.join("\n")}` : "（無付費步驟）",
    `免費：${freeLines.join("、") || "—"}`,
    `預估總花費：${d.totalCostPoints ?? "?"} 點｜餘額：${d.balance ?? "?"} 點｜${d.warnings?.length ? "請先處理警告並重新估價" : d.sufficient ? "足夠 ✅" : "不足 ⚠️（請先購買點數）"}`,
    ...(d.warnings && d.warnings.length ? [`⚠️ ${d.warnings.join("；")}`] : []),
  ].join("\n");
  return { text, exitCode: 0, json: d };
};

const cmdCompose: Handler = async (positionals, _flags, rc) => {
  if (!rc.token) return noToken();
  const [id] = positionals;
  if (!id) {
    return { text: "用法：nextu compose <專案id>（合成最終母片·不扣點；前提已生成各場景影片，建議先 nextu derive <id> s21_edit）。回 jobId 後用 nextu get-compose 輪詢。", exitCode: 1 };
  }
  const res = await apiPost<{ jobId?: string; sceneCount?: number; totalSecs?: number }>(
    `/api/mcp/projects/${encodeURIComponent(id)}/compose`,
    opts(rc),
    {},
  );
  if (!res.ok) return { text: formatError(res), exitCode: 1, json: res.data };
  const d = res.data;
  return {
    text: `🎬 已開始合成母片（${d.sceneCount ?? "?"} 場景 · 約 ${d.totalSecs ?? "?"} 秒 · 不扣點）。\njobId=${d.jobId} → 用「nextu get-compose ${id} ${d.jobId}」輪詢至 done。`,
    exitCode: 0,
    json: d,
  };
};

const cmdGetCompose: Handler = async (positionals, _flags, rc) => {
  if (!rc.token) return noToken();
  const [id, jobId] = positionals;
  if (!id || !jobId) {
    return { text: "用法：nextu get-compose <專案id> <jobId>（輪詢母片合成；done=true 回母片 URL）", exitCode: 1 };
  }
  const res = await apiGet<{ status?: string; done?: boolean; url?: string; error?: string }>(
    `/api/mcp/projects/${encodeURIComponent(id)}/compose/${encodeURIComponent(jobId)}`,
    opts(rc),
  );
  if (!res.ok) return { text: formatError(res), exitCode: 1, json: res.data };
  const d = res.data;
  if (d.done && d.url) return { text: `✅ 母片完成：${d.url}\n（已存作品收藏庫，可跨裝置取回）`, exitCode: 0, json: d };
  if (d.error) return { text: `❌ 合成失敗：${d.error}`, exitCode: 1, json: d };
  return { text: `⏳ ${d.status ?? "處理中"}…（jobId ${jobId}）稍候再執行 nextu get-compose 輪詢。`, exitCode: 0, json: d };
};

// ── 指令表（也是 help 的資料來源） ──────────────────────────────────────────

export interface CommandSpec {
  run: Handler;
  summary: string;
  /** 需要 token 才能執行（help/login/logout/status/health 不需要）。 */
}

export const COMMANDS: Record<string, { run: Handler; summary: string }> = {
  login: { run: cmdLogin, summary: "登入：互動輸入 token（或 --token-stdin 走管線）存到 ~/.nextu/config.json" },
  logout: { run: cmdLogout, summary: "登出：刪除本機設定" },
  status: { run: cmdStatus, summary: "顯示目前站點/ token /健康/端點是否啟用" },
  health: { run: cmdHealth, summary: "檢查網站健康（公開，免 token）" },
  projects: { run: cmdProjects, summary: "列出我的專案" },
  project: { run: cmdProject, summary: "讀單一專案：nextu project <id>" },
  options: { run: cmdOptions, summary: "列出合法選項、各影片模型的解析度與每秒點數（videoModelOptions）" },
  create: { run: cmdCreate, summary: "建立專案：[--title ...] [--output copy|photo|video]" },
  "set-inputs": { run: cmdSetInputs, summary: "設定 S1–S5 輸入：nextu set-inputs <id> [flags]" },
  "set-settings": { run: cmdSetSettings, summary: "設定 S55：nextu set-settings <id> [--video-model happywan|muse2|…] [--video-res 720p|1080p]（可用組合見 options）" },
  extract: { run: cmdExtract, summary: "從商品網址匯入：nextu extract <id> <url>" },
  attach: { run: cmdAttach, summary: "★上傳本機圖：nextu attach <id> <路徑> --role product|kol|logo" },
  prepare: { run: cmdPrepare, summary: "取生成提示：nextu prepare <id> <s6_copy|s7_script|s8_product_prompt|s12_scene_photo>" },
  save: { run: cmdSave, summary: "回存生成結果：nextu save <id> <step> <result|--file|--stdin>" },
  timeline: { run: cmdTimeline, summary: "讀取 S21 時間軸與版本：nextu timeline <id> [--json]" },
  derive: { run: cmdDerive, summary: "確定性衍生後續步驟（不需生成）：nextu derive <id> <s14_starting_frames|s16_video_prompts|s18_music|s10_person_photo|s11a_outfit|s21_edit> [--timeline <JSON|@檔案>]" },
  "generate-image": { run: cmdGenerateImage, summary: "★生成影像（付費·扣點）：nextu generate-image <id> <9|11|13|15|112> [--scene N]" },
  "generate-music": { run: cmdGenerateMusic, summary: "★生成配樂（付費·扣點）：nextu generate-music <id>（前提已 derive s18_music）" },
  "generate-video": { run: cmdGenerateVideo, summary: "★生成影片場景（付費·扣點）：nextu generate-video <id> <sceneIndex>（依序 0,1,2…）" },
  generation: { run: cmdGeneration, summary: "輪詢生成任務取成品：nextu generation <id> <jobId>" },
  plan: { run: cmdPlan, summary: "一條龍計劃 + 成本估價（不扣點）：nextu plan <id>" },
  compose: { run: cmdCompose, summary: "★合成最終母片（不扣點）：nextu compose <id>（建議先 derive s21_edit）" },
  "get-compose": { run: cmdGetCompose, summary: "輪詢母片合成取成品：nextu get-compose <id> <jobId>" },
};
