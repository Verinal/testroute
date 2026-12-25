# sca + secrets（層 6，內建零依賴執行器，恆必需）

兩者都是**內建零依賴、不發包**的掃描器，scope=full 下恆必需；預設 onFailure=`continue`。

## sca（依賴已知漏洞）

- executor：`sca`（內建）。
- 恆必需（不發包、無副作用）。掃依賴清單與 lockfile 判已知漏洞版本。
- 無 lockfile 時報告「依賴清單缺失」類失敗（npm audit 無法判定已安裝版本）——屬專案環境事實，歸因 `environment` 放行，notes 註明"建議補 lockfile"。

## secrets（金鑰/敏感資訊洩露）

- executor：`secrets`（內建）。
- 恆必需：掃原始碼模式 + 被跟蹤的 .env。
- 命中 = 疑似洩露：交 `record_triage`——真實洩露歸 code-bug **P0**（疑似安全/資料問題一律 P0，拿不準向上靠）；測試樣本/佔位符假陽性歸 test-bug（用例側排除）後復掃。

## 紀律

- 使用者開啟安全段時 `secrets`+`sca` 必含（省略要寫理由進 notes）；**scope=full** 時 save_route 發現一個安全階段都沒有且無豁免會自動補兩者（返回 `securityDefaultsInjected`）——**別依賴兜底**，規劃時主動納入。組合/單獨模式（targeted）不自動注入：要安全覆蓋請選 `security` 套裝（route.preset）或顯式點名 sca/secrets。
- 安全段整體規則（授權邊界、順序、securityWaiver、批准摘要清單）見 docs/scope-full.md §關聯門禁 與 docs/phases/dast.md §授權邊界。
- 探測/掃描結果不虛報：0 命中就如實寫 0，不把"沒掃到"說成"沒有風險"。
