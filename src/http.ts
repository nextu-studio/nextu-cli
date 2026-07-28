/**
 * 極薄 HTTP 客戶端 —— 唯一碰網路的地方。打既有 Next U `/api/*`（與 stdio MCP server 的 API 客戶端同哲學）。
 * 用 Node 18+ 內建 fetch（零執行期相依）。
 */
export interface ApiResult<T = unknown> {
  ok: boolean;
  status: number;
  data: T;
}

import { isTokenHostAllowed } from "./config.js";

export interface ApiOptions {
  baseUrl: string;
  token: string;
  timeoutMs?: number;
}

async function request<T>(
  method: "GET" | "POST" | "PATCH",
  path: string,
  opts: ApiOptions,
  body?: unknown,
): Promise<ApiResult<T>> {
  const url = new URL(path, opts.baseUrl).toString();

  // 安全守門：存取 token 只送往可信主機（見 isTokenHostAllowed）。fail-closed——若帶 token 但
  // 目標主機未信任/非加密，整個請求擋下（token 不出機器），回可讀錯誤而非默默外洩。
  if (opts.token && !isTokenHostAllowed(opts.baseUrl)) {
    let host = opts.baseUrl;
    try {
      host = new URL(opts.baseUrl).host;
    } catch {
      /* 用原字串 */
    }
    return {
      ok: false,
      status: 0,
      data: {
        error: `拒絕把存取 token 送往未信任或非加密的主機「${host}」（避免 token 外洩）。本機開發用 http://localhost:3000；自訂正式主機請用 https 並設環境變數 NEXTU_ALLOWED_HOSTS=${host}。`,
      } as T,
    };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 60_000);
  try {
    const res = await fetch(url, {
      method,
      headers: {
        "content-type": "application/json",
        ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const text = await res.text();
    let data: unknown = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }
    return { ok: res.ok, status: res.status, data: data as T };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      status: 0,
      data: { error: `無法連線到 ${opts.baseUrl}（${reason}）` } as T,
    };
  } finally {
    clearTimeout(timer);
  }
}

export function apiGet<T = unknown>(path: string, opts: ApiOptions): Promise<ApiResult<T>> {
  return request<T>("GET", path, opts);
}
export function apiPost<T = unknown>(path: string, opts: ApiOptions, body?: unknown): Promise<ApiResult<T>> {
  return request<T>("POST", path, opts, body);
}
export function apiPatch<T = unknown>(path: string, opts: ApiOptions, body?: unknown): Promise<ApiResult<T>> {
  return request<T>("PATCH", path, opts, body);
}
