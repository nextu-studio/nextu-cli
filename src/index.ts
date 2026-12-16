#!/usr/bin/env node
/**
 * nextu —— Next U CLI 進入點。薄殼：解析 argv → 分派到 commands → 印出 → 設 exit code。
 * 傳輸無關的三門面之一（另兩門：stdio MCP server、遠端 /api/mcp）；三門共用同一後端 /api/mcp/*。
 */
import { parseArgs, boolFlag, strFlag } from "./args.js";
import { resolveConfig, readConfigFile } from "./config.js";
import { COMMANDS } from "./commands.js";
// 版本號的單一真相＝package.json（抽成獨立模組是為了讓「路徑解析壞掉會靜默回 unknown」
// 這件事被單元測試盯住，見 version.test.ts）。⛔ 不要在這裡硬編版本字串。
import { VERSION } from "./version.js";

function printHelp(): void {
  const lines = [
    "nextu —— Next U 廣告製作精靈 CLI",
    "",
    "用法：nextu <指令> [參數] [--flags]",
    "",
    "全域 flags：",
    "  --url <baseUrl>   覆寫站點（預設 https://nextu.studio；本機 dev 用 http://localhost:3000）",
    "  --token <token>   覆寫 token（會留在 shell history / ps；一般用 `nextu login` 存起來即可）",
    "  --json            以 JSON 原始資料輸出（給腳本 / agent 解析）",
    "  -h, --help        顯示說明",
    "  --version         顯示版本",
    "",
    "指令：",
    ...Object.entries(COMMANDS).map(([name, c]) => `  ${name.padEnd(14)}${c.summary}`),
    "",
    "典型流程：",
    "  nextu login [--url http://localhost:3000]      # 互動輸入 token（不回顯）",
    '  echo "$NEXTU_TOKEN" | nextu login --token-stdin  # CI / 腳本（token 不進 argv）',
    '  nextu create --title "我的商品" --output copy',
    "  nextu extract <id> <商品網址>            # 或 nextu attach <id> <本機圖> --role product",
    "  nextu prepare <id> s6_copy               # 取提示 → 你用自己的模型生成",
    "  echo '<生成的JSON>' | nextu save <id> s6_copy --stdin",
  ];
  process.stdout.write(lines.join("\n") + "\n");
}

async function main(): Promise<number> {
  const { positionals, flags } = parseArgs(process.argv.slice(2));

  if (boolFlag(flags, "version") === true) {
    process.stdout.write(VERSION + "\n");
    return 0;
  }

  const command = positionals[0];
  if (!command || command === "help" || boolFlag(flags, "help") === true) {
    printHelp();
    return 0;
  }

  const spec = COMMANDS[command];
  if (!spec) {
    process.stderr.write(`未知指令：${command}\n用 \`nextu --help\` 看可用指令。\n`);
    return 2;
  }

  if (flags.timeline !== undefined && command !== "derive") {
    process.stderr.write("--timeline 僅適用於 nextu derive <專案id> s21_edit。\n");
    return 2;
  }

  const fileCfg = await readConfigFile();
  const rc = resolveConfig(
    { url: strFlag(flags, "url"), token: strFlag(flags, "token") },
    process.env,
    fileCfg,
  );

  // 設定解析的提醒（例如偵測到伺服器端共用 token 的環境變數）一律走 stderr，
  // 不污染 stdout（--json 的輸出要能被腳本直接 parse）。
  for (const w of rc.warnings) process.stderr.write(`⚠️ ${w}\n`);

  const result = await spec.run(positionals.slice(1), flags, rc);

  if (boolFlag(flags, "json") === true && result.json !== undefined) {
    process.stdout.write(JSON.stringify(result.json, null, 2) + "\n");
  } else {
    (result.exitCode === 0 ? process.stdout : process.stderr).write(result.text + "\n");
  }
  return result.exitCode;
}

// 用 process.exitCode（而非 process.exit()）讓 Node 自然排空後結束：
//  1) 避免 Windows libuv 的 UV_HANDLE_CLOSING 斷言崩潰——process.exit() 與「管線 stdout 尚未
//     flush 完成的 async handle」關閉競態，實測會讓每個指令 abort 成 exit code 9；
//  2) 確保 stdout/stderr 於管線情境完整 flush。
// 實測自然結束很快（~0.4s，fetch 的 socket 未拖住行程），故不需額外關 keep-alive。
main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    process.stderr.write(`✖ 未預期錯誤：${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
    process.exitCode = 1;
  });
