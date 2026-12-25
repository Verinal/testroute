# unit（層 2，恆必需）

函式/類邏輯對不對。scope=full 下**恆必需**，預設 onFailure=`block`。

## executor 與命令

| 場景 | executor | 命令 |
| --- | --- | --- |
| Node 任意專案 | `generic` | `node --test <沙箱相對路徑>` |
| 專案裝了 vitest/jest | 對應執行器 | 專案內解析的命令 |
| Python | `pytest` | 沙箱放一行 conftest.py：`import os, sys; sys.path.insert(0, os.getcwd())` |
| 其他 | `generic` | 專案內可用的命令 |

- paths/command 用**相對 root 的路徑指進沙箱**（沙箱-only 門禁：指向沙箱外直接被拒）。
- Node 注意：`node --test <目錄>` 在部分 Node 版本不展開目錄、被當模組載入報 MODULE_NOT_FOUND——拿不準就傳檔案或 glob；`--test-reporter` 傳相對路徑必須帶 `./` 字首，否則按包名解析。

## 用例級結果（generic 階段硬義務）

只打彙總行或只有 exit code 的 run **沒有用例級結果，update_phase 標 passed 會被引擎攔下**。二選一：

1. 把 `[{ "name": "用例名", "status": "passed|failed|skipped", "message": "失敗原因（失敗時）" }]` 寫入環境變數 `TESTROUTE_RESULTS_FILE` 指向的檔案；
2. 逐行輸出 `PASS | 用例名` / `FAIL | 用例名`（也認 `ok - ` / `not ok - ` / TAP 的 `ok N - ` / `not ok N - `）。

**node:test 現成 helper**（框架級收集，別手寫結果）：

```bash
node --test --test-reporter="<skillDir>/scripts/reporters/node-test-results-reporter.mjs" <沙箱用例檔案>
```

reporter 自動把逐用例結果寫進 `TESTROUTE_RESULTS_FILE`（run_tests 注入）。需要手動驗證時，自己 export 該變數指到歸檔內臨時檔案。

## 怎麼寫用例

- 每檔帶案例卡（docs/case-card.md），一檔一業務主題；純函式無副作用時「清理」寫"純函式無副作用，無需清理"。
- 每條用例至少一個斷言；異常路徑用 `assert.throws` 類斷言驗**錯誤型別與訊息**，不只驗"拋了"。
- 覆蓋率可選：vitest/jest/pytest 的 lcov 產出方式見 docs/coverage.md §覆蓋率產出（run_tests 傳 `coverage: true` 才解析）。

## 門禁與出路

- passed 但 0 用例解析 → E_GATE：補用例級結果後重跑（出路見上報兩條）。
- 失敗 run 未歸因禁止重跑：`record_triage` 先行；code-bug 必劃 P0–P3（定義見 docs/workflow.md §優先順序）。
- 撞 `timeoutMs` 超時整輪作廢：按上輪耗時調大預算重跑（docs/workflow.md §超時預算）。
