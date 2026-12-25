# uat + canary（層 7，kind=manual）

人工驗收類階段：無執行器，LLM 產出**清單**寫進歸檔 `manual-cases/`；推進用 `update_phase`（清單寫完 → passed，或留給使用者執行、報告說明）。

## uat（業務方驗收）——恆必需

- scope=full 預設由 save_route **自動注入**（返回 `fullFlowDefaultsInjected`，批准摘要須說明）；使用者明確不要時移除並 `fullFlowWaiver` 留痕（docs/scope-full.md）。
- 清單內容：從使用者請求原話與核心業務流出發，逐條寫——驗收點、操作步驟、預期結果、相關證據連結（引用對應自動化階段的 run/截圖）。
- 每條可執行、可勾選；寫到"業務方照著能驗收"的程度。

## canary（金絲雀/灰度）——opt-in

- 保持 opt-in（人工/運維流程）：僅使用者開啟時納入，清單寫灰度方案核對項（放量比例、回滾條件、觀察指標）。

## 紀律

- manual 階段不虛構執行結果：清單產出了就 passed；留給使用者的就在報告裡說明"待業務方執行"。
- 清單檔案放 `manual-cases/`（歸檔內），不落專案根。
