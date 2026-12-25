# regression（層 4，git 有真實原始碼變更時必納，block）

老功能沒被改壞。**diff 驅動**：引擎按 git 變更判定納入（untracked 與測試產物不計），用例在沙箱內新生成（不執行專案自有測試）。

## 怎麼規劃

- `scan_project` 後加 `read_changes`：有原始碼變更無測試 → 生成範圍；已有測試 → 迴歸範圍（**只讀參考**其斷言思路，不執行不修改）。
- 變更涉及的模組 = 迴歸範圍：對變更影響面內的**老功能**生成用例（新功能本身歸 unit/api-functional 等階段）。

## 怎麼寫

- 用例寫沙箱、每檔案例卡（docs/case-card.md）；覆蓋上報/用例級結果義務同 generic 階段（docs/coverage.md §覆蓋上報、docs/phases/unit.md §用例級結果）。
- 優先覆蓋：變更函式的直接行為、它的呼叫方契約、相關資料轉換/持久化路徑。

## 門禁與處置

- 預設 onFailure=`block`：迴歸失敗說明改動破壞了老功能——code-bug，按影響面劃 P0–P3（主流程壞 = P0）。
- 失敗必須歸因後才能收口；修復由維護者做，報告給定位與修復方向（docs/workflow.md §只測不修與處置路徑）。
