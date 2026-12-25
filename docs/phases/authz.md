# authz（層 6，盤點有受保護端點 scope=full 必納，**block**）

鑑權/越權。LLM 生成用例（executor=`generic`）；**安全段只在使用者明確要求、且被測目標是使用者自己的/已授權系統時納入**；只對 route.project.root 指向的服務或使用者顯式給出的 base URL 發包。

## 怎麼挑目標

從 `apiSurface` 的鑑權端點裡挑：

- **帶資源 id 的端點**（GET/PUT/DELETE `/xxx/{id}`）→ 水平越權；
- **管理員/角色介面** → 垂直越權；
- public 端點只驗功能不驗越權（歸 api-functional）。

## 用例套路（模板）

- **未認證訪問**受保護介面 → 401。
- **垂直越權**：普通使用者 token 打管理員介面 → 401/403。
- **水平越權**：使用者 A 建資源 → 使用者 B 對 A 的資源 id 做 GET/PUT/DELETE → 403/404，**斷言響應體不洩露 A 的資料**（查 json 不只看狀態碼）。
- **token 失效**：登出後舊 token 訪問 → 401；若只是前端刪 token、服務端未失效，歸因 code-bug 註明。

## 紀律

- 每檔案例卡（docs/case-card.md）；用例級結果義務見 docs/phases/unit.md。
- **覆蓋上報**：觸及端點寫 `TESTROUTE_COVERAGE_FILE`（預設按 authz 階段歸類；顯式 `"kinds": ["authz"]"` 亦可）——格式見 docs/coverage.md §覆蓋上報。受保護端點無 authz 覆蓋 = finalize 被攔。
- 越權探測結果與 dast 探測**不互相頂替**：dast 只探未認證維度（docs/phases/dast.md），水平/垂直越權必須由本階段用例覆蓋。
- 預設 onFailure=**block**：發現越權 = 高危安全缺陷，P0（拿不準向上靠，docs/workflow.md §優先順序）；**只記錄不修**，處置路徑見 docs/workflow.md。
- 安全階段順序固定：authz → sca → dast → secrets → business-logic → pentest。
