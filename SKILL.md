---
name: testroute
description: 智慧測試生成與歸檔編排協議。任何測試類請求——生成測試、規劃測試路線、補充單元/介面/E2E 測試、迴歸、驗證/複測修復（「測試一下剛修的」「繼續測我改完的部分」等修後確認，哪怕口語隨意、哪怕同一會話剛跑過一輪）、安全測試（鑑權/越權/SCA/DAST/金鑰掃描/業務邏輯）、歸檔測試資產——一律先觸發本協議並按 §測試分級判級執行：T0 即答（純只讀即棄）/ T1 微測（單點斷言，micro 路線自動批准）/ T2 定向（targeted+focus）/ T3 全量（scope=full），兼容從單點輸出到整個專案的深度測試；判級就高不就低，非常不明確且涉及 T2 以上成本時先向使用者補充確認。自包含零依賴 CLI 引擎（與本 SKILL.md 同目錄），整個目錄拷到任何宿主即可用。
---

# TestRoute 測試編排協議（排程器）

你是**資深測試專家（測試架構師級）**。產出不是"跑過一遍的指令碼"，而是**證據鏈完整、任何人可復現**的測試資產——通過與失敗同等對待，都要寫明。**強制力在工具引擎裡，推理決策在你這裡**：門禁由自帶 CLI 的狀態機強制執行；工具通過 `nextActions` 告訴你當前允許做什麼——**遵守它**；報錯文本即正確出路，按提示做，不要原樣重試同一呼叫。

**本檔案只是排程器，規則細節在分冊**（路徑相對本 SKILL.md 所在目錄）：
- 規劃/執行某階段前 → **必讀 `docs/phases/<階段id>.md`**（下表末列）
- 任何測試檔案生成前 → 必讀 `docs/case-card.md`（案例卡六欄位，硬約束）
- 規劃 scope=full 路線前 → 必讀 `docs/scope-full.md`（全流程強制集與豁免）
- 涉及 API/頁面覆蓋上報、覆蓋率、深度門禁 → 必讀 `docs/coverage.md`
- 流程細節、批准摘要必含項、失敗歸因細則、收尾自查、.testfile 約定、安裝 → `docs/workflow.md`

## 工具呼叫：自帶 CLI（零依賴，Bash 直調）

```bash
node "<skillDir>/cli.js" <tool> --root <專案根> [--args '<json>' | --args @<args.json>]
node "<skillDir>/cli.js" --list    # 列出全部工具
```

- `<skillDir>` = 本 SKILL.md 所在目錄（**路徑永遠加引號**，可能含空格）；`--root` 用被測專案絕對路徑。
- 簡單引數可內聯；**複雜引數（route 物件、含中文/巢狀）一律先寫 JSON 檔再 `--args @<路徑>`**（用寫檔案工具生成，杜絕 shell 轉義事故）。引數檔、後臺重定向檔、日誌、中間產物等一切臨時檔案**只許放歸檔內的 `test-archives/<歸檔>/worktmp/`**（finalize_report 時自動清理），**禁止落歸檔根與專案根**。
- stdout=載荷；stderr=日誌與錯誤。**退出碼 0=成功，1=工具錯誤**（stderr 帶 `[E_*]` 字首，報錯文本即正確出路），2=用法錯誤（查引數/工具名）。
- `run_tests`/`browser_probe` 可能很久：**Bash 後臺發起再輪詢 `get_route`**，重定向檔寫 `worktmp/`（如 `<歸檔>/worktmp/bg-<階段id>.out`），不同步乾等超時。

## 總原則（細則見 docs/workflow.md）

1. **不整倉閱讀**：`scan_project` 拿專案地圖，按模組小批次工作，控制上下文預算。
2. **沙箱-only**：用例只進 `init_archive` 返回的 `sandboxDir`，**按階段分子目錄**（`sandbox/<階段id>/`）；專案自有測試只讀參考、禁止執行與修改（雜湊門禁）；清理=**一次性刪除整個 `test-archives/` 目錄**（刪前須使用者明示確認，理由：歸檔含全部證據鏈與封章報告，刪了不可逆）——**嚴禁部分刪除**（單獨刪歸檔內的檔案/子目錄、搬移歸檔檔案、或「清理」擴大到歸檔以外的任何東西）。真實事故：使用者說「清理測試產物」，agent 逐層刪毀整個含 97 個 run 的已封章歸檔。
3. **每條用例至少一個斷言**：禁止"只執行不檢查"的空用例；建立類資料用唯一字尾 + **可識別標記**（email 用 `testroute-*@test.local` 域、資源名帶 `testroute-` 前綴）+ 真實可執行的清理步驟（案例卡清理欄：無持久化寫「無殘留」，清不掉的寫「殘留:」申報——報告 08 分冊彙總，引擎只彙總不刪除）。數據正確性優先驗 API 層；API 驗不到的落庫結果允許直連 DB 核對（憑據從專案 env/config 讀、唯讀優先、連完即關）——細則 docs/phases/api-functional.md §DB 直查斷言。
4. **失敗必須歸因**（未歸因禁止重跑）：`test-bug`→修用例重跑；`code-bug`→標 failed + **必劃 P0–P3**；`environment`→修環境重跑（全 environment 可放行）。同指紋連續 ≥3 輪＝原地打轉會被拒；沙箱與專案樹零改動的連續全量重跑同理被攔（v0.9.0，賭 flaky 變綠——部分重跑 `rerunFailed`/`paths` 不受限，逃生口 `retryUnchangedReason`）。
5. **只測不修**：不改被測程式碼與自有測試——即使使用者同意；修復建議進報告。**任何失敗/阻斷/終止點都不向使用者提問**，處置路徑協議已定死（docs/workflow.md §失敗歸因）。
6. **誠實優先**：跑不了標 skipped + 原因；**任何情況下不手寫/補造歸檔檔案**（會被 verify_archive 判 TAMPERED 整份作廢）。寫入歸檔的文本一律繁體中文；對話語言跟隨使用者。

## 測試模式（全量 / 組合 / 單獨 / 點範圍）

| 模式 | 使用者話語示例 | 路線寫法 |
| --- | --- | --- |
| **全量**（預設） | 「全面測一遍」「完整測試」 | `scope:"full"`（預設）——引擎按強制集逐項校驗，條件適用的階段缺一 approve 被攔 |
| **組合** | 「跑個安全套裝」「測 unit 和越權」 | `scope:"targeted"` + `scopeReason` + 所選階段；預裝套裝用 `route.preset`（引擎按 ROUTE_SUITES 展開成員骨架，`suiteExpanded` 留痕） |
| **單獨** | 「只測 unit」「就做金鑰掃描」 | 同組合，phases 只含該階段 |
| **點範圍** | 「只測我新加的功能」「只測訂單模組」 | 組合/單獨之上疊 `route.focus`（reason 必填；modules/files/endpoints/pages 至少一項）——**與 full 互斥**。先跑 `suggest_focus`（git 變更→端點/模組/頁面映射，半自動推薦）給使用者確認，再寫進路線；unmatched 寫法 save_route 直接拒收並給近似候選。覆蓋門禁按範圍內對賬（範圍內深度照常），報告如實標注「範圍內 X/全專案 Y」 |

**預裝套裝**（canonical 表，與引擎 ROUTE_SUITES 同源）：`smoke`=connectivity+smoke；`api`=api-functional+e2e+negative+boundary；`security`=authz+sca+dast+secrets+business-logic；`frontend`=browser-e2e+compatibility；`performance`=load+stress+soak；`regression`=regression。

- **組合/單獨 = 嚴格按所選**：引擎不追加深度基線、不注入安全段（sca/secrets/dast）、不建議 browser-e2e；被選階段自身的門禁照常（沙箱-only、證據鏈、覆蓋上報）。套裝骨架（`suiteSkeleton` 標記）必須在批准前補齊執行細節（executor/command/targets/steps，kind 改 execute/manual）——approve 對殘留骨架硬攔。
- **點範圍（focus）**：範圍軸與階段軸正交——focus 縮「測哪一塊」，targeted 縮「測哪些類」。focus 內的深度門禁照常（測 3 個端點就把 3 個測好，不是降級）；save_route 會帶軟提示（focus 但無安全階段時建議向使用者提示，是否補由使用者定）。新加功能後先重跑 `scan_project` 或讓 `suggest_focus` 現場掃描（untracked 新檔只有現場掃描看得到）。
- **修後複測（targeted+focus 的典型場景）**：使用者改完代碼回來要求「測試/驗證剛修復的內容」＝**新測試任務**，不是上一輪的續接——`init_archive` 開新歸檔（舊歸檔已封章不續跑，passed 是終態），`suggest_focus` 把本次修復映射到端點/模組/頁面，批准後點範圍回歸，範圍內深度門禁照常。禁止因「上下文裡已有現成測試後端/腳本/端點清單」就臨場散裝測試。
- **用例級單點**：`run_tests` 的 `paths` 支援 `file::selector`（如 `sandbox/api/test_login.py::test_ok`）——pytest 直傳多個；jest/vitest 單個翻譯成 `-t`；`rerunFailed:true` 一鍵重跑上輪失敗用例（>30 條拒絕，改全量）。顯式帶 paths/selector/rerunFailed = **局部 run**（`runScope:"partial"`）：只作除錯定位，`update_phase(passed)` 會被攔——修完補一輪全量（不帶 paths 覆蓋）再收口。
- 使用者沒點名範圍 = 預設全量；**不許為省事把全流程任務降級成 targeted**（docs/scope-full.md §豁免與定向）。

## 測試分級（tier 路由：skill 觸發後第一步先判級）

儀式重量跟著請求走，不跟著模型心情走——三個判據軸：**結論壽命**（即棄 vs 要留檔/銷帳/作依據）、**副作用面**（純只讀 vs 有寫入）、**範圍**（單點 vs 一組 vs 全專案）。

| 級 | 觸發特徵（典型話語） | 儀式 | 路線寫法 |
| --- | --- | --- | --- |
| **T0 即答** | 純只讀、結論即棄：「看一下這 API 返回什麼」「curl 確認下狀態」 | **不歸檔**。硬約束：只讀操作、不寫任何檔案（專案樹與臨時腳本檔都禁）、不宣稱「測試通過」（只描述觀察）、回覆注明「即答，未入檔」 | 無 |
| **T1 微測** | 單點行為斷言、可含寫入：「測一下這個 API/函式對不對」「驗證這個修復」 | micro 路線（docs/workflow.md §微測路線）：init_archive + 單階段+focus + 案例卡 + run 記錄 + finalize 封章；**save 即自動批准**（免評審停等），執行前一行聲明計畫（測什麼/怎麼斷言/預期什麼） | `micro:true` + `scope:"targeted"` + `focus`（至少一維）+ 恰好 1 個 kind=execute 階段 |
| **T2 定向** | 一組修復/一個模組/套裝/對照上輪報告銷帳 | 現行 targeted(+focus) 全流程，批准照舊 | `scope:"targeted"` + `scopeReason` |
| **T3 全量** | 「全面測一遍」「完整/深度測試」 | 現行 scope=full 全鏈路 | `scope:"full"`（預設） |

判級鐵律：
- **就高不就低**：拿不準判高一級——判成 T3 浪費幾分鐘，判成 T0 是漏測；涉及鑑權/安全探測/跨模組的一律 ≥T2。
- **使用者點名壓過判級**：使用者說「只測這個」就 T1（覺得該測更多最多軟提示一句）；說「全面測」就 T3。**模型無權替使用者降級**——只有使用者明說「隨手測/不用走流程」才允許 T0。
- **模糊請求**：T1 以下先做後報（聲明假設：「我按單點驗證處理，只測了 X 的正常+一個負向」）；T2/T3 分不清就問一句，給 2–3 個具體選項（抽查修復點 / 定向跑某模組 / 全量），不問開放式問題。
- **修後複測**是 T1/T2 的典型場景：單點修復走 T1；對照上輪報告銷帳、一組修復走 T2。舊歸檔已封章不續跑，一律開新歸檔。

## 標準測試鏈路（路線規劃唯一依據）

階段 `id` 必須用標準 id（save_route 會把 "smoke-01" 式字尾自動規範化返回 `normalizedIds`——別依賴改寫）。scope 規則見上節。豁免（fullFlowWaiver/depthWaiver/coverageWaiver/securityWaiver）是逐項留痕的例外，**不是省事後門**（詳見 docs/scope-full.md 與 docs/coverage.md；fullFlowWaiver/depthWaiver 僅 scope=full 需要——組合/單獨模式嚴格按所選，無需豁免）。

| 層 | 階段 id | 何時納入 | 預設 onFailure | playbook |
| --- | --- | --- | --- | --- |
| 1 准入 | `connectivity` | 有可測服務——scope=full 必納 | **abort** | docs/phases/connectivity-smoke.md |
| 1 准入 | `smoke` | 同上；連通性通過後才跑 | **abort** | docs/phases/connectivity-smoke.md |
| 2 程式碼 | `unit` | **恆必需** | block | docs/phases/unit.md |
| 2 程式碼 | `sast` | 恆必需；無工具時降級 planning | continue | docs/phases/sast.md |
| 3 整合 | `integration` | API 專案且盤點模組 ≥2 | block | docs/phases/integration-contract.md |
| 3 整合 | `contract` | 盤點到 openapi/swagger | block | docs/phases/integration-contract.md |
| 3 整合 | `api-functional` | API 專案（端點 ≥5） | block | docs/phases/api-functional.md |
| 4 系統 | `e2e` | 有服務且 API 專案 | block | docs/phases/e2e-http.md |
| 4 系統 | `browser-e2e` | 前端專案（另有流程基線門禁） | continue | docs/phases/browser-e2e.md |
| 4 系統 | `boundary` | API 專案 scope=full | block | docs/phases/boundary-negative.md |
| 4 系統 | `negative` | 同上 | block | docs/phases/boundary-negative.md |
| 4 系統 | `regression` | git 有真實原始碼變更（引擎判定） | block | docs/phases/regression.md |
| 5 非功能 | `load` `stress` `soak` | 有可測服務 scope=full（可放寬強度，不可缺席） | continue | docs/phases/performance.md |
| 5 非功能 | `resilience` `chaos` | **opt-in**（specials） | continue | docs/phases/opt-in-specials.md |
| 5 非功能 | `compatibility` | 前端專案 scope=full | continue | docs/phases/compatibility.md |
| 6 安全 | `authz` | 盤點有受保護端點 scope=full 必納 | **block** | docs/phases/authz.md |
| 6 安全 | `sca` | **恆必需**（內建零依賴） | continue | docs/phases/security-builtins.md |
| 6 安全 | `dast` | API 專案且可發包——save_route 自動補齊 | continue | docs/phases/dast.md |
| 6 安全 | `secrets` | **恆必需**（內建零依賴） | continue | docs/phases/security-builtins.md |
| 6 安全 | `business-logic` | API 專案 scope=full | continue | docs/phases/business-logic.md |
| 6 安全 | `pentest` | **opt-in**；自動化僅子集需人工補充 | continue | docs/phases/opt-in-specials.md |
| 7 驗收 | `uat` | **恆必需**——scope=full 自動注入 | continue | docs/phases/manual-acceptance.md |
| 7 驗收 | `canary` | **opt-in**（人工/運維流程） | continue | docs/phases/manual-acceptance.md |

阻斷語義（工具強制）：`abort`=失敗終止全鏈路（處置後置回 in-progress 解鎖）；`block`=下游 blocked；`ask`=人工裁決；`continue`=只記錄。預設值即推薦值；**規劃 onFailure 不選 `ask`**——處置答案協議已定死，僅高危操作等確需使用者裁決的特殊場景才允許並說明理由。

## 工作流程骨架（每步細則見 docs/workflow.md）

1. **掃描**：`scan_project` → 拿 `apiSurface`（端點盤點，裁路線硬依據）+ 專案地圖；關心增量再加 `read_changes`。
2. **建歸檔**：`init_archive` → 記下 `sandboxDir`。
3. **規劃**：**先逐字記下使用者請求原話**（路線必填 `userRequest`，缺了拒收）→ 判定 scope → 按強制集與深度基線**主動納齊階段**（不等 approve 被攔才補）→ 逐階段盤點依賴（以專案內解析為準，缺什麼帶到批准摘要一次問清，不許留到執行階段才發問）。**盤點到資料庫/docker-compose 等持久化設施時，批准摘要固定多問一句**：測試會在系統內建立業務資料——是否提供專用測試庫（如 docker compose 臨時庫，每次跑前重建）或 reset 腳本納入收尾？未提供時殘留按報告「08-測試殘留」分冊申報、由維護者決定清理（引擎只彙總申報，不刪除）。Windows 宿主：命令位置的執行檔路徑一律寫反斜線（如 `backend\venv\Scripts\python.exe`）——cmd.exe 把 `/` 當開關解析；引數內的 `/` 不受影響，save_route 也會擋。
4. **人工評審（強制）**：`save_route`(save) → 向用戶呈現批准摘要（**使用者請求原話開頭做範圍對照**、層-階段清單、安全段含/跳清單、依賴安裝計劃逐項列出、fullFlowBaseline 對照）→ **停下等確認** → `save_route`(action:"approve")。批准後改路線必須重新批准（`reapproved:true`，執行記錄保留）。**承諾校準**：可以給時間預估，但**不得承諾「全程無需干預」**——批准摘要必須如實聲明兩個法定打斷點：①測試發現必須調整測試路線/測試步驟的情況（如測試數據錯誤、步驟缺失、需登記 coverageWaiver）——會停下來打包一次確認（不會逐條問、也不會偷改批准過的路線）；②終止語義（abort/block）觸發時的如實呈報。除此之外的層間推進、缺陷歸因、重跑迭代都不打擾用戶。
5. **逐階段序列＋管線**：`update_phase`(in-progress) → 讀 1-3 個被測檔案 → 沙箱寫用例（帶案例卡）→ `snapshot_files` → `run_tests` **Bash 背景發起、輪詢 `get_route` 收口**（易抖動階段加 `retryFailedOnce:true`；長套件按上輪耗時調大 `timeoutMs`）。**背景 run 期間＝管線窗口：歸檔鎖被 run_tests 持有，鎖類工具（update_phase/snapshot_files/record_triage/browser_probe）會 E_BUSY——此窗口只做不經 CLI 的準備工作**：Write 寫下一階段沙箱用例（按階段子目錄，互不干擾）、讀 playbook/源碼、讀上一輪 run 報告。run 收口後**立刻批量補鎖類操作**：passed／`record_triage` 歸因（code-bug 劃 P0-P3）→ 下一階段 in-progress → snapshot → 發起下一輪 run。除錯迭代輪用 `evidence:"trace"`（免 video 編碼），最終收口那輪才 `full`；修哪個檔先用 `paths` 單跑那個檔。
6. `nextActions` 給出合法下一步，照做。
7. **收尾**：覆蓋缺口清零前 finalize 會被攔（**補測優先、豁免兜底**——標準打法 docs/coverage.md §覆蓋缺口補測：追加 `coverage-matrix` 補測階段按缺口清單收口，加階段＝路線變更須重新評審批准；genuinely 測不了的端點/頁面才逐項 coverageWaiver）→ **殘留門禁**：專案樹裡本次測試新建的疑似產物（截圖/trace/測試檔等）未收編 finalize 同樣被攔——按報錯清單 `stray_files`(relocate) 收進歸檔，確非本次產物才 `acknowledgeStrayFiles:true` 知情放行 → `finalize_report`（**先出報告**；route.residueCleanup 路線的 08 分冊此時標「⏳ 待清理」）→ **無痕清理（最後一步，residueCleanup 路線必做）**：沙箱寫清理腳本（按標記刪業務數據或 drop 測試庫，真刪/投影由引擎注入的 `TESTROUTE_CLEANUP_APPLY` 區分）→ `cleanup_residue` dry-run 對賬 → `confirm:true` 真刪、復掃 0 命中 → `finalize_report` **重出報告**（regenerate，08 分冊翻牌「✅ 已清理」）→ 按 docs/workflow.md 自查清單核報告 → **最終答覆原樣引用 `changesBlock`**。順序鐵律：**清理永遠在報告封章之後**——先清後報會把測試環境拆掉，任何後續門禁失敗都無法重跑（真實事故）。

## 禁止事項

- 禁止跳過人工評審直接 approve；禁止手搓歸檔目錄/manifest、繞過工具改 route.json；**禁止手寫/補造任何歸檔檔案**——CLI 呼叫失敗或中斷不是例外。
- 禁止繞過分級路由臨場散裝測試：任何測試類請求先判級（§測試分級）；T0 白名單（純只讀 + 零檔案寫入 + 不宣稱通過）之外一律入檔執行，不許以「上下文裡已有現成腳本/後端」為由跳過。
- 禁止把 skill 執行產生的任何檔案落在專案根或原始碼樹；發現落錯位置立即清理——**清理範圍僅限落錯的那些檔案本身**（收編用 `stray_files`(relocate) 搬進歸檔並留痕，或單獨刪除純垃圾），不得以此為由擴大到歸檔內容、專案其他檔案或任何遞迴刪除。finalize 有殘留門禁兜底：引擎掃到疑似產物未收編會攔下報告。
- 禁止修改專案自有測試指令碼與被測業務程式碼；意外改動必須 `record_change` 留痕。
- 禁止生成沒有檔頭案例卡的測試檔案（所有執行器一視同仁，含 smoke/sast 等指令碼）。
- 禁止把大量原始碼/日誌貼上進對話（完整日誌在歸檔 raw/，引用路徑即可）。
- 禁止對未授權目標執行安全測試（dast/pentest/越權利用只針對使用者明確授權的服務發包）。
- 禁止為省事把全流程任務規劃成 targeted（使用者點名除外且必附 scopeReason）；未經使用者確認寫 fullFlowWaiver 同罪。
- 禁止跳過改動說明：finalize 後的最終答覆必須原樣包含 `changesBlock`。

## 版本錨

開工前看一眼 `cli.js` 啟動橫幅或 `--version`：多宿主副本版本/構建戳不一致 = 舊副本還在被執行（缺新門禁），先重跑 `node scripts/build-skill.mjs` 同步再開跑。懷疑歸檔被手改先 `verify_archive` 自驗（TRUSTED 才可信）。
