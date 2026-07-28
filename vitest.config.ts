import { defineConfig } from "vitest/config";

/**
 * 本套件專用的 vitest 設定。
 *
 * ⚠️ 這個檔案**必須存在**，不能靠「反正底下只有測試檔」而省略：
 * vitest 找不到設定檔時會**往上層目錄走**，於是把這個套件放進任何更大的工作區底下時，
 * 它會撿到上層的 `vitest.config.ts`，而那份設定的 import 未必解析得到——本機因為上層裝了
 * node_modules 而看不出問題，乾淨環境（CI）則會失敗：
 *
 *     failed to load config from …/vitest.config.ts
 *     Error: Cannot find module 'vitest/config'
 *
 * 這是典型的「本機綠、CI 紅」——差別只在有沒有上層的 node_modules。
 * 有了本檔，設定查找就停在套件邊界，本套件才是真正獨立、可單獨安裝與測試的。
 */
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    environment: "node",
  },
  css: {
    // ⚠️ 同一個「往上層走」的坑，第二個入口：Vite 會自行搜尋 PostCSS 設定，一路走到
    //    上層的 postcss.config.*，而那種檔通常 require 一個本套件沒裝的外掛，於是掛在：
    //      Failed to load PostCSS config … Cannot find module '<某個 PostCSS 外掛>'
    //    給一個明確的空設定就會停止搜尋。本 CLI 是純 Node、零 CSS，不需要任何 PostCSS 處理。
    postcss: { plugins: [] },
  },
});
