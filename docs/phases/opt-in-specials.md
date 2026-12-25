# opt-in 專項：resilience / chaos / pentest（層 5-6）

**永不強制**——僅使用者開啟時納入（寫入 route.specials）；scope=full 的強制集不含它們（docs/scope-full.md）。

## resilience / chaos（故障注入類）

- executor：`generic`。注入手段以專案內可用工具為準（網路延遲/依賴不可用/磁碟滿等），注入指令碼落沙箱。
- **只對測試環境注入**；可能破壞資料/狀態的注入先確認環境可重置。
- 每檔案例卡；用例級結果義務見 docs/phases/unit.md。預設 onFailure=`continue`。

## pentest（滲透測試，高階）

- **授權邊界（硬約束）**：只在使用者明確要求、被測目標為使用者自己的/已授權系統時納入；只對 route.project.root 指向的服務或使用者顯式給出的 base URL 發包。
- **自動化僅覆蓋子集，需人工滲透補充**——報告裡如實寫明自動化覆蓋面與未覆蓋面，不誇大"滲過"。
- 順序在安全段最後（authz → sca → dast → secrets → business-logic → pentest）；發現項交 `record_triage`，安全類拿不準一律 P0。

## 通用紀律

- 開啟與否由使用者在路線評審時決定（批准摘要列明 specials）；執行中不擅自新增 opt-in 階段（改路線須重新批准，docs/workflow.md §4）。
- 這類階段跳過/缺席不影響全流程完整性對照的結論（引擎按 opt-in 處理）。
