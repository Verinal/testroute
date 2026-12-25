// 標準測試階段目錄：按執行鏈路分層（准入 → 程式碼 → 整合 → 系統 → 非功能 → 安全 → 驗收）。
// 前輕後重：准入層做硬門禁（abort），越往後越重、做成可開關的專項。
export const STAGE_GROUPS = ['准入', '程式碼', '整合', '系統', '非功能', '安全', '驗收'];

// fullFlow = scope="full"（全流程）時的納入條件，由 fullFlowCoverage（route.js）逐項判定：
//   'always'           恆必需
//   'service'          有可測服務（connectivity targets 已知，或 API 專案）
//   'api'              API 專案（盤點端點 ≥ API_DEPTH_THRESHOLD）
//   'api-multi-module' API 專案且盤點 modules ≥ 2
//   'openapi'          API 盤點來源含 openapi（有機器可讀契約）
//   'frontend'         前端專案
//   'git-dirty'        git 有真實原始碼變更（untracked 不計；排除 test-archives/** 與 provision 臺賬路徑）
//   'authz-needed'     盤點到受保護端點（沿用深度基線的 protectedCount 判定）
//   'never'            永不強制（保持 opt-in，由使用者顯式開啟；resilience/chaos/pentest/canary/dast）
// 條件不滿足的階段自動不要求；陣列形式 = 多條件同時滿足才要求（如 e2e 需 service+api）。
// dast 標 never：它由深度基線（depthCoverage，按 connectivity targets 判定）+ 安全預設注入強制，不重複設條件。
export const FULL_FLOW_CONDITIONS = [
  'always', 'service', 'api', 'api-multi-module', 'openapi', 'frontend', 'git-dirty', 'authz-needed', 'never',
];

export const STAGE_CATALOG = [
  // ---- 1. 准入/快速校驗（最先跑，不通過直接攔停全鏈路）----
  {
    id: 'connectivity', group: '准入', title: '連通性/健康檢查', essence: '能不能連上', fullFlow: 'service',
    defaultKind: 'execute', defaultExecutor: 'health', defaultOnFailure: 'abort', switchable: false,
    note: '埠、服務、health 介面、DNS/網路連通。失敗 → 終止全鏈路，標記服務不可用。',
  },
  {
    id: 'smoke', group: '准入', title: '冒煙測試', essence: '能不能跑主流程', fullFlow: 'service',
    defaultKind: 'execute', defaultExecutor: 'generic', defaultOnFailure: 'abort', switchable: false,
    note: '核心主流程跑一遍。連通性通過後才跑；冒煙失敗 → 版本不可測，終止全鏈路。',
  },

  // ---- 2. 程式碼&模組內部（開發側，提交階段）----
  {
    id: 'unit', group: '程式碼', title: '單元測試', essence: '函式/類內部邏輯對不對', fullFlow: 'always',
    defaultKind: 'execute', defaultExecutor: null, defaultOnFailure: 'block', switchable: false,
    note: 'executor 按專案測試框架選 vitest/jest/pytest；都沒有時 generic 或規劃為 generate。paths/命令必須指向沙箱用例（專案自有測試只讀參考，不執行）。',
  },
  {
    id: 'sast', group: '程式碼', title: '靜態程式碼掃描 SAST', essence: '原始碼缺陷與不安全寫法', fullFlow: 'always',
    defaultKind: 'execute', defaultExecutor: 'generic', defaultOnFailure: 'continue', switchable: false,
    note: '不跑服務，直接掃原始碼：硬編碼金鑰、不安全函式、語法缺陷。發現項預設只報告不阻斷。',
  },

  // ---- 3. 模組之間、介面聯調（整合層）----
  {
    id: 'integration', group: '整合', title: '整合測試', essence: '模組/服務之間對不對', fullFlow: 'api-multi-module',
    defaultKind: 'execute', defaultExecutor: 'generic', defaultOnFailure: 'block', switchable: false,
    note: '介面和 DB、第三方依賴互動；引數傳遞、返回結構、事務、跨服務呼叫。',
  },
  {
    id: 'contract', group: '整合', title: '契約測試', essence: '介面契約是否一致', fullFlow: 'openapi',
    defaultKind: 'execute', defaultExecutor: 'generic', defaultOnFailure: 'block', switchable: false,
    note: 'OpenAPI/schema 比對，防止介面改了消費端崩。',
  },
  {
    id: 'api-functional', group: '整合', title: '介面功能測試（API 黑盒）', essence: '每個介面正常引數返回對不對', fullFlow: 'api',
    defaultKind: 'execute', defaultExecutor: 'generic', defaultOnFailure: 'block', switchable: false,
    note: '必填/可選引數、正常返回結構；用例由 LLM 生成後經 generic/pytest 執行。',
  },

  // ---- 4. 完整業務鏈路（系統級）----
  {
    id: 'e2e', group: '系統', title: '系統測試 / E2E', essence: '業務流程能不能走通', fullFlow: ['service', 'api'],
    defaultKind: 'execute', defaultExecutor: 'e2e', defaultOnFailure: 'block', switchable: false,
    note: '宣告式 HTTP 步驟（內建執行器）：登入→取 token→業務操作→斷言，steps 寫進路線供批准評審。無服務可跑時降級為 planning。',
  },
  {
    id: 'browser-e2e', group: '系統', title: '瀏覽器 E2E（真實點選）', essence: '真實瀏覽器裡業務流程走不走得通', fullFlow: 'frontend',
    defaultKind: 'execute', defaultExecutor: 'playwright', defaultOnFailure: 'continue', switchable: true,
    note: '前端專案預設建議開啟（save_route 返回 browserE2eSuggested 提示），使用者可裁掉但須把理由寫進 notes 留痕。生成用例前必須 browser_probe 抓真實 DOM；證據鏈由工具強制注入（evidence=full：wrapper config 強制 use.trace/video/screenshot=on + 命令補 --trace on/--output，勿刪）；用例內只需寫關鍵步驟 page.screenshot 逐步截圖（落 TESTROUTE_ARTIFACTS_DIR），trace.zip/video.webm 進歸檔可重播；降級/關證據須 evidence+evidenceReason 留痕（off 僅 .testfile/使用者明寫才允許）。瀏覽器按「編輯器內建 CDP > 系統 Chrome/Edge > chromium 快取 > 下載（永遠最後）」優先順序獲取，不隨包下載。預設 continue：失敗只記錄歸因劃級、下游照跑，修不修由維護者看報告決定，執行中不打斷詢問。scope=full 時有最低流程級用例數門禁（browserE2eMinCases：每條覆蓋一個完整業務流，頁面走查最多算 1 條）。',
  },
  {
    id: 'boundary', group: '系統', title: '邊界值測試', essence: '極值下對不對', fullFlow: 'api',
    defaultKind: 'execute', defaultExecutor: null, defaultOnFailure: 'block', switchable: false,
    note: '0、空串、超大長度、最大/最小值、空陣列；用例由 LLM 生成。',
  },
  {
    id: 'negative', group: '系統', title: '異常輸入測試（負面用例）', essence: '非法輸入下穩不穩', fullFlow: 'api',
    defaultKind: 'execute', defaultExecutor: null, defaultOnFailure: 'block', switchable: false,
    note: '非法格式、亂碼、錯誤型別引數。',
  },
  {
    id: 'regression', group: '系統', title: '迴歸測試', essence: '老功能有沒有被改壞', fullFlow: 'git-dirty',
    defaultKind: 'execute', defaultExecutor: null, defaultOnFailure: 'block', switchable: false,
    note: 'git diff 驅動：有變更時觸發。用例一律在沙箱新生成（專案已有測試只讀參考，不執行）。',
  },

  // ---- 5. 非功能（可選開關的專項）----
  { id: 'load', group: '非功能', title: '負載測試', essence: '預期併發下表現', fullFlow: 'service', defaultKind: 'execute', defaultExecutor: 'generic', defaultOnFailure: 'continue', switchable: true, note: 'k6/JMeter 等；有可測服務時全流程必納（scope=full）。' },
  { id: 'stress', group: '非功能', title: '壓力測試', essence: '壓到臨界點看何時崩', fullFlow: 'service', defaultKind: 'execute', defaultExecutor: 'generic', defaultOnFailure: 'continue', switchable: true, note: '有可測服務時全流程必納（scope=full）。' },
  { id: 'soak', group: '非功能', title: '穩定性/耐久測試', essence: '長時間跑有無洩漏', fullFlow: 'service', defaultKind: 'execute', defaultExecutor: 'generic', defaultOnFailure: 'continue', switchable: true, note: '記憶體/連線洩漏；有可測服務時全流程必納（scope=full），耗時長可放寬強度。' },
  { id: 'resilience', group: '非功能', title: '故障恢復測試', essence: '殺程式斷庫能否恢復', fullFlow: 'never', defaultKind: 'execute', defaultExecutor: 'generic', defaultOnFailure: 'continue', switchable: true, note: '自動恢復、資料不丟。' },
  { id: 'chaos', group: '非功能', title: '混沌測試', essence: '隨機故障下是否可控', fullFlow: 'never', defaultKind: 'execute', defaultExecutor: 'generic', defaultOnFailure: 'continue', switchable: true, note: '丟包/延遲/殺例項注入。' },
  { id: 'compatibility', group: '非功能', title: '相容性測試', essence: '多環境表現一致', fullFlow: 'frontend', defaultKind: 'execute', defaultExecutor: 'generic', defaultOnFailure: 'continue', switchable: true, note: '多版本/瀏覽器/客戶端/弱網；前端專案全流程必納（scope=full）。瀏覽器矩陣若用 Playwright 實現：executor 必須是 playwright（引擎才注入證據 wrapper 與報告 env；generic 跑 playwright 會 0 tests——沙箱在命令工作目錄外），routes 改 executor 須重新批准。' },

  // ---- 6. 安全（從基礎許可權 → 漏洞挖掘；須使用者開啟且目標已授權）----
  {
    id: 'authz', group: '安全', title: '許可權測試（鑑權/授權/越權）', essence: '該進的進不來、不該進的進不去', fullFlow: 'authz-needed',
    defaultKind: 'execute', defaultExecutor: 'generic', defaultOnFailure: 'block', switchable: true,
    note: '登入、token、角色許可權、水平/垂直越權。安全段中唯一預設 block：越權是硬缺陷。',
  },
  { id: 'sca', group: '安全', title: '依賴掃描 SCA', essence: '第三方包有無已知漏洞', fullFlow: 'always', defaultKind: 'execute', defaultExecutor: 'sca', defaultOnFailure: 'continue', switchable: true, note: 'npm audit / pip-audit / cargo audit，內建執行器。' },
  { id: 'dast', group: '安全', title: '動態安全探測 DAST', essence: '跑起來的服務有無 OWASP 常見漏洞', fullFlow: 'never', defaultKind: 'execute', defaultExecutor: 'security-probe', defaultOnFailure: 'continue', switchable: true, note: '內建零依賴探測器，對執行中服務按盤點端點自動全量探測：未認證訪問/偽造憑據/NoSQL·SQL 注入/錯誤資訊洩漏/安全響應頭/CORS/限流防刷，每端點一案。可用 config: { baseUrl, token?, credentials?, skipProbes? } 調整；結論交 triage 劃級。強制條件在深度基線（有 connectivity targets 即要求），不在 fullFlow 重複設條件。' },
  { id: 'secrets', group: '安全', title: '金鑰/敏感資訊掃描', essence: '有沒有洩露金鑰與敏感資料', fullFlow: 'always', defaultKind: 'execute', defaultExecutor: 'secrets', defaultOnFailure: 'continue', switchable: true, note: '內建執行器：掃原始碼中的金鑰/token 模式與被 git 跟蹤的 .env；命中自動打碼。反爬/限流類用例見 authz/business-logic。' },
  {
    id: 'business-logic', group: '安全', title: '業務邏輯漏洞測試', essence: '能不能繞開業務規則', fullFlow: 'api',
    defaultKind: 'execute', defaultExecutor: 'generic', defaultOnFailure: 'continue', switchable: true,
    note: '重複下單、刷積分、篡改價格、繞過審批；LLM 最擅長生成這類用例。',
  },
  { id: 'pentest', group: '安全', title: '滲透測試（高階）', essence: '組合利用、橫向移動、提權', fullFlow: 'never', defaultKind: 'execute', defaultExecutor: 'generic', defaultOnFailure: 'continue', switchable: true, note: '自動化僅覆蓋子集，結論必須註明需人工滲透補充。' },

  // ---- 7. 驗收（最後一關，人工）----
  { id: 'uat', group: '驗收', title: 'UAT 使用者驗收測試', essence: '業務方驗證符合需求', fullFlow: 'always', defaultKind: 'manual', defaultExecutor: null, defaultOnFailure: 'continue', switchable: false, note: 'LLM 產出驗收清單到 manual-cases/，業務方執行。scope=full 預設自動注入（manual 階段，無執行器）。' },
  { id: 'canary', group: '驗收', title: '金絲雀/灰度驗證', essence: '少量真實流量觀察', fullFlow: 'never', defaultKind: 'manual', defaultExecutor: null, defaultOnFailure: 'continue', switchable: false, note: '人工/運維流程，LLM 輸出灰度檢查單。' },
];

const BY_ID = new Map(STAGE_CATALOG.map((s) => [s.id, s]));

export function knownStageIds() {
  return [...BY_ID.keys()];
}

export function getStage(id) {
  return BY_ID.get(id) || null;
}
