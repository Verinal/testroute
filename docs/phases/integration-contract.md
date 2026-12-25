# integration + contract（層 3，條件必需，block）

## integration（模組/服務之間對不對）

- 納入條件：scope=full 且 **API 專案且盤點模組 ≥2**；否則引擎自動不要求（不要硬湊）。
- executor：generic/框架——測跨模組協作路徑（模組 A 的輸出進模組 B 的輸入），用例在沙箱內組裝，可用專案內測試框架（專案內解析為準）。
- 易抖動階段：run_tests 建議 `retryFailedOnce: true`；flaky 處置見 docs/workflow.md §flaky 策略。

## contract（介面契約一致）

- 納入條件：scope=full 且**盤點到 openapi/swagger**；沒有契約檔案就不要求（不要硬湊）。
- executor：`generic`（openapi-diff 類工具或自寫比對指令碼）。
- 比對什麼：路由實現 vs 契約檔案的路徑/方法/狀態碼/欄位結構；diff 結果逐條落用例級結果。

## 共同紀律

- 每檔案例卡（docs/case-card.md）；沙箱-only；失敗逐條歸因。
- 端點覆蓋上報：觸及的端點寫 `TESTROUTE_COVERAGE_FILE`（格式見 docs/coverage.md §覆蓋上報）。
- 預設 onFailure=`block`：失敗攔下游；處置按 docs/workflow.md §只測不修與處置路徑。
