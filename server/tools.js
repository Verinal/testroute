// 工具登入檔：JSON Schema 定義 + handler。所有領域工具以 testroute_ 為字首。
import path from 'node:path';
import fs from 'node:fs';
import {
  fail, ToolError, reqStr, optStr, optNumber, optBool, reqObject, reqArray, optArray, oneOf, truncate,
} from './validate.js';
import { resolveRoot, archivesDir, listArchives, fileExists, readJson, writeJson, ensureDir, relFrom, toPosix, slug, nowStamp, resolveArchiveDir } from './paths.js';
import { scanProject, detectFrontend, loadWebSurface, normalizePagePath, listProjectFiles, scanWebSurface } from './detect.js';
import { scanApiSurface, loadApiSurface, readApiCoverageFile, endpointsFromE2eSteps, coverageMatrix, readPagesCoverageFile, COVERAGE_KINDS, applyFocusToSurface } from './apimap.js';
import { changedFiles, allChangedFiles, gitState } from './git.js';
import { withArchiveLock } from './lock.js';
import { initArchive, getArchiveContext, appendEvent, writeRun, prepareRun, saveTriage, snapshotFiles, finalizeReport, sandboxDirOf, verifyReportSeal } from './archive.js';
import { verifyArchiveIntegrity } from './integrity.js';
import {
  validateRoute, loadRoute, saveRoute, updatePhase, approveRoute, computeNextActions, resolveFocus,
  findRunResultPath, requireTriageForRerun, maybeCarryOverTriage, resolvePhaseId, securityCoverage,
  consecutiveSameFingerprintFailures, mergedPhaseRuns, isFailedRun, listDiskRuns, serializeRunRef,
  consecutiveZeroChangeReruns,
  canonicalizePhaseIds, injectSecurityDefaults, depthCoverage,
  fullFlowContext, fullFlowCoverage, injectFullFlowDefaults, browserE2eMinCases, browserE2eFlowBaseline,
  expandRouteSuite, ROUTE_SUITES,
  summarizeRoute, summarizeCoverage,
  ROUTE_FILE,
} from './route.js';
import { provisionDeps, recordModification, ensureProvision, checkPlaywrightReady, loadProvision, computeProvisionPlan } from './provision.js';
import { scanStrays, relocateStrays } from './strays.js';
import { knownStageIds } from './stages.js';
import { execute, getExecutor, EXECUTORS } from './executors/index.js';
import { lintSpecs, PLAYWRIGHT_TEST_RE, verifyEvidenceGate } from './executors/playwright.js';
import { engineIdentity } from './version.js';
import { collectFailures, mergeFlakyRetry, failureFingerprint } from './result.js';
import { resolveCoverageFile, applyCoverage } from './executors/lcov.js';
import { runCommand } from './run.js';
import { logToolErrorBestEffort } from './diagnostics.js';
import { compileSkillInsights, sandboxFingerprint } from './insights.js';
import { spawnSync } from 'node:child_process';

// 工具版本戳：寫進每次 run 的 env 指紋——歸檔自驗（integrity.js）據此把「工具產出」與
// 「舊版工具產出/手工補造」區分開（env+command 齊 = 工具簽名；全無 = 待寬容的 legacy；只有一半 = 手工拼裝）
export const TESTROUTE_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
})();

// ---------- helpers ----------

function detectPythonBin(root) {
  for (const bin of ['python', 'py']) {
    try {
      const r = spawnSync(bin, ['--version'], { cwd: root, timeout: 6000, shell: process.platform === 'win32', windowsHide: true, encoding: 'utf8' });
      if (r.status === 0) return bin === 'py' ? 'py -3' : bin;
    } catch {}
  }
  return null;
}

// ---------- 上下文預算 ----------
// 宿主（LLM）每輪都會把全部工具結果重發計費，工具響應預設仍有硬預算 + 分層壓縮保險絲。
// v2 起預設放寬到 64000（全量用例清單/證據鏈需要攜帶完整明細），可用 TESTROUTE_RESPONSE_BUDGET 調整：
// 設為更小值回到緊湊模式；設為 0 表示不限制（不推薦，僅除錯用）。
const RESPONSE_CHAR_LIMIT = (() => {
  const v = Number(process.env.TESTROUTE_RESPONSE_BUDGET);
  if (!Number.isFinite(v)) return 64000;
  return v <= 0 ? Number.MAX_SAFE_INTEGER : v;
})();

function shrinkValue(v, strMax, arrMax, depth = 0) {
  if (v == null) return v;
  if (typeof v === 'string') {
    return v.length > strMax ? v.slice(0, strMax) + `…[已截斷，原長 ${v.length} 字元，完整內容見歸檔檔案]` : v;
  }
  if (Array.isArray(v)) {
    const out = v.slice(0, arrMax).map((x) => shrinkValue(x, strMax, arrMax, depth + 1));
    if (v.length > arrMax) out.push(`…[其餘 ${v.length - arrMax} 項省略]`);
    return out;
  }
  if (typeof v === 'object') {
    if (depth > 6) return String(v);
    const o = {};
    for (const k of Object.keys(v)) o[k] = shrinkValue(v[k], strMax, arrMax, depth + 1);
    return o;
  }
  return v;
}

function text(payload) {
  let body = payload;
  let s = JSON.stringify(body);
  if (s.length > RESPONSE_CHAR_LIMIT) {
    for (const [strMax, arrMax] of [[1200, 60], [400, 20], [160, 8]]) {
      body = shrinkValue(body, strMax, arrMax);
      s = JSON.stringify(body);
      if (s.length <= RESPONSE_CHAR_LIMIT) break;
    }
    if (s.length > RESPONSE_CHAR_LIMIT) {
      body = {
        clipped: true,
        note: `響應超出 ${RESPONSE_CHAR_LIMIT} 字元預算，已壓縮為最小摘要；完整資料在歸檔目錄內`,
      };
      s = JSON.stringify(body);
    }
  }
  return { content: [{ type: 'text', text: s }] };
}

// ---------- tool: scan_project ----------

// 專案地圖的緊湊摘要：宿主只需要分佈輪廓與少量樣例；全量地圖落盤 project-map.json。
function compactScanMap(map) {
  const m = { ...map };
  m.existingTests = {
    total: map.existingTests?.total ?? 0,
    byDir: (map.existingTests?.byDir || []).slice(0, 12).map((d) => ({
      dir: d.dir,
      count: d.count,
      samples: (d.samples || []).slice(0, 2),
    })),
  };
  m.sourceLayout = (map.sourceLayout || []).slice(0, 12);
  m.entryHints = (map.entryHints || []).slice(0, 6);
  const scriptKeys = Object.keys(map.npmTestScripts || {});
  if (scriptKeys.length > 8) {
    m.npmTestScripts = Object.fromEntries(scriptKeys.slice(0, 8).map((k) => [k, map.npmTestScripts[k]]));
    m.npmTestScriptsTruncated = `其餘 ${scriptKeys.length - 8} 個指令碼見 project-map.json`;
  }
  // API 端點面：只回摘要（模組分佈 + 少量樣例端點），全量端點清單在 project-map.json
  if (map.apiSurface?.total > 0) {
    m.apiSurface = {
      total: map.apiSurface.total,
      protectedCount: map.apiSurface.protectedCount,
      sources: map.apiSurface.sources,
      modules: (map.apiSurface.modules || []).slice(0, 15).map((x) => ({ name: x.name, count: x.count, file: x.file })),
      sampleEndpoints: (map.apiSurface.endpoints || []).slice(0, 10).map((e) => `${e.method} ${e.path}`),
      endpointList: `全量 ${map.apiSurface.total} 個端點見 project-map.json 的 apiSurface.endpoints——規劃時按模組對照，全部端點都該被某個階段覆蓋`,
    };
  } else {
    delete m.apiSurface;
  }
  // 前端頁面對：只回摘要（來源 + 樣例頁面），全量頁面清單在 project-map.json
  if (map.webSurface?.total > 0) {
    m.webSurface = {
      total: map.webSurface.total,
      sources: map.webSurface.sources,
      samplePages: (map.webSurface.pages || []).slice(0, 10).map((p) => p.path),
      pageListNote: `全量 ${map.webSurface.total} 個頁面路由見 project-map.json 的 webSurface.pages——browser-e2e 規劃按此對照，實測訪問過的頁面經 TESTROUTE_PAGES_COVERAGE_FILE 上報（finalize 按盤點對照）`,
    };
  } else {
    delete m.webSurface;
  }
  // 約定資料夾 .testfile/：只回清單概覽 + 內聯的說明類檔案；無則整段不出現（相容）
  if (map.testfile?.present) {
    m.testfile = {
      present: true,
      dir: map.testfile.dir,
      totalFiles: map.testfile.totalFiles,
      totalBytes: map.testfile.totalBytes,
      truncated: map.testfile.truncated || undefined,
      files: (map.testfile.files || []).slice(0, 20).map((f) => `${f.path} (${f.size}B)`),
      fileListNote: map.testfile.files.length > 20 ? `其餘 ${map.testfile.files.length - 20} 個檔案見 project-map.json` : undefined,
      instructions: map.testfile.instructions,
      usage: `使用者約定的測試資料夾：資料/配置生成用例時優先取用（只讀），執行時經 TESTROUTE_TESTFILE_DIR 環境變數讀取；說明類檔案是使用者的測試要求，規劃前必讀`,
    };
  } else {
    delete m.testfile;
  }
  return m;
}

async function scanProjectTool(args) {
  const root = resolveRoot(reqStr(args, 'root'));
  const map = scanProject(root);

  // 若已有歸檔（顯式指定或最新），把地圖落盤
  let mapPath = null;
  let archiveWarning = null;
  try {
    const ctx = getArchiveContext(root, args.archiveDir);
    mapPath = path.join(ctx.dir, 'project-map.json');
    writeJson(mapPath, map);
    appendEvent(ctx, 'scan', '專案地圖已更新');
  } catch (e) {
    archiveWarning = `專案地圖未能寫入歸檔（無歸檔或歸檔不可用）：${e?.message || e}。地圖僅本次返回，規劃前請先 init_archive。`;
  }
  return text({
    projectMap: compactScanMap(map),
    savedTo: mapPath,
    fullMap: mapPath ? relFrom(root, mapPath) : null,
    note: '以上為緊湊摘要；完整專案地圖（全部分佈與樣例）見 fullMap 路徑的 project-map.json。',
    ...(archiveWarning ? { archiveWarning } : {}),
  });
}

// ---------- tool: init_archive ----------

async function initArchiveTool(args) {
  const root = resolveRoot(reqStr(args, 'root'));
  const label = optStr(args, 'label', '');
  const gitignore = optBool(args, 'gitignore', false);
  const created = initArchive(root, { label, gitignore });
  // 分叉時附上舊歸檔的自驗結論：舊歸檔若有硬傷（執行記錄被外部刪除/事件流被手改），宿主當場
  // 就知道舊歸檔不可引用，而不是事後核對才發現"一次測試兩個結果"該信哪個。
  let forkedFrom = created.forkedFrom || null;
  if (forkedFrom) {
    try {
      const old = verifyArchiveIntegrity(forkedFrom.archiveDir);
      forkedFrom = { ...forkedFrom, integrity: { verdict: old.verdict, fails: old.fails.length, warns: old.warns.length } };
    } catch {
      /* 舊歸檔無法自驗時保持原樣（reason 已足夠說明分叉原因） */
    }
  }
  return text({
    archiveDir: created.archiveDir,
    archiveName: created.archiveName,
    sandboxDir: created.sandboxDir,
    ...(created.reused
      ? { reused: true, note: '最新歸檔仍是空殼（無路線、無執行記錄），本次直接複用、未新建歸檔——後續呼叫預設 archiveDir 會落在這裡，狀態不會"丟失"。' }
      : {}),
    ...(created.huskReset
      ? {
          huskReset: created.huskReset,
          note:
            `檢測到殘骸歸檔（${created.huskReset.reasons.join('；')}），已就地重置並繼續使用本歸檔——` +
            `舊 manifest/route 備份為 ${created.huskReset.backedUp.join('、') || '（無）'}留證，一次測試仍對應一個歸檔。` +
            '此前零執行證據、無歷史可丟；請從 save_route 重新起草路線。',
        }
      : {}),
    ...(forkedFrom
      ? {
          forkedFrom,
          note: `${forkedFrom.reason}${
            forkedFrom.integrity
              ? `舊歸檔自驗：${forkedFrom.integrity.verdict}（硬傷 ${forkedFrom.integrity.fails} / 疑點 ${forkedFrom.integrity.warns}）——TAMPERED 時舊歸檔結論不可引用，也不要往舊歸檔手寫補檔。`
              : ''
          }`,
        }
      : {}),
    structure: {
      'manifest.json': '歸檔元資訊與事件流（含測試指令碼只讀基線檔案數）',
      'route.json': '（save_route 後生成）測試路線與階段狀態',
      'project-map.json': '（scan_project 後生成）專案地圖',
      'sandbox/<階段id>/': '【生成的測試用例一律寫這裡，按階段分子目錄】歸檔專屬沙箱，不汙染專案原始碼樹',
      'runs/<階段>-<序號>/': '每次執行: result.json + raw/ 原始日誌',
      testcases: '生成的測試用例快照（按階段分組）',
      'manual-cases/': '人工測試用例（markdown）',
      worktmp: '會話臨時檔去處（引數檔/重定向檔/中間產物；finalize_report 時自動清理）',
      'provision.json': '依賴安裝臺賬（首次安裝依賴後生成）',
      'testfile-hashes.json': '專案自有測試指令碼只讀基線（雜湊）',
      'report/': '（finalize_report 後生成）最終彙總報告分冊——00-總覽.md 為入口（權威，帶防偽封章）；cases/<階段id>.md 為逐階段用例清單；final-report.html 為單檔閱讀副本（左側目錄可點擊跳轉，截圖自包含於 assets/）',
    },
    hint: '下一步：結合專案地圖起草路線，然後 save_route(action="save") 儲存 draft。生成的測試用例一律寫入 sandbox/，禁止改動專案自有測試指令碼（有雜湊門禁）。',
  });
}

// ---------- tool: save_route ----------

// browser-e2e 預設建議（軟建議，不攔批准）：前端專案 + 生成+執行模式 + 路線沒有 browser-e2e 階段 → 提示。
// 與安全預設注入（自動補階段）不同：browser-e2e 只「預設建議開啟、使用者可裁掉」——
// 裁掉須在批准摘要向用戶確認，並把理由寫進路線 notes 留痕。
function detectFrontendFlag(root, archiveDir) {
  try {
    const mapPath = path.join(archiveDir, 'project-map.json');
    const map = fs.existsSync(mapPath) ? readJson(mapPath) : null;
    if (map && typeof map.frontend?.detected === 'boolean') return map.frontend.detected;
  } catch {
    /* 地圖缺失/損壞 → 現場探測 */
  }
  try {
    return detectFrontend(root).detected === true;
  } catch {
    return false;
  }
}

function browserE2eSuggested(route, root, archiveDir) {
  if (route.mode !== 'generate-and-execute') return false;
  // 組合/單獨模式（scope="targeted"）：使用者點名了階段子集，不再建議追加（嚴格按所選）。
  if (route.scope === 'targeted') return false;
  if ((route.phases || []).some((p) => p.id === 'browser-e2e')) return false;
  return detectFrontendFlag(root, archiveDir);
}

// 路線計劃指紋：只取「計劃欄位」（scope/豁免/階段計劃），不含執行進度（status/runs/checkpoint）。
// 用於區分「重複 approve 相同路線」（冪等）與「已批准路線帶改動重新提交評審」（重新批准）。
function planFingerprint(route) {
  const pick = (p) => ({
    id: p.id,
    kind: p.kind,
    executor: p.executor || null,
    command: p.command || null,
    paths: p.paths || null,
    targets: p.targets || null,
    config: p.config || null,
    onFailure: p.onFailure || null,
    steps: p.steps || null,
  });
  return JSON.stringify({
    scope: route.scope || null,
    scopeReason: route.scopeReason || null,
    focus: route.focus || null,
    preset: route.preset || null,
    userRequest: route.userRequest || null,
    specials: route.specials || [],
    phases: (route.phases || []).map(pick),
    coverageWaiver: route.coverageWaiver || null,
    securityWaiver: route.securityWaiver || null,
    depthWaiver: route.depthWaiver || null,
    fullFlowWaiver: route.fullFlowWaiver || null,
  });
}

const TERMINAL_ROUTE_STATUSES = ['completed', 'aborted', 'abandoned'];

async function saveRouteTool(args) {
  const root = resolveRoot(reqStr(args, 'root'));
  const route = reqObject(args, 'route');
  const action = oneOf(optStr(args, 'action', 'save'), ['save', 'approve'], 'action');
  const ctx = getArchiveContext(root, optStr(args, 'archiveDir', ''));

  // scope 預設自動置 "full"：專家級齊全測試是本 skill 的預設契約，不依賴 LLM 自覺；
  // 單獨測某階段必須顯式 scope="targeted" + scopeReason 留痕（validateRoute 強制）。
  if (route.scope === undefined) route.scope = 'full';
  validateRoute(route);
  // 歸檔內的路線固定記錄專案根，避免漂移
  route.project = { ...(route.project || {}), root };
  const apiSurface = loadApiSurface(root, ctx.dir);
  const fullFlowCtx = fullFlowContext(root, ctx.dir);
  // 點範圍（focus）：解析成 focusResolved 快照——save 時 fail fast（unmatched 拒收＋近似候選），
  // 之後門禁/報告對照快照，不受中途重掃影響。解析用現場掃描（新功能檔往往 untracked，
  // 歸檔裡的 project-map.json 快照可能還沒有它，按舊快照解析會誤判 unmatched）；
  // 解析成功後同步重掃專案地圖進歸檔，讓 run_tests 盤點快照與 finalize 覆蓋對照跟 focus 同源。
  if (route.focus) {
    const relFiles = listProjectFiles(root);
    const liveApi = scanApiSurface(root, relFiles);
    const liveWeb = scanWebSurface(root, relFiles);
    const resolved = resolveFocus(route, liveApi, liveWeb, root);
    if (resolved.unmatched.length) {
      fail(
        'E_GATE',
        `route.focus 有 ${resolved.unmatched.length} 項在盤點中對不上——靜默無效的 focus 等於沒縮範圍還自欺，拒收:\n` +
          resolved.unmatched
            .map((u) => `- focus.${u.dimension}: "${u.value}"${u.candidates.length ? `（近似候選: ${u.candidates.join(' | ')}）` : '（盤點中無近似項）'}`)
            .join('\n') +
          `\n盤點依據：現場掃描（API ${resolved.apiTotal} 端點 / 頁面 ${resolved.pageTotal} 頁）。` +
          `修正寫法，或先跑 suggest_focus 拿推薦再寫 focus（新加的檔案要存在於工作區才掃得到）。`
      );
    }
    route.focusResolved = {
      endpointKeys: resolved.endpointKeys,
      pagePaths: resolved.pagePaths,
      matched: resolved.matched,
      apiTotal: resolved.apiTotal,
      pageTotal: resolved.pageTotal,
    };
    try {
      writeJson(path.join(ctx.dir, 'project-map.json'), scanProject(root));
    } catch {
      /* 地圖重掃失敗不阻塞（loadApiSurface 會現場掃描兜底） */
    }
  }
  // 落地規範（不依賴 LLM 服從性；approve 的 E_GATE 仍是兜底）：
  // 1) 階段 id 規範化（"smoke-01" 式序號字尾 / 執行器可唯一對映的自定義 id）
  // 2) 預設套裝展開：scope="targeted" + preset 時按 ROUTE_SUITES 補齊缺失階段骨架（suiteExpanded 留痕）
  // 3) 預設安全覆蓋：安全段缺口自動補齊—— sca+secrets（完全沒安全段時）；
  //    API 專案且 connectivity targets 可推導基址時補 dast（內建 security-probe 全量動態探測）——僅 scope=full
  // 4) 預設全流程覆蓋：scope=full 且缺 uat（manual 階段，無執行器）時自動補
  const normalizedIds = canonicalizePhaseIds(route);
  const suiteExpanded = expandRouteSuite(route);
  const securityDefaultsInjected = injectSecurityDefaults(route, apiSurface);
  const fullFlowDefaultsInjected = injectFullFlowDefaults(route);
  if (normalizedIds.length || suiteExpanded.length || securityDefaultsInjected.length || fullFlowDefaultsInjected.length) validateRoute(route);
  // 依賴計劃前置：按路線執行器自動推導（如 browser-e2e → playwright npm 包），存進路線隨批准摘要
  // 一次性徵得使用者同意——使用者批准路線=批准依賴計劃；執行中 provision_deps 對計劃內依賴不再發問。
  const provisionPlan = computeProvisionPlan(route, root);
  if (provisionPlan.length) route.provisionPlan = provisionPlan;
  if (action === 'approve') {
    if (route.status !== 'draft') {
      fail('E_GATE', `只有 draft 狀態的路線可以 approve（當前 ${route.status}）。請直接儲存後重新走評審。`);
    }
  }

  // 合併保護：磁碟上已有非 draft 路線（有執行進度）時，重發/重試舊引數不得靜默抹掉執行記錄。
  // 要完全重來必須顯式 resetRoute=true（runs/ 目錄檔案保留，僅清空路線內引用）。
  const resetRoute = optBool(args, 'resetRoute', false);
  let diskRoute = null;
  try {
    diskRoute = loadRoute(ctx.dir);
  } catch {
    diskRoute = null; // 無路線或損壞 → 按首次儲存處理（損壞檔案被本次合法內容替換）
  }
  let alreadyApproved = false;
  let reapproved = false;
  if (diskRoute && !resetRoute) {
    // 收尾/終止後的路線不可再改（報告已封章）；已批准路線不可被 save 靜默改寫——
    //（真實事故：approve 之後 save 塞入 6 條 coverageWaiver，3 秒後 finalize，
    //  「豁免須先向使用者確認」淪為 prose）。批准後的任何改動（含豁免/增刪階段/改命令/換 scope）
    //  都必須先向使用者說明並獲確認，再以 action="approve" 重新提交完整路線重新評審。
    if (TERMINAL_ROUTE_STATUSES.includes(diskRoute.status)) {
      fail(
        'E_GATE',
        `歸檔路線已收尾（status=${diskRoute.status}），路線與報告已封章，不可再修改。` +
          `做新一輪測試請 init_archive 開新歸檔；確要複用本歸檔請顯式 resetRoute=true（階段狀態與執行引用清空，runs/ 檔案保留並留痕）。`
      );
    }
    if (diskRoute.status !== 'draft' && action === 'save') {
      fail(
        'E_GATE',
        `路線已批准（status=${diskRoute.status}），save 不可覆蓋已批准路線。` +
          `改動（增刪階段/改執行器或命令/加豁免/換 scope）必須先向使用者說明並獲確認，再以 action="approve" 重新提交完整路線重新評審（執行記錄會保留）。` +
          `完全推倒重來才用 resetRoute=true（階段狀態與執行引用清空，runs/ 目錄檔案保留並記錄事件）。`
      );
    }
    const hasProgress = (diskRoute.phases || []).some((p) => (p.runs?.length || 0) > 0) || diskRoute.status !== 'draft';
    if (hasProgress && action === 'approve') {
      if (planFingerprint(route) === planFingerprint(diskRoute)) {
        alreadyApproved = true; // 重複 approve 且路線未變 → 冪等返回現狀，不覆蓋
      } else {
        reapproved = true; // 已批准路線帶改動重新提交評審 → 合併執行記錄後重新批准（事件留痕）
      }
    }
    if (!alreadyApproved && (reapproved || (hasProgress && action === 'save'))) {
      const newIds = new Set(route.phases.map((p) => p.id));
      const droppedWithRuns = diskRoute.phases.filter((p) => !newIds.has(p.id) && (p.runs?.length || 0) > 0);
      if (droppedWithRuns.length) {
        fail(
          'E_GATE',
          `本次儲存會刪除已有執行記錄的階段（${droppedWithRuns.map((p) => p.id).join('、')}）。` +
            `執行記錄不可靜默丟棄：確認要重置路線請顯式傳 resetRoute=true（階段狀態與執行引用清空，runs/ 目錄檔案保留並記錄事件）。`
        );
      }
      // 對存續階段保留執行進度（status/runs/checkpoint）；計劃欄位（executor/command/paths/notes…）以新路線為準
      const diskById = new Map(diskRoute.phases.map((p) => [p.id, p]));
      for (const p of route.phases) {
        const old = diskById.get(p.id);
        if (!old) continue;
        p.status = old.status;
        if (old.runs?.length) p.runs = old.runs;
        if (old.checkpoint) p.checkpoint = old.checkpoint;
        if (old.reason !== undefined && p.reason === undefined) p.reason = old.reason;
      }
      route.status = diskRoute.status;
      if (diskRoute.terminated) route.terminated = diskRoute.terminated;
      if (diskRoute.approvedAt) route.approvedAt = diskRoute.approvedAt;
    }
  }

  let finalRoute;
  if (alreadyApproved) {
    finalRoute = diskRoute;
    appendEvent(ctx, 'approve', '重複 approve（冪等：返回現狀，未覆蓋任何內容）');
  } else {
    if (resetRoute && diskRoute) {
      // 封章錨點跨 reset 保留：report/ 分冊與 finalize 事件還在磁碟/manifest 上，錨點被拆 =
      // verify_archive 判「報告帶封章但 route.json 沒有 report 錨點」TAMPERED。保留錨點讓歸檔
      // 保持可信（報告內容是上一輪的如實封存），下次 finalize 以新封章自然覆蓋。
      if (diskRoute.report && !route.report) route.report = diskRoute.report;
      appendEvent(ctx, 'route-reset', '顯式 resetRoute=true：路線被重發覆蓋（階段狀態與執行引用以新路線為準；runs/ 目錄檔案保留）');
    }
    if (reapproved) {
      // 重新評審：先以 draft 落盤再走 approveRoute 全套門禁（security/depth/fullFlow 重新校驗），換髮新 approvedAt
      route.status = 'draft';
      delete route.approvedAt;
    }
    saveRoute(ctx.dir, route);
    finalRoute = action === 'approve' ? approveRoute(ctx.dir, { apiSurface, fullFlowCtx }) : loadRoute(ctx.dir);
    // 微測路線（micro，v0.10.0）：save 即自動批准——免人工評審停等，但「計畫先行聲明」仍由 skill
    // 協議承擔（見 hint）。政策門（security/depth/fullFlow）對 targeted 全部早退，approveRoute 原樣復用。
    if (route.micro && finalRoute.status === 'draft') {
      finalRoute = approveRoute(ctx.dir, { apiSurface, fullFlowCtx });
      appendEvent(ctx, 'micro-approve', `微測路線自動批准（單階段 "${route.phases?.[0]?.id}" + focus；免人工評審）`);
    }
    appendEvent(
      ctx,
      action === 'approve' ? (reapproved ? 're-approve' : 'approve') : 'save-route',
      reapproved
        ? `已批准路線帶改動經使用者重新確認後重新批准（${route.phases.length} 個階段；執行記錄保留）`
        : `路線${action === 'approve' ? '已批准' : '已儲存'}（${route.phases.length} 個階段）`
    );
  }
  const unknownStageIds = (finalRoute.phases || [])
    .map((p) => p.id)
    .filter((id) => !knownStageIds().includes(id));
  let hint = route.micro
    ? '微測路線（micro）已自動批准，免人工評審停等——但執行前必須向用戶一行聲明計畫（測什麼/怎麼斷言/預期什麼），聲明後直接執行，不停等確認。沙箱、案例卡、run 記錄、殘留門禁、報告封章全部照常生效。'
    : '批准前必須向用戶完整呈現路線，且以「使用者請求原話」開頭（逐字引用 route.userRequest，不改寫）+ 範圍對照（使用者要什麼/路線覆蓋什麼/多出的部分為什麼）：' +
    '層-階段清單（含每階段範圍 notes）、阻斷語義（abort/block/ask/continue）、' +
    '安全段包含/跳過清單（對照返回的 security 欄位，不可靜默裁掉）、依賴安裝計劃（對照返回的 provisionPlan 逐項列出：裝什麼/為什麼/裝哪/帶 PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1；使用者批准路線=批准該計劃，執行中 provision_deps 對計劃內依賴不再發問）。';
  if (provisionPlan.length) {
    hint += `依賴計劃已隨路線自動算出（provisionPlan，${provisionPlan.length} 項）：批准摘要必須逐項列出徵得同意——依賴審批前置到路線批准一次完成，不許拖到執行階段才首次發問；計劃外的意外依賴執行時才徵詢。`;
  }
  if (unknownStageIds.length) {
    hint += `非標準階段 id：${unknownStageIds.join('、')}（自定義 id 僅用於標準目錄覆蓋不了的場景；能對映到標準 id 的已自動改寫，見 normalizedIds）。`;
  }
  if (securityDefaultsInjected.length) {
    hint += `安全段缺口已自動補齊：${securityDefaultsInjected.join('、')}（預設安全覆蓋，返回 securityDefaultsInjected）；這些也必須寫進批准摘要；使用者明確不要對應安全探測時先向其確認，再用 securityWaiver 留痕。`;
  }
  if (suiteExpanded.length) {
    hint += `預設套裝「${route.preset}」已按 ROUTE_SUITES 補齊缺失階段骨架：${suiteExpanded.join('、')}（返回 suiteExpanded）——批准摘要必須列出套裝全成員；骨架的執行細節（command/paths/steps/targets）在批准前補齊，被選階段自身的門禁照常。`;
  } else if (route.preset && route.scope === 'targeted') {
    hint += `組合模式（套裝「${route.preset}」）：成員 ${ROUTE_SUITES[route.preset].join('、')} 已全部在路線中，嚴格按所選執行，不追加其他階段。`;
  }
  if (route.focus && route.focusResolved) {
    const fr = route.focusResolved;
    const securitySelected = (route.phases || []).filter((p) => ['sast', 'secrets', 'sca', 'authz', 'dast', 'business-logic'].includes(p.id)).length;
    hint += `點範圍已生效：focus 範圍 = ${fr.endpointKeys.length} 端點 / ${fr.pagePaths.length} 頁面（全專案盤點 ${fr.apiTotal} 端點 / ${fr.pageTotal} 頁，reason: 「${route.focus.reason}」）——批准摘要必須呈現 focus 範圍與理由；覆蓋門禁按範圍內對賬，範圍內深度照常。`;
    if (securitySelected === 0) {
      hint += `路線帶 focus 但未含任何安全階段——若意圖是「對這一塊做模組級全流程」，在批准摘要向使用者提示可補 sast/secrets 等（targeted 嚴格按所選，引擎不追加，使用者不要即略過）。`;
    }
  }
  const suggestE2e = alreadyApproved ? false : browserE2eSuggested(route, root, ctx.dir);
  if (suggestE2e) {
    hint +=
      `檢測到前端專案但路線未納入 browser-e2e（真實瀏覽器 E2E：全流程截圖 + trace.zip 重播 + video 證據）：預設建議開啟——` +
      `請在批准摘要向用戶呈現並確認；使用者確認不需要時才可裁掉，並把理由寫進該決策對應的 notes 留痕（browserE2eSuggested）。`;
  }
  // 深度基線（API 專案，僅 scope=full）：盤點端點 → 缺 negative/boundary/功能主流程/authz 時提示；approve 階段由工具硬攔。
  // 組合/單獨模式（targeted）不計算不提示——深度基線不追加階段（enforceDepthPolicyOnApprove 同步早退）。
  let depth = null;
  let depthGaps = [];
  const depthApplies = route.mode === 'generate-and-execute' && route.scope !== 'targeted';
  if (depthApplies && (action !== 'approve' || !alreadyApproved)) {
    try {
      depth = depthCoverage(route, apiSurface);
      depthGaps = alreadyApproved ? [] : depth.gaps;
    } catch {
      depth = null;
      depthGaps = [];
    }
  }
  if (depth?.isApiProject && depthGaps.length) {
    hint +=
      `API 深度基線缺口（盤點 ${depth.apiTotal} 個端點）: ${depthGaps.map((g) => g.stage).join('、')} 未納入路線。` +
      `save 階段僅提示；approve 時工具會攔（E_GATE），補齊這些階段或經使用者確認後寫 depthWaiver。`;
  }
  // 全流程強制集（scope=full）：條件適用的階段缺一即攔——save 階段提示、approve 硬攔（E_GATE 由 approveRoute 觸發）。
  // 只對「generate-and-execute + scope=full」計算與提示：targeted/generate-only 路線不走全流程門禁，
  // 回顯 baseline 或「approve 時工具會攔」只會誤導。
  const ffApplies = route.mode === 'generate-and-execute' && route.scope !== 'targeted';
  let ff = null;
  if (ffApplies && (action !== 'approve' || !alreadyApproved)) {
    try {
      ff = fullFlowCoverage(route, fullFlowCtx);
    } catch {
      ff = null;
    }
  }
  if (ff?.missing.length) {
    hint +=
      `全流程強制集缺口（scope=${ff.scope}）: ${ff.missing.map((m) => m.id).join('、')} 未納入路線。` +
      `save 階段僅提示；approve 時工具會攔（E_GATE）——補齊這些階段，或經使用者確認後逐項寫 fullFlowWaiver 留痕（禁止為省事預設 targeted）。`;
  }
  // 瀏覽器 E2E 流程基線（scope=full + 前端）：盤點推導的必測業務流清單隨響應返回，進批准摘要——
  // 用例按清單生成、標題帶 @flow:<id>，update_phase(passed) 時逐項對賬。
  let feFlowBaseline = null;
  if (ffApplies && fullFlowCtx.frontend) {
    try {
      const bl = browserE2eFlowBaseline(apiSurface, fullFlowCtx.pagesTotal ?? null);
      if (bl.flows.length) feFlowBaseline = bl;
    } catch {
      feFlowBaseline = null;
    }
  }
  if (feFlowBaseline) {
    hint +=
      `瀏覽器 E2E 流程基線（browserE2eFlowBaseline，${feFlowBaseline.flows.length} 條必測業務流）：批准摘要逐條列出，用例按清單生成、標題帶 "@flow:<id>" 標籤（如 "@flow:auth"）；` +
      `passed 時引擎逐項對賬，缺流補用例或 fullFlowWaiver 留痕。`;
  }
  // 覆蓋需求矩陣前置（scope=full + API 專案，盤點 ≥5 端點）：finalize 覆蓋門禁要求「每端點每類必有用例」，
  // 批准時就把需求攤開（此時無任何 run，gaps = 完整需求清單），按矩陣逐端點逐類生成——
  // 不要等 finalize 點名缺口後再補測重跑（真實事故：缺口循環兩三輪、數小時）。
  let coverageRequirements = null;
  if (ffApplies && (apiSurface?.total ?? 0) >= 5) {
    try {
      const matrix = coverageMatrix(apiSurface, new Map()); // 空 kindCoverage → gaps = 完整需求清單
      const byEndpoint = new Map();
      for (const g of matrix.gaps) {
        if (!byEndpoint.has(g.key)) byEndpoint.set(g.key, { key: g.key, module: g.module || '', auth: g.auth || '', kinds: [] });
        byEndpoint.get(g.key).kinds.push(g.kind);
      }
      coverageRequirements = {
        total: matrix.total,
        byKind: matrix.byKind,
        endpoints: [...byEndpoint.values()],
        note: 'finalize 覆蓋門禁按此矩陣逐項對賬——api-functional→functional、boundary→boundary、negative→negative、authz→authz，逐端點逐類鋪滿，缺口現在就補，別等 finalize。',
      };
    } catch {
      coverageRequirements = null;
    }
  }
  if (coverageRequirements) {
    hint +=
      `覆蓋需求矩陣已前置（coverageRequirements，${coverageRequirements.total} 端點）：批准後按矩陣逐端點逐類生成用例` +
      `（api-functional/boundary/negative/authz 各自認領對應 kind），別等 finalize 覆蓋門禁點名缺口再補測重跑。`;
  }
  if (fullFlowDefaultsInjected.length) {
    hint += `全流程預設覆蓋已自動補齊：${fullFlowDefaultsInjected.join('、')}（manual 階段，返回 fullFlowDefaultsInjected）；這些也必須寫進批准摘要。`;
  }
  return text({
    saved: true,
    action,
    ...(route.micro && finalRoute.status === 'approved' ? { microAutoApproved: true } : {}),
    ...(alreadyApproved
      ? { alreadyApproved: true, note: '路線此前已批准，本次重複 approve 未做任何改動（冪等）。要修改階段請先向使用者確認後以 action="approve" 重新提交，或開新歸檔。' }
      : {}),
    ...(reapproved
      ? { reapproved: true, note: '已批准路線帶改動，經重新評審後重新批准（換髮新 approvedAt）；執行記錄已保留。' }
      : {}),
    routeStatus: finalRoute.status,
    routePath: path.join(ctx.dir, ROUTE_FILE),
    ...(normalizedIds.length ? { normalizedIds } : {}),
    ...(route.preset ? { preset: route.preset } : {}),
    ...(suiteExpanded.length ? { suiteExpanded } : {}),
    ...(securityDefaultsInjected.length ? { securityDefaultsInjected } : {}),
    ...(fullFlowDefaultsInjected.length ? { fullFlowDefaultsInjected } : {}),
    ...(provisionPlan.length ? { provisionPlan } : {}),
    ...(suggestE2e ? { browserE2eSuggested: true } : {}),
    ...(ff
      ? {
          fullFlowBaseline: {
            scope: ff.scope,
            required: ff.required.map((r) => r.id),
            missing: ff.missing.map((m) => ({ id: m.id, why: m.why })),
            waived: ff.waived,
            inapplicable: ff.inapplicable.map((x) => ({ id: x.id, condition: x.condition })),
            gitDirty: fullFlowCtx.gitDirty,
            ...(fullFlowCtx.pagesTotal != null
              ? { pagesTotal: fullFlowCtx.pagesTotal, browserE2eMinCases: browserE2eMinCases(fullFlowCtx.pagesTotal) }
              : {}),
          },
        } : {}),
    ...(feFlowBaseline ? { browserE2eFlowBaseline: { flows: feFlowBaseline.flows, minCases: feFlowBaseline.minCases } } : {}),
    ...(coverageRequirements ? { coverageRequirements } : {}),
    ...(depth && depth.isApiProject
      ? {
          depthBaseline: {
            isApiProject: true,
            apiTotal: depth.apiTotal,
            functional: depth.functional,
            negative: depth.negative,
            boundary: depth.boundary,
            authz: depth.authz,
            dast: depth.dast,
            gaps: depthGaps,
            waived: depth.waived,
          },
        }
      : {}),
    unknownStageIds,
    security: securityCoverage(finalRoute),
    hint,
    nextActions: computeNextActions(finalRoute),
  });
}

// ---------- tool: get_route ----------

async function getRouteTool(args) {
  const root = resolveRoot(reqStr(args, 'root'));
  const ctx = getArchiveContext(root, optStr(args, 'archiveDir', ''));
  const route = loadRoute(ctx.dir);
  // 報告防偽校驗：手寫報告（report/ 分冊或舊版單檔）/ 生成後改動 / route.json 與報告雜湊對不上 → get_route 直接亮紅
  const seal = verifyReportSeal(ctx.dir);
  // 歸檔自驗常駐紅牌：偽造 result.json / 抽走執行記錄 / 手改 route 狀態，不必等到 verify_archive
  // 才發現——宿主每次 get_route 都會撞上（TRUSTED 時整段缺席，零噪音）。
  const integrity = verifyArchiveIntegrity(ctx.dir);
  // 響應預算：預設只回路線摘要（階段狀態 + 最近 run 概況）；detail="full" 才內聯 route.json 全文
  const detail = oneOf(optStr(args, 'detail', 'summary'), ['summary', 'full'], 'detail');
  let provision = null;
  try {
    const ledger = loadProvision(ctx.dir);
    provision = ledger
      ? { installs: ledger.installs.length, modifications: ledger.modifications.length, preStateCapturedAt: ledger.preState?.capturedAt || null }
      : null;
  } catch {
    provision = null;
  }
  // 無痕收尾催辦（v0.8.6）：residueCleanup 路線的清理是最後一步（finalize 後執行）——未完成時
  // 每次巡路線都提示，直到清理落帳且復掃歸零（08 分冊同步如實顯示；finalize 不攔）。
  let traceless = null;
  if (route.residueCleanup === true) {
    const rec = readJson(path.join(ctx.dir, 'diagnostics', 'residue-cleanup.json'));
    const lastRunAt = (((ctx.manifest?.events) || []).filter((e) => e?.type === 'run').map((e) => e.at).sort().pop()) || null;
    const stale = !!(rec?.at && lastRunAt && rec.at < lastRunAt);
    const done = rec?.clean === true && !stale;
    if (!done) {
      traceless = { status: !rec ? 'pending' : stale ? 'stale' : 'not-clean' };
    }
  }
  return text({
    archiveDir: ctx.dir,
    archiveName: ctx.name,
    sandboxDir: sandboxDirOf(ctx.dir),
    provision,
    ...(detail === 'full' ? { route } : { routeSummary: summarizeRoute(route) }),
    ...(seal.present && !seal.ok
      ? {
          reportIntegrity: {
            ok: false,
            reason: seal.reason,
            note: '該歸檔的最終報告不可信（防偽校驗失敗）：請以 finalize_report 重新產出報告，或重建歸檔重跑。',
          },
        }
      : {}),
    ...(integrity.verdict !== 'TRUSTED'
      ? {
          integrity: {
            verdict: integrity.verdict,
            fails: integrity.fails.length,
            warns: integrity.warns.length,
            topFails: integrity.fails.slice(0, 3).map((f) => `[${f.area}${f.subject ? '/' + f.subject : ''}] ${truncate(f.message, 160)}`),
          },
          integrityNote:
            integrity.verdict === 'TAMPERED'
              ? '該歸檔自驗 TAMPERED（存在硬傷）：結論不可引用，也不得手寫補檔掩蓋——按缺口用工具重跑相關階段，或 init_archive 重建（殘骸會被就地重置複用）；詳見 testroute_verify_archive。'
              : '該歸檔自驗 SUSPECT（有疑點未構成硬傷）：引用結論前先複核疑點項；確認全部 run 來自舊版工具可用 testroute_verify_archive(allowLegacy=true) 複驗。',
        }
      : {}),
    nextActions: [
      ...computeNextActions(route),
      ...(traceless
        ? [
            `無痕收尾未完成（${traceless.status === 'pending' ? '尚未清理' : traceless.status === 'stale' ? '清理後又跑了測試，須重清' : '清理復掃未歸零'}）：cleanup_residue（dry-run 對賬 08 分冊申報 → confirm=true 真刪，復掃 0 命中）→ finalize_report 重出報告（regenerate）翻牌「已清理」。`,
          ]
        : []),
    ],
    ...(traceless ? { traceless } : {}),
    allArchives: listArchives(root).slice(0, 10),
  });
}

// ---------- tool: update_phase ----------

async function updatePhaseTool(args) {
  const root = resolveRoot(reqStr(args, 'root'));
  const ctx = getArchiveContext(root, optStr(args, 'archiveDir', ''));
  const phaseId = reqStr(args, 'phaseId');
  const status = oneOf(reqStr(args, 'status'), ['pending', 'in-progress', 'awaiting-approval', 'passed', 'failed', 'blocked', 'skipped'], 'status');
  const reason = args.reason !== undefined ? optStr(args, 'reason', '') : undefined;
  const notes = args.notes !== undefined ? optStr(args, 'notes', '') : undefined;
  const allowTestFileChanges = optBool(args, 'allowTestFileChanges', false);
  const res = updatePhase(ctx.dir, { phaseId, status, reason, notes, allowTestFileChanges });
  appendEvent(ctx, 'phase', `${res.phase.id}: ${res.phase.status}${allowTestFileChanges ? '（測試指令碼改動已確認，基線重建）' : ''}`);
  return text({
    phaseId: res.phase.id,
    status: res.phase.status,
    propagated: res.propagated,
    nextActions: computeNextActions(res.route),
  });
}

// ---------- tool: read_changes ----------

async function readChangesTool(args) {
  const root = resolveRoot(reqStr(args, 'root'));
  const changes = changedFiles(root);
  if (changes.isRepo) {
    const map = scanProject(root);
    changes.testFileIndex = {
      total: map.fileStats.testFiles,
      byDir: map.existingTests.byDir.slice(0, 10),
    };
    changes.hint =
      changes.summary.source + changes.summary.tests === 0
        ? '工作區無變更，可按全量模式規劃路線。'
        : '建議：變更的原始檔若無對應測試 → 該模組納入生成範圍；已有測試的模組 → 納入迴歸範圍。';
  }
  return text(changes);
}

// ---------- tool: suggest_focus ----------

// 點範圍推薦（半自動 focus 的第一步）：git 變更檔案 → 受影響端點/模組/頁面映射。
// 盤點用現場掃描（不用歸檔快照）：untracked 新檔就是"新加的功能"，必須出現在盤點裡；
// untracked 目錄在 porcelain 裡摺疊為 "dir/"——按路徑前綴比對同時覆蓋單檔與整目錄兩種形態。
function matchChangedToSurface(changedPaths, surface, fileKey) {
  const hits = [];
  for (const item of surface) {
    const f = String(item[fileKey] || '');
    if (!f || f === '-') continue;
    const changed = changedPaths.find((c) => c === f || f.startsWith(c.endsWith('/') ? c : c + '/'));
    if (changed) hits.push({ surfaceItem: item, changedPath: changed });
  }
  return hits;
}

async function suggestFocusTool(args) {
  const root = resolveRoot(reqStr(args, 'root'));
  const changes = allChangedFiles(root);
  if (!changes.isRepo) {
    return text({
      isRepo: false,
      note: '不是 git 倉庫，無法從變更推薦範圍——請人工指定 focus（modules/files/endpoints/pages），或先 git init。',
    });
  }
  // 現場掃描（不用歸檔快照）：新功能檔案往往是 untracked，現場掃描才看得到
  const relFiles = listProjectFiles(root);
  const apiSurface = scanApiSurface(root, relFiles);
  const webSurface = scanWebSurface(root, relFiles);

  const changedSource = changes.items.filter((it) => it.isSource && !it.isTest).map((it) => ({ path: toPosix(it.path), deleted: it.x === 'D' || it.y === 'D' }));
  const changedPaths = changedSource.map((c) => c.path);

  const endpointHits = apiSurface.total > 0 ? matchChangedToSurface(changedPaths, apiSurface.endpoints, 'file') : [];
  const pageHits = webSurface ? matchChangedToSurface(changedPaths, webSurface.pages, 'source') : [];

  const endpointKeys = [];
  const modules = new Map(); // module → { file, count, changedBy }
  for (const { surfaceItem: e, changedPath } of endpointHits) {
    const key = `${e.method} ${e.path}`;
    if (!endpointKeys.includes(key)) endpointKeys.push(key);
    const m = modules.get(e.module) || { file: e.file, count: 0, changedBy: [] };
    m.count++;
    if (!m.changedBy.includes(changedPath)) m.changedBy.push(changedPath);
    modules.set(e.module, m);
  }
  const pagePaths = [];
  for (const { surfaceItem: p } of pageHits) {
    if (!pagePaths.includes(p.path)) pagePaths.push(p.path);
  }

  const matchedFiles = new Set(endpointHits.map((h) => h.changedPath).concat(pageHits.map((h) => h.changedPath)));
  const changedButNoEndpoints = changedSource.filter((c) => !matchedFiles.has(c.path));

  const cap = (arr, n) => (arr.length > n ? { items: arr.slice(0, n), truncated: true, total: arr.length } : { items: arr, truncated: false, total: arr.length });
  const apiEndpoints = cap(endpointKeys, 100);
  const apiModules = cap([...modules.entries()].map(([name, m]) => ({ name, endpointCount: m.count, file: m.file, changedBy: m.changedBy })).sort((a, b) => b.endpointCount - a.endpointCount), 30);

  const hasApiCoveragePhases = apiEndpoints.items.length > 0;

  return text({
    isRepo: true,
    branch: changes.branch,
    changesSummary: changes.summary,
    apiSurfaceTotal: apiSurface.total,
    suggestedFocus: {
      ...(apiModules.items.length ? { modules: apiModules.items.map((m) => m.name) } : {}),
      ...(pagePaths.length ? { pages: pagePaths } : {}),
    },
    suggestedEndpoints: hasApiCoveragePhases ? apiEndpoints : { items: [], truncated: false, total: 0 },
    suggestedModules: apiModules,
    suggestedPages: { items: pagePaths, truncated: pagePaths.length > 20, total: pagePaths.length },
    changedButNoEndpoints: cap(
      changedButNoEndpoints.map((c) => ({ path: c.path, deleted: c.deleted })),
      50
    ),
    hint:
      (endpointHits.length === 0 && pageHits.length === 0
        ? '變更的原始檔未對應任何盤點端點/頁面（工具類改動或盤點覆蓋不到）——可用 files 維度人工指定 focus，配合 unit 階段。'
        : '把 suggestedFocus（按需增刪）寫進 route.focus（reason 必填），配 scope="targeted"；規劃前先向使用者呈現本推薦並確認。') +
      (apiEndpoints.truncated ? ` 端點清單已截斷（${apiEndpoints.total} 個），完整清單用 modules 維度表達。` : '') +
      (changedButNoEndpoints.length ? ` 另有 ${changedButNoEndpoints.length} 個變更原始檔不掛端點（見 changedButNoEndpoints）——這些走 unit 層。` : ''),
  });
}

// ---------- tool: run_tests ----------

// 階段 → 覆蓋深度的預設歸類：某 run 觸及的端點按所在階段計入對應 kind 的覆蓋
//（negative 階段的觸及計入 negative，boundary 階段計入 boundary，authz 階段計入 authz；
// 其餘階段計入 functional）。沙箱指令碼可在覆蓋清單裡顯式宣告 kinds（{method, path, kinds:[…]}），
// 與階段預設取並集——指令碼比階段語義更清楚時以指令碼為準地加碼，工具不做減法。
const PHASE_KIND_COVER = { negative: ['negative'], boundary: ['boundary'], authz: ['authz'] };
const kindsForPhase = (phaseId) => PHASE_KIND_COVER[phaseId] || ['functional'];

// 把 API 端點盤點與頁面盤點快照寫進歸檔（run_tests 時重新整理），供沙箱指令碼經
// TESTROUTE_ENDPOINTS_FILE / TESTROUTE_PAGES_FILE 環境變數讀取——指令碼按盤點系統性鋪滿端點，
// 而不是憑感覺挑幾個端點測（33/125 那種"測了個寂寞"的覆蓋就是這樣來的）。
function writeSurfaceSnapshots(root, archiveDir, focusResolved = null) {
  const rawInv = loadApiSurface(root, archiveDir);
  const rawWs = loadWebSurface(root, archiveDir);
  // focus 模式：快照與返回值都按 focusResolved 縮到範圍內——沙箱腳本「按盤點鋪滿」只鋪範圍內，
  // run 響應的 coverageNow 與「共 X 個端點」提示同源對齊，不會誤導宿主去鋪範圍外端點
  const inv = focusResolved ? applyFocusToSurface(rawInv, focusResolved) : rawInv;
  const ws = focusResolved ? applyFocusToSurface(rawWs, focusResolved) : rawWs;
  const inApiFocus = focusResolved && Array.isArray(focusResolved.endpointKeys) && focusResolved.endpointKeys.length > 0;
  if (inv && Array.isArray(inv.endpoints) && inv.endpoints.length) {
    writeJson(
      path.join(archiveDir, 'api-endpoints.json'),
      // focus 模式下帶 focus 標注（讀檔方按 endpoints 欄位取清單；focusTotal/inventoryTotal 供對照全貌）
      {
        ...(inApiFocus ? { focus: true, focusTotal: inv.total, inventoryTotal: rawInv ? rawInv.total : null } : {}),
        endpoints: inv.endpoints.map((e) => ({
          key: `${e.method} ${e.path}`,
          method: e.method,
          path: e.path,
          auth: e.auth,
          module: e.module,
          ...(e.hasBody ? { hasBody: true } : {}),
          ...(e.hasParams ? { hasParams: true } : {}),
        })),
      }
    );
  }
  const inPageFocus = focusResolved && Array.isArray(focusResolved.pagePaths) && focusResolved.pagePaths.length > 0;
  if (ws && Array.isArray(ws.pages) && ws.pages.length) {
    writeJson(
      path.join(archiveDir, 'web-pages.json'),
      {
        ...(inPageFocus ? { focus: true, focusTotal: ws.total, inventoryTotal: rawWs ? rawWs.total : null } : {}),
        pages: ws.pages.map((p) => ({ path: p.path, source: p.source })),
      }
    );
  }
  return { inv, ws };
}

async function runTestsTool(args) {
  const root = resolveRoot(reqStr(args, 'root'));
  const ctx = getArchiveContext(root, optStr(args, 'archiveDir', ''));

  const route = loadRoute(ctx.dir);
  if (route.status === 'draft') {
    fail('E_ROUTE_NOT_APPROVED', '路線尚未批准（draft）。先走使用者評審並 save_route(action="approve")。');
  }
  if (route.mode !== 'generate-and-execute') {
    fail('E_MODE_READONLY', '當前路線為僅生成模式（generate-only），不允許執行測試。');
  }
  // phaseId 容錯解析（大小寫/下劃線/唯一包含），報錯列出現有 ids
  const phaseId = resolvePhaseId(route, reqStr(args, 'phaseId'));
  const phase = route.phases.find((p) => p.id === phaseId);
  if (phase.kind !== 'execute') {
    fail('E_GATE', `階段 "${phaseId}" 的 kind=${phase.kind}，只有 kind="execute" 的階段可以執行測試。`);
  }
  if (phase.status !== 'in-progress') {
    if (phase.status === 'passed' || phase.status === 'skipped') {
      fail(
        'E_GATE',
        `階段 "${phaseId}" 已是終態 ${phase.status}，不可再執行。要重測：向用戶確認後 save_route 以 action="approve" 重新提交包含該階段的路線（重新評審，執行歷史保留），或 init_archive 開新歸檔；` +
          `passed/skipped 是狀態機終態，不能改回 in-progress。`
      );
    }
    fail('E_GATE', `階段 "${phaseId}" 狀態為 ${phase.status}，請先 update_phase(phaseId="${phaseId}", status="in-progress")。`);
  }
  // 失敗指紋繼承：本次失敗與上一輪已歸因失敗指紋完全一致 → 自動繼承歸因（carriedFrom 留痕），不重複交 record_triage
  const carried = maybeCarryOverTriage(ctx.dir, route, phase);
  if (carried) appendEvent(ctx, 'triage-carry', `${carried.runId} 繼承 ${carried.carriedFrom} 的歸因（失敗指紋一致）`);
  // 仍在攔截的情形：未歸因且無一致指紋（新失敗/修復生效）→ 必須逐次歸因
  requireTriageForRerun(ctx.dir, phase);
  const executorId = oneOf(
    optStr(args, 'executor', phase.executor || ''),
    ['vitest', 'jest', 'pytest', 'generic', 'health', 'sca', 'e2e', 'playwright', 'secrets', 'security-probe'],
    'executor'
  );
  const command = optStr(args, 'command', phase.command || '');
  // 同指紋收口門禁：連續 N 輪失敗且指紋完全一致（同一批用例、同樣報錯字首）＝在原地打轉
  //（修了沒生效/沒修在重試）。達到閾值後拒絕再跑，逼著換做法或如實歸因收尾——不許無限重試燒預算。
  // 換做法放行：本次命令與失敗批次不同＝已按門禁指引換命令/換指令碼，直接放行；
  // 同命令復跑（修復是否生效要等結果出來才知道）才需要逃生口 retrySameFingerprintReason（留痕進事件流）。
  const sameFp = consecutiveSameFingerprintFailures(ctx.dir, phase);
  const approachChanged = sameFp.command != null && command.trim() !== '' && sameFp.command !== command;
  if (sameFp.count >= 3 && !approachChanged) {
    const loopReason = optStr(args, 'retrySameFingerprintReason', '');
    if (!loopReason.trim()) {
      fail(
        'E_GATE',
        `階段 "${phaseId}" 已連續 ${sameFp.count} 輪完全相同的失敗（指紋 ${sameFp.fingerprint}：${sameFp.runIds.join(' → ')}）。` +
          `同一批失敗反覆復跑不會自己變綠。三選一：\n` +
          `① record_triage 落實修復（test-bug→改用例；environment→修環境），換命令/換指令碼重跑會直接放行，同命令復跑傳 retrySameFingerprintReason="已修復，重驗一次"；\n` +
          `② code-bug → 歸因時確認缺陷並讓階段收尾（failed/blocked），缺陷清單交維護者；\n` +
          `③ 確有理由必須原樣再驗證一次：傳 retrySameFingerprintReason="具體理由" 強行執行，理由留痕進事件流。`
      );
    }
    appendEvent(ctx, 'fingerprint-loop-override', `連續 ${sameFp.count} 輪同指紋失敗後強制重跑：${loopReason.trim()}`);
  }
  // 零改動重跑門禁（v0.9.0；v0.10.1 指紋化）：與失敗指紋門禁互補——失敗指紋抓「敗例集合不變」的
  // 原地打轉，本門禁抓「沙箱與專案樹零改動」的賭 flaky 變綠。沙箱判據以內容指紋為準（mtime 回溯
  // 有「後寫覆蓋洗史」盲區——兩份歸檔 18 對回溯信號事後複核全為 test-bug 迭代誤報，見 insights.js）。
  // 部分重跑（rerunFailed/paths）是 flaky 的合法確認手段，不受此限；證據補錄（上輪敗於證據門禁）
  // 與 reuseLastRun 蓋章同理放行。
  const zeroChange = consecutiveZeroChangeReruns(ctx.dir, phase);
  const isPartialRun =
    optBool(args, 'rerunFailed', false) || (args.paths !== undefined && optArray(args, 'paths').length > 0);
  if (
    zeroChange.pairs >= 2 &&
    zeroChange.unchangedSinceLast &&
    !isPartialRun &&
    !optBool(args, 'reuseLastRun', false) &&
    !zeroChange.lastEvidenceGateFailed
  ) {
    const loopReason = optStr(args, 'retryUnchangedReason', '');
    if (!loopReason.trim()) {
      fail(
        'E_GATE',
        `階段 "${phaseId}" 已連續 ${zeroChange.pairs + 1} 輪沙箱與專案樹零改動重跑（${zeroChange.runIds.join(' → ')} → 本輪）。` +
          `兩輪之間不存在任何可能改變結果的改動，再跑只是賭 flaky 變綠。出路：\n` +
          `① 逐敗例 record_triage 歸因，test-bug 修沙箱用例後重跑（有任何改動自然放行）；\n` +
          `② 確屬 flaky 抖動：rerunFailed:true 或帶 paths 只重跑敗例（部分 run 不作收口依據）；\n` +
          `③ 確有理由必須原樣再驗一次：傳 retryUnchangedReason="具體理由" 強行執行，理由留痕進事件流。`
      );
    }
    appendEvent(ctx, 'zero-change-loop-override', `連續 ${zeroChange.pairs} 對零改動重跑後強制再跑：${loopReason.trim()}`);
  }

  if (executorId === 'generic' && !command) {
    fail('E_INVALID_ARGS', 'executor="generic" 需要 command 引數（或階段裡預置 command）。');
  }
  // rerunFailed（用例級單點重跑便捷項）：從最近一輪 run 的失敗用例自動組選擇條件。
  // >30 條失敗拒絕——那是系統性失敗不是單點問題；全量重跑走正常輪並逐條歸因。
  let paths = args.paths !== undefined ? optArray(args, 'paths') : phase.paths || [];
  let rerunPattern = null; // jest/vitest 用：rerunFailed 的名稱交替 -t 模式（-t 是整輪全域匹配）
  if (optBool(args, 'rerunFailed', false)) {
    const runList = phase.runs || [];
    const lastRef = runList[runList.length - 1] || null;
    if (!lastRef) {
      fail('E_GATE', 'rerunFailed=true 但該階段還沒有任何 run 記錄——先完整跑一輪，才有失敗用例可重跑。');
    }
    let lastResult = null;
    try {
      lastResult = findRunResultPath(ctx.dir, lastRef.runId).result || null;
    } catch {
      lastResult = null;
    }
    const failures = lastResult ? collectFailures(lastResult, 100) : [];
    if (!failures.length) {
      fail('E_GATE', `rerunFailed=true 但上一輪 run（${lastRef.runId}）沒有失敗用例——沒東西可重跑。要全量重跑就直接不帶 rerunFailed。`);
    }
    if (failures.length > 30) {
      fail(
        'E_GATE',
        `上一輪失敗用例 ${failures.length} 條（超過 30）——系統性失敗不是單點問題。` +
          `全量重跑（不帶 rerunFailed），按報告逐條歸因（test-bug/code-bug/environment）。`
      );
    }
    if (executorId === 'pytest') {
      paths = [];
      for (const f of failures) {
        if (!f.file) {
          fail('E_GATE', '上一輪失敗用例缺 file 路徑（JUnit 解析不完整）——請手動帶 file::selector 重跑。');
        }
        paths.push(`${String(f.file).replace(/\\/g, '/')}::${f.name}`);
      }
    } else if (executorId === 'jest' || executorId === 'vitest') {
      const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      rerunPattern = failures.map((f) => esc(f.name)).join('|');
      paths = [...new Set(failures.map((f) => String(f.file || '').replace(/\\/g, '/')).filter(Boolean))];
      if (!paths.length) {
        fail('E_GATE', '上一輪失敗用例缺 file 路徑（JSON 報告解析不完整）——請手動帶 paths 重跑相關檔案。');
      }
    } else {
      fail('E_INVALID_ARGS', `executor="${executorId}" 不支援 rerunFailed（支援: pytest / jest / vitest）。`);
    }
  }
  // file::selector 預處理（用例級單點）：拆出 selector 後，路徑部分照舊過沙箱-only 管線；
  // selector 白名單字元集（防 shell 轉義事故）；能力按執行器裁定——pytest 多個直傳（原生語法）、
  // jest/vitest 單個翻譯成 -t（全域匹配，多檔 selector 會串場）、其餘執行器不支援。
  const parsedPaths = paths.map((p) => {
    const s = String(p);
    const idx = s.indexOf('::');
    return idx === -1 ? { path: s, selector: null } : { path: s.slice(0, idx), selector: s.slice(idx + 2) || null };
  });
  const SELECTOR_RE = /^[A-Za-z0-9_.\-[\]{}():, @]+$/;
  const selectorEntries = parsedPaths.filter((x) => x.selector);
  for (const x of selectorEntries) {
    if (!SELECTOR_RE.test(x.selector)) {
      fail(
        'E_INVALID_ARGS',
        `selector 含白名單外字元: "${truncate(x.selector, 80)}"——只許字母/數字/_-[]{}():,. @（防 shell 轉義事故；` +
          `parametrize 特殊 id 請整檔重跑或改用 rerunFailed）。`
      );
    }
    if (!x.path.trim()) {
      fail('E_INVALID_ARGS', `"::${truncate(x.selector, 60)}" 缺路徑部分——selector 必須跟在用例檔案路徑後（如 sandbox/api/test_x.py::test_y）。`);
    }
  }
  if (selectorEntries.length && executorId !== 'pytest') {
    if (executorId === 'jest' || executorId === 'vitest') {
      if (selectorEntries.length > 1) {
        fail(
          'E_INVALID_ARGS',
          `executor="${executorId}" 的 -t 是整輪全域匹配，一次 run 只許一個帶 selector 的路徑（當前 ${selectorEntries.length} 個）——分多輪跑。`
        );
      }
    } else {
      fail(
        'E_INVALID_ARGS',
        `executor="${executorId}" 不支援 file::selector 用例級單點（支援: pytest 直傳；jest/vitest 單個 -t）——去掉 ::selector 改跑整檔。`
      );
    }
  }
  const cleanPaths = parsedPaths.map((x) => x.path);
  const selectors = selectorEntries.map((x) => ({ file: x.path, selector: x.selector }));
  // runScope（partial 判定，updatePhase passed 門禁的依據）：顯式帶 paths/selector/rerunFailed 且
  // 不等於階段定義 = 局部 run——單點綠了不算階段通過，補一輪全量才收口（除錯迭代的既有紀律工具化）。
  // 自定義命令覆蓋無法機械判定範圍，沿用歷史行為記 full。
  const phasePaths = phase.paths || [];
  const normList = (a) => [...a].map((s) => String(s)).sort().join('\n');
  const sameAsPhase =
    selectorEntries.length === 0 &&
    rerunPattern == null &&
    cleanPaths.length === phasePaths.length &&
    normList(cleanPaths) === normList(phasePaths);
  const runScope = (args.paths !== undefined || selectorEntries.length > 0 || rerunPattern != null) && !sameAsPhase ? 'partial' : 'full';
  const targets = args.targets !== undefined ? optArray(args, 'targets') : phase.targets || [];
  if (executorId === 'health' && targets.length === 0) {
    fail('E_INVALID_ARGS', 'executor="health" 需要 targets（http(s) URL 陣列，可放引數或階段定義）。');
  }
  const steps = Array.isArray(args.steps) ? args.steps : phase.steps || [];
  if (executorId === 'e2e' && steps.length === 0) {
    fail('E_INVALID_ARGS', 'executor="e2e" 需要 steps（宣告式 HTTP 步驟陣列，可放引數或階段定義）。');
  }
  const timeoutMs = optNumber(args, 'timeoutMs', 300000);
  // 預算下限（真實事故：timeoutMs=180 使 smoke 兩輪在 0.9s 內被殺、整輪作廢）——小於 5 秒的預算
  // 必然是參數錯誤（單位誤填/佔位值），fail fast 秒拒比浪費整輪 run 便宜得多。
  if (!Number.isFinite(timeoutMs) || timeoutMs < 5000) {
    fail(
      'E_INVALID_ARGS',
      `timeoutMs=${args.timeoutMs} 不合理——執行會在 ${Math.round(timeoutMs || 0)}ms 內被殺、整輪作廢。` +
        `預設 300000（5 分鐘）；矩陣類階段按上一輪實際耗時估（建議 ×1.5），最低接受 5000ms。`
    );
  }
  // 超時預算提示（軟提醒，不攔）：上一輪正常完成卻用掉 ≥70% 預算 → 本輪撞線超時風險高
  //（超時整輪作廢、0 用例入檔）。建議按上輪耗時 ×1.5 顯式調大 timeoutMs。
  const preRunAdvisories = [];
  try {
    const prevRuns = mergedPhaseRuns(ctx.dir, phase);
    const lastDone = [...prevRuns].reverse().find((r) => (r.durationMs ?? 0) > 0 && !isFailedRun(r));
    if (lastDone && lastDone.durationMs >= timeoutMs * 0.7) {
      preRunAdvisories.push(
        `上一輪 ${lastDone.runId} 耗時 ${Math.round(lastDone.durationMs / 1000)}s，已達本次預算 ${Math.round(timeoutMs / 1000)}s 的 ${Math.round((lastDone.durationMs / timeoutMs) * 100)}%。` +
          `撞線超時會整輪作廢（0 用例入檔）——建議 timeoutMs 取上輪耗時的 1.5 倍以上（≥ ${Math.ceil((lastDone.durationMs * 1.5) / 60000)} 分鐘）。`
      );
    }
  } catch {
    /* 預算提示失敗不影響執行 */
  }
  // flaky 識別：失敗後自動復跑一次，復跑通過的用例標 flaky（不穩定），不按真實失敗阻斷
  const retryFailedOnce = optBool(args, 'retryFailedOnce', false);
  // 覆蓋率：顯式開關（coverage: true 才解析），預設關閉。開啟時 coverageFile 預設自動探測。
  const wantCoverage = optBool(args, 'coverage', false);
  const coverageFileArg = args.coverageFile !== undefined ? optStr(args, 'coverageFile', '') : '';
  const coveragePath = wantCoverage ? resolveCoverageFile(root, coverageFileArg) : null;
  // 證據鏈（playwright 階段）硬約定：預設 full（trace+video+截圖，工具強制注入 config 與命令開關）。
  // 降級/關閉必須有理由留痕——evidenceReason 必填；'off' 僅當 .testfile/使用者明寫不用證據才允許傳。
  const evidence = args.evidence !== undefined
    ? oneOf(optStr(args, 'evidence', 'full'), ['full', 'trace', 'off'], 'evidence')
    : oneOf(String(phase.evidence || 'full'), ['full', 'trace', 'off'], 'phase.evidence');
  const evidenceReason = args.evidenceReason !== undefined ? optStr(args, 'evidenceReason', '') : String(phase.evidenceReason || '');
  if (evidence !== 'full' && !evidenceReason.trim()) {
    fail(
      'E_INVALID_ARGS',
      `evidence="${evidence}" 必須附 evidenceReason（引用 .testfile/使用者的明寫要求，或 ffmpeg 缺失等依據）——證據鏈預設強制開啟，降級必須留痕。`
    );
  }
  // 沿用上輪產物重驗：不執行測試，把上一輪 run 持久化的報告按本次 evidence 設定重新核驗證據門禁——
  // 典型場景：trace/截圖都在、只差 video 需要轉 trace 檔位，免掉「只為重新蓋章」的整輪重跑。
  const reuseLastRun = optBool(args, 'reuseLastRun', false);
  if (reuseLastRun && executorId !== 'playwright') {
    fail('E_INVALID_ARGS', 'reuseLastRun 僅支援 executor="playwright" 的階段（證據門禁只在 playwright 有定義）——其他執行器請正常重跑。');
  }

  let pythonBin;
  if (executorId === 'pytest') {
    pythonBin = optStr(args, 'pythonBin', detectPythonBin(root) || 'python');
  }

  // 沙箱-only 門禁：TestRoute 只執行自己生成到沙箱的用例；專案自有測試只讀參考（不執行、不修改）。
  // 這樣全部測試產物都落在歸檔目錄內——不需要時刪除整個 test-archives/ 即完成清理。
  const sandboxAbs = sandboxDirOf(ctx.dir);
  const sandboxRel = toPosix(relFrom(root, sandboxAbs));
  const sandboxVariants = [sandboxAbs, toPosix(sandboxAbs), sandboxRel, sandboxRel.split('/').join('\\')].map((v) => v.toLowerCase());
  const inSandbox = (s) => sandboxVariants.some((v) => String(s).toLowerCase().includes(v));
  const PATH_EXECUTORS = ['vitest', 'jest', 'pytest', 'playwright'];
  const cmdStr = String(command || '');
  // executor=playwright 的自定義命令必須由 playwright test 驅動：node 指令碼掛名 playwright 會繞開
  // 證據注入（evidencePlan 只補丁 playwright test 命令），trace/video/截圖必然全無——直接拒絕。
  if (executorId === 'playwright' && cmdStr.trim() && !PLAYWRIGHT_TEST_RE.test(cmdStr)) {
    fail(
      'E_GATE',
      `executor="playwright" 的自定義命令必須包含 "playwright test"（如 npx playwright test …）。` +
        `自管 node 指令碼會繞開證據鏈注入（--config 證據 wrapper / --trace on / --output），證據必然缺失——` +
        `要麼改成 playwright test 命令，要麼改用 executor="generic" 並自行產出 TESTROUTE_ARTIFACTS_DIR 證據。`
    );
  }
  // 啟動前預檢（playwright）：JSON 報告入賬（逐用例/證據門禁/覆蓋全從報告解析）缺不得。自定義命令帶了
  // 非 json 的 --reporter 時，過去要跑完整輪才會發現報告缺失——秒拒，別燒一整輪。沒寫 --reporter 的
  // 命令不攔（evidencePlan 會自動補 --reporter=json）。
  const repRef = /(^|\s)--reporter[=\s]+("[^"]*"|'[^']*'|[^\s"']+)/.exec(cmdStr);
  const repVal = repRef ? repRef[2].replace(/^["']+|["']+$/g, '') : null;
  if (executorId === 'playwright' && cmdStr.trim() && repVal != null && !/json/i.test(repVal)) {
    fail(
      'E_GATE',
      `自定義命令的 --reporter=${repVal} 不含 json——引擎靠 Playwright JSON 報告入賬（逐用例、證據門禁、覆蓋都從報告解析），` +
        `跑完整輪才發現報告缺失會白白燒掉一次執行。改成 --reporter=json，或移除 --reporter 讓工具自動補。`
    );
  }
  // 自定義 --config 預檢（playwright，v0.10.1）：config 內覆寫 reporter.outputFile 會把 JSON 報告寫到
  // 承諾落點（runs/<phase>/raw/）之外——真實案例：自定義 evidence config 覆寫 outputFile，整輪跑完
  // 報告失蹤、靠回退掃描找回（07-skill-insights 確認缺陷「報告找回 fallback」）。跑前讀檔秒攔，不燒 run。
  if (executorId === 'playwright' && cmdStr.trim()) {
    const cfgRef = /(?:^|\s)--config[=\s]+("[^"]*"|'[^']*'|[^\s"']+)/.exec(cmdStr);
    if (cfgRef) {
      const cfgRel = cfgRef[1].replace(/^["']+|["']+$/g, '');
      const cfgFile = [root, ctx.dir, sandboxDirOf(ctx.dir, phaseId)]
        .map((base) => path.resolve(base, cfgRel))
        .find((p) => {
          try {
            return fs.existsSync(p) && fs.statSync(p).isFile();
          } catch {
            return false;
          }
        });
      if (cfgFile) {
        try {
          if (/outputFile\s*[:=]/.test(fs.readFileSync(cfgFile, 'utf8'))) {
            fail(
              'E_GATE',
              `自定義 config "${cfgRel}" 內覆寫了 reporter.outputFile——JSON 報告會寫到 runs/<phase>/raw/ 之外，` +
                `而逐用例、證據門禁、覆蓋全部從這份報告解析，整輪入賬就此失守。修法：移除 config 內的 outputFile 覆寫，` +
                `或去掉 --config 讓引擎用預設命令（自動 --reporter=json + PLAYWRIGHT_JSON_OUTPUT_* 指到承諾落點）。`
            );
          }
        } catch {
          /* config 讀不了不攔（可能由命令本身動態生成） */
        }
      }
    }
  }
  // 控制字元預檢（所有執行器）：命令串含 TAB/換頁/換行等控制字元，幾乎必然是 --args JSON 轉義事故——
  // Windows 路徑的反斜杠未翻倍，\t \f \n 被 JSON.parse 當真字元栽進命令（真實事故：NODE_PATH 路徑中段
  // 被啃出 TAB/換行、整輪跑廢、報告找回 fallback 跟著打響）。fail fast 秒拒，不燒 run。
  const ctrlHit = /[\x00-\x08\x0B\x0C\x0E-\x1F\t]|[\r\n](?!\s*$)/.exec(cmdStr);
  if (cmdStr.trim() && ctrlHit) {
    fail(
      'E_GATE',
      `命令串含控制字元（位置 ${ctrlHit.index} 附近）——幾乎必然是 --args JSON 轉義事故：` +
        `Windows 路徑的反斜杠未在 JSON 裡翻倍，\\t \\f \\n 被 JSON.parse 當真字元栽進命令。` +
        `修法：--args JSON 裡把路徑反斜杠寫成雙反斜杠，或改用正斜線路徑（Windows 全接受）；多命令用 && 接在同一行。`
    );
  }
  // 執行器/框架錯配檢測（v0.8.2，真實事故：compatibility executor=generic + playwright 命令 →
  // generic 不注入證據 wrapper（testDir 指沙箱的 config）與報告 env，沙箱在 rootDir 外 → 0 tests，
  // 燒一整輪才診斷出來）。generic + playwright 痕跡 → 秒拒帶方向。
  if (executorId === 'generic' && /playwright\s+test/.test(cmdStr)) {
    fail(
      'E_GATE',
      `executor="generic" 的命令在跑 playwright test——框架錯配：generic 不注入證據 wrapper config` +
        `（其 testDir 指向沙箱）與 PLAYWRIGHT_JSON_OUTPUT_* env，沙箱在命令工作目錄之外時 0 tests、` +
        `用例級結果也無法解析（generic 只認 TESTROUTE_RESULTS_FILE / PASS|FAIL 行）。` +
        `修法：路線裡該階段 executor 改為 "playwright"（引擎注入全部證據與報告約定；改路線須向使用者說明並重新批准）。`
    );
  }
  if (executorId === 'generic' && !/playwright\s+test/.test(cmdStr)) {
    // 命令沒提 playwright，但 paths 指向的沙箱檔案 import @playwright/test → 同款錯配（讀最多 5 檔判定）
    const pwSpec = cleanPaths.some((p) => {
      try {
        const fp = path.isAbsolute(p) ? p : path.resolve(root, p);
        if (!/\.(mjs|cjs|js|jsx|ts|tsx|mts|cts)$/i.test(fp) || !fs.statSync(fp).isFile()) return false;
        return fs.readFileSync(fp, 'utf8').includes('@playwright/test');
      } catch {
        return false;
      }
    });
    if (pwSpec) {
      fail(
        'E_GATE',
        `executor="generic" 但沙箱用例 import @playwright/test——框架錯配：generic 不注入證據 wrapper 與報告 env，` +
          `跑不出用例級結果也無證據鏈。修法：路線裡該階段 executor 改為 "playwright"（改路線須向使用者說明並重新批准）。`
      );
    }
  }
  // 命令串先抹掉沙箱路徑再找專案測試目錄痕跡，避免沙箱內 "tests/" 誤報。兩層防禦：
  // 1) 先轉小寫再抹（重用已小寫的 sandboxVariants）——Windows 路徑大小寫漂移會讓精確抹除漏字，
  //    殘留 \e2e\ 誤觸發門禁（真實事故：階段 id e2e 與測試目錄名同形被誤擋）；
  // 2) 前綴抹完再抹殘餘 sandbox/<子目錄>/ 片段——命令從歸檔內工作目錄相對引用沙箱時，
  //    全前綴變體抹不到（真違規仍由上方 paths 解析路徑分支精確攔截，此層只防誤報）。
  let scrubbed = String(cmdStr).toLowerCase();
  for (const v of sandboxVariants) {
    scrubbed = scrubbed.split(v).join('\u0000');
  }
  scrubbed = scrubbed.replace(/(^|[\\/\s"'=,(])sandbox[\\/][^\\/\s"'=,()]{1,64}([\\/]|$)/g, '\u0000');
  if (PATH_EXECUTORS.includes(executorId) && !cmdStr.trim() && cleanPaths.length === 0) {
    fail(
      'E_GATE',
      `executor="${executorId}" 必須顯式傳 paths 指向沙箱內用例（${sandboxRel}/ 下）；預設會讓測試框架跑到專案自有測試。專案自有測試只讀參考，不執行。`
    );
  }
  const outsidePaths = [];
  for (const p of cleanPaths) {
    const abs = path.isAbsolute(p) ? path.normalize(p) : path.resolve(root, p);
    const rel = relFrom(root, abs);
    if (rel.startsWith('..') || path.isAbsolute(rel)) continue; // 專案外路徑不歸本門禁管
    const lowerAbs = abs.toLowerCase();
    if (lowerAbs === sandboxAbs.toLowerCase() || lowerAbs.startsWith(sandboxAbs.toLowerCase() + path.sep)) continue;
    if (PATH_EXECUTORS.includes(executorId) || /(^|[\\/])(tests?|__tests__|spec|cypress|e2e)([\\/]|$)/.test(rel)) {
      outsidePaths.push(toPosix(rel));
    }
  }
  const cmdDirRef = /(^|[\s\\/"'=,(])(tests?|__tests__|spec|cypress|e2e)[\\/]/.exec(scrubbed);
  if (cmdDirRef) {
    fail(
      'E_GATE',
      `命令引用了沙箱外的測試目錄（…${cmdDirRef[2]}/…）。專案自有測試只讀參考、不執行——請執行沙箱（${sandboxRel}/）內生成的用例。`
    );
  }
  if (/\b(npm|yarn|pnpm|bun)\s+(run\s+)?test\b/.test(scrubbed)) {
    fail(
      'E_GATE',
      '命令在執行專案自有的測試指令碼（npm/yarn/pnpm test）。按約定專案自有測試只讀參考、不執行——請在沙箱生成 TestRoute 自己的用例並執行它們。'
    );
  }
  if ((/\b(vitest|jest|pytest)\b/.test(scrubbed) || /\bplaywright\s+test\b/.test(scrubbed)) && !inSandbox(cmdStr)) {
    fail(
      'E_GATE',
      `命令呼叫了測試框架但沒有指向沙箱內用例（預設會落到專案自有測試）。請在 paths 或 command 中顯式指向沙箱（${sandboxRel}/）內的用例。`
    );
  }
  if (outsidePaths.length) {
    fail(
      'E_GATE',
      `以下路徑在沙箱外且屬於/疑似專案自有測試（約定只讀參考，不執行）：\n  - ${outsidePaths.join('\n  - ')}\n請把用例生成到沙箱（${sandboxRel}/）後執行沙箱內的用例。`
    );
  }

  const git = gitState(root);
  // 環境指紋：每次 run 記錄執行環境（透明可復現——復現指南按此對齊環境）
  const envFingerprint = { platform: process.platform, node: process.version, testroute: TESTROUTE_VERSION };
  // 盤點快照：API 端點 + 前端頁面寫進歸檔（指令碼經環境變數讀取，按盤點鋪滿端點/頁面）
  const { inv: surfaceInv, ws: surfaceWs } = writeSurfaceSnapshots(root, ctx.dir, route.focusResolved || null);
  const runRefs = [];
  const runOnce = async () => {
    const slot = prepareRun(ctx.dir, phaseId);
    const { result, proc } = await execute({
      root,
      executorId,
      command,
      paths: cleanPaths,
      selectors,
      testPattern: rerunPattern,
      targets,
      steps,
      outDir: slot.rawDir,
      timeoutMs,
      pythonBin,
      archiveDir: ctx.dir,
      config: phase.config || {},
      evidence,
      evidenceReason,
      retries: retryFailedOnce && executorId === 'playwright' ? 1 : 0,
    });
    result.phaseId = phaseId;
    result.runScope = runScope;
    result.ranPaths = cleanPaths.slice(0, 50);
    result.git = git;
    result.env = envFingerprint;
    result.evidenceReason = evidenceReason || null; // 證據降級/關閉的理由留痕（evidence=full 時為 null）
    if (result.timedOut) {
      result.warnings.push(
        `執行超時（預算 ${Math.round(timeoutMs / 1000)}s），程式樹已被終止——本 run 用例統計不完整（多為 0 用例）。` +
          `若階段矩陣實際需要更久，重跑時傳更大的 timeoutMs（建議 ≥ ${Math.ceil((timeoutMs * 2) / 60000)} 分鐘）。`
      );
    }
    // 覆蓋收集：
    // - 端點：沙箱指令碼按約定寫入 TESTROUTE_COVERAGE_FILE（execute 注入的落點）；e2e 階段直接從
    //   宣告式 steps 推導。kinds 語義：指令碼可顯式宣告（{method, path, kinds}），未宣告按所在階段
    //   預設歸類（kindsForPhase）——finalize 覆蓋矩陣據此判定「每端點每類必需用例」是否齊備。
    // - 頁面：browser-e2e 用例把實際訪問過的頁面路由寫入 TESTROUTE_PAGES_COVERAGE_FILE。
    const covRaw = readApiCoverageFile(path.join(slot.rawDir, 'api-coverage.json'));
    let endpointKeys = covRaw ? covRaw.keys : null;
    let endpointKinds = covRaw ? covRaw.kinds : {};
    if (!endpointKeys && executorId === 'e2e' && steps.length) {
      endpointKeys = endpointsFromE2eSteps(steps);
      endpointKinds = {};
    }
    if (endpointKeys?.length) {
      const kinds = {};
      for (const k of endpointKeys) {
        kinds[k] = [...new Set([...(endpointKinds[k] || []), ...kindsForPhase(phaseId)])].filter((x) => COVERAGE_KINDS.includes(x));
      }
      result.apiCoverage = { type: 'api-endpoints', total: endpointKeys.length, endpoints: endpointKeys, kinds };
    } else if (['generic', 'pytest', 'vitest', 'jest'].includes(executorId)) {
      if (surfaceInv && surfaceInv.total >= 5) {
        result.warnings.push(
          '未產出 API 覆蓋清單：沙箱指令碼應把本次觸及的端點寫入環境變數 TESTROUTE_COVERAGE_FILE 指向的檔案' +
            `（JSON 陣列，元素為 "METHOD /path" 或 {method, path}；盤點清單在環境變數 TESTROUTE_ENDPOINTS_FILE 指向的檔案，共 ${surfaceInv.total} 個端點，按它鋪滿）。` +
            '沒有覆蓋上報，finalize 覆蓋門禁只能按缺口攔截——API 專案未鋪滿盤點端點是過不了驗收的。'
        );
      }
    }
    // 頁面上報按頁面口徑歸一（normalizePagePath，與盤點/豁免同一把尺，大小寫敏感）。
    // 含 "//" 的條目（拼接路徑 bug 的直接訊號，如 BASE 已帶斜槓又拼 '/shopping'）拒收：
    // 不計入覆蓋、警告點名——靜默歸一會把症狀洗掉（截圖證明沒跳轉、覆蓋卻記滿）。
    const pagesReport = readPagesCoverageFile(path.join(slot.rawDir, 'pages-coverage.json'), normalizePagePath);
    const pagesCovered = pagesReport?.pages ?? null;
    if (pagesReport?.unclean?.length) {
      result.warnings.push(
        `頁面上報含未規範路徑（不計入覆蓋，按缺口處理）：${pagesReport.unclean.join('、')}。` +
          `上報值必須與頁面盤點（TESTROUTE_PAGES_FILE 指向的 web-pages.json）逐字一致，不得多出/缺少前導斜槓；` +
          `典型成因：BASE 已帶斜槓又拼 '/xxx'，或 route 變數自帶前導斜槓又補 '/'。修用例後重跑，否則 finalize 頁面覆蓋對照按缺口攔截。`
      );
    }
    if (pagesCovered?.length) {
      result.pageCoverage = { type: 'pages', total: pagesCovered.length, pages: pagesCovered };
    } else if (executorId === 'playwright') {
      try {
        const ws = loadWebSurface(root, ctx.dir);
        if (ws && ws.total >= 5) {
          result.warnings.push(
            '未產出頁面覆蓋清單：browser-e2e 用例應把實際訪問過的頁面路由寫入環境變數 TESTROUTE_PAGES_COVERAGE_FILE 指向的檔案' +
              `（JSON 陣列，元素 "/login" 或 {path}；頁面盤點在環境變數 TESTROUTE_PAGES_FILE 指向的檔案，共 ${ws.total} 個頁面）。` +
              '沒有它，finalize 的「頁面覆蓋對照」按缺口攔截。'
          );
        }
      } catch {
        /* 頁面盤點不可得 → 不提醒 */
      }
    }
    // 證據規範 lint（軟約束，只警告不攔）：playwright 用例缺 test.use 全量證據開關或缺逐步截圖時提醒
    if (executorId === 'playwright' && paths.length) {
      result.warnings.push(...lintSpecs({ root, paths }));
    }
    applyCoverage(result, { root, coveragePath });
    // 沙箱內容指紋（v0.10.1）：執行前的沙箱狀態寫進 result.json——重跑對/零改動門禁的精確判據
    //（mtime 回溯有「後寫覆蓋洗史」盲區，見 insights.js §sandboxFingerprint）。沙箱在執行期間只會
    // 產生排除項（__pycache__/.last-run.json），執行後補算等價。
    result.sandboxFingerprint = sandboxFp;
    const written = writeRun(ctx.dir, phaseId, result, proc, slot);
    runRefs.push({
      runId: written.runId,
      resultPath: relFrom(ctx.dir, written.resultPath),
      status: result.status,
      exitCode: result.exitCode,
      parseStatus: result.parseStatus,
      summary: result.summary,
      triage: null,
      fingerprint: failureFingerprint(result),
      git: result.git,
      // 執行範圍：partial（單點/子集/selector/rerunFailed）不作為 update_phase(passed) 的收口依據；
      // 舊歸檔 run ref 缺此欄位視為 full（向後相容）。ranPaths 只存前 50 條防 route.json 膨脹
      runScope: result.runScope || 'full',
      ranPaths: result.ranPaths || [],
      // 路線裡只存 coverage totals（檔案級明細在 result.json / lcov 原始檔），防止 route.json 隨覆蓋率膨脹
      coverage: summarizeCoverage(result.coverage),
      // API 覆蓋同理只存數量；端點全量清單在該 run 的 result.json 裡
      ...(result.apiCoverage ? { apiCoverage: { type: 'api-endpoints', total: result.apiCoverage.total } } : {}),
      ...(result.pageCoverage ? { pageCoverage: { type: 'pages', total: result.pageCoverage.total } } : {}),
      // 證據門禁結論映象進路線（updatePhase 的 passed 門禁以此為準，result.json 缺失也能判）；
      // 完整統計（trace/screenshot/video 計數、warnings）在該 run 的 result.json 裡
      ...(result.evidenceGate
        ? {
            evidenceGate: {
              level: result.evidenceGate.level,
              compliant: result.evidenceGate.compliant,
              ...(typeof result.evidenceGate.total === 'number' ? { total: result.evidenceGate.total } : {}),
              ...(result.evidenceGate.reason ? { reason: result.evidenceGate.reason } : {}),
              ...(Array.isArray(result.evidenceGate.missing) && result.evidenceGate.missing.length ? { missing: result.evidenceGate.missing } : {}),
            },
          }
        : {}),
      ...(evidence !== 'full' ? { evidence, evidenceReason } : {}),
    });
    return { result, written };
  };

  // 沿用上輪產物重驗（reuseLastRun）：上一輪 run 的報告/附件都持久化在 runs/<runId>/，只是證據等級要
  // 重新蓋章（典型：video 僅流程級用例缺，轉 evidence="trace"）——重算證據門禁落一筆新 run 記錄，
  // 不執行測試、不重跑套件。門禁（update_phase）照常只查最近一次 run，因此蓋章後即可 passed。
  const runReuse = async () => {
    const prevRef = (phase.runs || [])[phase.runs.length - 1] || null;
    if (!prevRef?.runId) {
      fail('E_GATE', `階段 "${phaseId}" 沒有可沿用的執行記錄——先正常 run_tests 跑一輪（產出報告與證據），再傳 reuseLastRun:true 重驗。`);
    }
    // 路線 runRef 的 resultPath 為準；缺了（舊歸檔）回退按 runId 掃 runs/
    const prev = (() => {
      try {
        if (prevRef.resultPath) return readJson(path.join(ctx.dir, prevRef.resultPath));
      } catch {
        /* 落到下方回退 */
      }
      try {
        return findRunResultPath(ctx.dir, prevRef.runId).result || null;
      } catch {
        return null;
      }
    })();
    if (!prev || prev.parseStatus !== 'parsed' || !(Array.isArray(prev.suites) && prev.suites.length)) {
      fail(
        'E_GATE',
        `階段 "${phaseId}" 的上一輪 run ${prevRef.runId} 沒有可沿用的解析報告（parseStatus=${prev?.parseStatus ?? '缺失'}）。` +
          `沿用重驗需要報告已解析（含用例與附件清單）——請正常 run_tests 重跑；若只是命令缺 --reporter=json，` +
          `修命令後重跑即可（工具會自動補上）。`
      );
    }
    // 升級檔位防護：trace 檔位的產物天生沒有 video，重驗不出 full 合規——沿用重驗只能降不能升，
    // 否則會出現「先 trace 再洗成 full、零影片蓋 compliant 章」的證據造假鏈。要 full 證據請正常重跑。
    if (evidence === 'full' && prev.evidenceGate?.level && prev.evidenceGate.level !== 'full') {
      fail(
        'E_GATE',
        `階段 "${phaseId}" 的上一輪 run ${prevRef.runId} 是 evidence="${prev.evidenceGate.level}" 檔位（video 未錄），` +
          `沿用重驗不得升級為 full——要 full 證據請正常 run_tests 重跑（證據 wrapper 會錄 video）。`
      );
    }
    // 失敗的 prev run 沿用無意義（失敗的階段無論證據檔位都不可能 passed），且複製 triage:null 會逼出
    // 多餘的 record_triage、同指紋複製會灌水反循環計數——擋下，先歸因再正常重跑。
    if (isFailedRun(prev)) {
      fail('E_GATE', `階段 "${phaseId}" 的上一輪 run ${prevRef.runId} 是失敗 run——沿用重驗不適用。請先 record_triage 歸因，修復後正常 run_tests 重跑。`);
    }
    // 工具簽名檢查：legacy run（無 env/command，舊版引擎產出）被沿用會複製出半簽名 result.json——verify_archive 判 TAMPERED
    if (!prev.command || !prev.env) {
      fail('E_GATE', `階段 "${phaseId}" 的上一輪 run ${prevRef.runId} 缺工具簽名（env/command）——沿用會製造半簽名歸檔（verify_archive 判 TAMPERED）。請正常 run_tests 重跑。`);
    }
    const slot = prepareRun(ctx.dir, phaseId);
    const startedAt = new Date().toISOString();
    const finishedAt = new Date(Date.now() + 1).toISOString();
    // video 開關沿用上一輪的環境結論（ffmpeg 探測結果隨 run 落檔）；evidence="trace" 恆關 video
    const videoEnabled = evidence === 'trace' ? false : prev.evidenceGate?.videoEnabled !== false;
    // evidence=off 與 execute() 同形：只留痕不核對（compliant:null）——沿用 verifyEvidenceGate 會產出
    // compliant:false 的假「未達標」，餵進自檢 §2 變噪音
    const gate = evidence === 'off'
      ? { level: 'off', compliant: null, warnings: [] }
      : verifyEvidenceGate({ suites: prev.suites, level: evidence, videoEnabled });
    const result = {
      ...prev,
      engine: engineIdentity(), // 版本錨：重驗由當前引擎蓋章（原 run 的 engine 保留在 reusedOf 對應的 result.json）
      runId: null, // writeRun 時回填
      phaseId, // 呼叫方語義下照舊回填
      startedAt,
      finishedAt,
      durationMs: 0, // 未執行測試
      timedOut: false,
      command: prev.command,
      exitCode: prev.exitCode,
      status: prev.status,
      parseStatus: prev.parseStatus,
      summary: prev.summary,
      suites: prev.suites,
      artifacts: prev.artifacts,
      coverage: prev.coverage,
      ...(prev.apiCoverage ? { apiCoverage: prev.apiCoverage } : {}),
      ...(prev.pageCoverage ? { pageCoverage: prev.pageCoverage } : {}),
      git: prev.git,
      env: prev.env,
      triage: null,
      reusedOf: prevRef.runId, // 沿用來源留痕（integrity 對未知欄位寬容）
      evidenceReason: evidenceReason || null,
      evidenceGate: { ...gate, reason: evidenceReason || null },
      sandboxFingerprint: sandboxFp, // reuse 輪未執行，記當前沙箱指紋（與 prev 相同屬常態）
      warnings: [
        ...(prev.warnings || []),
        `本 run 未執行測試：沿用 run ${prevRef.runId} 的報告與附件按 evidence="${evidence}" 重新核驗證據門禁（reuseLastRun）。`,
        ...gate.warnings,
      ],
    };
    const written = writeRun(ctx.dir, phaseId, result, null, slot);
    runRefs.push({
      runId: written.runId,
      resultPath: relFrom(ctx.dir, written.resultPath),
      status: result.status,
      exitCode: result.exitCode,
      parseStatus: result.parseStatus,
      summary: result.summary,
      triage: null,
      fingerprint: failureFingerprint(result),
      git: result.git,
      // 執行範圍：partial（單點/子集/selector/rerunFailed）不作為 update_phase(passed) 的收口依據；
      // 舊歸檔 run ref 缺此欄位視為 full（向後相容）。ranPaths 只存前 50 條防 route.json 膨脹
      runScope: result.runScope || 'full',
      ranPaths: result.ranPaths || [],
      coverage: summarizeCoverage(result.coverage),
      ...(result.apiCoverage ? { apiCoverage: { type: 'api-endpoints', total: result.apiCoverage.total } } : {}),
      ...(result.pageCoverage ? { pageCoverage: { type: 'pages', total: result.pageCoverage.total } } : {}),
      evidenceGate: {
        level: result.evidenceGate.level,
        compliant: result.evidenceGate.compliant,
        ...(result.evidenceGate.reason ? { reason: result.evidenceGate.reason } : {}),
        ...(Array.isArray(result.evidenceGate.missing) && result.evidenceGate.missing.length ? { missing: result.evidenceGate.missing } : {}),
      },
      ...(evidence !== 'full' ? { evidence, evidenceReason } : {}),
    });
    return { result, written };
  };

  // 沙箱內容指紋：執行前計算一次（runOnce/runReuse 閉包引用掛進各自 result.json）
  const sandboxFp = sandboxFingerprint(ctx.dir, phaseId);
  let current = reuseLastRun ? await runReuse() : await runOnce();
  let retryInfo = null;
  if (!reuseLastRun && retryFailedOnce && executorId === 'playwright') {
    // playwright 走原生 --retries=1（已隨命令注入，flaky 由報告標記、pwjson 解析為 passed+警告）——
    // 不再整輪第二跑：flaky 重跑只重跑失敗用例，而不是把整個套件再燒一遍（真實事故：20→21 同命令重跑 12 分鐘）
    if (current.result.summary.failed > 0 || current.result.exitCode !== 0) {
      // flakyCases：原生 --retries 的 flaky 由報告標記（pwjson 解析為 passed+警告），不走 mergeFlakyRetry——
      // 空陣列佔位保持欄位形狀一致（run-complete 事件與響應都讀 retryInfo.flakyCases）
      retryInfo = { attempted: true, native: true, retriedRunId: current.written.runId, flakyCases: [] };
    }
  } else if (!reuseLastRun && retryFailedOnce && (current.result.summary.failed > 0 || current.result.exitCode !== 0)) {
    // 限流主導的失敗不做立即整輪復跑（v0.8.7）：後端限流（HTTP 429）有冷卻窗口，立即復跑只會把
    // 註冊/登入流量再加一輪、注定全敗（真實事故：boundary-01 敗 1 例 → retryFailedOnce 秒級整輪復跑
    // boundary-02 全敗於註冊限流 429，白燒一輪還多一次歸因）。處置權交回 agent：按 environment 歸因，
    // 等窗口過後再重跑。
    const RATE_LIMIT_RE = /(429|too many requests|嘗試次數過多)/i;
    const failedNow = (current.result.suites || []).flatMap((s) => s.cases || []).filter((c) => c.status === 'failed');
    const rlHits = failedNow.filter((c) => RATE_LIMIT_RE.test(String(c.message || ''))).length;
    if (failedNow.length > 0 && rlHits * 2 >= failedNow.length) {
      const note = `失敗 ${failedNow.length} 例中 ${rlHits} 例為限流（429）——retryFailedOnce 自動復跑已跳過（限流窗口內立即復跑注定全敗），請按 environment 歸因並等窗口後重跑`;
      current.result.warnings = [...(current.result.warnings || []), `[迭代經濟學] ${note}`];
      try {
        writeJson(current.written.resultPath, current.result); // result.json 已落盤，補寫警告（引擎寫自己的 run 記錄）
      } catch {
        /* 補寫失敗不影響主流程：警告仍在響應與事件裡 */
      }
      retryInfo = { attempted: false, skippedReason: 'rate-limit', firstRunId: current.written.runId, flakyCases: [], note };
    } else {
      const first = current;
      const second = await runOnce();
      const flakyCases = mergeFlakyRetry(first.result, second.result);
      retryInfo = {
        attempted: true,
        firstRunId: first.written.runId,
        retriedRunId: second.written.runId,
        flakyCases,
      };
      current = second;
    }
  }
  const { result, written } = current;

  // 回寫路線
  const freshRoute = loadRoute(ctx.dir);
  const freshPhase = freshRoute.phases.find((p) => p.id === phaseId);
  freshPhase.runs = freshPhase.runs || [];
  freshPhase.runs.push(...runRefs);
  // 解析降級（exit-code-only/parse-error）且 0 用例時，“0過/0敗/0跳”只代表"未解析"而非"未執行"——檢查點措辭必須防止誤讀
  const summaryUnparsed =
    (result.summary?.total ?? 0) === 0 && ['exit-code-only', 'parse-error'].includes(result.parseStatus);
  freshPhase.checkpoint = `[${result.finishedAt}] ${written.runId}: ${result.status}（${
    summaryUnparsed
      ? `用例未解析，僅按 exit code 判定（exit=${result.exitCode}）`
      : `${result.summary.passed}過/${result.summary.failed}敗/${result.summary.skipped}跳`
  }）`;
  freshRoute.updatedAt = result.finishedAt;
  saveRoute(ctx.dir, freshRoute);
  appendEvent(
    ctx,
    'run-complete',
    `${written.runId} → ${result.status}${
      retryInfo
        ? retryInfo.skippedReason
          ? `（retryFailedOnce 跳過：${retryInfo.skippedReason}）`
          : `（復跑識別 flaky: ${retryInfo.flakyCases?.length ?? 0}）`
        : ''
    }`
  );

  // 累計覆蓋快照：合併歸檔內全部 run 的端點/頁面上報（按階段預設 kinds 歸類），
  // 回傳矩陣與剩餘缺口——宿主每輪執行後都知道「還差哪些端點沒測」，迴圈收口有依據。
  let coverageNow = null;
  try {
    if ((surfaceInv?.total ?? 0) > 0 || (surfaceWs?.total ?? 0) > 0) {
      const byKey = new Map();
      const pages = new Set();
      for (const p of freshRoute.phases || []) {
        const phaseKinds = kindsForPhase(p.id);
        for (const run of p.runs || []) {
          let r = null;
          try {
            r = readJson(path.join(ctx.dir, run.resultPath || ''));
          } catch {
            r = null;
          }
          const ac = r?.apiCoverage;
          if (ac && Array.isArray(ac.endpoints)) {
            for (const k of ac.endpoints) {
              const set = byKey.get(k) || new Set();
              for (const kind of ac.kinds?.[k] || phaseKinds) set.add(kind);
              byKey.set(k, set);
            }
          }
          const pc = r?.pageCoverage;
          if (pc && Array.isArray(pc.pages)) for (const pg of pc.pages) pages.add(pg);
        }
      }
      const matrix = coverageMatrix(surfaceInv, byKey);
      coverageNow = {
        endpointMatrix: matrix.byKind,
        endpointGaps: { total: matrix.gaps.length, sample: matrix.gaps.slice(0, 40).map((g) => `${g.key} 缺[${g.kind}]`) },
        pages: { inventory: surfaceWs?.total ?? 0, coveredSoFar: pages.size },
        note: '端點覆蓋矩陣按「盤點 × 深度用例種類」累計（functional/negative/boundary/authz）；缺口清零前 finalize 覆蓋門禁會攔——逐端點補測或走 coverageWaiver 逐項留痕。',
      };
    }
  } catch {
    coverageNow = null;
  }

  // 0 用例崩潰出口：exitCode≠0 且解析到 0 個用例 → environment 歸因也放行不了，必須給出路
  const noCasesParsed = result.exitCode !== 0 && (result.summary?.total ?? 0) === 0;
  return text({
    runId: written.runId,
    previousRunIds: runRefs.slice(0, -1).map((r) => r.runId),
    resultPath: relFrom(ctx.dir, written.resultPath),
    rawDir: relFrom(ctx.dir, written.rawDir),
    status: result.status,
    exitCode: result.exitCode,
    summary: result.summary,
    // 執行範圍：partial（單點/子集/selector/rerunFailed）只用於除錯定位，update_phase(passed) 會被攔——
    // 修完補一輪全量（不帶 paths 覆蓋）再收口
    runScope,
    ...(runScope === 'partial' ? { ranPaths: cleanPaths.slice(0, 20), ...(rerunPattern ? { rerunPattern } : {}) } : {}),
    failures: collectFailures(result, 20),
    // 全量用例清單（過與不過都回，宿主可直接引用證據路徑）；超大時預算保險絲會自動壓縮
    cases: (result.suites || []).flatMap((s) => s.cases || []).map((c) => ({
      id: c.id,
      name: c.name,
      ...(c.file ? { file: c.file } : {}),
      status: c.status,
      durationMs: c.durationMs,
      ...(c.flaky ? { flaky: true } : {}),
      ...(Array.isArray(c.attachments) && c.attachments.length ? { attachments: c.attachments } : {}),
    })),
    warnings: result.warnings,
    ...(preRunAdvisories.length ? { budgetAdvisories: preRunAdvisories } : {}),
    retry: retryInfo,
    git,
    // 證據門禁結果（playwright 階段）：trace/截圖/video 落地統計 + 是否達標；evidence=off 時含理由
    ...(result.evidenceGate
      ? { evidenceGate: result.evidenceGate, ...(evidence !== 'full' ? { evidence, evidenceReason } : {}) }
      : {}),
    // coverage 只回 totals；檔案級明細在 resultPath（result.json）與 lcov 原始檔
    coverage: summarizeCoverage(result.coverage),
    // 本次 run 觸及的 API 端點（來自沙箱指令碼上報 / e2e steps 推導），含深度 kinds 標記
    ...(result.apiCoverage
      ? { apiCoverage: { total: result.apiCoverage.total, endpoints: result.apiCoverage.endpoints.slice(0, 60), kinds: result.apiCoverage.kinds } }
      : {}),
    ...(result.pageCoverage ? { pageCoverage: { total: result.pageCoverage.total, pages: result.pageCoverage.pages.slice(0, 80) } } : {}),
    ...(coverageNow ? { coverageNow } : {}),
    // reuse run（proc=null）不寫 console log——懸掛引用不存在檔案會誤導復現指南
    ...(result.reusedOf ? {} : { consoleLog: relFrom(ctx.dir, path.join(written.rawDir, 'console-stdout.log')) }),
    ...(carried ? { triageCarriedFrom: carried.carriedFrom } : {}),
    ...(noCasesParsed
      ? {
          noCasesParsed: true,
          note: '執行崩潰且解析到 0 個用例：先查 rawDir 下的 console-*.log 定位命令/環境問題；此狀態 environment 歸因無法放行 passed——修復命令/環境問題後重跑，或將階段標記 failed / skipped(reason)。',
        }
      : {}),
    nextActions: computeNextActions(freshRoute),
  });
}

// ---------- tool: browser_probe ----------

// 瀏覽器探針指令碼（CJS，由 node 子程式執行）：藉助被測專案安裝的 playwright 開啟頁面，
// 匯出標題/控制台錯誤/互動元素大綱/aria 快照 —— browser-e2e 用例的選擇器必須來自這裡，不許憑空寫。
const PROBE_SCRIPT = [
  "const fs = require('fs');",
  "const path = require('path');",
  "const os = require('os');",
  "const [url, outFile, root] = process.argv.slice(2);",
  "let pw = null; let usedPkg = ''; let pwVersion = '';",
  // 解析候選：根目錄 + 一層子專案目錄（monorepo 佈局 playwright 常裝在 frontend/ 等子目錄）
  "const resolveCands = [root];",
  "try { for (const e of fs.readdirSync(root, { withFileTypes: true })) { if (!e.isDirectory() || e.name.startsWith('.') || e.name === 'node_modules') continue; const c = path.join(root, e.name); if (fs.existsSync(path.join(c, 'package.json')) || fs.existsSync(path.join(c, 'node_modules'))) resolveCands.push(c); } } catch (e) {}",
  "for (const name of ['playwright', 'playwright-core', '@playwright/test']) {",
  "  try {",
  "    const entry = require.resolve(name, { paths: resolveCands });",
  "    pw = require(entry); usedPkg = name;",
  "    try { pwVersion = String(JSON.parse(fs.readFileSync(path.join(path.dirname(entry), 'package.json'), 'utf8')).version || ''); } catch (e) {}",
  "    break;",
  "  } catch (e) {}",
  "}",
  "function done(obj, code) { fs.writeFileSync(outFile, JSON.stringify(obj, null, 2)); process.exit(code); }",
  "if (!pw || !pw.chromium) done({ error: '被測專案未安裝 playwright（需 playwright / playwright-core / @playwright/test 之一在專案內可解析，可走 testroute_provision_deps）' }, 2);",
  // 第一層：編輯器內建瀏覽器 CDP 端點發現（與 builtin-browser MCP 同源）。
  "function findCdpEndpoints() {",
  "  const out = [];",
  "  if (process.env.BROWSER_MCP_CDP_URL && process.env.BROWSER_MCP_CDP_URL.trim()) out.push({ url: process.env.BROWSER_MCP_CDP_URL.trim(), source: '環境變數 BROWSER_MCP_CDP_URL' });",
  "  const dirs = [];",
  "  if (process.env.BROWSER_MCP_USER_DATA_DIR) dirs.push(process.env.BROWSER_MCP_USER_DATA_DIR);",
  "  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');",
  "  for (const h of ['Vulcan', 'Cursor', 'Code', 'Code - OSS', 'Windsurf']) dirs.push(path.join(appData, h));",
  "  const seen = new Set();",
  "  for (const d of dirs) {",
  "    try {",
  "      const f = path.join(d, 'DevToolsActivePort');",
  "      if (!fs.existsSync(f)) continue;",
  "      const port = Number(fs.readFileSync(f, 'utf8').split(/\\r?\\n/)[0]);",
  "      if (Number.isInteger(port) && port > 0 && !seen.has(port)) { seen.add(port); out.push({ url: 'http://127.0.0.1:' + port, source: f }); }",
  "    } catch (e) {}",
  "  }",
  "  return out;",
  "}",
  "async function cdpAlive(u) {",
  "  try { const res = await fetch(new URL('/json/version', u).toString(), { signal: AbortSignal.timeout(2000) }); return res.ok; } catch (e) { return false; }",
  "}",
  "(async () => {",
  "  let browser = null; let launchVia = ''; let lastErr = null; let attached = false; let page = null;",
  // ① 編輯器內建瀏覽器（CDP 附著，零下載）→ ② 系統 Chrome/Edge（channel）→ ③ chromium 快取（最後手段）。
  // 附著模式絕不 browser.close()（可能關掉宿主編輯器的瀏覽器），只關自己開的頁面，程式退出即斷連。
  // 「可用」的判定包含建頁：部分編輯器內嵌瀏覽器 CDP 能連上但拒絕 Target.createBrowserContext，
  // 連上建不了頁 = 該層不可用，關閉連線降級下一層，不把整次探針打死。
  "  async function openPage(b) {",
  "    try { return await b.newPage(); } catch (e) { lastErr = e; return null; }",
  "  }",
  "  for (const ep of findCdpEndpoints()) {",
  "    if (!(await cdpAlive(ep.url))) { lastErr = new Error('CDP 端點無響應: ' + ep.url + '（' + ep.source + '）'); continue; }",
  "    let b = null;",
  "    try { b = await pw.chromium.connectOverCDP(ep.url, { timeout: 5000 }); } catch (e) { lastErr = e; continue; }",
  "    const p = await openPage(b);",
  "    if (!p) { try { await b.close(); } catch (e) {} continue; }",
  "    browser = b; page = p; launchVia = 'editor-internal (CDP ' + ep.url + ')'; attached = true; break;",
  "  }",
  "  if (!browser) for (const opt of [{ channel: 'chrome' }, { channel: 'msedge' }, {}]) {",
  "    let b = null;",
  "    try { b = await pw.chromium.launch({ headless: true, ...opt }); } catch (e) { lastErr = e; continue; }",
  "    const p = await openPage(b);",
  "    if (!p) { try { await b.close(); } catch (e) {} continue; }",
  "    browser = b; page = p; launchVia = opt.channel || 'chromium-cache'; break;",
  "  }",
  "  if (!browser) done({ error: '瀏覽器不可用（優先順序：編輯器內建 CDP 附著 > 系統 Chrome/Edge channel > chromium 快取；不要自行 npx playwright install，瀏覽器獲取走 testroute_provision_deps 計劃審批）；最後嘗試錯誤: ' + String((lastErr && lastErr.message) || lastErr).slice(0, 300) }, 1);",
  "  let browserVersion = '';",
  "  try { browserVersion = String(browser.version() || ''); } catch (e) {}",
  "  try {",
  "    const consoleErrors = [];",
  "    page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(String(m.text()).slice(0, 200)); });",
  "    page.on('pageerror', (e) => consoleErrors.push('pageerror: ' + String((e && e.message) || e).slice(0, 200)));",
  "    const resp = await page.goto(url, { waitUntil: 'load', timeout: 20000 });",
  "    try { await page.waitForLoadState('networkidle', { timeout: 4000 }); } catch (e) {}",
  "    let ariaSnapshot = null;",
  "    try { ariaSnapshot = await page.locator('body').ariaSnapshot(); } catch (e) {}",
  "    let a11yTree = null;",
  "    if (!ariaSnapshot) { try { a11yTree = await page.accessibility.snapshot(); } catch (e) {} }",
  "    const outline = await page.evaluate(() => {",
  "      const nodes = document.querySelectorAll('a[href], button, input, select, textarea, [role=\"button\"], [role=\"link\"], [role=\"textbox\"], h1, h2, h3');",
  "      const seen = new Set(); const items = [];",
  "      for (const el of nodes) {",
  "        if (items.length >= 200) break;",
  "        const text = (el.innerText || el.value || el.placeholder || el.getAttribute('aria-label') || el.getAttribute('href') || '').trim().replace(/\\s+/g, ' ').slice(0, 80);",
  "        const key = el.tagName + '|' + text;",
  "        if (!text || seen.has(key)) continue;",
  "        seen.add(key);",
  "        items.push({ tag: el.tagName.toLowerCase(), role: el.getAttribute('role') || '', text });",
  "      }",
  "      return items;",
  "    });",
  "    const payload = { url, finalUrl: page.url(), title: await page.title(), httpStatus: resp ? resp.status() : null, consoleErrors: consoleErrors.slice(0, 10), ariaSnapshot, a11yTree, outline, via: usedPkg, browserVia: launchVia, browserVersion, playwrightVersion: pwVersion };",
  "    if (attached) { try { await page.close(); } catch (e) {} }",
  "    done(payload, 0);",
  "  } finally { if (!attached) { await browser.close().catch(() => {}); } }",
  "})().catch((e) => done({ error: String((e && e.message) || e) }, 1));",
].join('\n');

async function browserProbeTool(args) {
  const root = resolveRoot(reqStr(args, 'root'));
  const url = reqStr(args, 'url');
  if (!/^https?:\/\//i.test(url.trim())) fail('E_INVALID_ARGS', 'url 必須是 http(s) 絕對地址');
  const timeoutMs = optNumber(args, 'timeoutMs', 60000);
  const archiveDirArg = optStr(args, 'archiveDir', '');

  // 有歸檔則把完整探針結果落盤 probes/；無歸檔也能用（只回傳不落盤）
  let probeDir = null;
  try {
    const ctx = getArchiveContext(root, archiveDirArg);
    probeDir = path.join(ctx.dir, 'probes');
    ensureDir(probeDir);
  } catch {
    probeDir = null;
  }

  const fs = await import('node:fs');
  const os = await import('node:os');
  const stamp = nowStamp();
  const scriptPath = path.join(os.tmpdir(), `testroute-probe-${stamp}.cjs`);
  const outPath = path.join(probeDir || os.tmpdir(), `probe-${slug(url)}-${stamp}.json`);
  fs.writeFileSync(scriptPath, PROBE_SCRIPT, 'utf8');
  try {
    const command = `node "${scriptPath}" "${url.trim()}" "${outPath}" "${root}"`;
    const proc = await runCommand({ cwd: root, command, timeoutMs });
    const data = fs.existsSync(outPath) ? readJson(outPath) : null;
    if (!data || data.error) {
      const detail = data?.error || proc.stderr?.trim().slice(0, 300) || `退出碼 ${proc.exitCode}`;
      fail('E_GATE', `瀏覽器探針失敗: ${detail}。提示：瀏覽器優先順序 = ① 編輯器內建瀏覽器（CDP 附著）> ② 系統 Chrome/Edge（channel）> ③ chromium 快取；三層都缺才考慮下載，且不要自行執行 npx playwright install（瀏覽器獲取走 testroute_provision_deps 計劃審批）`);
    }
    if (probeDir) {
      try {
        appendEvent(getArchiveContext(root, archiveDirArg), 'probe', url);
      } catch {}
    }
    return text({
      url: data.url,
      finalUrl: data.finalUrl,
      title: data.title,
      httpStatus: data.httpStatus,
      consoleErrors: data.consoleErrors || [],
      interactiveElements: (data.outline || []).length,
      outline: (data.outline || []).slice(0, 60),
      ariaSnapshot: truncate(data.ariaSnapshot || JSON.stringify(data.a11yTree || ''), 6000),
      probePackage: data.via,
      browserVia: data.browserVia || null,
      ...(data.browserVersion ? { browserVersion: data.browserVersion } : {}),
      ...(data.playwrightVersion ? { playwrightVersion: data.playwrightVersion } : {}),
      fullResult: probeDir ? relFrom(root, outPath) : null,
      note: 'browser-e2e 用例中的選擇器/斷言必須基於以上真實結構（優先 role + name），禁止憑空編寫。生成用例時按 browserVia 選擇 channel（chrome/msedge），檔頭 test.use({ trace: \'on\', video: \'on\', screenshot: \'on\' })。',
    });
  } finally {
    try { fs.rmSync(scriptPath, { force: true }); } catch {}
  }
}

// ---------- tool: record_triage ----------

async function recordTriageTool(args) {
  const root = resolveRoot(reqStr(args, 'root'));
  const ctx = getArchiveContext(root, optStr(args, 'archiveDir', ''));
  const runId = reqStr(args, 'runId');
  const classifications = reqArray(args, 'classifications');

  // runId 容錯：先列出歸檔內現有執行記錄，避免宿主盲猜重試。
  // 視線必須含磁碟 runs（route-reset 清引用、run_tests 寫回前進程被殺等都會造成「磁碟有、route 無」）——
  // 執行歷史的權威來源是磁碟（與 requireTriageForRerun/maybeCarryOverTriage 同一視線）；
  // 只認 route 引用會讓 disk-only 失敗 run 永遠無法歸因（重跑門禁與歸因入口互相鎖死）。
  const route = loadRoute(ctx.dir);
  const diskRunList = listDiskRuns(ctx.dir);
  const allRuns = [...new Set([...route.phases.flatMap((p) => (p.runs || []).map((r) => r.runId)), ...diskRunList.map((r) => r.runId)])];
  if (!allRuns.includes(runId)) {
    fail(
      'E_NOT_FOUND',
      `未找到 runId="${runId}"（歸檔內現有執行記錄: ${allRuns.slice(-10).join('、') || '無'}）。runId 形如 <階段>-<序號>（如 unit-01），可在 run_tests 響應或 get_route 摘要裡拿到。`
    );
  }

  const cleaned = classifications.map((c, i) => {
    if (!c || typeof c !== 'object') fail('E_INVALID_ARGS', `classifications[${i}] 必須是 object`);
    const caseId = reqStr(c, 'caseId');
    const classification = oneOf(reqStr(c, 'classification'), ['test-bug', 'code-bug', 'environment'], 'classification');
    let prio = c.priority;
    if (typeof prio === 'number' && prio >= 0 && prio <= 3) prio = `P${prio}`; // 數字 0-3 自愈為 P0-P3
    const priority =
      prio === undefined || prio === null || prio === ''
        ? null
        : oneOf(String(prio), ['P0', 'P1', 'P2', 'P3'], `classifications[${i}].priority`);
    return { caseId, classification, priority, note: optStr(c, 'note', '') };
  });

  const { resultPath, fingerprint } = saveTriage(ctx.dir, runId, { classifications: cleaned });

  // 同步到路線的 runs 引用（含失敗指紋，供重跑時識別同型失敗自動繼承歸因）
  for (const p of route.phases) {
    for (const run of p.runs || []) {
      if (run.runId === runId) run.triage = { classifications: cleaned, ...(fingerprint ? { fingerprint } : {}) };
    }
  }
  // disk-only run（route 引用遺失，如 run_tests 寫回前進程被殺）：補引用進所屬階段，
  // 讓 route.json 恢復自足（與 maybeCarryOverTriage 的引用回寫同一原則，歸檔不依賴重新掃盤才可見）
  if (!route.phases.some((p) => (p.runs || []).some((r) => r?.runId === runId))) {
    try {
      const { result: triagedResult } = findRunResultPath(ctx.dir, runId);
      const owner = route.phases.find((p) => p.id === triagedResult.phaseId);
      const diskRun = diskRunList.find((r) => r.runId === runId);
      if (owner && diskRun) {
        owner.runs = Array.isArray(owner.runs) ? owner.runs : [];
        if (!owner.runs.some((r) => r?.runId === runId)) {
          owner.runs.push(serializeRunRef({ ...diskRun, triage: triagedResult.triage }));
        }
      }
    } catch {
      // 引用回寫失敗不阻斷歸因：result.json 已帶 triage，磁碟合併仍可見
    }
  }
  route.updatedAt = new Date().toISOString();
  saveRoute(ctx.dir, route);
  appendEvent(ctx, 'triage', `${runId} 歸因 ${cleaned.length} 條`);

  return text({
    updated: true,
    runId,
    resultPath: relFrom(ctx.dir, resultPath),
    rule:
      'test-bug→修復用例後重跑；code-bug→update_phase(status="failed") 阻斷後續，且必須劃 priority（P0=阻斷：主流程不可用/安全漏洞/資料丟失；P1=嚴重：核心功能缺陷；P2=一般：次要功能/邊界；P3=輕微：體驗/建議）——code-bug 缺 priority 時 finalize_report 會拒絕出報告；' +
      'environment→修復環境後重跑（全部歸因 environment 時允許直接放行）。TestRoute 只測不修：修復由專案維護者完成，報告只給定位與修復方向。',
    nextActions: computeNextActions(route),
  });
}

// ---------- tool: snapshot_files ----------

async function snapshotFilesTool(args) {
  const root = resolveRoot(reqStr(args, 'root'));
  const ctx = getArchiveContext(root, optStr(args, 'archiveDir', ''));
  const phaseId = reqStr(args, 'phaseId');
  const files = reqArray(args, 'files');
  if (!ctx.manifest || !routeExists(ctx.dir)) {
    fail('E_NOT_FOUND', `歸檔中還沒有路線（${ROUTE_FILE}）。測試用例快照掛在階段下，請先 save_route。`);
  }
  const route = loadRoute(ctx.dir);
  // phaseId 容錯解析（大小寫/下劃線/唯一包含），報錯列出現有 ids
  const resolvedPhaseId = resolvePhaseId(route, phaseId);
  const written = snapshotFiles(ctx.dir, resolvedPhaseId, root, files);
  // 不回顯全量 from/to 對映（1:1 隨輸入膨脹）；樣例 5 條，全量在歸檔 testcases/<階段>/ 與事件流
  return text({
    snapshotCount: written.length,
    sample: written.slice(0, 5),
    ...(written.length > 5 ? { note: `全部 ${written.length} 個快照對映見歸檔 testcases/${resolvedPhaseId}/` } : {}),
  });
}

function routeExists(archiveDir) {
  return fileExists(path.join(archiveDir, ROUTE_FILE));
}

// ---------- tool: verify_archive ----------

// 歸檔自驗（只讀取證，不寫任何檔案、不加鎖）：manifest 事件連續性 + result.json 工具指紋 +
// 報告封章三方一致。用途：懷疑歸檔被手改 / 上一輪曾繞過工具時，以及 finalize 前主動自證。
// 詳見 server/integrity.js 與 CLI scripts/check-archive.mjs（MCP 離線時同款檢查）。
function verifyArchiveTool(args) {
  const root = resolveRoot(reqStr(args, 'root'));
  const ctx = getArchiveContext(root, optStr(args, 'archiveDir', ''));
  const report = verifyArchiveIntegrity(ctx.dir, { allowLegacy: optBool(args, 'allowLegacy', false) });
  return text({
    ...report,
    hint:
      report.verdict === 'TRUSTED'
        ? '歸檔自洽，未發現偽造痕跡。'
        : report.verdict === 'SUSPECT'
          ? '歸檔有疑點（未構成硬傷）：引用結論前先複核疑點項；確認全部 run 來自舊版工具可用 allowLegacy=true 複驗。'
          : 'TAMPERED：歸檔存在硬傷，整份作廢——不得引用其結論，也不得手寫補檔掩蓋；按缺口用工具重跑或重建歸檔。',
  });
}

// ---------- tool: skill_insights ----------

// 只讀編譯，零寫入、零狀態變更（不進 LOCKED_TOOLS）：finalize 時同款編譯隨封章寫 report/skill-insights.md，
// 本工具讓使用者在任何階段（含 finalize 前）對任意歸檔即時出自檢報告。markdown 直接作為 text 回傳。
function skillInsightsTool(args) {
  const root = resolveRoot(reqStr(args, 'root'));
  const archiveDir = resolveArchiveDir(root, optStr(args, 'archiveDir', ''));
  if (!archiveDir) fail('E_NOT_FOUND', `未找到歸檔目錄（root=${root}）——先 init_archive 建歸檔，或用 archiveDir 指定既有歸檔。`);
  // 自檢的輸入本身先過完整性：對被手改/被掏空的歸檔出「無缺陷」健康報告，是自檢最大的失信點。
  // 只警告不攔截（本工具是只讀觀察），但結論必須帶著完整性判定一起呈現。
  let integrityNote = '';
  try {
    const verdict = verifyArchiveIntegrity(archiveDir);
    if (verdict.verdict !== 'TRUSTED') {
      integrityNote =
        `> ⚠️ 歸檔完整性判定：${verdict.verdict}——本檔的資料來源可能已被破壞或手改，以下結論僅供參考，先查 verify_archive 的疑點清單。\n\n`;
    }
  } catch (e) {
    integrityNote = `> ⚠️ 完整性檢查無法執行（${String(e?.message || e).split('\n')[0]}）——以下結論僅供參考。\n\n`;
  }
  const { markdown, stats } = compileSkillInsights(archiveDir);
  return { content: [{ type: 'text', text: `${integrityNote}${markdown}\n\n（stats: ${JSON.stringify(stats)}）` }] };
}

// ---------- tool: finalize_report ----------

async function finalizeReportTool(args) {
  const root = resolveRoot(reqStr(args, 'root'));
  const ctx = getArchiveContext(root, optStr(args, 'archiveDir', ''));
  if (!routeExists(ctx.dir)) fail('E_NOT_FOUND', `歸檔中還沒有路線，無法生成報告。`);
  // 封章門禁：TAMPERED 歸檔拒絕封章——帶傷的 "completed" 會把汙染洗白成可信結論。
  // SUSPECT 放行（舊版工具產出的歸檔只是疑點，不是硬傷），由 get_route 常駐紅牌提示覆核。
  const integrity = verifyArchiveIntegrity(ctx.dir);
  if (integrity.verdict === 'TAMPERED') {
    fail(
      'E_GATE',
      `歸檔自驗 TAMPERED（硬傷 ${integrity.fails.length} 條），拒絕生成最終報告——帶傷封章會把汙染洗白成"completed"。硬傷摘要:\n` +
        integrity.fails
          .slice(0, 5)
          .map((f) => `- [${f.area}${f.subject ? '/' + f.subject : ''}] ${truncate(f.message, 140)}`)
          .join('\n') +
        (integrity.fails.length > 5 ? `\n（其餘 ${integrity.fails.length - 5} 條用 testroute_verify_archive 檢視）` : '') +
        '\n處理：執行記錄缺失/事件流被手改無法原位修復——init_archive 重建歸檔（殘骸會被就地重置複用，舊檔案備份留證）後按路線重跑；嚴禁手寫 result.json/route.json/manifest.json 補檔。'
    );
  }
  const acknowledgeTestFileChanges = optBool(args, 'acknowledgeTestFileChanges', false);
  const acknowledgeStrayFiles = optBool(args, 'acknowledgeStrayFiles', false);
  // 重出支援：已帶封章錨點的歸檔再 finalize = 重新生成報告並重新封章（新 sha + 新 finalize 事件，
  // 舊事件留在時間線）。用途：報告版面/連結修復後重出、無痕收尾清理後翻牌「已清理」、或歸檔產物
  // 被誤刪後重建——無需也不應手改 md。
  const prevReport = loadRoute(ctx.dir)?.report?.sha256 || null;
  const { reportPath, htmlPath, outcome, route, changesBlock, cleaned, strayScan } = finalizeReport(ctx.dir, {
    acknowledgeTestFileChanges,
    acknowledgeStrayFiles,
  });
  const regenerated = Boolean(prevReport) && prevReport !== route.report?.sha256;
  return text({
    ...(regenerated ? { regenerated: true, prevSealSha256: prevReport } : {}),
    reportPath: relFrom(ctx.dir, reportPath),
    ...(htmlPath ? { htmlReportPath: relFrom(ctx.dir, htmlPath) } : {}),
    archiveDir: ctx.dir,
    outcome,
    changesBlock,
    ...(strayScan
      ? {
          strayScan: {
            baselineSource: strayScan.baselineSource,
            suspects: strayScan.suspects.length,
            ...(strayScan.acknowledged ? { acknowledged: strayScan.acknowledged } : {}),
            ...(strayScan.others?.length ? { othersNewFilesAdvisory: strayScan.others.map((o) => o.path) } : {}),
          },
        }
      : {}),
    ...(cleaned?.removed?.length ? { cleanedWorktmp: { removed: cleaned.removed, note: '歸檔根目錄散檔與 worktmp/ 臨時檔已在 finalize 時清理（會話中間產物，不入證據鏈）' } } : {}),
    summary: {
      phases: route.phases.map((p) => ({ id: p.id, status: p.status, runs: p.runs?.length || 0 })),
      totalRuns: route.phases.reduce((n, p) => n + (p.runs?.length || 0), 0),
    },
    hint:
      '歸檔完成。向用戶展示 report/00-總覽.md（執行摘要、結論與文件目錄；閱讀用伴生副本 report/final-report.html 已同目錄生成——左側目錄可點擊跳轉各分冊與章節，瀏覽器開啟即可）、' +
      '缺陷詳情分冊 report/02-缺陷詳情.md（P0 缺陷必須置頂明示）、失敗歸因、復現指南；全量用例清單按階段分冊於 report/cases/<階段id>.md（通過與失敗都寫明做法/復現/證據）。' +
      (regenerated
        ? '本次是**重出報告**（該歸檔此前已封章，本次重新生成並重新封章，新舊 sha 見響應）——報告有問題應重出而不是手改 md（手改 = 封章碎）。'
        : '') +
      '瀏覽器證據的播放方式要向用戶說明：trace.zip 拖進 https://trace.playwright.dev 逐步重播（瀏覽器端渲染不上傳；離線 npx playwright show-trace <路徑>），video.webm 直接拖進瀏覽器播放。' +
      '最終答覆必須原樣引用 changesBlock（「本次對專案的改動與解除安裝說明」），告知使用者本次安裝了什麼、如何解除安裝。' +
      (cleaned?.removed?.length ? `本次 finalize 清理了 ${cleaned.removed.length} 個臨時檔（cleanedWorktmp.removed 全量清單），如實向用戶提及。` : '') +
      (strayScan?.others?.length
        ? `殘留掃描另有 ${strayScan.others.length} 個非產物類新檔（strayScan.othersNewFilesAdvisory，僅提醒不攔）：${strayScan.others.map((o) => o.path).join('、')}——逐檔核對：agent 臨場除錯產物（診斷 dump/日誌等）用 testroute_stray_files 收編或刪除，不得遺留專案根；使用者並行操作的向用戶說明。`
        : '') +
      'TestRoute 只測不修：向用戶交付的是缺陷清單與修復方向，不要提議由你動手修復。',
  });
}

// ---------- tool: provision_deps ----------

async function provisionDepsTool(args) {
  const root = resolveRoot(reqStr(args, 'root'));
  const ctx = getArchiveContext(root, optStr(args, 'archiveDir', ''));
  const packages = args.packages !== undefined ? optArray(args, 'packages') : ['playwright'];
  const confirm = optBool(args, 'confirm', false);
  const purpose = optStr(args, 'purpose', '');
  const res = await provisionDeps(root, ctx.dir, { packages, confirm, purpose });
  if (res.status === 'installed' || res.status === 'ready') {
    appendEvent(ctx, 'provision', `${res.status}: ${(packages || []).join(', ')}`);
  }
  return text(res);
}

// ---------- tool: record_change ----------

async function recordChangeTool(args) {
  const root = resolveRoot(reqStr(args, 'root'));
  const ctx = getArchiveContext(root, optStr(args, 'archiveDir', ''));
  const changes = reqArray(args, 'changes');
  const cleaned = changes.map((c, i) => {
    if (!c || typeof c !== 'object') fail('E_INVALID_ARGS', `changes[${i}] 必須是 object`);
    const kind = oneOf(reqStr(c, 'kind'), ['created', 'modified', 'deleted'], `changes[${i}].kind`);
    return { path: reqStr(c, 'path'), kind, note: optStr(c, 'note', '') };
  });
  const total = recordModification(root, ctx.dir, cleaned);
  appendEvent(ctx, 'record-change', `${cleaned.length} 條改動記錄（累計 ${total}）`);
  return text({
    recorded: cleaned.length,
    totalRecorded: total,
    rule: '對專案原始碼的修改不會自動還原；這些記錄會出現在最終報告「對專案的改動與解除安裝說明」段。',
  });
}

// ---------- tool: stray_files ----------

async function strayFilesTool(args) {
  const root = resolveRoot(reqStr(args, 'root'));
  const ctx = getArchiveContext(root, optStr(args, 'archiveDir', ''));
  const action = oneOf(optStr(args, 'action', 'scan'), ['scan', 'relocate'], 'action');
  if (action === 'scan') {
    const manifest = readJson(path.join(ctx.dir, 'manifest.json')) || {};
    const scan = scanStrays(root, ctx.dir, { createdAt: manifest.createdAt });
    return text({
      action: 'scan',
      baselineSource: scan.baselineSource,
      suspects: scan.suspects,
      others: scan.others,
      rule:
        'suspects=本次測試新建的疑似測試產物（門禁對象：finalize 會攔）；others=其他新檔（僅提醒，可能係使用者並行操作）。' +
        (scan.baselineSource === 'created-at-fallback'
          ? '本歸檔無 init 基線（舊版引擎建立），掃描走「檔名模式 + mtime ≥ 歸檔建立時間」回退，只列疑似產物。'
          : '') +
        '收編用 action:"relocate" + files（相對 root 的路徑），檔案會搬進歸檔 strays/ 並留痕。',
    });
  }
  const files = reqArray(args, 'files');
  const { moved, pruned } = relocateStrays(root, ctx.dir, files);
  appendEvent(
    ctx,
    'stray-relocate',
    `殘留檔 ${moved.length} 個已收進歸檔 strays/${pruned ? `（空殼目錄剪除 ${pruned} 個）` : ''}`
  );
  return text({
    action: 'relocate',
    movedCount: moved.length,
    ...(pruned ? { prunedDirs: pruned } : {}),
    moved,
    rule: '檔案已從專案樹搬入歸檔（原相對路徑保留在 strays/ 下）；provision 臺賬已記錄（changesBlock 會呈現）。再次 finalize 即可通過殘留門禁。',
  });
}

// ---------- tool: cleanup_residue（無痕收尾，v0.8.5） ----------

// CLEANUP_RESULT 契約：清理腳本 stdout 輸出結果行（JSON），remaining=復掃標記命中數（0=無痕）。
// 引擎只認這一行做判定——腳本內部怎麼刪（按標記 DELETE / drop 測試庫）是 agent 按專案棧決定的事。
function parseCleanupResult(stdout) {
  const hits = [...String(stdout || '').matchAll(/CLEANUP_RESULT\s*(\{[^\n]*\})/g)];
  if (!hits.length) return null;
  try {
    const parsed = JSON.parse(hits[hits.length - 1][1]);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

async function cleanupResidueTool(args) {
  const root = resolveRoot(reqStr(args, 'root'));
  const ctx = getArchiveContext(root, optStr(args, 'archiveDir', ''));
  const command = reqStr(args, 'command');
  const confirm = optBool(args, 'confirm', false);
  if (!ctx.manifest || !routeExists(ctx.dir)) {
    fail('E_NOT_FOUND', `歸檔中還沒有路線（${ROUTE_FILE}）。清理掛在路線下，請先 save_route。`);
  }
  const route = loadRoute(ctx.dir);
  if (route.residueCleanup !== true) {
    fail(
      'E_GATE',
      '路線未啟用 residueCleanup（無痕收尾）——批准摘要未授權自動清理業務數據，引擎不刪。' +
        '要啟用：向用戶說明後以 action:"approve" 重新提交路線（帶 residueCleanup:true）重新批准。'
    );
  }
  // 沙箱-only：清理腳本只許放歸檔 sandbox/ 內——隨歸檔留痕、可審計刪了什麼
  const sandboxAbs = sandboxDirOf(ctx.dir);
  const sandboxRel = toPosix(relFrom(root, sandboxAbs));
  const variants = [sandboxAbs, toPosix(sandboxAbs), sandboxRel, sandboxRel.split('/').join('\\')].map((v) => v.toLowerCase());
  if (!variants.some((v) => String(command).toLowerCase().includes(v))) {
    fail(
      'E_GATE',
      `清理命令須指向歸檔沙箱內的腳本（沙箱-only，隨歸檔留痕可審計）。沙箱目錄 = ${sandboxRel}\n` +
        `把清理腳本寫進 sandbox/_cleanup/（按專案棧：pymongo 按 testroute 標記刪 / drop 測試庫），再以相對 root 的路徑呼叫。`
    );
  }
  // 執行（shell；特殊引數寫進腳本而非命令列，避開轉義事故）。
  // TESTROUTE_CLEANUP_APPLY 由引擎控制（'1'=真刪 / '0'=dry-run）——腳本以此區分模式，
  // 引擎不靠命令列旗標（腳本忘了讀旗標會把投影當真刪，復掃就失去意義）。
  const res = spawnSync(String(command), {
    cwd: root,
    shell: true,
    encoding: 'utf8',
    timeout: 120000,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, TESTROUTE_CLEANUP_APPLY: confirm ? '1' : '0' },
  });
  const stdoutTail = String(res.stdout || '').slice(-2000);
  const stderrTail = String(res.stderr || '').slice(-1000);
  const parsed = parseCleanupResult(res.stdout);
  if (!confirm) {
    return text({
      action: 'dry-run',
      exitCode: res.status,
      result: parsed,
      stdoutTail,
      ...(stderrTail ? { stderrTail } : {}),
      rule:
        'dry-run：未刪任何東西、未落帳。核對 result.deleted 與 08-測試殘留 分冊的申報一致後，' +
        '再以同 command + confirm=true 真刪；復掃 remaining=0 才算無痕（finalize 無痕門禁據此放行）。',
    });
  }
  const clean = res.status === 0 && !!parsed && Number(parsed.remaining) === 0;
  const record = {
    schemaVersion: 1,
    at: new Date().toISOString(),
    command: String(command),
    apply: confirm,
    exitCode: res.status,
    stdoutTail,
    ...(stderrTail ? { stderrTail } : {}),
    result: parsed,
    clean,
  };
  ensureDir(path.join(ctx.dir, 'diagnostics'));
  writeJson(path.join(ctx.dir, 'diagnostics', 'residue-cleanup.json'), record);
  appendEvent(
    ctx,
    'residue-cleanup',
    `殘留清理${clean ? '（復掃 0 命中，無痕）' : parsed ? `（復掃 ${parsed.remaining} 命中）` : `（exit=${res.status}，無 CLEANUP_RESULT 行）`}`
  );
  return text({
    action: 'apply',
    clean,
    resultPath: toPosix(relFrom(ctx.dir, path.join(ctx.dir, 'diagnostics', 'residue-cleanup.json'))),
    result: parsed,
    ...(clean ? {} : { warning: '復掃未歸零或腳本失敗——finalize 無痕門禁會攔；查 stdoutTail 定位殘留來源。' }),
    rule: '已刪除並落帳（diagnostics/residue-cleanup.json）。收尾：finalize_report 出報告（08 分冊帶清理狀態）。',
  });
}

// ---------- 登入檔 ----------

const str = (description) => ({ type: 'string', description });
const arr = (description) => ({ type: 'array', items: { type: 'string' }, description });

export const TOOL_DEFS = [
  {
    name: 'testroute_scan_project',
    description: '掃描目標專案，生成專案地圖：技術棧、測試框架、現有測試分佈、原始碼佈局、環境就緒探針。規劃測試路線前必調。',
    inputSchema: {
      type: 'object',
      properties: {
        root: str('目標專案根目錄（絕對路徑）'),
        archiveDir: str('可選：歸檔目錄名或絕對路徑，預設用最新歸檔；地圖會寫入其中的 project-map.json'),
      },
      required: ['root'],
    },
    handler: scanProjectTool,
  },
  {
    name: 'testroute_init_archive',
    description:
      '建立帶時間戳的標準化歸檔目錄（固定結構 + manifest）。開始一次測試任務前必調。' +
      '對最新歸檔按狀態分流：空殼（零事件零路線）冪等複用不新建；殘骸（零執行記錄但有孤兒 run 事件/幽靈 route 引用/未知事件型別/manifest 損壞）就地重置複用——舊 manifest/route 備份為 *-residual-*.json 留證；' +
      '純草稿殘留或已有執行記錄/最終報告則另開新歸檔並在響應帶 forkedFrom（舊歸檔名 + 自驗結論）。一次測試始終對應一個歸檔，響應裡的 reused/huskReset/forkedFrom 段務必讀後再行動。',
    inputSchema: {
      type: 'object',
      properties: {
        root: str('目標專案根目錄'),
        label: str('可選：歸檔名附加標籤（如 feat-login）'),
        gitignore: { type: 'boolean', description: '可選：將 test-archives/ 追加到專案 .gitignore' },
      },
      required: ['root'],
    },
    handler: initArchiveTool,
  },
  {
    name: 'testroute_save_route',
    description:
      '校驗並儲存測試路線 route.json（自動規範化階段 id；安全段缺口自動補齊僅 scope=full：無安全段補 sca+secrets，API 專案可發包時補 dast 內建探測器；組合/單獨模式嚴格按所選階段，不自動注入）。route.userRequest 必填：使用者對本次測試請求的原話（逐字引用，不改寫、不概括）——批准摘要必須以「使用者原話」開頭並做範圍對照（使用者要什麼/路線覆蓋什麼/多出的部分為什麼），最終報告頭部原樣引用。action="approve" 表示使用者已批准路線（人工檢查點，不可跳過）；已批准路線不可 save 覆蓋——任何改動（含豁免/增刪階段/改命令）須先向使用者說明並獲確認，再 action="approve" 重新提交重新評審；終態路線（completed/aborted/abandoned）不可改，複用須 resetRoute=true。三種模式：scope 預設 "full"=全量（專家級強制集：條件適用的階段缺一 approve 即 E_GATE 硬攔，響應帶 fullFlowBaseline 逐項對照）；組合/單獨=顯式 scope="targeted" + scopeReason，嚴格按所選階段執行（不追加深度基線/安全段/建議），可用 route.preset 預裝套裝（smoke/api/security/frontend/performance/regression）讓工具按 ROUTE_SUITES 補齊成員骨架（響應 suiteExpanded），或直接在 phases 自由點名階段。逐項豁免用 route.fullFlowWaiver（[{phase, reason}] 留痕，須先向使用者確認；僅 scope=full 需要）；覆蓋豁免用 route.coverageWaiver（[{endpoint|page, reason}]）。依賴審批前置：響應帶 provisionPlan（按路線執行器自動推導，如 browser-e2e → playwright npm 包）——批准摘要必須逐項列出，使用者批准路線=批准該計劃；執行中 provision_deps 對計劃內依賴返回 preConsented=true 不再發問，計劃外依賴才徵詢。前端專案且 scope=full 另帶 browserE2eFlowBaseline（盤點推導的必測業務流清單：登入登出/每模組 UI CRUD/表單錯誤態）——批准摘要逐條列出，用例標題帶 @flow:<id> 標籤，passed 時逐項對賬。',
    inputSchema: {
      type: 'object',
      properties: {
        root: str('目標專案根目錄'),
        archiveDir: str('可選：歸檔目錄，預設用最新歸檔'),
        action: str('可選：save（儲存草稿，預設）| approve（使用者已批准）'),
        route: {
          type: 'object',
          description: '路線物件：{ schemaVersion:1, mode, status, userRequest:"使用者請求原話（逐字引用，必填）", project:{name,techStack?}, phases:[{id,kind,executor?,command?,paths?,config?,onFailure?,status,notes?}], coverageWaiver?: [{endpoint?|page?, reason}] }',
        },
      },
      required: ['root', 'route'],
    },
    handler: saveRouteTool,
  },
  {
    name: 'testroute_get_route',
    description: '讀取路線階段狀態與 nextActions（預設返回緊湊摘要，不內聯 route.json；除錯才傳 detail:"full"）。',
    inputSchema: {
      type: 'object',
      properties: {
        root: str('目標專案根目錄'),
        archiveDir: str('可選：歸檔目錄，預設用最新歸檔'),
        detail: str('可選：summary（預設，返回階段狀態緊湊摘要）| full（內聯 route.json 全文，僅除錯時用）'),
      },
      required: ['root'],
    },
    handler: getRouteTool,
  },
  {
    name: 'testroute_update_phase',
    description: '更新階段狀態（狀態機強制門禁：序列推進、execute 階段須先跑測試才能 passed、失敗按 onFailure 傳播 block/ask/continue）。scope=full 時 browser-e2e 另有深度門禁：最低流程級用例數（≥max(4, ceil(頁面盤點數/4), 流程基線數)）+ 必測業務流逐項對賬——每條用例標題帶 "@flow:<id>" 標籤（清單見 save_route 響應的 browserE2eFlowBaseline：auth/crud-<module>/form-error），缺流補用例或 fullFlowWaiver 留痕。generic 執行器另有用例級結果門禁：最近一次 run 解析不出任何具名用例（只有 exit code / "Total:" 彙總行）不可 passed——沙箱指令碼逐用例寫 TESTROUTE_RESULTS_FILE（{name, status, message?} JSON 陣列）或輸出 "PASS | 用例名"/"FAIL | 用例名" 行後重跑。',
    inputSchema: {
      type: 'object',
      properties: {
        root: str('目標專案根目錄'),
        archiveDir: str('可選：歸檔目錄，預設用最新歸檔'),
        phaseId: str('階段 id'),
        status: str('pending | in-progress | awaiting-approval | passed | failed | blocked | skipped'),
        reason: str('skipped/failed/blocked 時的原因（skipped 必填）'),
        notes: str('可選：備註 / 斷點續跑 checkpoint'),
        allowTestFileChanges: {
          type: 'boolean',
          description: '可選：確認專案自有測試指令碼的改動來自使用者本人（需先向使用者核實）。確認後重建只讀基線並放行 passed。預設 false',
        },
      },
      required: ['root', 'phaseId', 'status'],
    },
    handler: updatePhaseTool,
  },
  {
    name: 'testroute_read_changes',
    description: '讀取 git 工作區變更並分類（新增/修改/未跟蹤、是否測試檔案、是否原始碼），用於增量回歸規劃。非 git 倉庫時優雅降級。',
    inputSchema: {
      type: 'object',
      properties: { root: str('目標專案根目錄') },
      required: ['root'],
    },
    handler: readChangesTool,
  },
  {
    name: 'testroute_suggest_focus',
    description:
      '點範圍推薦（半自動 focus 第一步）：把 git 工作區變更（含 untracked 新檔/新目錄）映射到受影響的 API 端點、模組與前端頁面，產出可直接寫進 route.focus 的建議（modules/pages 維度 + suggestedEndpoints 明細）。映射基於現場掃描（untracked 新功能檔才看得到）。規劃「只測我新加的功能」類任務時，先跑本工具、把推薦帶進批准摘要給使用者確認/增刪，再寫 route.focus（reason 必填）+ scope="targeted"。非 git 倉庫時優雅降級，提示人工指定。',
    inputSchema: {
      type: 'object',
      properties: { root: str('目標專案根目錄') },
      required: ['root'],
    },
    handler: suggestFocusTool,
  },
  {
    name: 'testroute_run_tests',
    description:
      '執行指定階段的測試，產出 TestResult 存入歸檔（git 錨點、可選覆蓋率、flaky 復跑）。門禁：路線 approved、階段 in-progress、失敗 run 已歸因；沙箱-only——paths/command 只許指向沙箱內用例，專案自有測試只讀不執行。',
    inputSchema: {
      type: 'object',
      properties: {
        root: str('目標專案根目錄'),
        archiveDir: str('可選：歸檔目錄，預設用最新歸檔'),
        phaseId: str('階段 id（kind 必須為 execute）'),
        executor: str('可選：vitest | jest | pytest | generic | health | sca | e2e | playwright | secrets | security-probe（dast 內建動態安全探測，讀階段 config.baseUrl/token），預設用階段定義'),
        command: str('可選：命令列覆蓋（generic 必填；vitest/jest/pytest 可覆蓋以啟用覆蓋率等，如 "npx vitest run --coverage"）'),
        paths: arr('可選：測試路徑/glob（必須指向沙箱內用例），預設用階段定義；支援 file::selector 用例級單點語法（如 sandbox/api/test_x.py::test_login_ok——pytest 直傳多個；jest/vitest 單個翻譯成 -t；顯式帶 paths 即局部 run，不作為 passed 收口依據，除錯後補一輪全量）'),
        rerunFailed: { type: 'boolean', description: '可選：只重跑上一輪 run 的失敗用例（自動組 file::selector / jest -t 名稱交替模式；pytest/jest/vitest 支援）。失敗 >30 條拒絕（系統性失敗請全量重跑逐條歸因）。屬局部 run，passed 收口仍須補一輪全量。預設 false' },
        targets: arr('可選：health 連通性目標（http(s) URL），預設用階段定義'),
        steps: {
          type: 'array',
          items: { type: 'object' },
          description: '可選：executor=e2e 的宣告式 HTTP 步驟，預設用階段定義',
        },
        retryFailedOnce: { type: 'boolean', description: '可選：易抖動階段防 flaky。playwright 階段：命令注入原生 --retries=1（只重跑失敗用例，flaky 由報告標記）；其他執行器：失敗後整輪復跑一次，復跑通過的用例標 flaky；失敗以限流（HTTP 429）為主導時跳過自動復跑（限流窗口內復跑注定全敗，響應 retry.skippedReason="rate-limit"，按 environment 歸因等窗口後重跑）。預設 false' },
        evidence: { type: 'string', enum: ['full', 'trace', 'off'], description: '可選（playwright 階段）：證據鏈檔位，預設 full——工具強制注入證據 config（use.trace/video/screenshot=on）並給命令補 --trace on/--output；trace=video 關（ffmpeg 缺失降級用）；off=完全不要證據，僅當 .testfile/使用者明寫不用時才允許' },
        evidenceReason: { type: 'string', description: 'evidence≠full 時必填：引用 .testfile/使用者的明寫要求或 ffmpeg 缺失等依據，理由留痕進 run 記錄與最終報告' },
        reuseLastRun: { type: 'boolean', description: '可選（playwright 階段）：不執行測試，沿用上一輪 run 的報告與附件按本次 evidence 設定重新核驗證據門禁並落一筆新 run 記錄——僅證據等級需重新蓋章（如 video 不達標轉 trace）時用，免整輪重跑。需上一輪已解析（parseStatus=parsed），evidence≠full 仍必填 evidenceReason' },
        coverage: { type: 'boolean', description: '可選：顯式開啟覆蓋率解析（預設關閉）。開啟後目標專案須已產出 LCOV；建議讓測試框架把覆蓋率輸出到沙箱內（如 vitest --coverage.reportsDirectory "<sandboxDir>/coverage"），隨歸檔一起清理' },
        coverageFile: str('可選：LCOV 覆蓋率檔案（相對 root 或絕對路徑）；需 coverage=true，預設自動探測 coverage/lcov.info 與 coverage.lcov。建議指向沙箱內輸出的覆蓋率檔案（產物隨歸檔清理）'),
        timeoutMs: { type: 'number', description: '可選：超時毫秒，預設 300000（最低 5000，低於此值秒拒——0.9s 被殺整輪作廢的真實事故）。矩陣類階段（多檔案全量跑）請按上一輪實際耗時估：上輪 ≥ 預算 70% 時工具會提示調大；超時整輪作廢（0 用例入檔）' },
        retrySameFingerprintReason: { type: 'string', description: '可選：連續 ≥3 輪完全相同的失敗（同指紋）後的逃生口——必須給出具體理由（如"已修復，重驗一次"），理由留痕進事件流。換命令/換指令碼重試會直接放行，無需此引數；同命令復跑同指紋第 3 輪起必須帶它' },
        pythonBin: str('可選：pytest 用的直譯器，預設自動探測'),
      },
      required: ['root', 'phaseId'],
    },
    handler: runTestsTool,
  },
  {
    name: 'testroute_browser_probe',
    description: '瀏覽器探針：playwright 無頭開啟頁面，匯出標題/控制台錯誤/互動元素大綱/aria 快照。browser-e2e 生成用例前必調——選擇器必須來自探針結果，禁止憑空編寫。',
    inputSchema: {
      type: 'object',
      properties: {
        root: str('目標專案根目錄（playwright 從這裡的 node_modules 解析）'),
        url: str('要開啟的頁面 http(s) 絕對地址'),
        archiveDir: str('可選：歸檔目錄，預設用最新歸檔；完整探針結果寫入其 probes/ 下'),
        timeoutMs: { type: 'number', description: '可選：整體超時毫秒，預設 60000' },
      },
      required: ['root', 'url'],
    },
    handler: browserProbeTool,
  },
  {
    name: 'testroute_record_triage',
    description: '記錄失敗歸因與缺陷優先順序：test-bug（修用例）/ code-bug（被測程式碼缺陷，必劃 P0–P3，缺級時 finalize 拒絕出報告）/ environment（修環境）。',
    inputSchema: {
      type: 'object',
      properties: {
        root: str('目標專案根目錄'),
        archiveDir: str('可選：歸檔目錄，預設用最新歸檔'),
        runId: str('執行記錄 id（如 unit-01）'),
        classifications: {
          type: 'array',
          description: '[{ caseId, classification: test-bug|code-bug|environment, priority?: P0|P1|P2|P3, note? }]；generic 執行器無用例 id 時 caseId 用 "run"',
          items: {
            type: 'object',
            properties: {
              caseId: str('用例 id，generic 執行器用 "run"'),
              classification: str('test-bug | code-bug | environment'),
              priority: str('code-bug 必填：P0=阻斷（主流程不可用/安全漏洞/資料丟失）| P1=嚴重（核心功能缺陷）| P2=一般（次要功能/邊界）| P3=輕微（體驗/建議）'),
              note: str('可選：歸因說明（code-bug 建議寫清復現路徑與修復方向）'),
            },
            required: ['caseId', 'classification'],
          },
        },
      },
      required: ['root', 'runId', 'classifications'],
    },
    handler: recordTriageTool,
  },
  {
    name: 'testroute_snapshot_files',
    description: '把專案裡生成的測試用例檔案快照進歸檔（按階段分組），供評審與二次分析。',
    inputSchema: {
      type: 'object',
      properties: {
        root: str('目標專案根目錄'),
        archiveDir: str('可選：歸檔目錄，預設用最新歸檔'),
        phaseId: str('階段 id'),
        files: arr('要快照的檔案相對路徑列表'),
      },
      required: ['root', 'phaseId', 'files'],
    },
    handler: snapshotFilesTool,
  },
  {
    name: 'testroute_finalize_report',
    description:
      '彙總路線、執行記錄與 triage，生成 report/ 分冊報告（入口 00-總覽.md；含改動與解除安裝說明、缺陷 P0–P3 分級；用例清單按階段分冊於 cases/；引用到的截圖自包含進 report/assets/）。任務收尾必調；草稿路線 finalize 標記 abandoned；同時自動清理歸檔根目錄的會話臨時檔（worktmp）。**已完成歸檔可重複呼叫 = 重出報告**（重新生成＋重新封章，響應帶 regenerated:true 與新舊 sha）——報告有誤/截圖連結失效時重出，嚴禁手改 md（封章碎）。門禁：code-bug 缺優先順序、API 覆蓋矩陣有缺口（按路線實際包含的階段要求維度：scope=full 時 functional 恆攔、negative/boundary/authz 在對應階段存在且未跳過時攔；scope=targeted（組合/單獨）時各維度僅在對應階段被選且未跳過時要求——嚴格按所選）、頁面覆蓋有缺口（有 browser-e2e 且盤點 ≥5 頁時攔）——個別端點/頁面確實測不了走 route.coverageWaiver 逐項留痕。scope=full 的報告另含「全流程完整性對照」段：強制集逐項對賬（納入/跳過/豁免/缺失無處遁形）；scope=targeted 的報告頭部帶本次範圍說明（preset 套裝名或所選階段清單）。',
    inputSchema: {
      type: 'object',
      properties: {
        root: str('目標專案根目錄'),
        archiveDir: str('可選：歸檔目錄，預設用最新歸檔'),
        acknowledgeTestFileChanges: {
          type: 'boolean',
          description: '可選：確認專案自有測試指令碼的改動來自使用者本人（需先向使用者核實）。確認後重建只讀基線並出報告。預設 false',
        },
      },
      required: ['root'],
    },
    handler: finalizeReportTool,
  },
  {
    name: 'testroute_provision_deps',
    description: '為被測專案安裝測試依賴（預設 playwright），帶同意檢查點：不帶 confirm 返回安裝計劃，使用者同意後 confirm=true 執行；已就緒則直接 ready。響應帶 preConsented：true=該依賴已隨路線批准（route.provisionPlan，批准摘要已徵得使用者同意）——展示計劃留痕後直接 confirm=true，不再發問；false=計劃外依賴，須先向使用者徵得同意。瀏覽器按「編輯器內建（CDP 附著）> 系統 Chrome/Edge > chromium 快取 > 下載（永遠最後）」優先順序獲取，不隨包下載。安裝記入 provision.json 臺賬。',
    inputSchema: {
      type: 'object',
      properties: {
        root: str('目標專案根目錄'),
        archiveDir: str('可選：歸檔目錄，預設用最新歸檔'),
        packages: { type: 'array', items: { type: 'string' }, description: '可選：要安裝的 npm 包，預設 ["playwright"]（瀏覽器按「編輯器內建 CDP > 系統 Chrome/Edge > chromium 快取」複用，三層全無才在計劃裡出現 npx playwright install chromium，且須使用者 confirm）' },
        purpose: str('可選：安裝用途說明（寫入臺賬與報告）'),
        confirm: { type: 'boolean', description: '使用者已同意安裝時傳 true。首次呼叫不要傳，先拿 plan 徵求使用者同意' },
      },
      required: ['root'],
    },
    handler: provisionDepsTool,
  },
  {
    name: 'testroute_record_change',
    description: '登記對被測專案檔案的實際改動（created/modified/deleted），進最終報告的改動與解除安裝說明段。正常應為空（用例在沙箱內不計入）；一旦改動專案檔案必須逐檔案如實登記。',
    inputSchema: {
      type: 'object',
      properties: {
        root: str('目標專案根目錄'),
        archiveDir: str('可選：歸檔目錄，預設用最新歸檔'),
        changes: {
          type: 'array',
          description: '[{ path: "相對路徑", kind: "created|modified|deleted", note?: "改動說明" }]',
          items: {
            type: 'object',
            properties: {
              path: str('檔案相對路徑'),
              kind: str('created | modified | deleted'),
              note: str('可選：改動說明（改了什麼、為什麼）'),
            },
            required: ['path', 'kind'],
          },
        },
      },
      required: ['root', 'changes'],
    },
    handler: recordChangeTool,
  },
  {
    name: 'testroute_stray_files',
    description:
      '殘留檔掃描與收編：找出本次測試在專案樹新建、散落在歸檔之外的檔案（截圖/trace/video/測試檔等），可一鍵搬進歸檔 strays/（臺賬留痕）。' +
      'finalize 有殘留硬門禁：suspects 非空會被 E_GATE 攔下，按報錯清單 relocate 收編；收尾自查或任何時候都可主動 scan。',
    inputSchema: {
      type: 'object',
      properties: {
        root: str('目標專案根目錄'),
        archiveDir: str('可選：歸檔目錄，預設用最新歸檔'),
        action: str('scan（預設，唯讀列出 suspects/others）| relocate（把 files 搬進歸檔 strays/）'),
        files: arr('relocate 必填：要收編的檔案清單（專案相對路徑，來自 scan 響應）'),
      },
      required: ['root'],
    },
    handler: strayFilesTool,
  },
  {
    name: 'testroute_cleanup_residue',
    description:
      '無痕收尾（v0.8.6：清理永遠在最後——finalize 報告封章之後執行，再 finalize_report 重出翻牌「已清理」）。' +
      '執行沙箱清理腳本，把測試建立的業務數據（DB 行/上傳檔/快取鍵——按 testroute 標記刪，或直接 drop 測試庫）清零。' +
      '兩段同意：先不帶 confirm 跑 dry-run（輸出將刪清單與復掃計數，與 08-測試殘留 分冊申報對賬），confirm=true 才真刪並落帳 diagnostics/residue-cleanup.json。' +
      '復掃 0 命中 = clean。清理腳本須輸出 CLEANUP_RESULT {"deleted":…,"remaining":N,"scanned":N} 結果行；' +
      '真刪/投影由環境變數 TESTROUTE_CLEANUP_APPLY 區分（引擎注入：真刪=1，dry-run=0），腳本必須以此變數決定是否真的刪除。' +
      '需路線 residueCleanup:true（批准摘要授權）。命令沙箱-only：腳本放 sandbox/_cleanup/。',
    inputSchema: {
      type: 'object',
      properties: {
        root: str('目標專案根目錄'),
        archiveDir: str('可選：歸檔目錄，預設用最新歸檔'),
        command: str('清理命令（相對 root；須指向 sandbox/ 內腳本，如 backend\\venv\\Scripts\\python.exe test-archives\\<id>\\sandbox\\_cleanup\\cleanup.py）'),
        confirm: { type: 'boolean', description: '第一遍不要傳（dry-run 只讀出計劃，TESTROUTE_CLEANUP_APPLY=0）；核對 dry-run 與 08 分冊申報一致後傳 true 真刪（TESTROUTE_CLEANUP_APPLY=1）' },
      },
      required: ['root', 'command'],
    },
    handler: cleanupResidueTool,
  },
  {
    name: 'testroute_verify_archive',
    description:
      '歸檔自驗（只讀取證）：核對 manifest 事件連續性（詞表/格式/時間戳/run 三方對賬/階段狀態機）、result.json 工具指紋（必填欄位 + env/command 簽名）、最終報告封章三方一致（report/ 分冊，歷史歸檔為單檔 final-report.md）。懷疑歸檔被手改或上一輪曾繞過工具時必調；finalize 前主動自證。verdict: TRUSTED | SUSPECT（有疑點）| TAMPERED（有硬傷，整份作廢）。',
    inputSchema: {
      type: 'object',
      properties: {
        root: str('目標專案根目錄'),
        archiveDir: str('可選：歸檔目錄，預設用最新歸檔'),
        allowLegacy: { type: 'boolean', description: '可選：全部 run 都缺工具簽名（env/command）時按舊版工具寬容（降為備註）。預設 false' },
      },
      required: ['root'],
    },
    handler: verifyArchiveTool,
  },
  {
    name: 'testroute_skill_insights',
    description:
      'skill 自檢（只讀，零寫入）：把歸檔內的工具側信號編譯成 markdown 病歷——①確認的 skill 缺陷（E_INTERNAL、報告找回 fallback、證據檔位重蓋章重跑，全部掛機器證據）；②待歸因信號（配置性重跑對、超時作廢、同指紋強制重跑、證據門禁未達標）；③agent 合規統計（報錯按碼計數，反覆出現 = 規則下沉引擎候選）。只觀察、不攔截任何門禁。可在任何階段對任意歸檔重跑；finalize 時同款編譯隨封章寫入 report/07-skill-insights.md。',
    inputSchema: {
      type: 'object',
      properties: {
        root: str('目標專案根目錄'),
        archiveDir: str('可選：歸檔目錄，預設用最新歸檔'),
      },
      required: ['root'],
    },
    handler: skillInsightsTool,
  },
];

export const TOOL_MAP = new Map(TOOL_DEFS.map((t) => [t.name, t]));

// 寫類工具在歸檔目錄上加 advisory 鎖：多編輯器各拉起 server 程式時防止同時寫同一歸檔。
const LOCKED_TOOLS = new Set([
  'testroute_init_archive',
  'testroute_scan_project',
  'testroute_save_route',
  'testroute_update_phase',
  'testroute_run_tests',
  'testroute_record_triage',
  'testroute_snapshot_files',
  'testroute_finalize_report',
  'testroute_browser_probe',
  'testroute_provision_deps',
  'testroute_record_change',
  'testroute_stray_files',
  'testroute_cleanup_residue',
]);

function lockDirFor(name, args) {
  if (!LOCKED_TOOLS.has(name) || !args?.root) return null;
  let root;
  try {
    root = path.resolve(String(args.root));
  } catch {
    return null;
  }
  if (!fs.existsSync(root)) return null;
  // init_archive 時歸檔還不存在，鎖在 test-archives/ 上；其餘鎖在具體歸檔上
  const dir =
    name === 'testroute_init_archive'
      ? archivesDir(root)
      : resolveArchiveDir(root, String(args.archiveDir || ''));
  return dir && fs.existsSync(dir) ? dir : null;
}

export async function callTool(name, args) {
  const tool = TOOL_MAP.get(name);
  if (!tool) {
    throw new ToolError('E_UNKNOWN_TOOL', `未知工具: ${name}（可用工具: ${TOOL_DEFS.map((t) => t.name).join('、')}）`);
  }
  const lockDir = lockDirFor(name, args);
  try {
    if (lockDir) return await withArchiveLock(lockDir, () => tool.handler(args || {}));
    return await tool.handler(args || {});
  } catch (e) {
    // 工具錯誤診斷留痕（best-effort 側車檔，見 diagnostics.js）：E_* 全量落檔是 skill 自檢的原料——
    // 門禁攔了誰、攔幾次、當時在跑什麼，過去只進 stderr 就消失，finalize 想回頭算帳都沒材料。
    // 此時 withArchiveLock 的 finally 已釋放，寫入在鎖外；appendFileSync + 吞錯兜底（單寫者假設）。
    if (e instanceof ToolError) {
      logToolErrorBestEffort({ tool: name, args, code: e.code, message: e.message });
      throw e;
    }
    // 完整堆疊進側車（前 6 幀，diagnostics.logToolErrorBestEffort）+ 伺服器 stderr；宿主上下文裡放堆疊
    // 仍是純浪費（不可操作且佔預算）。舊版只寫 stderr——使用者看不到 server stderr，「完整堆疊見
    // stderr」是診斷死胡同（真實事故：browser-e2e E_INTERNAL 無堆疊可查，只能盲找）。
    process.stderr.write(`[testroute] internal error: ${e?.stack || String(e)}\n`);
    const firstLine = String(e?.message || e).split('\n')[0];
    const wrapped = new ToolError('E_INTERNAL', `內部錯誤: ${firstLine}（堆疊前 6 幀見 diagnostics/tool-errors.jsonl）`);
    logToolErrorBestEffort({ tool: name, args, code: wrapped.code, message: wrapped.message, stack: e?.stack });
    throw wrapped;
  }
}

export { truncate };
