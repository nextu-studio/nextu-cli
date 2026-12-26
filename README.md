# nextu-cli

> npm 套件名 `nextu-cli`；安裝後的**指令名是 `nextu`**。
> （`nextu` 這個套件名被 npm 的相似名稱保護擋下——與 `next` / `net` / `nuxt` 過近。）

用終端機或腳本驅動 **Next U** 廣告製作精靈：建案、從商品網址匯入、**上傳本機圖片**、取生成提示、回存生成結果。

這是 Next U 的「三門面」之一（另兩門：本機 stdio MCP server、遠端 MCP `POST /api/mcp`）。三門共用同一後端 `/api/mcp/*`，這支 CLI 是最薄的一層 shell，**零執行期相依**（只用 Node 18+ 內建 `fetch`/`fs`）。

CLI 相對於遠端 MCP 的獨特能力＝**`nextu attach`**：讀你**本機硬碟**上的圖檔上傳（雲端遠端 MCP 碰不到你的硬碟，本機圖進場天生是 CLI 的活）。

## 安裝

```bash
npx nextu-cli --help
# 或全域安裝
npm i -g nextu-cli && nextu --help
```

本機開發（clone 本 repo 後）：

```bash
npm install
npm run dev -- --help        # 用 tsx 直接跑 TS
# 或先 build 再跑
npm run build && node dist/index.js --help
```

## 登入

CLI 打的是 `/api/mcp/*`，需 bearer token（你的個人 PAT，或 OAuth 取得的 access token）。

```bash
# 正式站：互動輸入（推薦）—— 會提示你貼上 token，輸入不回顯
nextu login
# 本機 dev（打 localhost 的 Next 開發伺服器）
nextu login --url http://localhost:3000
# CI / 腳本：從 stdin 讀，token 不進 argv
echo "$NEXTU_TOKEN" | nextu login --token-stdin
```

⚠️ `nextu login --token <值>` 仍可用（相容），但**不建議**：命令列參數會留在 shell history、
`ps` 的命令列、CI log 與 agent 逐字稿裡，刪掉設定檔也收不回來。用了會印警告。

⛔ **`MCP_API_TOKEN` 不是本 CLI 的 token 來源。** 那個環境變數屬於伺服器端的部署設定，
代表站台層級的服務身分（權限遠大於個人帳號），不是你的個人 token。本 CLI 一律忽略它，
只在偵測到時提醒你——避免「機器的 shell 曾匯出過伺服器設定」就靜默換了身分、還蓋掉你已登入
的個人 PAT。個人 token 請用 `nextu login` 或 `NEXTU_API_TOKEN`。

token 存到 `~/.nextu/config.json`。也可用環境變數覆寫：`NEXTU_API_TOKEN`、`NEXTU_BASE_URL`。優先序：`--flag` > 環境變數 > 設定檔 > 預設。

### 設定檔權限

POSIX：目錄 0700、檔案 0600（僅本人可讀寫）。

Windows：Node 的 `mode` 參數對 NTFS ACL **完全無效**，所以 `login` 會另外執行
`icacls <config> /inheritance:r /grant:r "<你>":F` 斷掉繼承、只留本人。若這步失敗（或抓不到
`%USERNAME%`），`login` 會明講「檔案沿用家目錄權限，同機其他帳號可能讀得到」並給你手動指令——
不會假裝已經保護好。

`nextu status` 檢查目前站點/ token /健康/端點是否啟用。

### token 外洩守門

存取 token **只會**送往可信主機：`nextu.studio`（含子網域，須 https）與本機 `localhost` / `127.0.0.1`（dev 可 http）。若 `--url` / `NEXTU_BASE_URL` 指向其他主機，帶 token 的請求會被**擋下**（token 不出機器），`login` 也拒絕存檔——避免被惡意 `--url` 把 token 送到攻擊者主機。自架正式網域：用 https 並設 `NEXTU_ALLOWED_HOSTS=your.domain`（逗號分隔可多個）。

## 典型流程

```bash
nextu create --title "老虎印花棒球帽" --output copy         # → 回傳專案 id
nextu extract <id> "https://…商品頁…"                        # 從網址匯入名稱/描述/圖/logo
nextu attach  <id> ./photos/cap.jpg --role product          # 或上傳本機圖（product|kol|logo）
nextu set-inputs <id> --category 6 --kol --kol-name "張啟山"

nextu prepare <id> s6_copy                                  # 取「生成提示」→ 你用自己的模型生成
echo '<你生成的 JSON>' | nextu save <id> s6_copy --stdin     # 回存（也可 --file <路徑> 或直接帶字串）
```

`prepare`/`save` 是「文字生成反轉」：伺服器**不呼叫付費 LLM、不扣點**，算力由你自己的模型出。`prepare` 印出提示與回存合約；vision 步驟可加 `--save-images <資料夾>` 把商品/代言人參考圖存出來看。

## 用參考圖製作影片（CLI 0.3.0）

先執行 `nextu options --json`。從 `videoModels` 選可用代號，並用 `videoModelOptions` 查該模型的解析度與每秒點數。以下兩種設定擇一，請將 ID 換成專案代號。

```sh
nextu set-settings ID --video-model happywan --video-res 1080p --direction imagePromo
nextu set-settings ID --video-model muse2 --video-res 720p --direction imagePromo
```

HappyWan 支援 720p、1080p，提示詞依序寫 `Image1`、`Image2`。Muse Video 2.0 僅支援 720p，依序寫 `@Image1`、`@Image2`。兩者各幕使用 1–9 張參考圖，按實際圖片順序編號，不用 S14／S15 起始幀。

切換模型後重新執行 `nextu prepare ID s7_script`，依回傳格式重寫腳本並以 `nextu save ID s7_script --file script.json` 儲存。再執行 `nextu derive ID s16_video_prompts` 及 `nextu plan ID`。檢查參考圖、估價和餘額，處理警告並取得扣點同意後，才從場景 0 依序生成。

## 調整 S21 影片時間軸

使用 0.2.0 以上的 CLI，並確認站台支援 S21 剪輯。先執行 `nextu timeline <id> --json` 取得目前的片段與 `expectedUpdatedAt`。這個指令只輸出時間軸摘要。

例如，專案有兩段影片，原本第二段的素材至少四秒。要把它移到第一段、截取原片 0.5 至 4 秒、以 1.25 倍播放，並調整字幕與配樂，將下列內容存成 UTF-8 的 `timeline.json`。請把範例版本值換成剛讀到的整數。

```json
{
  "expectedUpdatedAt": 1797420000000,
  "order": [1, 0],
  "clips": [
    { "position": 1, "trimStart": 0.5, "trimEnd": 4, "speed": 1.25, "subtitleTrim": { "start": 0.2, "end": 2.4 } }
  ],
  "bgmTrim": { "start": 0.5 },
  "bgmVolumeDb": -12,
  "bgmFadeIn": 0.5,
  "bgmFadeOut": 1
}
```

```bash
nextu derive <id> s21_edit --timeline '@timeline.json' --json
```

- 也可用 `--timeline` 直接傳入 JSON 物件字串。省略這個選項會保留原有的自動設定流程。
- `order` 列出所有原位置各一次，`clips[].position` 也以重排前的位置為準，從 0 起算。同一場景出現多次時可分別調整。
- 影片裁切使用原片秒數。字幕以該片段變速後的秒數計算，配樂以成品時間軸的秒數計算。省略 `end` 會跟隨結尾，`null` 可解除字幕或配樂裁切。
- 只需傳入要改的欄位。伺服器會檢查可用範圍。成功時從回應的 `timeline` 核對新順序、時長和新版號。遇到 409 請重讀，再依最新位置調整，不要自動重送。
- 核對後要輸出母片，再執行 `nextu compose <id>` 及 `nextu get-compose <id> <jobId>`。

## 指令一覽

| 指令 | 說明 |
|---|---|
| `login` / `logout` / `status` | 認證與狀態 |
| `health` | 網站健康檢查（公開，免 token） |
| `projects` / `project <id>` | 列出 / 讀取專案 |
| `options` | 合法選項（類別 / 模型 / 各類別行銷概念清單…） |
| `create` | 建立專案 `[--title] [--output copy\|photo\|video]` |
| `set-inputs <id>` | S1–S5：`--output --category --name --desc --kol\|--no-kol --kol-name --kol-style --kol-notes` |
| `set-settings <id>` | S55：`--video-model --direction --unboxing-person --image-ar --video-ar --image-res --video-res --duration --mode` |
| `extract <id> <url>` | 從商品網址匯入 |
| `attach <id> <path> --role product\|kol\|logo` | ★ 上傳本機圖片 |
| `prepare <id> <s6_copy\|s8_product_prompt>` | 取生成提示 `[--language] [--concept] [--save-images]` |
| `save <id> <step> <result\|--file\|--stdin>` | 回存生成結果 |
| `timeline <id>` | 讀取 S21 時間軸與目前版本 |
| `derive <id> s21_edit [--timeline <JSON或@檔案>]` | 設定分鏡、影片、字幕和配樂 |
| `compose <id>` / `get-compose <id> <jobId>` | 開始合成及查詢結果 |

全域：`--url`、`--token`、`--json`（原始 JSON 輸出，供腳本/agent 解析）、`-h/--help`、`--version`。

## 給 agent / Skills

指令支援 `--json` 輸出結構化資料，便於 Skill 解析。搭配 `prepare`（取提示）→ agent 用自己的模型生成 → `save --stdin`（回存），即可把 Next U 產線包成跨 agent 的技能。

## 發佈（npm）

首次發佈由人工執行（`npm publish`，需 2FA）。**之後一律走 GitHub Actions 的 trusted publishing (OIDC)**
——見 `.github/workflows/npm-publish.yml`：沒有任何長期 npm token 需要存放，且 npm 會
自動附上 provenance 證明（使用者可據以驗證「這個 tarball 真的由該 repo 的該 commit 建出來」）。

⚠️ 不要為了自動化而簽發 2FA-bypass 的 granular access token：npm 已宣布分兩階段廢止
（2026-08 起不能做帳號/套件管理、2027-01 起不能直接發佈）。OIDC 是官方指定的替代路徑。
