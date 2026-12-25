# sast（層 2，恆必需，scope=full）

原始碼缺陷/不安全寫法（靜態分析）。預設 onFailure=`continue`（只記錄不攔截下游）。

## executor 與命令

- executor：`generic`（專案內可用的靜態分析工具，如 semgrep）。
- **無工具時降級 planning**：`update_phase` 走 planning，可用規則與人工審查結論寫進 notes → passed，不虛構"掃過"。

## 怎麼跑

- 優先用專案內已裝/可解析的工具（`npx --no-install <命令> --version` 驗證，不要憑全域性命令假設專案內可用）。
- 指令碼/命令指進沙箱或只讀專案原始碼；掃描結果落歸檔，不寫專案原始碼樹。
- 用例級結果義務與其他 generic 階段相同（docs/phases/unit.md §用例級結果）。

## 處置

- 發現的缺陷逐條 `record_triage` 歸因：真缺陷 → code-bug + P0–P3；工具誤報 → test-bug（收緊規則/過濾）後復掃；工具環境問題 → environment。
- onFailure=continue：有缺陷不攔下游，但缺陷進報告缺陷清單，高危項（注入/硬編碼憑據）按 P0 對待。
