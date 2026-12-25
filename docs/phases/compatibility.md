# compatibility（層 5，前端專案 scope=full 必納，continue）

多環境表現一致：多瀏覽器/多視口。

## 何時納入

- scope=full 且前端專案 → 必納；其餘時候僅使用者開啟（specials）。
- 條件不滿足自動不要求（不要硬湊）。

## 怎麼做

- executor：`generic`（playwright projects 矩陣：**系統瀏覽器 channel × 視口**——`channel: 'chrome'` / `'msedge'` 按 browser_probe 返回的 browserVia 選，× 桌面+移動寬度各一；專案內 playwright 可用性核實方式見 docs/phases/browser-e2e.md §納入與依賴）。
- **projects 矩陣禁止裸 `chromium`/`firefox`/`webkit`**（v0.8.7，真實事故：compatibility-01/02 四用例全數 `browserType.launch: Executable doesn't exist`——專案 playwright 需要的 bundled chromium 版本快取裡沒有，且 firefox/webkit 只在快取、未經 provision_deps 審批不可下載；截圖 0/4 又觸發證據門禁，一錯雙罰）。矩陣成員一律用系統 channel；bundled chromium 只出現在三層優先順序的兜底層。
- 範圍剋制：主流程（登入 + 1-2 條核心操作）在多瀏覽器跑通即可，不必全量用例矩陣化；視口至少桌面 + 移動寬度各一。
- 瀏覽器獲取走三層優先順序（內建 CDP > 系統 Chrome/Edge > chromium 快取），**任何情況下不要自行執行 `npx playwright install`**。
- 用例帶案例卡；用例級結果義務見 docs/phases/unit.md。
- **截圖落點（硬規則，真實事故教訓）**：`page.screenshot` 的 `path` 一律寫 `path.join(process.env.TESTROUTE_ARTIFACTS_DIR, 'compat-<瀏覽器>-<視口>-<頁面>.png')`——該變數引擎對**所有執行器注入**（含 generic，絕對路徑指向歸檔 `runs/<runId>/raw/artifacts/`）。**禁止相對路徑、禁止 `|| '.'`/`|| cwd` 式回退**：run 的 CWD 是專案根，回退會把截圖散落專案樹（真實事故：8 張相容性截圖落進 `frontend/`，finalize 殘留門禁就此而設）。finalize 有殘留掃描門禁兜底，但正確寫法一次到位。

## 結論與處置

- 差異 = 疑似缺陷（樣式塌了/互動不可用），交 `record_triage`（體驗類 P3，功能不可用 P2，核心流程在主流瀏覽器壞 P1）。
- onFailure=`continue`：結論進報告；多瀏覽器全綠也如實記錄"僅在 X/Y/Z 驗證"。
