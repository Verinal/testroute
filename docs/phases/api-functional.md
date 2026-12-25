# api-functional（層 3，API 專案 scope=full 必納，block）

介面黑盒功能：按盤點逐端點驗證正常主流程與 CRUD 全操作。

## 前提與基線

- 納入條件：**API 專案（端點 ≥5，`scan_project` 的 `apiSurface` 判定）**。
- 深度要求（每模組測什麼才算夠）見 docs/coverage.md §每模組深度；本階段負責 **functional** 維度——正常主流程、CRUD 全操作。
- 鋪覆蓋時按歸檔快照 `api-endpoints.json`（環境變數 `TESTROUTE_ENDPOINTS_FILE`）逐端點寫用例，**不要憑感覺挑**。

## executor 與用例

- executor：`generic`/`pytest`（專案內可解析為準）；HTTP 用例寫沙箱。
- **覆蓋上報（硬義務）**：每個觸及的端點寫 `TESTROUTE_COVERAGE_FILE`——`"METHOD /path"` 或帶 `kinds`（格式見 docs/coverage.md §覆蓋上報）。不寫 = 該端點記缺口，finalize 被攔。
- **非冪等 POST 的副作用約束**：會觸發長任務/外部呼叫/不可逆寫入的端點不得為湊數硬打真實請求——先讀路由程式碼，用合法負向樣本上報或走 coverageWaiver（docs/coverage.md §非冪等 POST 的副作用約束）。
- 用例級結果義務見 docs/phases/unit.md §用例級結果。

## 資源歸屬三身份

每個資源的操作至少驗三種身份的行為差異：屬主（正常）/ 其他使用者（越權，進 authz 階段細測）/ 未認證（401）——本階段只驗功能路徑，越權深度用例歸 docs/phases/authz.md。

## 狀態轉換與持久化（功能維度）

- **狀態機路徑**：CRUD 全操作之外，核心物件的狀態轉換表（狀態 × 事件 → 新狀態）逐條覆蓋——合法主幹鏈（如 建立→支付→發貨）+ 非法轉換負向（未支付直接發貨 → 4xx 語義正確）。方法論見 docs/phases/e2e-http.md §功能覆蓋方法論。
- **寫後讀一致性**：建立/更新後用 GET 斷言落庫且欄位一致——寫入響應成功 ≠ 持久化成功；這類用例計入 functional 維度（`TESTROUTE_COVERAGE_FILE` 照常上報）。API 響應驗不到落庫欄位時，允許直連 DB 核對——見下節 §DB 直查斷言。

## DB 直查斷言（必要時）

API 層驗不到的數據正確性，允許直連被測專案的資料庫核對——**只在必要時，API 驗得到就不連**：

- **何時必要**：關鍵欄位不回傳（內部狀態/聚合欄位）、批量或異步寫入的落表結果、須區分「沒持久化」與「持久化了但響應不回傳」。
- **憑據來源**：只從被測專案的 `.env`/config/環境變數讀（引擎繼承完整 `process.env`，已驗證沙箱用例可連真實 DB）；**禁止把帳密明文寫進用例、案例卡、結果或報告**；專案沒有現成連線資訊就問使用者，不自猜。
- **寫前驗庫（v0.9.0）**：任何非唯讀操作（INSERT/UPDATE/DELETE/植種/清理）前，先驗證目標是隔離測試庫——庫名含 test 標記、或存在測試標記集合/表、或連線串明確來自測試專用配置；驗不過（如解析到 dev 庫名）就 abort 該用例記 environment，**禁止未驗庫盲寫**。真實事故：DB helper 誤用 `backend/.env` 的 dev 庫名，標記文件植進 dev 庫後才發覺（幸可清除）——「測試專屬資料＋用例內清理」的紀律救不了指錯的庫。
- **唯讀優先**：預設只 SELECT/EXPLAIN；必須寫入驗證時用測試專屬資料（唯一字尾）+ 用例內清理（INSERT→核對→DELETE），不留殘留（與總原則 §斷言同一紀律）。
- **連完即關**：每用例自開自關連線，不跨用例共享；連線逾時要短（如 4s），DB 不可達記 environment 歸因，不硬等。
- **驅動依賴**：SQLite 零依賴（Node 內建 `node:sqlite`、Python 內建 `sqlite3`）；MySQL/Postgres/Mongo 等的驅動（mysql2/pg/pymongo…）走 `provision_deps` 安裝計劃，不在用例裡現裝。
- **義務不變**：DB 斷言用例照常計入 functional 維度——案例卡、`TESTROUTE_RESULTS_FILE`/PASS-FAIL 行、`TESTROUTE_COVERAGE_FILE` 上報一樣不少。

## 門禁與出路

- 預設 onFailure=`block`；失敗逐條歸因；復跑被唯一索引卡死 = 用例缺唯一字尾/清理步驟（test-bug，修用例）。
- 迴圈收口：run_tests 響應 `coverageNow.endpointGaps` 列剩餘缺口，逐輪補測到清零（docs/coverage.md §端點 × 深度用例矩陣）。
