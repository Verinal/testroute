# boundary + negative（層 4，API 專案 scope=full 必納，block）

## boundary（極值下對不對）

- 納入條件：API 專案 scope=full 必納。
- 深度套路：**0 / 空串 / 超長 / 最大值 / 空陣列 / 數值邊界**（分頁 size=0、字串 max+1、金額 0 與負數、陣列首尾元素）。
- 每個有輸入面（body/路徑引數/query）的盤點端點都要有 boundary 用例（矩陣判定見 docs/coverage.md §端點 × 深度用例矩陣）。

## negative（非法輸入下穩不穩）

- 納入條件：API 專案 scope=full 必納。
- 深度套路：**亂碼 / 錯型別 / 非法格式 / 缺欄位**（JSON 裡塞物件當字串、超綱列舉值、壞格式日期/郵箱、必填缺失）。
- **組合負向（pairwise）**：多欄位輸入不只逐欄位測——至少覆蓋"合法值 + 非法值"的組合對（A 欄位合法 + B 欄位非法；兩個單獨合法但組合衝突的值）。單點全對、組合才崩是最常見的漏測形態。
- 期望行為：4xx 語義正確、錯誤資訊不洩堆疊/內部路徑（洩了 = 疑似安全發現，交 triage，也可安排到 docs/phases/dast.md 的 disclosure 探測）。

## 共同紀律

- executor：框架/generic（專案內解析為準）；用例寫沙箱、每檔案例卡（docs/case-card.md）。
- **覆蓋上報**：端點寫入 `TESTROUTE_COVERAGE_FILE` 並帶 `kinds: ["boundary"]` / `["negative"]`（或預設按所在階段歸類）——格式見 docs/coverage.md §覆蓋上報。不上報 = 該端點該維度記缺口。
- **非冪等 POST 約束同樣適用**：負向樣本優先打純請求校驗分支（缺欄位 422 / 非法格式 400），不硬打會觸發長任務/不可逆寫入的主流程（docs/coverage.md §非冪等 POST 的副作用約束）。
- 用例級結果義務見 docs/phases/unit.md §用例級結果。
- 預設 onFailure=`block`；失敗逐條歸因——服務在邊界值上崩潰/500 通常是真缺陷（code-bug，P1–P2；資料丟失/服務崩潰 P0）。
