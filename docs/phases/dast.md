# dast（層 6，內建探測器自動補齊，continue）

動態安全探測（security-probe）：按盤點端點全量黑盒探測。**安全探測不靠 LLM 自覺，工具兜底。**

## 授權邊界（硬約束）

- 安全階段只在**使用者明確要求、且被測目標是使用者自己的/已授權系統**時納入。
- dast/pentest **只對 route.project.root 指向的服務或使用者顯式給出的 base URL 發包**——不碰任何第三方地址。

## 納入與自動補齊（均僅 scope=full；組合/單獨模式不注入不攔，要 dast 請選 security 套裝或顯式加階段）

- API 專案且路線含 connectivity targets（或 dast `config.baseUrl`）時，save_route **自動補** `dast` 階段（executor=`security-probe`，`config: { baseUrl }` 取自 connectivity targets[0]）。
- **API 專案（scope=full）批准時路線沒有 dast 且無 securityWaiver → approve 被 E_GATE 硬攔**。出路三選一：connectivity targets 給可連通基址讓工具自動注入 / 顯式加 dast 階段 / 使用者明確不要動態探測時 `"securityWaiver": { "reason": "<使用者理由>" }` 留痕。

## 探測內容（每端點每類一條用例）

按盤點的全部端點逐個探測 7 類：未認證訪問、偽造憑據（垃圾串/alg=none JWT/過期 JWT/null）、NoSQL·SQL 注入（登入類端點）、錯誤資訊洩漏（畸形輸入→堆疊）、安全響應頭、CORS 反射、限流防刷。

- failed = 疑似安全發現（訊息裡帶 P0–P3 分級指引），交 `record_triage` 歸因。
- `config` 支援 `{ token, headers, skipProbes: ["unauth","forged","injection","disclosure","headers","cors","ratelimit"] }`（跳過某類探測要有理由，進 notes）。

## 與 authz 的分工

探測結果**不計入** authz 覆蓋（只探未認證維度）；水平/垂直越權仍需 docs/phases/authz.md 生成用例。

## 收尾

- 預設 onFailure=`continue`：發現項進報告缺陷清單（P0 置頂）；處置按 docs/workflow.md §只測不修與處置路徑。
- 覆蓋矩陣裡 dast 不佔格；受保護端點的 authz 維度見 docs/coverage.md §端點 × 深度用例矩陣。
