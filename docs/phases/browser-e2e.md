# browser-e2e（層 4，前端專案，playwright）

真實瀏覽器流程。預設 onFailure=`continue`；**階段必須 `executor: "playwright"`**（save_route 校驗，宣告式 e2e 沒有瀏覽器證據）。**生成用例前先讀 docs/case-card.md**（案例卡硬約束）。

## 1. 納入與依賴（規劃階段就核實，不拖到執行）

- 前端專案預設建議開啟：save_route 對前端專案且路線無 browser-e2e 時返回 `browserE2eSuggested=true`——批准摘要必須向用戶呈現（說明證據鏈價值：全流程截圖/trace 重播/video）；使用者同意就納入並寫入 specials，明確不要才裁掉（理由寫進 notes 留痕）。
- 專案沒裝 playwright：**規劃階段就核實**（查前端 package.json/`node_modules`，或專案內 `npx --no-install playwright --version` 驗證解析，**不要憑全域性 npx 可用就假設專案內可用**）；缺了就把安裝計劃列入批准摘要（命令、`-D` 落 devDependency、`PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`、結束後 `npm uninstall` 可還原）——經使用者在路線評審一次同意，執行階段走 provision_deps 不再發問。

## 2. 瀏覽器優先順序（三層，逐層降級、不跳級）

① 編輯器內建瀏覽器（CDP 附著，`chromium.connectOverCDP`；互動式瀏覽/除錯直接用 builtin-browser MCP）> ② 系統 Chrome/Edge（`channel: 'chrome'/'msedge'`，零下載）> ③ chromium 快取（最後手段）。下載 chromium 永遠墊底：**任何情況下不要自行執行 `npx playwright install`**，瀏覽器獲取只走 `provision_deps` 的計劃審批。

## 3. 生成前必須 `browser_probe`

`browser_probe --args '{"url":"…"}'`——選擇器必須來自探針返回的真實結構（優先 getByRole 語義，其次穩定 data-testid），**禁止憑空寫選擇器**。探針報告的 consoleErrors 裡與被測功能相關的錯誤寫進用例斷言。

## 4. 證據鏈（強制，工具層兜底；v0.8.1 @flow 恒錄）

**證據哲學：報告與復現是資產，其餘證據是耗材。** run_tests 對 playwright 階段預設 `evidence=full`——工具自動生成證據 wrapper config（`use: { trace: 'retain-on-failure', video: 'retain-on-failure', screenshot: 'on' }` + fail-fast 超時）並給命令補 `--trace retain-on-failure` 與 `--output`（產物固定進歸檔）。你不需要手寫這些開關，但必須遵守：

- **不要從命令裡刪掉 `--config=<…>/testroute-evidence.config.mjs`、`--trace retain-on-failure`、`--output=…`**——刪了門禁會點名。
- **逐步截圖必須寫進用例（限 `@flow:` 流程級用例）**：每個關鍵步驟後 `await page.screenshot({ path: process.env.TESTROUTE_ARTIFACTS_DIR + '/NN-步驟名.png' })`（NN 兩位遞增、名稱語義化，如 `01-登入後.png`）——`use.screenshot=on` 只有終態整頁一張，報告圖文要的是逐步截圖。非流程短用例靠自動截圖即可，不要塞逐步截圖（報告體積與執行時間雙稅）。
- **@flow 檔頭必須恒錄重播證據**：含 `@flow:` 用例的檔案頭寫 `test.use({ trace: 'on', video: 'on' })`（覆蓋 config 的 retain-on-failure）——**@flow 的 trace/video 是報告資產，全綠收尾也要能重放點擊過程**（真實教訓：全綠輪 retain-on-failure 零重播證據、帶證據舊輪被 retention 修剪，報告淪為純文字）。非 @flow 用例不寫，維持 config 的 retain-on-failure。
- 檔頭 `test.use({ trace: 'retain-on-failure', video: 'retain-on-failure', screenshot: 'on' })` 可省（wrapper 已覆蓋），寫了更好：手工復現時靠它自證。
- **trace/video 的要求分層**：@flow 用例**恒錄**（報告資產，不分過敗）；非 @flow 失敗用例的 trace 為歸因必需（retain-on-failure）；非 @flow 通過用例不留重播證據（體積與執行時間雙降）。
- **video 依賴 playwright 快取裡的 ffmpeg**：缺 ffmpeg 工具自動降級 video=off（trace/截圖仍在，notes 留痕）。想補：與使用者確認後從 npm registry 取（`@ffmpeg-installer` 包內自帶 ffmpeg.exe，複製進快取 `ffmpeg-<版本>\` 目錄按平臺重新命名），不要執行 `npx playwright install`。非流程短用例產不出影片是 Playwright 常態（頁面開啟太短，錄影 encoder 來不及落檔），缺了記 note 放行、不必降級重跑。
- **架構 × 證據相容性（先決策後跑）**：per-test video 只在**逐用例獨立 context** 下存在。@flow 要恒錄 video（報告重放資產）：逐用例獨立 context，登入態用 `storageState` 復用（速度接近共享 context）；採用共享單一 context（serial 復用登入頁面）架構時，video 天生掛不到單條用例——直接一開始就 `evidence:"trace"` 並在 evidenceReason 寫架構理由，不要等門禁攔了再降。**架構決策先於證據檔位**（真實事故：共享 context 架構下 17 次 E_GATE 後才降級，燒掉數小時）。
- **迭代經濟學**：修用例的迭代輪傳 `rerunFailed:true`（只重跑失敗用例，秒級；@flow 恒錄下重跑的 @flow 用例仍會產出重播證據）＋必要時 `evidence:"trace"`（免 video 編碼），最終收口那輪才 `evidence:"full"`（門禁只查最近一次 run）。**flaky 紀律（v0.9.0 門禁兜底；v0.10.1 指紋化）**：沙箱與專案樹零改動的全量重跑＝賭 flaky 變綠——連兩輪零改動就停手讀 trace 逐敗例歸因；敗例總數穩定（如 4/13 → 4/13）＝確定性失敗，修用例而不是重跑。**健康的迭代形態是每輪重跑前必有新改動**——triage note 是權威迭代記錄（真實教訓：mtime 事後回溯有「後寫覆蓋洗史」盲區，兩份歸檔 18 對「重跑對」信號複核全為 test-bug 迭代誤報，v0.10.1 起改沙箱內容指紋判定）。統計性重試交給 `retryFailedOnce`（playwright 已注入原生 `--retries=1`）——同指紋與零改動兩道門禁都會硬攔（後者逃生口 `retryUnchangedReason`）。
- **降級/關閉證據必須顯式宣告並留痕**：run_tests 傳 `evidence:'trace'` + `evidenceReason`（video 關，@flow 的 video 期望一併關）；`evidence:'off'` 僅當 .testfile/使用者明寫不用證據才允許，兩者必填 `evidenceReason`（引用使用者要求或 ffmpeg 依據），理由進 run 記錄與報告。已有完整解析報告、只想重新蓋證據等級（如 video 不達標轉 trace）→ run_tests 傳 `reuseLastRun:true` + `evidence` + `evidenceReason`：沿用上輪產物重新核驗門禁，免整輪重跑（沿用輪的證據會自動收養進新槽位）。
- channel 按 browser_probe 返回的 browserVia 選（`test.use({ channel: 'chrome' })` 或 `'msedge'`）。

**證據門禁（硬門禁）**：update_phase(passed) 前引擎複查最近一次 run 的 `evidenceGate`——截圖逐用例必備；**trace 對 @flow（恒錄）∪ 失敗用例**要求；**video 對 @flow 用例（恒錄）**要求（evidence=full 且 ffmpeg 在場）。`compliant=false` 直接 E_GATE 攔下。出路按報錯提示：修命令/補證據重跑，或 `reuseLastRun:true` 沿用上輪產物重驗（免重跑），或 `evidence:"trace"` 降級重跑（附理由），或使用者明寫不要證據才 `evidence:"off"`。最終報告對未達標 run 標 **⚠ 證據門禁未達標**。

## 5. 雙迴路迭代（證據靠腳本、診斷靠 MCP）

瀏覽器操作有兩條**並列**迴路，由 agent 在同一 session 交替調度——不是腳本調用 MCP，也不是二選一：

- **證據迴路（慢、權威）**：歸檔證據一律由 playwright spec 經 `run_tests` 產出（report.json、每案例計數、逐步截圖、coverage）——引擎門禁只認結構化報告。MCP 互動會話**不得作為歸檔證據來源**：產不出 per-case 結構化結果、不可重放、覆蓋受對話回合預算約束（每步一次模型回合，十幾條流就是上百回合 vs 腳本機器時間並行重放）。
- **診斷迴路（快、互動）**：run 失敗且錯誤文本不足以歸因時（strict violation、元素 disabled、文案匹配失敗、i18n 鍵缺失、waitForResponse 超時等），**先診斷後改碼**——用 MCP 互動瀏覽器（§2 builtin-browser）導航到失敗頁現場復現：驗證選擇器真實結構、實際渲染文案、元素可用狀態，定位根因再動用例。**禁止無診斷盲改重跑**——比「瞎猜→改碼→重跑全套→讀報告」快一個量級（真實案例：11/16→15/16→16/16 三輪收斂，每輪根因——i18n 鍵缺失、exact 文案匹配、waitForResponse 模式過時——都是 MCP 現場診斷定位的）。
- **收斂節奏**：腳本跑 → MCP 定位根因 → 修用例 → `paths` 單跑該檔驗證 → 過了再全套收口；同指紋連續失敗時換診斷手段（trace 重播/失敗截圖），不加長重試。

## 6. 命令約束

- 預設命令自帶 `--reporter=json --trace retain-on-failure --output --config=<證據 wrapper>`；覆蓋 command 時工具會把四樣補進 `playwright test` 段（沒寫 `--reporter` 會自動補 `--reporter=json`；帶了非 json 的 `--reporter` 啟動前秒拒）——**不要手刪**。
- **自定義命令必須含 `playwright test` 段**（node 自管指令碼掛名 playwright 會被 E_GATE 拒絕）；覆蓋 command 時仍須保證報告落歸檔（保留 `--reporter=json` 與 `PLAYWRIGHT_JSON_OUTPUT_*` 生效，config 內勿覆寫 outputFile）。

## 7. 頁面覆蓋上報

沙箱指令碼把瀏覽器實際訪問過的頁面路由寫入環境變數 `TESTROUTE_PAGES_COVERAGE_FILE` 指向的檔案（JSON 陣列，如 `["/login", "/items/42"]`）。

- **上報值必須與頁面盤點逐字一致**（照抄 `TESTROUTE_PAGES_FILE` 快照裡的路徑），不得拼出 `//xxx` 這類多一道前導斜槓的路徑——含 `//` 引擎拒收：不計入覆蓋、警告點名，頁面按缺口處理。真實事故：`BASE + '/shopping'` 而 BASE 已帶斜槓 → URL 拼成 `//shopping`，SPA 路由不匹配落在首頁，上報卻被歸一成 `/shopping` 記成"已覆蓋"，截圖證明頁面從未渲染。
- 盤點 ≥5 頁時不上報 = finalize 頁面門禁把全部頁面記為缺口。
- 測試指令碼可用歸檔快照 `web-pages.json`（環境變數 `TESTROUTE_PAGES_FILE`）逐頁規劃訪問。

## 8. 流程基線與深度門禁（scope=full 硬門禁，數量 + 對賬雙閘）

save_route 對 scope=full 的前端專案返回 `browserE2eFlowBaseline`——由專案盤點**推導的必測業務流清單**（`auth` 登入→核心操作→登出、`crud-<module>` 每模組 UI 增刪改查、`form-error` 表單錯誤態），**批准摘要逐條列出**，用例按清單生成。update_phase(passed) 前兩道閘：

1. **數量**：用例數 ≥ `max(4, ceil(頁面盤點數/4), 流程基線數)`（`browserE2eFlowBaseline.minCases` 就是這個數）；
2. **對賬**：清單裡每條業務流必須有用例標題帶 `@flow:<id>` 標籤（如 `"註冊登入主流程 @flow:auth"`）——純頁面走查沒有標籤、對不上賬。缺流 → 補對應用例重跑（生成前先 browser_probe），或使用者確認裁剪後 `fullFlowWaiver` 寫 `{ "phase": "browser-e2e", "reason": "…" }` 留痕。

**每條流程級用例覆蓋一個完整業務流**；頁面走查最多算 1 條。

**基線是下限不是上限**：測試角度數由清單決定——規劃時盤點到未開的角度（空狀態、低權限/未登入視角、跨頁同步等）就**主動增補對應 `@flow` 流**（照開標籤、照對賬），不要壓著 minCases 底線交卷；響應式/多瀏覽器角度歸 `compatibility` 階段。

## 9. 落地斷言（跳轉後必斷"到達了"，不是隻斷 URL）

`page.goto(X)` 之後 `toHaveURL(X)` 必然成立——URL 斷言只核對位址列，**與頁面渲染無關，屬無效斷言**。真實事故：`goto('//shopping')` 落在首頁，`toHaveURL(/shopping/)` 與"body 非空"全部通過，7 張截圖 6 張是首頁，playwright 判 passed。

每次跳轉/路由切換後**必須斷言目的地頁面的特徵內容**——該頁獨有的標題、文案或元素（從 browser_probe 抓的真實結構裡選，如"購物清單"頁頭、庫存表格首列）；登入流要斷言登入態標識（使用者名稱/頭像/登出入口）而非僅 URL 變化。斷言內容寫進案例卡"預期"欄位。

## 10. 功能斷言補充（冪等 / 寫後讀）

- **寫後讀**：儲存/提交操作後，重新進入列表或詳情頁斷言資料出現且一致——"提交成功 toast"不是持久化證據。
- **重複提交（UI 層）**：提交按鈕連點兩次 / 網路慢時重放 → 不產生重複資料（列表只有一條、金額只扣一次）。前端防抖是否到位屬功能斷言；服務端冪等歸 e2e（docs/phases/e2e-http.md §功能覆蓋方法論）。
