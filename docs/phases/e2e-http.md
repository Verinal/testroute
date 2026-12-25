# e2e（層 4，有服務且 API 專案 scope=full 必納，block）

業務流程走得通（HTTP 端到端）。executor=`e2e` 用**宣告式 steps**——不寫測試程式碼，steps 進路線批准時可評審。每步一條用例（`e2e::step::<name>`），失敗逐條歸因。

## steps 語法

```json
{ "id": "e2e", "kind": "execute", "executor": "e2e", "status": "pending", "onFailure": "block",
  "steps": [
    { "name": "login", "method": "POST", "url": "http://127.0.0.1:3000/api/login",
      "body": { "user": "demo", "pass": "***" }, "expect": { "status": 200 },
      "save": { "token": "json:access_token" } },
    { "name": "create-item", "method": "POST", "url": "http://127.0.0.1:3000/api/items",
      "headers": { "authorization": "Bearer {{token}}" },
      "body": { "name": "e2e-item-{{__UNIQUE__}}" },
      "expect": { "status": 201 }, "save": { "itemId": "json:id" } },
    { "name": "cleanup", "method": "DELETE", "url": "http://127.0.0.1:3000/api/items/{{itemId}}",
      "headers": { "authorization": "Bearer {{token}}" }, "expect": { "status": 200 } }
  ]
}
```

- `expect`：`status` / `bodyContains` / `json`（點路徑→期望值）；**不寫 status 預設要求 <400**。
- `save`：`json:點路徑` / `status` / `body` 提取變數，後續步驟 `{{變數名}}` 插值。

## 內建變數（建立類步驟一律使用）

- `{{__TIMESTAMP__}}`、`{{__UNIQUE__}}`——造唯一資料，否則復跑會被唯一索引卡死。
- 能刪的資料**配清理步驟**（冪等 DELETE，如上例 cleanup）。

## 斷言紀律

- 斷言別對實現細節過擬合（如登出返回 200/204/401 都常見）：拿不準就不寫 status，把強斷言放在**行為**上（登出後舊 token 訪問受保護介面 → 401）。
- 迴圈場景（連發 N 次、批次遍歷）宣告式 steps 表達不了——放生成的測試檔案裡（generic 階段或沙箱指令碼）。

## 功能覆蓋方法論（冪等 / 狀態機 / 寫後讀）

除"每步一條正常用例"外，按業務語義補三類功能斷言：

- **冪等 / 重複提交（功能屬性，不是安全屬性）**：建立/支付/提交類核心流，同一請求連發兩次或步驟重放 → 結果一致（只建立一條、金額只扣一次，第二次返回冪等結果或明確衝突碼）。宣告式 steps 表達不了重放——寫進沙箱測試檔案（generic 階段）；預期寫進案例卡「預期」欄位。
- **狀態機路徑**：核心業務物件先畫轉換表（狀態 × 觸發事件 → 新狀態），合法路徑至少覆蓋一條主幹鏈（如 未支付→已支付→已發貨），非法轉換（未支付直接發貨、已取消再支付）各一條負向用例——非法轉換的**功能期望**（4xx 語義正確）歸本階段；繞過校驗的漏洞視角歸 business-logic（docs/phases/business-logic.md）。
- **寫後讀一致性**：建立/更新步驟之後，用一次 GET（或重新整理列表）斷言資料真的落庫且欄位一致——**寫入響應 201 ≠ 持久化成功**。瀏覽器側對應"儲存後重開頁面資料還在"（docs/phases/browser-e2e.md §功能斷言補充）。API 響應驗不到落庫欄位時允許直連 DB 核對（docs/phases/api-functional.md §DB 直查斷言）。

## 端點覆蓋

steps 觸及的端點由引擎按 `e2e::step::<name>` 用例自動對齊盤點歸 functional 維度；補充深度用例見 docs/phases/boundary-negative.md 與 docs/phases/authz.md。
