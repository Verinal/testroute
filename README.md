# TestRoute

測試編排 Skill：路線規劃、用例生成與標準化歸檔——七層標準測試鏈路、全流程證據鏈（trace/video/截圖）、API 端點 × 深度覆蓋硬門禁、案例卡與防偽封章報告。

引擎在工具、引導在 Skill，零依賴（純 Node ≥18，無需 npm install）。**本目錄就是 skill 本體（自包含可攜包），整目錄拷進宿主 skill 目錄即用。**

> **為什麼叫 TestRoute？** 這裡的 route 指「測試路線」——先規劃測什麼、按什麼順序測，再據此生成用例並歸檔；與 API 路由（routing）無關。

## 安裝

把本目錄整個拷為 `<skill目錄>/testroute` 即完成安裝：

| 宿主 | `<skill目錄>` 參考取值 |
| --- | --- |
| Claude Code | `<專案>/.claude/skills` |
| Cursor | `~/.cursor/skills` |
| ZCode | `~/.zcode/skills`（專案級用 `<專案>/.zcode/skills`） |
| 其他宿主 | 任意固定路徑即可，讓 LLM 知道路徑；不支援 skill 機制的宿主，把 SKILL.md 正文貼進系統提示/規則檔案（如 `.cursor/rules`）同樣生效 |

> 提示：`~` 代表當前使用者主目錄，Windows 下即 `C:\Users\<使用者名稱>`。

## 使用

裝好後對編輯器裡的 LLM 說：

> 為這個專案規劃測試路線並生成測試並執行
> / 或：只生成測試方案和用例，不要執行

不需要任何註冊或配置，skill 自帶完整工具引擎。

## 更新

更新由 dev 倉庫統一構建同步：

```bash
node <dev倉庫>/scripts/build-skill.mjs
```

## 說明

- **零依賴**：純 Node ≥18 即可執行，無需 npm install，無需註冊或配置任何服務
- **結構**：SKILL.md 是排程器（CLI 用法、總原則、路由表、流程骨架、禁止事項）；`docs/` 分冊按需載入（workflow/case-card/scope-full/coverage 共享規範 + docs/phases/ 17 份階段 playbook）
- **只測不修**：職責止於發現、定位、分級（P0–P3）與報告，絕不修改被測業務程式碼；全部測試產物集中在被測專案的 `test-archives/` 內，刪除整個目錄即完成清理
- **改動留痕**：對專案的一切改動（如安裝依賴）均登記臺賬，報告開頭逐項列明並附解除安裝說明
