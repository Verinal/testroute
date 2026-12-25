# 准入鏈路：connectivity + smoke（層 1，abort）

准入是硬門禁：**連不上/跑不了主流程，整條鏈路沒有意義**。兩階段 onFailure 預設 `abort`——失敗終止全鏈路（後續 pending 全 blocked + route.terminated；歸因處置後把該階段置回 in-progress 即自動解除）。

## connectivity（能不能連上）

- executor：`health`（配 `targets`）或 `generic`。
- 有可測服務（targets 已知或 API 專案）→ scope=full 必納。
- targets 從專案地圖推（如 `http://127.0.0.1:3000/health`）；不確定就問使用者。
- 路線骨架：

```json
{ "id": "connectivity", "kind": "execute", "executor": "health",
  "targets": ["http://127.0.0.1:3000/health"], "status": "pending", "onFailure": "abort" }
```

- dast 自動補齊依賴本階段的 targets[0] 作為 baseUrl（見 docs/phases/dast.md）——給**可連通**的基址。

## smoke（能不能跑主流程）

- executor：`generic`（沙箱指令碼）。
- **連通性通過後才跑**（准入順序由 save_route 校驗：connectivity 必須第一、smoke 先於其他執行類階段）。
- 指令碼驗證主流程最小閉環（啟動、關鍵介面 ping、核心讀路徑），放沙箱內，帶案例卡。
- 用例級結果義務與其他 generic 階段相同（逐用例 TESTROUTE_RESULTS_FILE 或 PASS/FAIL 行）——見 docs/phases/unit.md §用例級結果。

## abort 處置路徑

准入失敗 → `record_triage` 歸因 → 我方用例/環境問題修好復跑；被測服務起不來屬 environment（修環境重跑）。**不向使用者提問**，處置路徑見 docs/workflow.md §只測不修與處置路徑。
