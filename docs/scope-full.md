# 全流程強制集（scope=full，工具強制）

save_route 預設自動置 `scope: "full"`——專家級齊全測試是本 skill 的預設契約，不靠 LLM 自覺。規劃路線前按本檔案**主動納齊階段，不要等 approve 被攔才補**。

> **本文僅 scope=full 適用**。組合/單獨模式（scope="targeted"）的規則相反且同樣由引擎強制——見下節。

## 0. 組合/單獨模式（scope="targeted"，嚴格按所選）

使用者點名子集（自由點名階段，或 `route.preset` 預裝套裝：smoke/api/security/frontend/performance/regression）時的引擎行為：

- **嚴格按所選**：不追加深度基線（API 專案也不要求 negative/boundary/authz）、不注入安全段（sca/secrets/dast）、不建議 browser-e2e——引擎已強制，規劃時**不要自己再偷偷加階段**。
- **被選階段自身的門禁照常**：沙箱-only、案例卡、證據鏈（playwright）、覆蓋上報、finalize 覆蓋矩陣（僅統計被選階段對應的維度——選了 api-functional 才要求 functional 覆蓋）。
- **無需 depthWaiver/fullFlowWaiver/securityWaiver**（那些是 scope=full 裁剪必需階段的留痕通道）。
- 套裝骨架（`suiteSkeleton` 標記、kind=generate）必須在批准前補齊執行細節（executor/command/targets/steps，kind 改 execute/manual）——**approve 對殘留骨架硬攔**。
- 報告頭部帶「測試範圍」宣告（preset 名或所選階段清單），結論不宣稱全流程；要擴大範圍請新開歸檔重測。

## 1. fullFlowBaseline（approve 第三道門禁）

save_route 返回 `fullFlowBaseline`（scope / required / missing / waived / inapplicable / gitDirty / pagesTotal / browserE2eMinCases）：`missing` 非空 = 缺必需階段，save 時提示、**approve 硬攔**。

- **恆必需**：`unit` `sast` `sca` `secrets` `uat`
- **條件必需**（條件滿足即必納；不滿足自動不要求，`inapplicable` 列明條件，**不要硬湊階段**）：
  - `connectivity` + `smoke` + `load` + `stress` + `soak` —— 有可測服務
  - `integration` —— API 專案且盤點模組 ≥2
  - `contract` —— 盤點到 openapi/swagger
  - `api-functional` / `boundary` / `negative` / `business-logic` —— API 專案（端點 ≥5，判定依據 `scan_project` 的 `apiSurface`）
  - `authz` —— 盤點有受保護端點
  - `e2e` —— 有服務且 API 專案
  - `browser-e2e` + `compatibility` —— 前端專案
  - `regression` —— git 有真實原始碼變更（引擎判定；untracked 與測試產物不計）
- **永不強制（opt-in，寫入 route.specials，僅使用者開啟）**：`resilience` `chaos` `pentest` `canary`
- `dast` 不在本集：另由 **API 深度基線**按 connectivity targets 強制（見 docs/coverage.md 與 docs/phases/dast.md）。

## 2. uat 自動注入

scope=full 且路線無 uat 且未豁免時，save_route 自動補 `uat`（manual 階段、無執行器，返回 `fullFlowDefaultsInjected`）——批准摘要必須說明。使用者明確不要時移除本階段並 `fullFlowWaiver` 留痕。

## 3. 豁免與定向（顯式留痕的例外，不是省事後門）

- **使用者確認裁剪某必需階段** → 逐項 `"fullFlowWaiver": [{ "phase": "<標準階段id>", "reason": "<理由>" }]`（save_route 校驗 phase 必須是標準 id、reason 非空；報告原樣引用）。**豁免先向使用者確認，禁止整條路線不測完收工。**
- **定向測試** → `"scope": "targeted"` + `"scopeReason": "<一句話>"`，缺 reason 直接拒收。
- **點範圍（focus）與 full 互斥**：`route.focus`（縮「測哪一塊」——模組/檔案/端點/頁面，見根 SKILL.md §測試模式）只允許搭配 `scope:"targeted"`。full 的契約是全專案齊全測試，縮範圍與它衝突——「只測某模組」的全流程訴求 = targeted 選滿條件適用階段 + focus，而不是 full+focus。validateRoute 對 full+focus 直接拒收並給出二選一指引。
- **禁止為省事把全流程任務規劃成 targeted**（使用者明確要定向測試除外）；scope=full 時缺必需階段不補齊、或未經使用者確認就寫 fullFlowWaiver，同罪。

## 4. 報告對賬（finalize）

最終報告含「全流程完整性對照（scope=full）」段——必需階段逐行列納入/狀態/執行次數/豁免理由；執行中被 skipped 的必需階段在此顯著呈現（**結論不含它們，不是完整全流程**）；報告頭部摘要行給 present/required 總數。缺口不攔 finalize（誠實優先），但無處遁形。

## 5. 關聯門禁（均僅 scope=full 生效）

- API 專案的深度門禁（api-functional/negative/boundary/authz 缺失 → approve 攔）見 **docs/coverage.md §深度門禁**；組合/單獨模式不追加（docs/scope-full.md §組合/單獨模式）。
- 安全段預設注入（sca+secrets）與 dast 自動補齊（docs/phases/security-builtins.md、docs/phases/dast.md）僅 scope=full；安全豁免用 `securityWaiver`（批准摘要必須列全包含/跳過的安全階段及原因，不許靜默裁掉）。
