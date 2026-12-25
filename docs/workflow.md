# 工作流程細則（generate-and-execute）

根 SKILL.md 的骨架在此展開：每步的細則、批准摘要必含項、失敗歸因處置路徑、收尾自查。先讀根 SKILL.md 再讀本檔案。

## 0. 總原則細則

### 沙箱-only
- 用例一律寫進 `init_archive` 返回的 `sandboxDir`（`<歸檔>/sandbox/`），禁止寫進專案原始碼樹。
- 專案自有測試**只讀參考**：可讀、可借鑑斷言思路，但**禁止執行與修改**——run_tests 的 paths/command 只許指向沙箱內用例。
- 雜湊門禁在階段 passed 與 finalize 時校驗；若基線不一致且**確係使用者本人所改**，向用戶核實後才傳 `allowTestFileChanges` / `acknowledgeTestFileChanges` 重建基線。
- 全部測試產物留在歸檔內，清理=**一次性刪除整個 `test-archives/` 目錄**（刪前向使用者確認一次）——嚴禁部分刪除歸檔內容或把「清理」擴大到歸檔以外（詳見 SKILL.md 總原則 §2）。

### 失敗歸因細則（工具強制：失敗 run 未歸因禁止重跑）
- 三分類：`test-bug`→修用例重跑；`code-bug`→階段標 failed，**必劃 P0–P3 優先順序**；`environment`→修環境重跑（全部歸因 environment 時工具允許放行）。
- 重跑時若失敗指紋與上輪已歸因失敗完全一致，工具自動繼承歸因（響應帶 `triageCarriedFrom`），不必重複提交。
- **同一失敗指紋連續 ≥3 輪＝原地打轉**：run_tests 拒絕再跑。出路：換命令/換指令碼重跑＝已換做法，直接放行；同命令復跑確有理由重驗時傳 `retrySameFingerprintReason` 留痕。
- finalize 時任一階段最近一次執行失敗且未歸因同樣攔報告（先 `record_triage`）。
- **執行歷史以磁碟 `runs/` 為權威**：route-reset 清掉的是路線內引用，不清歸因義務、不清繼承資格、不清收口計數。
- 0 用例崩潰時先看 runDir 下 `raw/console-*.log` 定位命令/環境問題。

### 只測不修與處置路徑（執行中不打斷詢問）
- 不改被測業務程式碼與專案自有測試指令碼——即使使用者同意、哪怕"順手一行"；修復建議寫進報告與 triage note，由維護者改完後你再重跑驗證。
- **任何失敗 / 阻斷 / 終止點上都不許向用戶提問"修不修 / 接下來怎麼辦 / 跳不跳過"**——處置路徑已定死：
  1. `record_triage` 歸因（code-bug 必劃 P0–P3）；
  2. 我方用例 / 資料 / 環境問題 → 沙箱內修好後返工復跑；
  3. 產品缺陷只記錄不修 → 換用合法資料 / 繞開缺陷路徑能讓該階段繼續完成本職驗證，就調整沙箱內用例後繼續全流程，同時把缺陷本體安排在對應深度階段（如 negative）如實覆蓋；
  4. 核心流被阻斷且無替代路徑 → 直接 `finalize_report` 如實收尾（outcome=aborted、缺陷置頂）。
- 下游是否放行按該階段 onFailure 語義走（continue→下游照跑；block→下游如實標記 blocked）；修與不修由維護者看最終報告決定。
- 對專案的任何意外改動逐檔案 `record_change` 如實登記。

### 依賴安裝審批（前置到路線批准一次完成）
- 裝依賴只用 `provision_deps`。save_route 按路線執行器自動算出 `provisionPlan`（如 browser-e2e → playwright npm 包）隨響應返回——**批准摘要必須逐項列出該計劃**（裝什麼/為什麼/裝哪/帶 `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1` 不下載瀏覽器），**使用者批准路線=批准該計劃**。
- 執行中 provision_deps 返回 `preConsented:true` 的就是計劃內依賴：展示計劃留痕後直接 `confirm: true`，**不再發問**；`preConsented:false`（規劃時預見不了的意外依賴）才在執行時徵詢。
- playwright 只裝 npm 包，**任何情況下不要執行 `npx playwright install`**。

### 誠實優先
- 跑不了就標 skipped + 原因，不虛構"看起來能跑"的產物；階段沒跑就 `update_phase { status: "skipped", reason }` + 向用戶老實說明——寧可不測、不可造假。
- **CLI 呼叫逾時/中斷 ≠ 授權手動補檔**：長執行用後臺方式發起再輪詢 `get_route`，已在後臺跑完並落盤的 run 會照常讀回，進度不會丟。
- **任何情況下都不許手寫或補造歸檔檔案**（manifest 事件、runs/*/result.json、route.json、final-report.md）——那是偽造歸檔，會被 `verify_archive` 判 TAMPERED 整份作廢。

## 1. 掃描

`scan_project` 返回 `apiSurface`（API 端點盤點：總數/鑑權/模組）與專案地圖（響應為緊湊摘要，全量地圖落盤 project-map.json）。API 專案按 docs/coverage.md §深度門禁裁路線；關心增量再加 `read_changes`（有原始碼變更無測試→生成範圍；已有測試→迴歸範圍）。

## 2. 建歸檔

`init_archive --root <root> --args '{"label":"…"}'` → 記下 `sandboxDir`。一次測試任務對應一個歸檔。

## 3. 規劃路線

1. **先記下使用者請求原話**——路線必填 `userRequest`（逐字引用、不改寫、不概括、不翻譯；缺了 save_route 直接拒收），批准摘要與最終報告頭部以此做範圍對照。
2. **判定測試模式**（根 SKILL.md §測試模式）：使用者沒點名範圍 = 全量（預設 `scope:"full"`）；點名子集 = 組合/單獨（`scope:"targeted"` + `scopeReason` + 所選階段；預裝套裝直接 `route.preset`，引擎按 ROUTE_SUITES 展開骨架後**補齊執行細節再去批准**）。
   - **點範圍（「只測我新加的功能」「只測訂單模組」）**：targeted 之上疊 `route.focus`——先跑 `suggest_focus`（把 git 工作區變更映射到端點/模組/頁面，含 untracked 新檔），把推薦帶進批准摘要給使用者確認/增刪，再寫 `route.focus`（`reason` 必填；modules/files/endpoints/pages 至少一項；**與 scope=full 互斥**）。save_route 會把 focus 解析成 `focusResolved` 快照——unmatched（模組/檔案/端點/頁面在盤點中不存在）直接拒收並給近似候選，按提示修正。新加的功能檔要先存在於工作區（建議先重跑 `scan_project`）。
3. **scope=full：按強制集主動納齊階段**。純庫/無服務專案：connectivity/smoke/load/stress/soak/e2e 等條件不滿足時自動不要求（引擎按條件重判，不要硬湊）；有服務專案 connectivity 的 targets 從地圖推（不確定就問使用者）；前端專案納 browser-e2e+compatibility；opt-in 階段僅使用者開啟。**scope=targeted：嚴格按所選，不追加任何階段**（引擎也不追加——別自己再偷偷加）。
4. **逐階段盤點依賴**：該階段要跑的執行器/工具在專案裡是否真實可用（以專案內解析為準——查 package.json/node_modules，或在專案根跑 `npx --no-install <命令> --version` 驗證，**不要憑全域性命令可用就假設專案內可用**）；缺什麼、裝到哪、什麼命令、什麼影響，全部帶到批准摘要一次問清——**不許把依賴問題留到執行階段才首次發問**。**Windows 宿主命令寫法**：命令位置的執行檔路徑一律反斜線（`backend\venv\Scripts\python.exe`），cmd.exe 把 `/` 解析為開關會 0 用例失敗——save_route 在 win32 對命令位置含 `/` 的路徑直接 E_INVALID_ROUTE；引數內的 `/`（開關、URL、測試路徑 glob）照寫，執行前引擎也只對命令位置做歸一化兜底。
5. 每階段 `notes` 寫規劃理由（繁體中文）。骨架：

```json
{ "schemaVersion": 1, "mode": "generate-and-execute", "status": "draft",
  "userRequest": "<使用者請求原話，逐字引用>",
  "project": { "name": "<專案名>", "techStack": "<一句話>" },
  "specials": ["load"],
  "phases": [
    { "id": "connectivity", "kind": "execute", "executor": "health",
      "targets": ["http://127.0.0.1:3000/health"], "status": "pending", "onFailure": "abort" },
    { "id": "smoke", "kind": "execute", "executor": "generic",
      "command": "npm run smoke", "status": "pending", "onFailure": "abort" },
    { "id": "unit", "kind": "execute", "executor": "vitest",
      "paths": ["test-archives/<歸檔>/sandbox/**/*.test.js"], "status": "pending", "onFailure": "block" }
  ]
}
```

### 微測路線（micro，v0.10.0——分級 T1，單點驗證的最小儀式）

觸發：分級路由判為 T1（單點行為斷言，見根 SKILL.md §測試分級）。與正常路線的差異只有兩個：**恰好 1 個 kind="execute" 階段**、**save 即自動批准**（免人工評審停等）。沙箱、案例卡、run 記錄、殘留門禁、報告封章全部照常。

```json
{ "schemaVersion": 1, "mode": "generate-and-execute", "status": "draft", "micro": true,
  "userRequest": "<使用者請求原話，逐字引用>",
  "project": { "name": "<專案名>" },
  "scope": "targeted", "scopeReason": "<為何不做全流程，一句話>",
  "focus": { "reason": "<測這一點的理由>", "endpoints": ["GET /api/items/{p}"] },
  "phases": [
    { "id": "api-functional", "kind": "execute", "executor": "pytest",
      "paths": ["test-archives/<歸檔>/sandbox/micro/*.py"], "status": "pending", "onFailure": "block" }
  ]
}
```

- **引擎強制約束**：恰好 1 階段、scope=targeted、focus 至少一維、無 preset、階段 kind=execute——違反直接 E_INVALID_ROUTE。focus 照常解析成 `focusResolved` 快照（unmatched 拒收），覆蓋門禁按範圍內對賬（單點測試天然 1/1 達標）。
- **自動批准**：save_route(save) 直接返回 `microAutoApproved:true`（事件流留痕 `micro-approve`）。**免的是評審停等，不免聲明義務**——執行前向用戶一行聲明計畫（測什麼/怎麼斷言/預期什麼），聲明後直接執行。
- **流程**：`init_archive` → 沙箱寫用例（案例卡）→ `snapshot_files` → `save_route(save)`（自動批准）→ 一行聲明 → `run_tests` → `update_phase(passed)` → `finalize_report`。收尾門禁（殘留/封章）與正常路線完全一致。
- **適用邊界**：單點斷言（1 個端點/1 個函式/1 個行為）。要對照上輪缺陷清單銷帳、跨模組、或多階段 → 升 T2 正常 targeted；含安全探測 → ≥T2。

## 4. 人工評審檢查點（強制）

> **micro 路線豁免**（v0.10.0）：分級 T1 的微測路線（`micro:true`，單階段+focus）save 即自動批准，不走本章停等——代價是執行前的一行計畫聲明義務（見 §3 微測路線）。本章其餘內容適用於 T2/T3 正常路線。

把完整路線寫進引數檔（放 `test-archives/<歸檔>/worktmp/`）後 `save_route --args @<引數檔>`（action 預設 save），向用戶呈現批准摘要，**必含項**：

- **「使用者請求原話」開頭做範圍對照**：先原樣引用，再逐點對照——使用者點名的範圍必須全覆蓋，超出點名範圍的部分說明將由全流程標準鏈路補齊（使用者說"測反爬和安全性"就不能只交付安全段，也不許把沒點名的東西悄悄混進來不說明）。
- **scope 宣告與全流程對照**：scope=full 時對照返回的 `fullFlowBaseline`（required/missing/waived/inapplicable）；**`missing` 非空 = 補齊階段，或經使用者確認後逐項 fullFlowWaiver，不許靜默忽略**；組合/單獨（targeted）時說明 scopeReason 並列全所選階段（套裝路線列出 preset 名與 suiteExpanded 成員；**殘留 `suiteSkeleton` 骨架須先補齊執行細節再批准**）。
- 層-階段清單、每階段範圍、阻斷語義、專項開關。
- **安全段包含/跳過清單**（對照返回 `security`），不許靜默裁掉。
- **依賴安裝計劃**（對照返回 `provisionPlan` 逐項列出；依賴同意在這裡一次性收齊，已列入摘要的依賴執行階段直接走 provision_deps 不再中途發問）。
- **測試資料持久化一問**（盤點到 DB/docker-compose 等持久化設施時必含）：測試會在系統內建立業務資料（DB 行、上傳檔）——是否提供專用測試庫（如 docker compose 臨時庫，每次跑前重建）或 reset 腳本納入收尾？未提供時殘留按報告「08-測試殘留」分冊申報、由維護者決定清理（引擎只彙總申報，不刪除；標記約定見 docs/case-card.md）。
- `hint` 是必含項清單；`normalizedIds` / `securityDefaultsInjected` / `fullFlowDefaultsInjected` 表示工具改寫了路線，須說明；`depthBaseline.gaps` 非空 = 缺深度階段，補齊或向用戶說明後走 depthWaiver，不許靜默忽略。

**停下等使用者確認**後再 save_route 傳 `"action":"approve"`。

**批准後改路線必須重新批准**：已批准路線（approved/in-progress）再 save 會被 E_GATE 拒收（防覆蓋歷史）；改動（增刪階段/改執行器或命令/加豁免/換 scope）先向使用者說明並獲確認，再以 `action:"approve"` 重新提交完整路線重新評審——執行記錄保留（響應帶 `reapproved:true`），同內容重發 approve 是冪等的（`alreadyApproved:true`）；完全推倒重來才 `resetRoute:true`。

**承諾校準（批准摘要的時間預估必帶例外條款）**：可以給「預計 N 分鐘」，但**不得承諾「全程無需干預」**——如實聲明兩個法定打斷點：①測試發現必須調整測試路線/步驟（測試數據錯誤、步驟缺失）或需登記 coverageWaiver → 停下來**打包一次**確認（不逐條問、也不偷改批准過的路線）；②終止語義（abort/block）觸發時如實呈報。層間推進、缺陷歸因、重跑迭代、E_BUSY 收口補鎖都不打擾用戶。

## 5. 按階段序列推進

`update_phase(--args '{"phaseId":"…","status":"in-progress"}')` 後按階段型別：

- **planning**：結論寫 notes → passed。
- **manual**：清單寫 manual-cases/ → passed（或留給使用者，報告說明）。
- **generate/execute**：讀 1-3 個被測檔案 → 寫用例進沙箱（**每檔帶案例卡**，docs/case-card.md；**按階段分子目錄** `sandbox/<階段id>/`）→ `snapshot_files` 快照 + notes 寫 checkpoint → `run_tests(--args '{"phaseId":"…"}')`。
  - paths/command 用相對 root 的路徑指進沙箱。
  - Python：pytest 執行器 + 沙箱放一行 conftest.py：`import os, sys; sys.path.insert(0, os.getcwd())`。
  - Node：最通用是 generic + `node --test <沙箱相對路徑>`（注意：目錄引數在本機 Node 不展開時改傳檔案/glob；用例級結果義務見下）。
  - **易抖動階段**（整合/e2e/browser-e2e）加 `"retryFailedOnce": true`（playwright 階段注入原生 `--retries=1`：只重跑失敗用例、flaky 由報告標記；其他執行器失敗後整輪復跑一次）。
  - **超時預算**：矩陣/全量類階段按上一輪實際耗時估 `timeoutMs`（預設 300s；上一輪耗時 ≥70% 預算時響應 `budgetAdvisories` 會提醒調大；撞線超時整輪作廢、0 用例入檔，run warnings 點名）。需要長執行時後臺發起再輪詢。
  - **管線窗口（背景 run 期間）**：run_tests 全程持有歸檔鎖——此窗口調鎖類工具（update_phase/snapshot_files/record_triage/browser_probe）必 E_BUSY。窗口只做**不經 CLI 的準備工作**：Write 寫下一階段沙箱用例（階段子目錄互不干擾）、讀 playbook/源碼、讀上一輪 run 的 result.json/artifacts。輸入源自源碼的下一階段可全量預寫；輸入源自上階段結果的先草擬、收口後修。
  - **除錯迭代經濟學**：修用例的迭代輪傳 `evidence:"trace"`（免 video 編碼，trace/截圖仍在），最終收口那輪才 `evidence:"full"`（門禁只查最近一次 run）；修哪個檔先用 `paths` 單跑那個檔拿秒級反饋（支援 `file::selector` 只跑單條用例——pytest 直傳多個、jest/vitest 單個翻譯成 `-t`；`rerunFailed:true` 一鍵重跑上輪失敗用例），綠了再全量過門禁——**顯式帶 paths/selector/rerunFailed 的 run 記為 `runScope:"partial"`，update_phase(passed) 對 partial run 直接攔**（單點綠了不算階段通過，補一輪全量才收口）。同命令零改動的重跑是在賭 flaky 的運氣——先歸因，統計性重試交給 `retryFailedOnce`。
- **執行後**：全過 → passed；有失敗 → `record_triage` 逐條歸因 → code-bug 則 `update_phase` 標 failed 並在 triage 劃優先順序。收口後**立刻批量補被 E_BUSY 擋下的鎖類操作**（下一階段 in-progress → snapshot → 發起下一輪 run），別讓管線斷流。
- **即時視窗（非封章工作檔）**：`<歸檔>/diagnostics/progress-live.md`（每 run 一行：時間/runId/狀態/過敗跳）與 `<歸檔>/diagnostics/skill-insights-live.md`（每條 E_* 即時病歷）——跑的過程中即可開給用戶看，問題當場留痕；權威版本是 finalize 後 report/ 分冊的 `07-skill-insights.md`。任何階段也可 `node "<skillDir>/cli.js" skill_insights --root <專案根>` 即時編譯快照（對非 TRUSTED 歸檔會附完整性警告）。

### 用例級結果上報（generic 階段硬義務）

generic 指令碼必須逐用例產出結果，二選一：

1. 把 `[{ "name": "用例名", "status": "passed|failed|skipped", "message": "失敗原因（失敗時）" }]` 寫入環境變數 `TESTROUTE_RESULTS_FILE` 指向的檔案；
2. 逐行輸出 `PASS | 用例名` / `FAIL | 用例名`（也認 `ok - ` / `not ok - ` / TAP 的 `ok N - ` / `not ok N - `）。

只打 `Total: N, Passed: X, Failed: Y` 彙總行或只有 exit code 的 run **沒有用例級結果，update_phase 標 passed 會被引擎攔下**——「passed 但報告裡無用例明細」等於報告失信；逐用例結果會進最終報告「全量用例清單」。node:test 現成 helper：`<skillDir>/scripts/reporters/node-test-results-reporter.mjs`（用法見 docs/phases/unit.md）。

### 優先順序（code-bug 必劃，finalize 門禁強制）

- **P0 阻斷**=主流程不可用/安全漏洞/資料丟失/服務崩潰（必須最先修復）
- **P1 嚴重**=核心功能缺陷有繞過
- **P2 一般**=次要/邊界
- **P3 輕微**=體驗/文案/建議

拿不準向上靠（疑似安全/資料問題一律 P0）。

### flaky 策略

易抖動階段 run_tests 建議 `retryFailedOnce: true`。warnings 出現"flaky 識別"的用例不按 code-bug 處理——先修用例穩定性（顯式等待/更穩選擇器），連續兩輪復跑都失敗才升級歸因。

- **限流（HTTP 429）主導的失敗 = environment，不是 flaky**：引擎對 retryFailedOnce 已跳過限流主導的自動復跑（窗口內復跑注定全敗，真實事故：boundary-01 敗 1 例 → 自動復跑 boundary-02 全敗於註冊限流 429）；agent 手動重跑同理——按 environment 歸因後**等限流窗口過**（記下窗口時長，重跑前留足間隔），不要歸因完立刻重跑。
- **同命令零改動翻綠（前輪敗→本輪過）＝可疑翻綠**：統計上未定（真實事故：api-functional-04 敗 1 例 → 零改動重跑 05 全綠）。不要立刻採信，也不要為此 `resetRoute` 把全部已綠階段重掃一遍（真實事故：為複驗一個 flaky 翻綠，resetRoute 後重跑 6 個已 passed 階段）。正確處置：等限流/抖動窗口後**只重跑該階段**複驗一次再收口；無論複驗結果如何，報告裡明註「第 N 輪零改動翻綠，已/未複驗」。

## 6. 收尾（finalize）

- 覆蓋缺口未清零時 finalize 被 E_GATE 攔下（報錯列明每項缺口）——按缺口清單補測/上報覆蓋，個別端點確實測不了再走 `coverageWaiver` 逐項登記；**不許拿豁免當省事後門**。
- **殘留門禁（v0.8.0）**：init_archive 已對專案樹記檔案基線（`strays-baseline.json`），finalize 時對比找「本次測試新建、散落歸檔外」的檔案——**suspects**（截圖/錄影/trace 類副檔名、測試檔名、`compat-/screenshot-/trace-/video-/probe-` 前綴、`test-results//playwright-report//screenshots/` 目錄下）非空直接 E_GATE，報錯列清單。出路：`stray_files`(action:"relocate", files:[...]) 收編進歸檔 `strays/`（原相對路徑保留，臺賬+事件留痕）；**確非本次產物**（使用者並行放入的檔案）才 `finalize_report` 傳 `acknowledgeStrayFiles:true`（stray-ack 事件留痕）。**others**（其他新檔）不攔但**逐檔列名**（v0.8.9 起 finalize 攔截訊息與成功響應都帶清單，不再只報數量）——**逐檔認領是硬義務**：agent 臨場除錯產物（診斷 dump/日誌/臨時腳本）用 `stray_files`(relocate) 收編或刪除，使用者並行操作的向用戶說明；對清單沉默＝放任遺留。真實事故：agent 在 run 間隙除錯時把 TOKEN 診斷檔 `diag_token.txt` 寫進專案根（值空、無人認領、finalize 後仍遺留）——**診斷 dump 一律進歸檔 `worktmp/`**，含敏感值（token/憑據）的用完即刪，不落專案樹。舊歸檔無基線走「模式+mtime ≥ 歸檔建立時間」回退掃描。任何時候可主動 `stray_files`(action:"scan") 自查。
- **無痕收尾（v0.8.6 重排：清理永遠在最後，報告封章之後）**：測試建立的業務數據（DB 行/上傳檔/快取鍵）收尾清零，不留痕跡。**順序鐵律：先 finalize 出報告、後清理**——先清後報曾把測試環境（測試庫/後端）拆掉，finalize 被其他門禁卡住時無法重跑（真實事故）。流程：①`finalize_report` 出報告（residueCleanup 路線的 08 分冊標「⏳ 待清理（finalize 後執行）」，**不被攔**）②沙箱寫清理腳本（`sandbox/_cleanup/`，按專案棧——pymongo 按 testroute 標記刪、或專案配了測試庫直接 drop；**只刪標記命中的數據/測試庫，永不按時間窗猜**）③`cleanup_residue`（不帶 confirm）＝dry-run：只讀出計劃，與 08-測試殘留 分冊申報對賬 ④對得上才 `confirm:true` 真刪——引擎落帳 `diagnostics/residue-cleanup.json` 並復掃，`remaining:0`＝clean ⑤`finalize_report` **重出報告**（regenerate:true，08 分冊翻牌「✅ 已清理」）。finalize 不因清理狀態被攔；未完成的無痕收尾由 get_route 持續催辦、08 分冊如實顯示。**腳本契約**：①真刪/投影由引擎注入的環境變數 `TESTROUTE_CLEANUP_APPLY` 區分（confirm=true 時 ='1'，dry-run='0'）——腳本**必須**以此變數決定是否真的刪除，不許用自選命令列旗標（引擎兩段跑同一條命令，腳本忘了讀旗標會把投影當真刪，復掃就失去意義）；②stdout 輸出結果行 `CLEANUP_RESULT {"deleted":…,"remaining":N,"scanned":N}`（remaining=清理後復掃標記命中數），引擎只認這一行判定 clean。清理腳本隨歸檔留痕可審計。更優路徑：專案提供專用測試庫（如 `MONGODB_DB_NAME=culinary_creator_testroute` 啟動測試後端，見 test_app 的 start-test.ps1 範例），清理退化为 drop——零誤刪風險。
- 缺口清零後 `finalize_report` → 彙報 report/ 分冊報告（入口 `00-總覽.md`：層級結論 + 執行摘要 + 下一步；主題分冊：缺陷清單（**P0 置頂**顯著標出，逐條給定位與修復方向）+ 失敗歸因（含未歸因標記）+ API 覆蓋矩陣 + 頁面覆蓋對照 + 覆蓋豁免 + 全流程完整性對照 + 復現指南 + 後續建議；全量用例清單按階段分冊於 `cases/<階段id>.md`；測試殘留清單 `08-測試殘留.md`（v0.8.3）：案例卡「清理」欄申報彙編＋清理狀態（v0.8.5：已清理/復掃 0 命中＝無痕；未啟用自動清理時殘留須維護者處理，彙報時向用戶點出狀態）。
- 向用戶說明證據播放方式（trace.zip 拖進 https://trace.playwright.dev 逐步重播、離線 `npx playwright show-trace <路徑>`；video.webm 直接拖進瀏覽器播放）。
- **證據=耗材（v0.8.1）**：**@flow 流程用例的 trace/video 恒錄**（報告重播資產，全綠收尾也要能看點擊過程——@flow 檔頭 `test.use({ trace: 'on', video: 'on' })` 覆蓋 config）；非 @flow 走 retain-on-failure（只對失敗用例要求，通過用例不留重播證據）；**run retention**——同階段出了更新一輪，舊輪 `raw/` 自動刪除（不分成敗，只留 result.json 與事件時間線），reuse 重驗輪會先把上輪證據收養進自己槽位再清舊輪；**報告截圖自包含**——finalize 把引用到的截圖複製進 `report/assets/` 並改寫連結，舊輪 raw/ 修剪後報告圖像不失效。歸檔體積隨輪次增長的歷史問題就此收口（恒錄成本只有每輪 @flow 用例的編碼，retention 保證不跨輪累積）。
- **報告帶機器可驗封章**（各分冊串接正文的 sha256 寫進 00-總覽尾註 + route.report + finalize 事件三處一致）——最終報告只能由 finalize_report 產出；手寫報告、生成後改動任一分冊或手改 route.json 都會被 get_route 的 `reportIntegrity` 識破亮紅，歸檔從此不可信。**報告有誤（連結失效/版面問題）→ 對已完成歸檔再呼叫一次 finalize_report 重出（響應帶 regenerated:true），嚴禁手改 md**。finalize 響應帶 `cleanedWorktmp` 時，向用戶如實提及清理掉的臨時檔清單。
- **skill 自檢分冊隨封章生成**（`report/07-skill-insights.md`，v0.7.2 起）：引擎確定性編譯本次執行的工具側信號——①確認的 skill 缺陷（E_INTERNAL、報告找回 fallback、證據檔位重蓋章重跑，全部掛機器證據）；②待歸因信號（配置性重跑對、超時作廢、證據門禁未達標）；③agent 合規統計。**只觀察、不攔截**——它不影響任何門禁。最終答覆須附本檔路徑；確認項 >0 時向用戶點名（修復屬 skill 維護者，不在本歸檔內處理）。任何階段可對任意歸檔即時重出：`node "<skillDir>/cli.js" skill_insights --root <專案根>`（只讀，stdout 直接印 markdown；對非 TRUSTED 歸檔會在檔頭附完整性警告）。

### 交付前報告自查（強制，壞結構的報告不許流到使用者面前）

彙報前用文本搜尋定位檢查報告分冊（不必通讀全文，入口 report/00-總覽.md + 各主題分冊）：

1. **搜「已截斷」**：任何表格行（復現指南/歸因/豁免表等）不得出現截斷，每行必須單行完整、復現命令可直接複製執行。
2. **搜「案例卡缺失」**：有檔案路徑的用例不得出現（對應「08-測試殘留」分冊的「未申報」也應為 0 條）。
3. **數字對賬（跨段一致性，靜態搜三對）**：報告頭部「API 覆蓋 X/Y」與「API 覆蓋對照」段的端點覆蓋數一致；「頁面覆蓋 a/b（另豁免 c）」滿足 a+c=b 且 b=「頁面盤點」數；「階段彙總」各階段執行次數與「失敗與歸因」表裡的 run 數對得上（執行歷史含 route-reset 之前的全部 run，報告缺失整段歷史 = 引擎舊版掃丟）。

任一命中 = 工具引擎版本落後或異常：**不要照著壞報告複述結論**，如實向用戶說明哪一段不可信，先更新 skill 引擎後重新 `finalize_report` 再交付。

**最終答覆必須原樣引用返回的 `changesBlock`**（本次裝了什麼、怎麼卸、改了哪些檔案）。

## 7. generate-only 模式與斷點續跑

- 僅生成模式不調 run_tests；用例生成進沙箱並快照後 passed（execute 類階段請直接規劃為 generate，或 skipped 註明"僅生成模式未執行"）。
- 重新進入：`get_route --root <root>`（預設緊湊摘要，自動定位最新歸檔）→ 看 `nextActions` 與 checkpoint 續跑；`route.terminated` 存在說明有階段失敗終止過全鏈路，按失敗歸因協議處置後再解鎖（不向使用者提問）。除錯才傳 `--args '{"detail":"full"}'`（內聯 route.json 全文）。
- **懷疑歸檔被手改、或上一輪可能繞過工具時，先 `verify_archive` 自驗再續跑**：verdict=TRUSTED 才可信；TAMPERED 的歸檔與報告整份作廢，按缺口用工具重跑，不得手寫補檔掩蓋。離線等價命令：`node "<skillDir>/scripts/check-archive.mjs" <歸檔|專案根>`（退出碼 0/1/2=TRUSTED/SUSPECT/TAMPERED）。

## 8. 約定資料夾 `.testfile/`（根目錄限定）

- **約定**：使用者可在被測專案根目錄放 `.testfile/` 資料夾，裡面放任何測試資料/配置/要求——資料樣本、測試賬號、fixture、自定義規則、readme 說明都行。**只認根目錄這一個位置**（巢狀不生效）；沒有就正常進行，**不要追問、不要替使用者建立**。
- **發現**：`scan_project` 檢測到時返回 `testfile` 段（檔案清單 + 說明類檔案內容內聯在 `instructions`），warnings 提醒；歸檔 init 時把清單快照進 `testfile-manifest.json` 備查。
- **怎麼用**：**資料優先取用**——造數、選賬號、取樣本前先看 `.testfile/`，夠用就不要自造資料；**說明視為使用者要求**——readme/要求類檔案是使用者的測試意圖輸入，規劃路線前必讀，其中的範圍/邊界/禁止項落進對應階段 notes。內容與本協議衝突時以使用者要求為準。
- **只讀不改**：禁止寫入、修改、移動；用例引用其中檔案時經環境變數 `TESTROUTE_TESTFILE_DIR`（指向 `<root>/.testfile`，run_tests 自動注入）讀取。

## 9. 安裝與可攜性（維護者）

- 整個 skill 目錄（SKILL.md + docs/ + cli.js + server/ + scripts/）自包含：拷到 ZCode 使用者級 `~/.zcode/skills/testroute/`、專案級 `.zcode/skills/testroute/`、Claude Code `.claude/skills/testroute/` 即生效；不支援 skill 機制的宿主把根 SKILL.md 正文貼進規則檔案，同時把目錄留在任意固定路徑並讓 LLM 知道路徑即可。
- 倉庫內更新引擎程式碼後重跑 `node scripts/build-skill.mjs` 重新同步（宿主 + 可攜包副本一次到位）。

### 版本錨（多宿主副本防漂移）

每個引擎構建都帶版本號 + 構建時間戳——`cli.js` 啟動時 stderr 列印 `[testroute] testroute v<版本> build <時間戳>`，`--version` 可直接查詢；該錨隨每條結果（result.json 的 `engine` 欄位）、manifest init 事件、get_route 摘要與最終報告頭部落檔。多宿主副本（.zcode/.cursor/.vulcan/.claude）由 build 指令碼一次性同步。**開工前看一眼橫幅，發現各宿主版本不一致 = 舊副本還在被執行**（舊引擎缺新門禁，會做出已廢棄的行為），先重新 build 同步再開跑。報告頭部與歸檔裡的版本錨也是事後取證手段：出問題時能確定當時執行的是哪個構建。
