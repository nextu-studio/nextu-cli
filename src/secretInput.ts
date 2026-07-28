/**
 * 機密輸入（不經 argv）——`nextu login` 的 token 來源。
 *
 * 為什麼需要：`nextu login --token <值>` 會把長期憑證寫進 shell history、`ps` 的命令列、
 * CI 的指令回音與 agent 逐字稿。這些地方都不會自己清掉，也不是使用者刪 ~/.nextu/config.json
 * 就能收回的。長期憑證不該以命令列參數傳遞（同 `docker login --password-stdin` 的理由）。
 *
 * 三條路（優先序見 pickLoginTokenSource）：
 *   • `--token-stdin`：從 stdin 讀（`echo $TOKEN | nextu login --token-stdin`，CI 首選）。
 *   • 非 TTY 且沒帶 --token：視同 stdin（管線餵入）。
 *   • TTY：互動輸入，且**不回顯**（輸入時螢幕上看不到）。
 *   • `--token` 仍可用（相容），但會印警告。
 */

/** 取第一個非空白行 —— 容忍尾端換行與 `echo` 多帶的空行。 */
export function firstNonEmptyLine(text: string): string {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return "";
}

export type LoginTokenSource = "flag" | "stdin" | "prompt" | "conflict";

/**
 * 決定 login 的 token 從哪裡拿（純函式，可單測）。
 * 同時給 --token 與 --token-stdin ＝ 意圖不明 → "conflict"，由呼叫端報錯，
 * 不猜（猜錯的後果是把一個使用者以為沒用到的憑證存起來）。
 */
export function pickLoginTokenSource(o: {
  tokenFlag?: string;
  tokenStdin: boolean;
  isTTY: boolean;
}): LoginTokenSource {
  const hasFlag = !!(o.tokenFlag && o.tokenFlag.trim());
  if (o.tokenStdin && hasFlag) return "conflict";
  if (o.tokenStdin) return "stdin";
  if (hasFlag) return "flag";
  return o.isTTY ? "prompt" : "stdin";
}

/** 讀完整個 stdin（管線 / here-string）。 */
export async function readAllStdin(
  stream: AsyncIterable<Buffer | string> = process.stdin,
): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** 從 stdin 取 token（只取第一個非空行；其餘忽略）。 */
export async function readTokenFromStdin(
  stream: AsyncIterable<Buffer | string> = process.stdin,
): Promise<string> {
  return firstNonEmptyLine(await readAllStdin(stream));
}

/**
 * 互動輸入 token，**不回顯**。
 * 作法：readline 的 output 接一個什麼都不寫的 Writable（terminal:true 時回顯由 readline
 * 負責 → 全部被吞掉），提示字串自己印到 stderr（stdout 留給 --json 輸出）。
 */
export async function promptHiddenToken(
  promptText = "貼上你的 token（輸入不會顯示，按 Enter 結束）：",
): Promise<string> {
  const { createInterface } = await import("node:readline");
  const { Writable } = await import("node:stream");
  const sink = new Writable({
    write(_chunk, _enc, cb) {
      cb();
    },
  });
  process.stderr.write(promptText);
  const rl = createInterface({ input: process.stdin, output: sink, terminal: true });
  try {
    const answer = await new Promise<string>((resolve) => rl.question("", resolve));
    return answer.trim();
  } finally {
    rl.close();
    process.stderr.write("\n");
  }
}
