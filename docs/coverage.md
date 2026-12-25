# API/頁面覆蓋與深度基線（工具強制，"全流程測過"的硬標準）

覆蓋不靠自覺：盤點 → 上報 → 矩陣逐格判定 → finalize 硬門禁。涉及任何 HTTP API 或前端頁面的路線，規劃前先讀本檔案。

## 1. 先盤點再規劃（apiSurface 是硬依據）

`scan_project` 返回 `apiSurface`（端點總數 / 鑑權端點數 / 模組清單 / 解析來源）。**端點數 ≥5 即視為 API 專案**，approve 時工具強制校驗深度階段。有 HTTP API 的專案，api-functional/negative/boundary 不是"可選最佳化"而是基線。

## 2. 深度門禁（save_route / approve 攔）

API 專案路線缺 `api-functional`（或 `e2e`/`integration` 之一）+ `negative` + `boundary`，盤點裡有鑑權端點還缺 `authz` 時，save_route 返回 `depthBaseline.gaps`（非空列明缺什麼），approve 被 E_GATE 硬攔。

- 確有理由裁剪：`"depthWaiver": { "reason": "<使用者理由>" }` 留痕後放行，報告如實標註——**先向使用者說明缺口再走豁免，不許靜默裁**。

## 3. 每模組深度（用例怎麼才算夠）

每個模組的端點至少覆蓋——正常主流程、CRUD 全操作、資源歸屬三身份（屬主 / 其他使用者 / 未認證）、非法輸入（錯型別/缺欄位/非法格式）、邊界（空串/0/超長/最大值/空陣列）。

**"113 個端點只測了 30 個"不叫測過**：finalize 的覆蓋硬門禁會在缺口清零前直接攔下收尾；「API 覆蓋矩陣」段按模組列明已測/總數與未覆蓋端點清單，未覆蓋 = 補測優先順序。

## 4. 覆蓋上報（run_tests 自動收集進 result）

沙箱指令碼把實際觸及的端點寫入環境變數 `TESTROUTE_COVERAGE_FILE` 指向的檔案——JSON 陣列：

- 每項 `"METHOD /path"`（如 `["GET /api/items", "POST /api/items"]`；路徑引數寫實際值即可，工具自動歸一化對齊盤點：`/api/items/42` ≙ `/api/items/{p}`），或
- `{ "method": "POST", "path": "/api/items", "kinds": ["negative","boundary"] }`（kinds 顯式宣告該端點被哪類深度用例觸及；預設按所在階段歸類：negative 階段→negative、boundary→boundary、authz→authz、其餘→functional）。

不寫不影響執行，但覆蓋門禁會把對應端點全部記為缺口——**沙箱 HTTP 用例必須上報**。

## 5. 非冪等 POST 的副作用約束

盤點裡有觸發長任務/外部呼叫/不可逆寫入的 POST（LLM/VLM 生成、發郵件、支付、批次匯入、註冊類……），矩陣/覆蓋指令碼**不得為湊數盲目打真實請求**：

- 先讀路由程式碼確認哪條分支是純請求校驗（缺欄位 422 / 非法格式 400），用合法負向樣本上報覆蓋；
- 確實會觸發分鐘級長任務或不可逆副作用的主流程分支，走 `coverageWaiver` 留痕或在該階段用 skip 註明原因，不許硬打。**用例 docstring 寫「只測請求校驗路徑」不算數——以程式碼分支與實際執行耗時為準**。
- 真實事故：覆蓋矩陣對「AI 生成每日選單」端點全量 POST 真實請求，後端每次真調 LLM/VLM（單次 245s/781s），疊加測試自身註冊流量觸發限流退避，整輪執行撞 300s 超時、0 用例入檔。
- 同類約束適用於註冊/登入類端點：批次用例共享一個會話，避免每例新註冊撞限流（限流視窗 5 次/60s 級別時連續註冊必然雪崩）。

## 6. 端點 × 深度用例矩陣（finalize 硬門禁）

每個盤點端點按其輸入面/鑑權標記要求深度用例——`functional` 恆必需；有輸入面（body/路徑引數/query）→ `negative` + `boundary`；受保護端點 → `authz`。所有 run 上報合併後逐格判定，缺口清零前 **finalize 被 E_GATE 硬攔**。

- **要求降級**：`negative`/`boundary`/`authz` 在對應階段被裁剪（depthWaiver）或跳過時，該類要求整體降級不攔（報告如實標註）；`functional` / `authz`（階段在路線裡時）恆攔。
- **點範圍（focus）下的矩陣**：路線帶 `route.focus` 時，finalize 先按已批准的 `focusResolved` 快照把盤點過濾到範圍內再逐格判定——**範圍內深度要求一項不減**（有輸入面照樣要 negative+boundary、受保護照樣要 authz），範圍外端點不入賬。報告「覆蓋矩陣」段標注「點範圍生效：僅對賬範圍內 X 個端點（全專案盤點 Y 個）」，覆蓋結論只及範圍內——focus 是劃定責任邊界，不是全量測過的證明。focus 模式無視 ≥5 盤點閾值（圈 2 個端點也逐個對賬）。
- **迴圈收口**：run_tests 響應帶 `coverageNow`（累計矩陣 + 剩餘缺口 `endpointGaps`）——按缺口清單逐輪補測，直到清零。歸檔快照 `api-endpoints.json` / `web-pages.json`（環境變數 `TESTROUTE_ENDPOINTS_FILE` / `TESTROUTE_PAGES_FILE` 注入沙箱）是工具寫好的盤點清單，**鋪覆蓋時逐端點寫用例，不要憑感覺挑**。focus 模式下快照只含範圍內端點/頁面（讀檔時注意：無 focus 是端點陣列，有 focus 是 `{focus:true, focusTotal, inventoryTotal, endpoints:[...]}` 包裝——按 `endpoints` 欄位取清單）。
- **逐項豁免（不是後門）**：個別端點/頁面確實無法測試（第三方代理端點、只讀賬號缺憑據等）→ 路線裡登記 `"coverageWaiver": [{ "endpoint": "PUT /api/items/{p}", "reason": "<理由>" }]` 或 `{ "page": "/admin", "reason": "<理由>" }`。**endpoint 必須寫 `"METHOD /path"`（帶 method）**——缺 method 與矩陣對不上，save_route 直接拒收。報告「覆蓋豁免」表原樣引用理由；整條路線不測完就收工不被允許。

## 7. 頁面覆蓋（前端專案）

前端盤點 ≥5 頁且路線含非跳過的 `browser-e2e` 時，瀏覽器用例訪問過的頁面逐頁對照——browser-e2e 沙箱指令碼把訪問過的頁面路由寫入環境變數 `TESTROUTE_PAGES_COVERAGE_FILE` 指向的檔案（JSON 陣列，如 `["/login", "/items/42"]`）。上報值必須與頁面盤點**逐字一致**（照抄 `TESTROUTE_PAGES_FILE` 快照），含 `//` 的路徑引擎拒收——細則與事故案例見 docs/phases/browser-e2e.md §頁面覆蓋上報。

## 8. 覆蓋率產出（可選增強）

覆蓋率由目標專案自己產出，TestRoute 只解析 LCOV：

- vitest：`--coverage --coverage.reporter=lcov`（建議 `--coverage.reportsDirectory` 指到沙箱內）
- jest：`--coverage --coverageReporters=lcov`
- pytest：`--cov --cov-report=lcov`

run_tests 顯式傳 `coverage: true` 才解析（預設關閉；`coverageFile` 不傳則自動探測 coverage/lcov.info）。覆蓋率最低的檔案 = 補測試優先順序清單。

## 9. 覆蓋缺口補測（標準打法：coverage-matrix 階段）

finalize 被覆蓋門禁攔下（E_GATE「API 覆蓋矩陣缺口」）時，收口次序**補測優先、豁免兜底**：缺口是「還沒測到」的就用補測清零；coverageWaiver 只留給 genuinely 測不了的端點/頁面（第三方代理、只讀缺憑據），**禁止整批豁免湊收口**——「84 個缺口全豁免」與「不測完就收工」同罪。

- **標準形態**：路線末尾追加自訂階段（id 慣例用 `coverage-matrix`，自訂 id 合法，進度檔與報告一眼可辨；kind=execute、onFailure=block、executor 按專案選 pytest/vitest/…），沙箱建 `sandbox/coverage-matrix/` 子目錄。腳本讀 `TESTROUTE_ENDPOINTS_FILE` 快照，對每個缺口端點按 §6 要求的維度生成樣本用例，`TESTROUTE_COVERAGE_FILE` 顯式帶 kinds 上報；按 run_tests 響應的 `coverageNow.endpointGaps` 逐輪收口到清零。
- **已 passed 的階段是狀態機終態**，不可直接重跑——要嘛 save_route 重批後整套重跑該階段，要嘛（推薦，只打缺口不重燒全量）追加 coverage-matrix 補測階段。
- **加階段＝路線變更，必須重新評審**：停下向使用者呈現補測計畫（缺口規模、擬生成用例數、預估耗時、非冪等端點的規避策略），確認後 save_route(action="approve") 重批再執行，**不得靜默加階段**。
- **安全約束（§5 全部適用，補測量大尤須自查）**：非冪等 POST（LLM 生成/支付/發信/註冊）只打請求校驗分支——畸形 JSON/缺欄位湊 422/400，不觸發真實副作用；路徑參數用合法格式但不存在的 id（404 語義，避開已知 500 家族）；已知缺陷端點 xfail(strict=False) 留證不裝綠；註冊/登入類共享會話防限流雪崩。
- **迭代紀律**：生成器先拿 2–3 個端點煙測再全量鋪——生成器自身 bug 會把整輪打成一片紅（真實事故：變數名筆誤 NameError，244 用例 238 敗，全量跑完才定位，白燒一輪）。煙測確認三件事：用例能跑、結果被執行器正常解析、上報檔案被收進 `coverageNow`。
- **補測腳本也是測試檔案**：檔頭案例卡、唯一標記（`testroute-` 前綴/`testroute-*@test.local`）、真實清理步驟一項不少（docs/case-card.md）。
- **頁面缺口同理**：browser-e2e 缺口頁面按 §7 補訪、補上報；確實訪不了的才逐項 page waiver。
