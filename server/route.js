// route.json 契約 + 階段狀態機。確定性門禁全部在工具層強制執行（不依賴 LLM 服從性）。
import path from 'node:path';
import fs from 'node:fs';
import { fail, truncate } from './validate.js';
import { readJson, writeJson, nowIso, winCommandSlashTokens, toPosix } from './paths.js';
import { verifyTestGate, acknowledgeTestGate, gateViolationError } from './testgate.js';
import { STAGE_CATALOG, knownStageIds } from './stages.js';
import { loadApiSurface, normalizeEndpoint } from './apimap.js';
import { detectFrontend, loadWebSurface, normalizePagePath } from './detect.js';
import { hasTrackedChanges } from './git.js';
import { failureFingerprint } from './result.js';
import { engineIdentity } from './version.js';
import { ENGINE_RETRY_GAP_MS, sandboxChangedBetween, projectChangedBetween, sandboxFingerprint } from './insights.js';

export const ROUTE_FILE = 'route.json';

export const ROUTE_MODES = ['generate-only', 'generate-and-execute'];
export const ROUTE_SCOPES = ['full', 'targeted'];
// 預設套裝（組合/單獨模式的便捷詞彙表）：使用者說「跑個安全套裝」→ LLM 規劃 scope="targeted" + route.preset，
// save_route 按表補齊缺失階段（suiteExpanded 留痕）。自由組合不需要 preset——直接在 phases 裡點名階段即可。
// canonical 唯一來源：套裝成員構成只在這裡定義，SKILL.md/檔案與這裡保持同源措辭。
export const ROUTE_SUITES = {
  smoke: ['connectivity', 'smoke'],
  api: ['api-functional', 'e2e', 'negative', 'boundary'],
  security: ['authz', 'sca', 'dast', 'secrets', 'business-logic'],
  frontend: ['browser-e2e', 'compatibility'],
  performance: ['load', 'stress', 'soak'],
  regression: ['regression'],
};
export const ROUTE_STATUSES = ['draft', 'approved', 'in-progress', 'completed', 'aborted', 'abandoned'];
export const PHASE_KINDS = ['planning', 'generate', 'execute', 'manual'];
export const EXECUTOR_IDS = ['vitest', 'jest', 'pytest', 'generic', 'health', 'sca', 'e2e', 'playwright', 'secrets', 'security-probe'];
export const E2E_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
export const PHASE_STATUSES = [
  'pending',
  'in-progress',
  'awaiting-approval',
  'passed',
  'failed',
  'blocked',
  'skipped',
];
export const ON_FAILURE = ['block', 'continue', 'ask', 'abort'];
export const TRIAGE_CLASSES = ['test-bug', 'code-bug', 'environment'];

const PHASE_ID_RE = /^[a-z][a-z0-9-]*$/;
const TERMINAL = new Set(['passed', 'failed', 'blocked', 'skipped']);

export function routePath(archiveDir) {
  return path.join(archiveDir, ROUTE_FILE);
}

export function loadRoute(archiveDir) {
  const p = routePath(archiveDir);
  const route = readJson(p);
  if (!route) {
    fail('E_NOT_FOUND', `未找到 route.json（${p}）。請先用 save_route 寫入測試路線。`);
  }
  // 歸檔完整性：route.status 必須是合法狀態機狀態——手改歸檔（如把 status 寫成 "passed"）
  // 會讓後續所有門禁建立在假狀態上，這裡直接拒絕讀出，報錯引導重建歸檔。
  if (!ROUTE_STATUSES.includes(route.status)) {
    fail(
      'E_GATE',
      `route.json 已被手改（status="${route.status}" 不是合法狀態：${ROUTE_STATUSES.join('/')}）。` +
        `手改歸檔/偽造狀態會讓全部門禁失效——歸檔不可信，請重建歸檔重跑；最終報告只能由 finalize_report 產出。`
    );
  }
  return route;
}

export function saveRoute(archiveDir, route) {
  return writeJson(routePath(archiveDir), route);
}

// ---------- 響應摘要（宿主上下文預算）----------
// route.json 全文只留在磁碟；返回給宿主 LLM 的永遠是緊湊摘要（get_route detail="full" 才內聯全文）。
export function summarizeRoute(route) {
  const phases = (route.phases || []).map((p) => {
    const runs = Array.isArray(p.runs) ? p.runs : [];
    const last = runs.length ? runs[runs.length - 1] : null;
    const row = {
      id: p.id,
      kind: p.kind,
      executor: p.executor || null,
      status: p.status,
      runs: runs.length,
    };
    if (last) {
      row.lastRun = {
        runId: last.runId,
        status: last.status,
        exitCode: last.exitCode,
        summary: last.summary
          ? {
              total: last.summary.total,
              passed: last.summary.passed,
              failed: last.summary.failed,
              skipped: last.summary.skipped,
            }
          : null,
        triaged: !!last.triage,
      };
    }
    if (last?.triage?.carriedFrom) row.lastRun.triageCarriedFrom = last.triage.carriedFrom;
    if (p.checkpoint) row.checkpoint = p.checkpoint;
    if (p.reason) row.reason = truncate(p.reason, 160);
    if (p.onFailure && p.onFailure !== 'block') row.onFailure = p.onFailure;
    return row;
  });
  return {
    mode: route.mode,
    status: route.status,
    scope: route.scope || null,
    userRequest: route.userRequest ? truncate(route.userRequest, 200) : null,
    engine: engineIdentity(),
    terminated: route.terminated || null,
    phaseCount: phases.length,
    phases,
  };
}

// coverage 只回 totals；檔案級明細在 runs/<id>/result.json 與 lcov 原始檔裡（報告從那裡取）。
export function summarizeCoverage(coverage) {
  if (!coverage || coverage.type !== 'lcov' || !coverage.totals) return coverage || null;
  const t = coverage.totals;
  return {
    type: coverage.type,
    source: coverage.source,
    files: t.files,
    totals: {
      linesPct: t.linesPct,
      functionsPct: t.functionsPct,
      branchesPct: t.branchesPct,
    },
  };
}

export function validateRoute(route) {
  const issues = [];
  const push = (s) => issues.push(s);
  if (!route || typeof route !== 'object' || Array.isArray(route)) {
    fail('E_INVALID_ROUTE', 'route 必須是 object');
  }
  if (route.schemaVersion !== 1) push('schemaVersion 必須為 1');
  if (!ROUTE_MODES.includes(route.mode)) {
    push(`mode 必須是 [${ROUTE_MODES.join(' | ')}] 之一`);
  }
  if (!ROUTE_STATUSES.includes(route.status)) {
    push(`status 必須是 [${ROUTE_STATUSES.join(' | ')}] 之一`);
  }
  if (!route.project || typeof route.project !== 'object') {
    push('project 必須是 object（至少含 name）');
  } else if (typeof route.project.name !== 'string' || !route.project.name.trim()) {
    push('project.name 必須是非空 string');
  }
  // 使用者原話（範圍對照錨）：不強制 scope 收窄，但強制「使用者怎麼說的」進歸檔——批准摘要與最終報告
  // 都以它做範圍對照，"使用者要 A+B、路線測了 12 個階段"這類擴張至少必須發生在使用者眼前。
  if (typeof route.userRequest !== 'string' || !route.userRequest.trim()) {
    push('userRequest 必填：使用者對本次測試請求的原話（逐字引用，不改寫、不概括、不翻譯）——批准摘要與最終報告以此做範圍對照');
  }

  const phases = route.phases;
  if (!Array.isArray(phases) || (phases.length === 0 && !ROUTE_SUITES[route.preset])) {
    // 預設套裝（route.preset）時允許空 phases——save_route 會按 ROUTE_SUITES 展開補齊（suiteExpanded）
    push('phases 必須是非空 array（階段按陣列順序執行；用預設套裝時可留空，save_route 按套裝展開）');
  } else {
    const seen = new Set();
    phases.forEach((p, i) => {
      const at = `phases[${i}]`;
      if (!p || typeof p !== 'object') {
        push(`${at} 必須是 object`);
        return;
      }
      if (typeof p.id !== 'string' || !PHASE_ID_RE.test(p.id)) {
        push(`${at}.id 必須匹配 /^[a-z][a-z0-9-]*$/（如 unit、smoke、env-check）`);
      } else if (seen.has(p.id)) {
        push(`${at}.id "${p.id}" 重複`);
        seen.add(p.id);
      } else {
        seen.add(p.id);
      }
      if (!PHASE_KINDS.includes(p.kind)) {
        push(`${at}.kind 必須是 [${PHASE_KINDS.join(' | ')}] 之一`);
      }
      if (!PHASE_STATUSES.includes(p.status)) {
        push(`${at}.status 必須是 [${PHASE_STATUSES.join(' | ')}] 之一`);
      }
      if (p.kind === 'manual') {
        if (p.executor) {
          push(`${at}.executor 在 kind="manual" 時不應設定（人工階段不由執行器跑）`);
        }
      }
      if (p.kind === 'execute') {
        if (!EXECUTOR_IDS.includes(p.executor)) {
          push(`${at}.executor 在 kind="execute" 時必須是 [${EXECUTOR_IDS.join(' | ')}] 之一`);
        }
        // 瀏覽器 E2E 階段必須由 playwright 執行器跑：真實瀏覽器執行 + 證據鏈（trace/video/截圖）
        // 由該執行器強制注入；executor="e2e" 是宣告式 HTTP 步驟，不產生瀏覽器證據
        if (typeof p.id === 'string' && /browser/i.test(p.id) && p.executor !== 'playwright') {
          push(
            `${at}.id 含 "browser"（瀏覽器 E2E 階段）必須用 executor="playwright"——` +
              'trace.zip/video.webm/逐步截圖證據鏈只有該執行器會強制注入；executor="e2e" 是宣告式 HTTP 步驟，沒有瀏覽器證據'
          );
        }
        if (p.executor === 'generic' && (typeof p.command !== 'string' || !p.command.trim())) {
          push(`${at}.command 在 executor="generic" 時必填（要執行的命令列）`);
        }
        // Windows 宿主：cmd.exe 把命令位置路徑的 / 解析為開關（如 backend/venv/Scripts/python.exe），
        // 0 用例直接失敗。規劃期就擋下逼改反斜線——歸檔命令保持可復現（複製進 cmd 即可跑）；
        // 引數位置（引號外後續 token）的 / 是開關/URL/測試路徑，不受限。執行時 run.js 另有歸一化兜底。
        if (process.platform === 'win32' && typeof p.command === 'string' && p.command.trim()) {
          const offenders = winCommandSlashTokens(p.command);
          if (offenders.length) {
            push(
              `${at}.command 命令位置不可用正斜線路徑（Windows cmd 把 / 當開關解析，會 0 用例失敗）：` +
                `${offenders.join('、')}——請改反斜線（如 backend\\venv\\Scripts\\python.exe 或 .\\sandbox\\<階段>\\run.mjs）；` +
                '引數內的 /（開關、URL、測試路徑）不受影響'
            );
          }
        }
        if (p.executor === 'health') {
          if (!Array.isArray(p.targets) || p.targets.length === 0) {
            push(`${at}.targets 在 executor="health" 時必填（http(s) URL 陣列）`);
          } else if (p.targets.some((t) => typeof t !== 'string' || !/^https?:\/\//i.test(t.trim()))) {
            push(`${at}.targets 必須是 http(s) URL 陣列`);
          }
        }
        if (p.executor === 'e2e') {
          const steps = p.steps;
          if (!Array.isArray(steps) || steps.length === 0) {
            push(`${at}.steps 在 executor="e2e" 時必填（宣告式 HTTP 步驟陣列，會寫進路線供批准評審）`);
          } else {
            steps.forEach((s, si) => {
              const sat = `${at}.steps[${si}]`;
              if (!s || typeof s !== 'object') {
                push(`${sat} 必須是 object`);
                return;
              }
              if (typeof s.name !== 'string' || !s.name.trim()) push(`${sat}.name 必填（非空 string）`);
              if (typeof s.url !== 'string' || !/^https?:\/\//i.test(s.url.trim())) {
                push(`${sat}.url 必須是 http(s) 絕對地址`);
              }
              if (s.method !== undefined && !E2E_METHODS.includes(String(s.method).toUpperCase())) {
                push(`${sat}.method 必須是 [${E2E_METHODS.join(' | ')}] 之一（預設 GET）`);
              }
              if (s.headers !== undefined && (typeof s.headers !== 'object' || s.headers === null || Array.isArray(s.headers))) {
                push(`${sat}.headers 必須是 object（字串鍵值）`);
              }
              if (s.expect?.status !== undefined && !Number.isInteger(s.expect.status)) {
                push(`${sat}.expect.status 必須是整數狀態碼`);
              }
              if (s.expect?.bodyContains !== undefined && typeof s.expect.bodyContains !== 'string') {
                push(`${sat}.expect.bodyContains 必須是 string`);
              }
              if (s.expect?.json !== undefined && (typeof s.expect.json !== 'object' || s.expect.json === null || Array.isArray(s.expect.json))) {
                push(`${sat}.expect.json 必須是 object（點路徑 → 期望值）`);
              }
              if (s.save !== undefined) {
                if (typeof s.save !== 'object' || s.save === null || Array.isArray(s.save)) {
                  push(`${sat}.save 必須是 object（變數名 → "json:點路徑" | status | body）`);
                } else if (Object.values(s.save).some((v) => typeof v !== 'string')) {
                  push(`${sat}.save 的取值描述必須是 string`);
                }
              }
            });
          }
        }
      }
      if (p.onFailure !== undefined && !ON_FAILURE.includes(p.onFailure)) {
        push(`${at}.onFailure 必須是 [${ON_FAILURE.join(' | ')}] 之一`);
      }
      if (p.paths !== undefined && !Array.isArray(p.paths)) {
        push(`${at}.paths 必須是 string array（測試檔案 glob 或目錄）`);
      }
      if (p.config !== undefined && (typeof p.config !== 'object' || p.config === null || Array.isArray(p.config))) {
        push(`${at}.config 必須是 object（執行器配置，如 dast 的 { baseUrl, token }）`);
      }
      if (p.runs !== undefined && !Array.isArray(p.runs)) {
        push(`${at}.runs 必須是 array`);
      }
    });
  }

  // 准入鏈路硬順序：connectivity 必須第一；smoke 必須先於其他 execute/generate 階段
  if (Array.isArray(phases) && phases.length > 0) {
    const ci = phases.findIndex((p) => p && p.id === 'connectivity');
    const si = phases.findIndex((p) => p && p.id === 'smoke');
    if (ci !== -1 && ci !== 0) {
      push('准入鏈路：connectivity 必須是第一個階段');
    }
    if (si !== -1) {
      if (ci !== -1 && ci > si) {
        push('准入鏈路：connectivity 必須先於 smoke');
      }
      const firstWork = phases.findIndex(
        (p) => p && (p.kind === 'execute' || p.kind === 'generate') && p.id !== 'connectivity' && p.id !== 'smoke'
      );
      if (firstWork !== -1 && firstWork < si) {
        push('准入鏈路：smoke 必須先於其他 execute/generate 階段（冒煙失敗則版本不可測）');
      }
    }
    // 准入失敗必須終止全鏈路：傳播預設是 block（見 updatePhase），connectivity 省略 onFailure 會把硬門禁弱化成普通阻斷
    const conn = phases.find((p) => p && p.id === 'connectivity');
    if (conn && conn.onFailure !== 'abort') {
      push('准入鏈路：connectivity 的 onFailure 必須顯式為 "abort"（連通性不通=服務不可用，須終止全鏈路；省略時傳播預設為 block）');
    }
  }

  if (route.specials !== undefined) {
    if (!Array.isArray(route.specials) || route.specials.some((s) => typeof s !== 'string')) {
      push('specials 必須是 string array（記錄本次開啟的專項開關，如 ["load","chaos","dast"]）');
    }
  }

  if (route.securityWaiver !== undefined) {
    const w = route.securityWaiver;
    if (!w || typeof w !== 'object' || Array.isArray(w) || typeof w.reason !== 'string' || !w.reason.trim()) {
      push('securityWaiver 必須是 object 且含非空 reason（記錄使用者明確放棄安全段的理由）');
    }
  }

  if (route.depthWaiver !== undefined) {
    const w = route.depthWaiver;
    if (!w || typeof w !== 'object' || Array.isArray(w) || typeof w.reason !== 'string' || !w.reason.trim()) {
      push('depthWaiver 必須是 object 且含非空 reason（記錄使用者明確裁剪深度基線階段的理由）');
    }
  }

  // 覆蓋豁免：finalize 覆蓋硬門禁的逃生閥。整專案豁免（depthWaiver/securityWaiver）粒度太粗——
  // 個別端點確實測不了（第三方代理端點、只讀賬號缺憑據）時逐端點/逐頁面留痕，報告如實標註。
  if (route.coverageWaiver !== undefined) {
    const w = route.coverageWaiver;
    if (!Array.isArray(w) || w.length === 0) {
      push('coverageWaiver 必須是非空 array（豁免項 { endpoint?, page?, reason }，逐端點/逐頁面留痕）');
    } else {
      w.forEach((item, i) => {
        const at = `coverageWaiver[${i}]`;
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          push(`${at} 必須是 object`);
          return;
        }
        const hasEndpoint = typeof item.endpoint === 'string' && item.endpoint.trim();
        const hasPage = typeof item.page === 'string' && item.page.trim();
        if (!hasEndpoint && !hasPage) {
          push(`${at} 必須含 endpoint（"METHOD /path"，路徑引數寫 {p}）或 page（頁面路徑）其一`);
        }
        // endpoint 豁免必須帶 method（"GET /api/x"）："api/x" 這種寫法在覆蓋矩陣裡對不上端點，
        // 等於沒豁免還讓人誤以為豁免了——缺 method 直接拒收。
        if (hasEndpoint && !/^[a-zA-Z]+\s+\//.test(item.endpoint.trim())) {
          push(`${at}.endpoint 必須寫 "METHOD /path"（如 "GET /api/users"，路徑引數寫 {p}）——缺 method 的寫法與覆蓋矩陣對不上，拒收`);
        }
        if (typeof item.reason !== 'string' || !item.reason.trim()) {
          push(`${at}.reason 必須是非空 string（豁免理由留痕，報告會原樣引用）`);
        }
      });
    }
  }

  // scope（全流程 vs 定向）：預設由 save_route 自動置 "full"——專家級齊全測試是本 skill 的預設契約，
  // 不依賴 LLM 自覺；"targeted"（單獨測某個階段/某類）是顯式選擇，必須留一句理由進歸檔。
  // 舊歸檔（無 scope 欄位）不回溯：全流程門禁只在 scope === "full" 時生效。
  if (route.scope !== undefined) {
    if (!ROUTE_SCOPES.includes(route.scope)) {
      push(`scope 必須是 [${ROUTE_SCOPES.join(' | ')}] 之一（預設 full；targeted=只測部分階段，須附 scopeReason 留痕）`);
    }
    if (route.scope === 'targeted' && (typeof route.scopeReason !== 'string' || !route.scopeReason.trim())) {
      push('scope="targeted"（只測部分階段）必須附非空 scopeReason（一句話說明為何不做全流程，進歸檔留痕）');
    }
  }

  // 點範圍（focus）：範圍軸——縮窄「測哪一塊」（模組/檔案/端點/頁面），與階段軸（scope）正交。
  // 僅 targeted 允許：full 的契約是全專案齊全測試，縮範圍與它衝突（要麼 full 全專案、要麼 targeted+focus）。
  if (route.focus !== undefined) {
    if (route.scope !== 'targeted') {
      push('focus（點範圍）只允許搭配 scope="targeted"——要麼 scope="full" 全專案全流程（去掉 focus），要麼 targeted+focus 縮範圍，二選一');
    } else if (typeof route.focus !== 'object' || route.focus === null || Array.isArray(route.focus)) {
      push('focus 必須是 object：{ reason, modules?/files?/endpoints?/pages? }（至少一個範圍維度）');
    } else {
      if (typeof route.focus.reason !== 'string' || !route.focus.reason.trim()) {
        push('focus.reason 必須是非空 string（點範圍理由留痕，報告會原樣引用）');
      }
      const dims = ['modules', 'files', 'endpoints', 'pages'];
      const present = dims.filter((d) => route.focus[d] !== undefined);
      if (present.length === 0) {
        push('focus 至少要有一個範圍維度：modules / files / endpoints / pages（非空 string 陣列）');
      }
      for (const d of present) {
        const v = route.focus[d];
        if (!Array.isArray(v) || v.length === 0 || v.some((s) => typeof s !== 'string' || !s.trim())) {
          push(`focus.${d} 必須是非空 string 陣列`);
        }
      }
      if (Array.isArray(route.focus.endpoints)) {
        route.focus.endpoints.forEach((s, i) => {
          if (typeof s === 'string' && !/^[a-zA-Z]+\s+\//.test(s.trim())) {
            push(`focus.endpoints[${i}] 必須寫 "METHOD /path"（如 "GET /api/users"，路徑引數寫 {p}）`);
          }
        });
      }
    }
  }

  // 微測路線（v0.10.0，分級 T1）：單點驗證的最小儀式——單階段 + targeted + focus，save 時自動批准。
  // 紀律不打折：沙箱、案例卡、run 記錄、殘留門禁、報告封章全在；豁免的只有人工評審等待與跨階段
  // 政策門（security/depth/fullFlow 對單階段微測無意義）。爆炸半徑被「單階段+focus 顯式範圍」框死，
  // 觸發源必須是使用者明確的單點測試請求（分級路由見 SKILL.md §測試分級）。
  if (route.micro !== undefined) {
    if (typeof route.micro !== 'boolean') {
      push('micro 必須是 boolean（微測路線：單階段 + focus + 自動批准的最小儀式）');
    } else if (route.micro) {
      if (Array.isArray(route.phases) && route.phases.length !== 1) {
        push('micro=true 的路線必須恰好 1 個階段（單點驗證；多階段請走 scope="targeted" 正常評審）');
      }
      if (route.scope !== 'targeted') {
        push('micro=true 必須搭配 scope="targeted"（微測不做全流程）');
      }
      if (
        !route.focus ||
        typeof route.focus !== 'object' ||
        Array.isArray(route.focus) ||
        !['modules', 'files', 'endpoints', 'pages'].some((d) => Array.isArray(route.focus[d]) && route.focus[d].length)
      ) {
        push('micro=true 必須帶 focus（至少一個非空範圍維度：modules/files/endpoints/pages）——微測範圍必須顯式宣告，不許「順手測測」');
      }
      if (route.preset !== undefined) {
        push('micro=true 不允許 preset（套裝會展開成多階段，違反單階段約束）');
      }
      if (Array.isArray(route.phases) && route.phases.some((p) => p?.kind !== 'execute')) {
        push('micro=true 的階段必須 kind="execute"（微測是真實執行+斷言；生成類/人工類請求走正常路線）');
      }
    }
  }

  // 無痕測試開關（v0.8.5）：true=收尾必跑 cleanup_residue 把測試業務數據清零（finalize 有申報未清理
  // 會被 E_GATE 攔）。批准摘要須向用戶點明此授權（一次批准長期有效，改路線須重新批准）。
  if (route.residueCleanup !== undefined && typeof route.residueCleanup !== 'boolean') {
    push('residueCleanup 必須是 boolean（true=收尾自動清理測試業務數據，finalize 無痕門禁把關）');
  }

  // 預設套裝：可選欄位，只用於組合/單獨模式（scope="targeted"）——全流程下套裝會被強制集覆蓋，沒有意義。
  if (route.preset !== undefined) {
    if (typeof route.preset !== 'string' || !ROUTE_SUITES[route.preset]) {
      push(`preset 必須是預裝套裝名之一（可選: ${Object.keys(ROUTE_SUITES).join(' | ')}），或省略 preset 直接在 phases 裡自由點名階段`);
    } else if (route.scope === 'full') {
      push('preset（預設套裝）只用於組合/單獨模式：請搭配 scope="targeted"；全流程測試按強制集規劃即可，不需要 preset');
    }
  }

  // 全流程豁免：scope=full 時逐階段放棄強制集的逃生閥（mirror coverageWaiver 的留痕風格）。
  // 豁免是逐項、留痕、有理由的例外——須先向使用者確認；整條路線不測完收工不被允許。
  if (route.fullFlowWaiver !== undefined) {
    const w = route.fullFlowWaiver;
    if (!Array.isArray(w) || w.length === 0) {
      push('fullFlowWaiver 必須是非空 array（逐項 { phase, reason }，phase 為標準階段 id）');
    } else {
      const seen = new Set();
      w.forEach((item, i) => {
        const at = `fullFlowWaiver[${i}]`;
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          push(`${at} 必須是 object`);
          return;
        }
        if (typeof item.phase !== 'string' || !item.phase.trim()) {
          push(`${at}.phase 必須是非空 string（標準階段 id）`);
        } else if (!knownStageIds().includes(item.phase)) {
          push(`${at}.phase "${item.phase}" 不是標準階段 id（可選: ${knownStageIds().join('、')}）`);
        } else if (seen.has(item.phase)) {
          push(`${at}.phase "${item.phase}" 重複（一個階段一條豁免）`);
        } else {
          seen.add(item.phase);
        }
        if (typeof item.reason !== 'string' || !item.reason.trim()) {
          push(`${at}.reason 必須是非空 string（豁免理由留痕，報告會原樣引用）`);
        }
      });
    }
  }

  if (issues.length > 0) {
    fail('E_INVALID_ROUTE', `route.json 校驗失敗（共 ${issues.length} 處）:\n- ` + issues.join('\n- '));
  }
  return route;
}

// ---------- 點範圍（focus）解析 ----------

// 從盤點池裡為 unmatched 聲明找近似候選（前綴/包含啟發式），報錯時給方向不給啞錯
function nearCandidates(value, pool, n = 3) {
  const v = String(value).toLowerCase();
  const scored = [];
  for (const c of pool) {
    const lc = String(c).toLowerCase();
    let score = 0;
    if (lc === v) score = 100;
    else if (lc.startsWith(v) || v.startsWith(lc)) score = 80;
    else if (lc.includes(v) || v.includes(lc)) score = 60;
    else if (v.length >= 3 && lc.length >= 3 && (lc.slice(0, 3) === v.slice(0, 3) || lc.slice(-3) === v.slice(-3))) score = 40;
    if (score > 0) scored.push({ c, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return [...new Set(scored.map((x) => x.c))].slice(0, n);
}

// 解析 route.focus → focusResolved（save_route 呼叫）。盤點用現場掃描結果（呼叫方傳入）——
// 新加的功能檔往往是 untracked，歸檔裡的 project-map.json 快照可能還沒有它，按快照解析會誤判 unmatched。
// unmatched 一律拒收（靜默無效 focus＝沒縮範圍還自欺）；files 允許掛不到端點（utils 類改動走 unit 層），
// 但磁碟上必須真實存在（防手滑路徑把範圍縮成空集、門禁空轉放行）。
export function resolveFocus(route, apiSurface, webSurface, root) {
  const f = route.focus;
  const invEndpoints = (apiSurface && Array.isArray(apiSurface.endpoints) ? apiSurface.endpoints : []);
  const invPages = (webSurface && Array.isArray(webSurface.pages) ? webSurface.pages : []);
  const endpointKeys = [];
  const pagePaths = [];
  const matched = { modules: [], files: [], endpoints: [], pages: [] };
  const unmatched = [];
  const addEndpointKey = (e) => {
    const key = `${e.method} ${e.path}`;
    if (!endpointKeys.includes(key)) endpointKeys.push(key);
  };

  const pushUnmatched = (dimension, value, candidates) =>
    unmatched.push({ dimension, value, candidates });

  // 精確端點（normalizeEndpoint 對齊盤點鍵：數字/UUID 段摺疊 {p}）
  for (const raw of (f.endpoints || []).map((s) => String(s).trim()).filter(Boolean)) {
    const m = /^([a-zA-Z]+)\s+\/?(.*)$/.exec(raw);
    const key = m ? normalizeEndpoint(m[1], '/' + m[2]) : normalizeEndpoint('GET', raw);
    const hit = invEndpoints.find((e) => `${e.method} ${e.path}` === key);
    if (hit) {
      addEndpointKey(hit);
      if (!matched.endpoints.includes(raw)) matched.endpoints.push(raw);
    } else {
      pushUnmatched('endpoints', raw, nearCandidates(raw, invEndpoints.map((e) => `${e.method} ${e.path}`)));
    }
  }
  // 模組（盤點 module 欄位精確對上，大小寫不敏感）
  for (const mod of (f.modules || []).map((s) => String(s).trim()).filter(Boolean)) {
    const hits = invEndpoints.filter((e) => String(e.module || '').toLowerCase() === mod.toLowerCase());
    if (hits.length) {
      if (!matched.modules.includes(mod)) matched.modules.push(mod);
      for (const e of hits) addEndpointKey(e);
    } else {
      pushUnmatched('modules', mod, nearCandidates(mod, [...new Set(invEndpoints.map((e) => e.module))]));
    }
  }
  // 檔案/目錄前綴：同時作用於端點（endpoint.file）與頁面（page.source）——
  // 掛不到任何盤點項不算錯（utils 類改動本就無端點），但路徑在磁碟上必須存在
  for (const file of (f.files || []).map((s) => toPosix(String(s).trim()).replace(/^\.\//, '').replace(/\/+$/, '')).filter(Boolean)) {
    const epHits = invEndpoints.filter((e) => {
      const ef = toPosix(String(e.file || ''));
      return ef === file || ef.startsWith(file + '/');
    });
    const pgHits = invPages.filter((p) => {
      const pf = toPosix(String(p.source || ''));
      return pf === file || pf.startsWith(file + '/');
    });
    if (epHits.length || pgHits.length) {
      if (!matched.files.includes(file)) matched.files.push(file);
      for (const e of epHits) addEndpointKey(e);
      for (const p of pgHits) {
        if (!pagePaths.includes(p.path)) pagePaths.push(p.path);
      }
    } else if (root && fs.existsSync(path.join(root, file))) {
      // 磁碟上存在但不掛端點/頁面（utils/純函式）——合法，留在 matched 供報告與規劃對照
      if (!matched.files.includes(file)) matched.files.push(file);
    } else {
      pushUnmatched('files', file, nearCandidates(file, [...new Set(invEndpoints.map((e) => e.file).filter((x) => x && x !== '-'))]));
    }
  }
  // 頁面（normalizePagePath 對齊盤點）
  for (const p of (f.pages || []).map((s) => normalizePagePath(String(s).trim())).filter(Boolean)) {
    const hit = invPages.find((pg) => pg.path === p);
    if (hit) {
      if (!pagePaths.includes(p)) pagePaths.push(p);
      if (!matched.pages.includes(p)) matched.pages.push(p);
    } else {
      pushUnmatched('pages', p, nearCandidates(p, invPages.map((pg) => pg.path)));
    }
  }

  return {
    endpointKeys,
    pagePaths,
    matched,
    unmatched,
    apiTotal: apiSurface ? apiSurface.total : 0,
    pageTotal: invPages.length,
  };
}

// ---------- 安全段政策 ----------

const SECURITY_STAGE_IDS = new Set(STAGE_CATALOG.filter((s) => s.group === '安全').map((s) => s.id));

export function securityCoverage(route) {
  const included = (route.phases || []).map((p) => p.id).filter((id) => SECURITY_STAGE_IDS.has(id));
  const allSecurity = [...SECURITY_STAGE_IDS];
  const excluded = allSecurity.filter((id) => !included.includes(id));
  const waived = !!route.securityWaiver?.reason;
  return { included, excluded, waived, allSecurity };
}

// 批准檢查點（兩道）：① generate-and-execute 路線必須覆蓋至少一個安全階段，或記錄使用者明確放棄（securityWaiver）；
// ② API 專案（盤點 ≥ API_DEPTH_THRESHOLD 個端點）必須納入 dast 動態探測——內建探測器全量打盤點端點，
// 沒有它「安全全專案通用化」就漏了最大的一塊。沒有 connectivity targets 推不出 baseUrl 時不許靜默放過：
// 補 targets / 顯式加 dast / 使用者明確放棄留痕，三選一。
export function enforceSecurityPolicyOnApprove(route, apiSurface = null) {
  if (route.mode !== 'generate-and-execute') return;
  // 組合/單獨模式（scope="targeted"）：使用者點名了階段子集——嚴格按所選執行，不追加安全覆蓋。
  // 被選階段自身的門禁照常（如 playwright 證據門禁）；安全全覆蓋仍是 scope=full 的強制項。
  if (route.scope === 'targeted') return;
  const cov = securityCoverage(route);
  if (cov.included.length === 0 && !cov.waived) {
    fail(
      'E_GATE',
      `路線不包含任何安全階段（安全目錄: ${cov.allSecurity.join(' | ')}）。` +
        `預設至少納入 secrets 掃描與 sca 依賴掃描（成本極低）；若使用者明確放棄安全段，請先向其確認，` +
        `然後在 route.securityWaiver 寫入 { reason: "<使用者放棄的理由>" } 後重新批准。`
    );
  }
  const isApi = (apiSurface?.total ?? 0) >= API_DEPTH_THRESHOLD;
  if (isApi && !cov.waived && !cov.included.includes('dast')) {
    fail(
      'E_GATE',
      `API 專案（盤點 ${apiSurface.total} 個端點）的路線沒有動態安全探測（dast）階段——安全探測全專案強制，不隨 LLM 規劃缺位而缺位。出路任選：\n` +
        `① 重新 save_route，把可連通的基址寫進 connectivity 階段 targets（如 http://127.0.0.1:8000/），工具會自動注入 dast；\n` +
        `② 在路線裡顯式加入 dast 階段（executor="security-probe"，config.baseUrl 必填）；\n` +
        `③ 使用者明確不要動態探測（服務不可達/未獲授權）→ 先向使用者確認，再在 route.securityWaiver 寫 { reason: "<理由>" } 留痕後重新批准。`
    );
  }
}

// ---------- 深度基線政策（API 專案）----------
// 資深測試專家級下限：盤點出 API 端點的專案，全流程路線必須包含功能主流程 + negative + boundary，
// 有受保護端點時還須含 authz（越權）。之前只做安全段門禁，LLM 把 boundary/negative/authz 全裁掉
// 也能 approve——產出一支主流程指令碼就收工（真實案例：113 端點的後端只測了 31 案）。工具層強制。
const FUNCTIONAL_STAGE_IDS = new Set(['api-functional', 'e2e', 'integration']);

// API 專案判定閾值：盤點端點數 ≥ 該值才按「API 專案」執行深度門禁（避免把極小專案/純前端攔下）
export const API_DEPTH_THRESHOLD = 5;

// apiSurface: project-map.json 裡的 apiSurface（scanApiSurface 產物）或 null
export function depthCoverage(route, apiSurface) {
  const ids = (route.phases || []).map((p) => p.id);
  const has = (id) => ids.includes(id);
  const functional = [...FUNCTIONAL_STAGE_IDS].some(has);
  const negative = has('negative');
  const boundary = has('boundary');
  const authz = has('authz');
  const dast = has('dast');
  const authzNeeded = (apiSurface?.protectedCount ?? 0) > 0 || (apiSurface?.total ?? 0) > 0 && (apiSurface?.publicCount ?? 0) === 0;
  // dast 可行性 = API 專案 + 路線裡有 connectivity targets（有可發包的基址才談動態探測）
  const baseUrl = (route.phases || []).find((p) => p?.id === 'connectivity')?.targets?.[0] || null;
  const dastNeeded = baseUrl != null;
  const gaps = [];
  if (!functional) gaps.push({ stage: 'api-functional', reason: 'API 專案缺少功能主流程階段（api-functional / e2e / integration 任一）' });
  if (!negative) gaps.push({ stage: 'negative', reason: 'API 專案缺少異常輸入測試階段（非法輸入下穩不穩）' });
  if (!boundary) gaps.push({ stage: 'boundary', reason: 'API 專案缺少邊界值測試階段（極值/空值/超長）' });
  if (authzNeeded && !authz) gaps.push({ stage: 'authz', reason: '盤點到受保護端點但路線無越權測試階段（水平/垂直越權是硬缺陷）' });
  if (dastNeeded && !dast)
    gaps.push({ stage: 'dast', reason: '服務可發包（connectivity targets 已知）但路線無 dast 動態安全探測階段（內建 security-probe 按盤點端點全量探測：未認證訪問/偽造憑據/注入/資訊洩漏/安全響應頭/CORS/限流）' });
  const waived = !!route.depthWaiver?.reason;
  return { isApiProject: (apiSurface?.total ?? 0) >= API_DEPTH_THRESHOLD, functional, negative, boundary, authz, dast, authzNeeded, dastNeeded, gaps, waived, apiTotal: apiSurface?.total ?? 0, baseUrl };
}

// 批准檢查點：API 專案的路線深度基線（缺階段且有豁免 → 攔）。apiSurface 為 null 時跳過（無盤點不攔）。
export function enforceDepthPolicyOnApprove(route, apiSurface) {
  if (route.mode !== 'generate-and-execute') return;
  // 組合/單獨模式（scope="targeted"）：使用者點名了階段子集——不按 API 深度基線追加階段，
  // 也無需 depthWaiver（那是 scope=full 裁剪必需階段的留痕通道）。
  if (route.scope === 'targeted') return;
  if (!apiSurface || (apiSurface.total ?? 0) < API_DEPTH_THRESHOLD) return;
  const cov = depthCoverage(route, apiSurface);
  if (cov.gaps.length && !cov.waived) {
    fail(
      'E_GATE',
      `路線未達到 API 專案深度基線（盤點到 ${cov.apiTotal} 個端點）:\n- ` +
        cov.gaps.map((g) => `${g.stage}: ${g.reason}`).join('\n- ') +
        `\n資深測試專家級全流程必須覆蓋：功能主流程 + 異常輸入 + 邊界值（+ 越權 + 動態安全探測）。` +
        `請把這些階段補進路線（dast 用內建 security-probe 執行器即可，config 從 connectivity targets 推導）；` +
        `使用者明確要求裁剪時，先向其確認，再在 route.depthWaiver 寫入 { reason: "<裁剪理由>" } 後重新批准。`
    );
  }
}

// ---------- 全流程強制集政策（scope=full）----------
// 「任何 AI 用這個 skill 做全流程測試，產出的都是專家級齊全的路線」不能靠 SKILL.md 勸說——
// 這裡把強制集變成引擎門禁：scope=full 的路線缺任何適用階段，approve 直接攔下，列明缺口與出路。
// 單獨測某個階段仍允許：顯式 scope="targeted" + scopeReason 留痕（validateRoute 強制）。
// 條件判定用 stages.js 的 fullFlow 標籤 + fullFlowContext 算出的上下文（盤點/前端/git 髒區），
// 條件不滿足的階段自動不要求；resilience/chaos/pentest/canary/dast 永不強制（opt-in）。

// 瀏覽器 E2E 最低流程級用例數：max(4, ceil(頁面盤點數/4))；頁面盤點拿不到時 fallback 4。
// 每條流程級用例覆蓋一個完整業務流（登入登出、核心模組 UI CRUD、非同步生成等待、表單錯誤態），
// 頁面走查最多算 1 條——「1 條走查用例過關」在 scope=full 下不可能再發生。
export function browserE2eMinCases(pagesTotal) {
  const n = Number(pagesTotal);
  if (!Number.isFinite(n) || n <= 0) return 4;
  return Math.max(4, Math.ceil(n / 4));
}

// 瀏覽器 E2E 流程基線（scope=full）：從專案盤點推導「必測業務流清單」——登入登出 + 每模組 UI CRUD
// + 表單錯誤態。深度門禁由清單驅動而非純公式：最低用例數 = max(公式下限, 流程數)；passed 前逐條
// 對賬（用例標題帶 @flow:<id> 標籤，純頁面走查沒有標籤、對不上賬）。清單隨 save_route 響應返回，
// 進批准摘要給使用者評審——測什麼業務流不靠 LLM 現場發揮，也不靠使用者事後抽查。
export function browserE2eFlowBaseline(apiSurface, pagesTotal) {
  const flows = [];
  if ((apiSurface?.protectedCount ?? 0) > 0) {
    flows.push({ id: 'auth', why: '登入→核心操作→登出（含登出後訪問受保護頁跳回登入、服務端會話失效）' });
  }
  // modules 形如 [{ name, file, count }]（容錯相容純 string）
  const modules = Array.isArray(apiSurface?.modules)
    ? apiSurface.modules.map((m) => (typeof m === 'string' ? m : m?.name)).filter((m) => typeof m === 'string' && m.trim())
    : [];
  for (const m of modules) {
    flows.push({ id: `crud-${m}`, why: `模組 "${m}" 的 UI 增刪改查主流程` });
  }
  flows.push({ id: 'form-error', why: '表單錯誤態：必填缺失/非法輸入的前端攔截與錯誤提示流程' });
  return {
    flows,
    minCases: Math.max(browserE2eMinCases(pagesTotal), flows.length),
  };
}

// 全流程門禁上下文：盤點（apiSurface）、前端標誌、頁面盤點（pages）、git 髒區。
// save_route 與 finalize_report 共用，保證 approve 攔截口徑與報告對照口徑一致。
export function fullFlowContext(root, archiveDir) {
  const apiSurface = loadApiSurface(root, archiveDir);
  let frontend = false;
  try {
    frontend = detectFrontend(root).detected === true;
  } catch {
    frontend = false;
  }
  // project-map.json 是 scan_project 的落盤產物，優先取（避免重複掃描）；缺失/損壞才以現場探測為準
  let pages = null;
  try {
    const map = readJson(path.join(archiveDir, 'project-map.json'));
    if (map?.frontend?.detected === true) frontend = true;
    if (map?.webSurface?.pages) pages = map.webSurface;
  } catch {
    /* 地圖缺失 → 用上面的現場探測結果 */
  }
  if (!pages) {
    try {
      pages = loadWebSurface(root, archiveDir);
    } catch {
      pages = null;
    }
  }
  // git 髒區：untracked 不計；排除 test-archives/**（本歸檔產物）與 provision 臺賬路徑
  //（依賴安裝自己改動的 package.json/鎖檔案——playwright 安裝不應觸發 regression 強制）
  const exclude = [];
  try {
    const ledger = readJson(path.join(archiveDir, 'provision.json'));
    for (const m of ledger?.modifications || []) if (m?.path) exclude.push(String(m.path));
    if ((ledger?.installs || []).length > 0) {
      for (const name of ['package.json', 'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lockb', 'bun.lock']) {
        exclude.push(name);
      }
    }
  } catch {
    /* 無臺賬 → 無需排除 */
  }
  let gitDirty = false;
  try {
    gitDirty = hasTrackedChanges(root, exclude);
  } catch {
    gitDirty = false;
  }
  return { apiSurface, frontend, pages, pagesTotal: pages?.total ?? null, gitDirty };
}

function fullFlowConditionMet(cond, route, ctx) {
  const conn = (route.phases || []).find((p) => p?.id === 'connectivity');
  const hasTargets = Array.isArray(conn?.targets) && conn.targets.length > 0;
  const apiTotal = ctx?.apiSurface?.total ?? 0;
  const isApi = apiTotal >= API_DEPTH_THRESHOLD;
  const conds = Array.isArray(cond) ? cond : [cond];
  return conds.every((c) => {
    switch (c) {
      case 'always':
        return true;
      case 'service':
        return hasTargets || isApi;
      case 'api':
        return isApi;
      case 'api-multi-module':
        return isApi && (ctx?.apiSurface?.modules?.length ?? 0) >= 2;
      case 'openapi':
        return (ctx?.apiSurface?.sources || []).some((s) => /openapi/i.test(String(s)));
      case 'frontend':
        return ctx?.frontend === true;
      case 'git-dirty':
        return ctx?.gitDirty === true;
      case 'authz-needed':
        return (ctx?.apiSurface?.protectedCount ?? 0) > 0 || (apiTotal > 0 && (ctx?.apiSurface?.publicCount ?? 0) === 0);
      case 'never':
        return false;
      default:
        return false;
    }
  });
}

const FULL_FLOW_WHY = {
  always: '恆必需（專家級全流程的基本盤）',
  service: '有可測服務（connectivity targets 已知或 API 專案）',
  api: 'API 專案（盤點端點達標）',
  'api-multi-module': 'API 專案且盤點到多個模組',
  openapi: '盤點到機器可讀契約（openapi/swagger）',
  frontend: '前端專案',
  'git-dirty': 'git 工作區有真實原始碼變更',
  'authz-needed': '盤點到受保護端點',
};

// scope=full 的強制集對照：required（條件適用且必需）/ present / missing / waived / skipped。
// 條件不滿足的進 inapplicable（informational，不攔）；fullFlow='never' 的進 optional（保持 opt-in）。
export function fullFlowCoverage(route, ctx = null) {
  const scope = route.scope === 'targeted' ? 'targeted' : 'full';
  const ids = (route.phases || []).map((p) => p?.id);
  const waiverByPhase = new Map();
  for (const w of Array.isArray(route.fullFlowWaiver) ? route.fullFlowWaiver : []) {
    if (w?.phase && !waiverByPhase.has(w.phase)) waiverByPhase.set(w.phase, String(w.reason || ''));
  }
  const required = [];
  const present = [];
  const missing = [];
  const waived = [];
  const skipped = [];
  const inapplicable = [];
  const optional = [];
  for (const meta of STAGE_CATALOG) {
    const cond = meta.fullFlow || 'never';
    if (cond === 'never') {
      optional.push(meta.id);
      continue;
    }
    const conds = Array.isArray(cond) ? cond : [cond];
    if (!fullFlowConditionMet(cond, route, ctx)) {
      inapplicable.push({ id: meta.id, condition: conds.join('+'), why: conds.map((c) => FULL_FLOW_WHY[c]).filter(Boolean).join(' 且 ') });
      continue;
    }
    const entry = { id: meta.id, title: meta.title, group: meta.group, condition: conds.join('+'), why: conds.map((c) => FULL_FLOW_WHY[c]).filter(Boolean).join(' 且 ') };
    required.push(entry);
    if (ids.includes(meta.id)) {
      const p = route.phases.find((x) => x?.id === meta.id);
      if (p.status === 'skipped') skipped.push({ id: meta.id, reason: p.reason || '' });
      else present.push(meta.id);
    } else if (waiverByPhase.has(meta.id)) {
      waived.push({ id: meta.id, reason: waiverByPhase.get(meta.id) });
    } else {
      missing.push(entry);
    }
  }
  return {
    scope,
    required,
    present,
    missing,
    waived,
    skipped,
    inapplicable,
    optional,
    counts: { required: required.length, present: present.length, missing: missing.length, waived: waived.length },
  };
}

// 批准檢查點（第三道）：scope=full 的路線必須覆蓋全部條件適用的階段，缺一即攔。
// 三條出路：補階段 / 條件不滿足時修正判斷依據重判 / 使用者確認後逐項 fullFlowWaiver 留痕。
export function enforceFullFlowPolicyOnApprove(route, ctx = null) {
  if (route.mode !== 'generate-and-execute') return;
  if (route.scope === 'targeted') return; // 定向測試已在 validateRoute 強制 scopeReason 留痕，放行
  const cov = fullFlowCoverage(route, ctx);
  if (!cov.missing.length) return;
  fail(
    'E_GATE',
    `路線為全流程（scope=full），但缺少 ${cov.missing.length} 個必需階段:\n- ` +
      cov.missing.map((m) => `${m.id}（${m.group}層 · 納入原因: ${m.why}）`).join('\n- ') +
      `\n全流程 = 專家級齊全測試：條件適用的階段一項都不能少（條件不滿足的自動不要求）。出路三選一:\n` +
      `① 重新 save_route 把這些階段補進路線（uat 為 manual 階段會自動注入；load/stress/soak 耗時長可放寬強度，但不可缺席）；\n` +
      `② 某項的納入條件其實不滿足（如並非 API 專案/無前端/工作區乾淨）→ 說明實情後重新 save，引擎按條件重判（不要硬湊不存在的條件）；\n` +
      `③ 使用者明確確認裁剪某階段 → 先向使用者確認，再在 route.fullFlowWaiver 逐項寫 { phase: "<階段id>", reason: "<理由>" } 留痕後重新批准` +
      `（禁止為省事預設 targeted；禁止整條路線不測完收工）。`
  );
}

// 全流程預設覆蓋（save_route 呼叫，mirror injectSecurityDefaults）：scope=full 且缺 uat 且未豁免 → 自動補
// uat（manual 階段、無執行器、不執行任何命令，安全）。其餘必需階段不自動注入：執行器選擇依賴專案棧
//（k6/JMeter/pytest…），由 LLM 補齊 + approve 門禁兜底；只有 manual 的 uat 能安全地自動補。
export function injectFullFlowDefaults(route) {
  if (!route || route.mode !== 'generate-and-execute' || !Array.isArray(route.phases)) return [];
  if (route.scope === 'targeted') return [];
  if ((Array.isArray(route.fullFlowWaiver) ? route.fullFlowWaiver : []).some((w) => w?.phase === 'uat' && String(w?.reason || '').trim())) return [];
  if (route.phases.some((p) => p?.id === 'uat')) return [];
  const meta = STAGE_BY_ID.get('uat');
  const phase = {
    id: 'uat',
    kind: meta.defaultKind,
    status: 'pending',
    onFailure: meta.defaultOnFailure,
    notes: `預設全流程覆蓋（save_route 自動補齊，非 LLM 規劃）：${meta.title}——${meta.essence}。產出驗收清單到 manual-cases/，由業務方執行；使用者明確不要時先向其確認，再移除本階段並用 fullFlowWaiver 留痕`,
  };
  const acceptIdx = route.phases.findIndex((p) => STAGE_BY_ID.get(p?.id)?.group === '驗收');
  if (acceptIdx === -1) route.phases.push(phase);
  else route.phases.splice(acceptIdx, 0, phase);
  return ['uat'];
}

// 預設套裝展開（save_route 呼叫）：scope="targeted" + preset 時按 ROUTE_SUITES 補齊缺失階段的**骨架**。
// 骨架 = kind:"generate" + suiteSkeleton:true 標記（執行細節依賴專案棧——執行器/命令/targets/steps 由 LLM
// 在批准前補齊並把 kind 改為 execute/manual；approveRoute 對殘留骨架硬攔，骨架不可能混進執行）。
// 插入位置按目錄分層：准入成員自然落到最前（connectivity 第一、smoke 先於其他工作階段），其餘插在
// 第一個更大層之前。已存在的成員不動。返回注入的階段 id 清單（進響應 suiteExpanded 留痕）。
export function expandRouteSuite(route) {
  if (!route || route.mode !== 'generate-and-execute' || !Array.isArray(route.phases)) return [];
  const members = ROUTE_SUITES[route.preset];
  if (!Array.isArray(members)) return [];
  const groupLayer = new Map(STAGE_CATALOG.map((s, i) => [s.group, i]));
  const layerOf = (id) => {
    const meta = STAGE_BY_ID.get(id);
    return meta && groupLayer.has(meta.group) ? groupLayer.get(meta.group) : 99;
  };
  const injected = [];
  for (const id of members) {
    if (route.phases.some((p) => p?.id === id)) continue;
    const meta = STAGE_BY_ID.get(id);
    if (!meta) continue;
    const phase = {
      id,
      kind: 'generate',
      status: 'pending',
      onFailure: meta.defaultOnFailure,
      suiteSkeleton: true,
      notes: `預設套裝「${route.preset}」成員骨架（save_route 按套裝補齊）：${meta.title}——${meta.essence}。批准前必須補齊執行細節（按成員型別填 executor/command/targets/steps，kind 改為 execute 或 manual，移除 suiteSkeleton 標記），再 approve`,
    };
    const layer = layerOf(id);
    let at = route.phases.findIndex((p) => p && layerOf(p?.id) > layer);
    if (at === -1) at = route.phases.length;
    route.phases.splice(at, 0, phase);
    injected.push(id);
  }
  return injected;
}

// ---------- 落地規範（save_route 呼叫；不依賴 LLM 服從性）----------

const STAGE_BY_ID = new Map(STAGE_CATALOG.map((s) => [s.id, s]));

// 執行器 → 唯一對應的標準階段 id。pytest/vitest/jest/generic 是多用途執行器（unit/integration/… 都可能用），不做對映。
const EXECUTOR_STAGE_ALIASES = {
  health: 'connectivity',
  e2e: 'e2e',
  playwright: 'browser-e2e',
  sca: 'sca',
  secrets: 'secrets',
  'security-probe': 'dast',
};

// 階段 id 規範化：修掉 "smoke-01" 式 run 序號字尾、以及執行器能唯一對映的自定義 id，
// 讓准入硬順序、安全覆蓋判定、報告「層」列都能按標準 id 命中。碰撞或目錄覆蓋不了的自定義 id 原樣保留
//（unknownStageIds 會照常報出）。返回改動清單 [{from,to}] 供 save_route 回顯。
export function canonicalizePhaseIds(route) {
  if (!route || !Array.isArray(route.phases)) return [];
  const originals = new Set(route.phases.map((p) => p?.id).filter((v) => typeof v === 'string'));
  const assigned = new Set();
  const changes = [];
  for (const p of route.phases) {
    if (!p || typeof p.id !== 'string') continue;
    const before = p.id;
    let id = p.id;
    const stripped = id.replace(/[-_]\d+$/, '');
    if (id !== stripped && STAGE_BY_ID.has(stripped) && !originals.has(stripped) && !assigned.has(stripped)) {
      id = stripped;
    }
    if (!STAGE_BY_ID.has(id)) {
      const alias = EXECUTOR_STAGE_ALIASES[p.executor];
      if (alias && !originals.has(alias) && !assigned.has(alias)) id = alias;
    }
    assigned.add(id);
    if (id !== before) {
      changes.push({ from: before, to: id });
      p.id = id;
    }
  }
  return changes;
}

// 預設安全覆蓋：generate-and-execute 路線的安全段缺口由工具直接補齊（目錄序），插在第一個驗收階段前。
// ① 完全沒有安全階段 → 補 sca + secrets（內建零依賴執行器、不發包）；
// ② API 專案且 connectivity targets 可推導基址 → 補 dast（內建 security-probe，按盤點端點全量動態探測），
//    config.baseUrl 直接取 connectivity targets[0]，LLM 漏規劃也不產生"安全探測缺位"。
// 安全門禁因此前移到儲存時——LLM 漏規劃不再產生"approve 必被打回"的死衚衕；
// 豁免（securityWaiver）仍只能由使用者明示。返回注入的階段 id。
// **僅 scope=full**：組合/單獨模式（scope="targeted"）嚴格按使用者所選階段執行，不做任何自動注入——
// 「只測 unit」就該只有 unit；要安全覆蓋請選 security 套裝或在路線裡顯式點名安全階段。
export function injectSecurityDefaults(route, apiSurface = null) {
  if (!route || route.mode !== 'generate-and-execute' || !Array.isArray(route.phases)) return [];
  if (route.scope === 'targeted') return [];
  if (route.securityWaiver?.reason) return [];
  const injected = [];
  const insertPhase = (id, extra = {}) => {
    if (route.phases.some((p) => p?.id === id)) return;
    const meta = STAGE_BY_ID.get(id);
    const phase = {
      id,
      kind: meta.defaultKind,
      executor: meta.defaultExecutor,
      status: 'pending',
      onFailure: meta.defaultOnFailure,
      notes: `預設安全覆蓋（save_route 自動補齊，非 LLM 規劃）：${meta.title}——${meta.essence}`,
      ...extra,
    };
    const uatIdx = route.phases.findIndex((p) => STAGE_BY_ID.get(p?.id)?.group === '驗收');
    if (uatIdx === -1) route.phases.push(phase);
    else route.phases.splice(uatIdx, 0, phase);
    injected.push(id);
  };
  const hasAnySecurity = route.phases.some((p) => p && SECURITY_STAGE_IDS.has(p.id));
  if (!hasAnySecurity) {
    for (const id of ['sca', 'secrets']) insertPhase(id);
  }
  const baseUrl = route.phases.find((p) => p?.id === 'connectivity')?.targets?.[0] || null;
  const isApi = (apiSurface?.total ?? 0) >= API_DEPTH_THRESHOLD;
  if (isApi && baseUrl) {
    insertPhase('dast', {
      config: { baseUrl },
      notes: `預設安全覆蓋（save_route 自動補齊，非 LLM 規劃）：動態安全探測——內建 security-probe 按盤點的 ${apiSurface.total} 個端點全量探測（未認證訪問/偽造憑據/注入/資訊洩漏/安全響應頭/CORS/限流），baseUrl 取自 connectivity targets。使用者明確不要動態探測時移除本階段並向用戶確認後用 securityWaiver 留痕`,
    });
  }
  return injected;
}

// ---------- 狀態機 ----------

const TRANSITIONS = {
  pending: ['in-progress', 'skipped', 'blocked'],
  'in-progress': ['passed', 'failed', 'blocked', 'skipped', 'awaiting-approval'],
  'awaiting-approval': ['in-progress', 'passed', 'skipped'],
  passed: [],
  failed: ['in-progress', 'skipped', 'blocked'],
  blocked: ['in-progress', 'skipped'],
  skipped: [],
};

// 階段 id 容錯解析：精確 → 大小寫/下劃線歸一 → 唯一字首 → 唯一包含。
// LLM 手寫 id 的小差異（"Unit"、"unit_test"）不該消耗宿主一整輪重試；歧義時報出候選。
export function resolvePhaseId(route, phaseId) {
  const ids = (route.phases || []).map((p) => p.id);
  const raw = String(phaseId ?? '').trim();
  if (ids.includes(raw)) return raw;
  const norm = raw.toLowerCase().replace(/_/g, '-');
  const byNorm = ids.find((id) => String(id).toLowerCase().replace(/_/g, '-') === norm);
  if (byNorm) return byNorm;
  const prefixes = ids.filter((id) => String(id).toLowerCase().startsWith(norm));
  const candidates = prefixes.length === 1 ? prefixes : ids.filter((id) => String(id).toLowerCase().includes(norm));
  if (candidates.length === 1) return candidates[0];
  const hint = candidates.length > 1 ? `；"${phaseId}" 可能指: ${candidates.join('、')}，請用完整 id` : '';
  fail('E_NOT_FOUND', `路線中不存在階段 "${phaseId}"（現有階段: ${ids.join('、') || '無'}）${hint}`);
}

function phaseByIdx(route, phaseId) {
  const id = resolvePhaseId(route, phaseId);
  const idx = route.phases.findIndex((p) => p.id === id);
  return { phase: route.phases[idx], idx };
}

function lastRunOf(phase) {
  if (!Array.isArray(phase.runs) || phase.runs.length === 0) return null;
  return phase.runs[phase.runs.length - 1];
}

function requireProgressible(route) {
  if (route.status === 'draft') {
    fail(
      'E_ROUTE_NOT_APPROVED',
      '路線仍為 draft 狀態。請先把路線方案提交使用者評審，使用者確認後呼叫 save_route(action="approve") 後才能推進階段。'
    );
  }
  if (route.status === 'completed' || route.status === 'aborted' || route.status === 'abandoned') {
    fail('E_GATE', `路線已處於終態 "${route.status}"，不能再更新階段。`);
  }
}

function serializeRunRef(run) {
  return {
    runId: run.runId,
    resultPath: run.resultPath,
    status: run.status,
    exitCode: run.exitCode,
    parseStatus: run.parseStatus || null,
    summary: run.summary,
    triage: run.triage || null,
    fingerprint: run.fingerprint || null,
    git: run.git || null,
    coverage: run.coverage || null,
  };
}

export function updatePhase(archiveDir, { phaseId, status, reason, notes, allowTestFileChanges = false }) {
  const route = loadRoute(archiveDir);
  requireProgressible(route);
  const { phase, idx } = phaseByIdx(route, phaseId);
  const prev = phase.status;

  // 僅更新備註（狀態不變）始終允許，用於斷點續跑 checkpoint
  if (prev !== status) {
    const allowed = TRANSITIONS[prev] || [];
    if (!allowed.includes(status)) {
      fail(
        'E_GATE',
        `階段 "${phaseId}" 不允許從 "${prev}" 遷移到 "${status}"。允許的目標狀態: [${allowed.join(' | ') || '（終態，不可遷移）'}]`
      );
    }
    if (status === 'skipped' && !reason) {
      fail('E_GATE', `將階段標記為 skipped 必須給出 reason。`);
    }

    if (status === 'in-progress') {
      // 序列強制：更早的階段必須處於終態
      for (let j = 0; j < idx; j++) {
        const earlier = route.phases[j];
        if (!TERMINAL.has(earlier.status)) {
          fail(
            'E_GATE',
            `前置階段 "${earlier.id}" 尚未完成（當前 ${earlier.status}）。預設序列推進，請先完成或顯式標記 skipped。`
          );
        }
      }
      if (route.status === 'approved') route.status = 'in-progress';
      // 終止方階段返工 → 解除全鏈路終止
      if (route.terminated && route.terminated.byPhase === phaseId) {
        delete route.terminated;
        phase.notes = appendNote(phase.notes, '[gate] 終止方階段返工，解除全鏈路終止');
      }
      // 解鎖/返工時清掉傳播期寫下的過期 reason（如"上游階段被跳過，預設阻斷"），
      // 否則階段最終通過後，最終報告仍會顯示早已失效的阻斷原因誤導讀者
      if (reason === undefined) delete phase.reason;
    }

    if (status === 'passed') {
      if (phase.kind === 'execute') {
        const run = lastRunOf(phase);
        if (!run) {
          fail('E_GATE', `階段 "${phaseId}" 是 execute 類，通過前必須先 run_tests 產生一次執行記錄。`);
        }
        if (run.exitCode !== 0 || (run.summary && run.summary.failed > 0)) {
          // 例外：所有失敗用例均被 triage 為 environment 時允許放行
          const envOk = allFailuresTriagedEnvironment(run);
          if (!envOk) {
            fail(
              'E_GATE',
              `階段 "${phaseId}" 最近一次執行未通過（exitCode=${run.exitCode}, 失敗用例=${run.summary?.failed ?? '?'}）。` +
                `請先 record_triage 歸因（test-bug→修沙箱內用例重跑；code-bug→階段標 failed 並劃 P0–P3，不修被測程式碼；environment→修環境重跑），或將階段標記為 failed / skipped(reason)。`
            );
          }
          phase.notes = appendNote(phase.notes, '[gate] 失敗用例全部歸因為環境問題，允許通過');
        }
        // 局部 run 收口門禁：單點/子集/selector/rerunFailed 的 partial run 只用於除錯迭代定位，
        // 不作為階段通過依據——「單跑一個綠檔就標 passed」是暢通的作弊通道（真實紀律「綠了再全量過門禁」工具化）。
        // 舊歸檔 run ref 缺 runScope 欄位視為 full（向後相容）；無沙箱路徑的階段（health/sca 等）本就不受影響。
        if (run.runScope === 'partial') {
          fail(
            'E_GATE',
            `階段 "${phaseId}" 最近一次執行是局部 run（runScope=partial，ranPaths: ${(Array.isArray(run.ranPaths) ? run.ranPaths : []).slice(0, 5).join('、') || '見 result.json'}）。` +
              `單點/選擇性重跑只用於除錯定位，不作為階段通過依據——補一輪全量 run（不帶 paths 覆蓋，用階段定義的完整路徑）後再標 passed。`
          );
        }
        // 證據鏈硬門禁（playwright 階段）：passed 前核對最近一次 run 的證據附件是否逐用例落地——
        // 「跑是跑了、trace/video/截圖全無」的執行不許以 passed 收口。evidence=off（顯式降級+理由留痕）豁免。
        if (phase.executor === 'playwright') {
          const runEvidence = String(run.evidence || phase.evidence || 'full');
          if (runEvidence !== 'off') {
            let eg = run.evidenceGate || null;
            if (!eg) {
              try {
                eg = findRunResultPath(archiveDir, run.runId).result?.evidenceGate || null;
              } catch {
                eg = null;
              }
            }
            if (eg && eg.compliant === false) {
              // 路線鏡像只存 level/compliant/reason/missing/total——缺清明細從 missing 組，別退化成泛泛的「附件不齊」；
              // total=0（全部 skipped）是另一種病：run 本身無效，訊息要指向「為何全被跳過」而不是證據
              const totalCases = typeof eg.total === 'number' ? eg.total : null;
              const miss =
                totalCases === 0
                  ? '該 run 沒有任何非 skipped 用例（0 條可計）——run 本身無效：查為何全部被跳過（test.skip／標籤過濾／配置錯誤），修好後重跑'
                  : (Array.isArray(eg.warnings) && eg.warnings.length ? eg.warnings.slice(0, 4).join('；') : '') ||
                    (Array.isArray(eg.missing) && eg.missing.length
                      ? eg.missing.map((m) => `${m.kind} ${m.present}/${m.total}`).join('、')
                      : '') ||
                    '證據附件不齊';
              fail(
                'E_GATE',
                `階段 "${phaseId}" 證據鏈不達標，不可 passed：${miss}\n` +
                  `處理：① 查 run warnings 與 runs/${run.runId}/raw/artifacts/（video/自動截圖由工具注入的證據 wrapper 提供，--trace on 由命令兜底）；\n` +
                  `② trace/截圖齊、只差 video（或僅需重新蓋證據等級）→ run_tests(reuseLastRun:true, evidence:"trace", evidenceReason=…) 沿用上輪產物重驗，免整輪重跑；` +
                  `**若用例架構是共享單一 context（登入態復用），video 天生掛不到單條用例——不要再用 full 反覆重跑**，直接按本條降級並在 evidenceReason 寫明架構理由；` +
                  `要 per-test video 就逐用例獨立 context（登入態用 storageState 復用，速度接近共享）——架構決策先於證據檔位，詳見 browser-e2e.md §4；\n` +
                  `③ 環境確實產不出（如 ffmpeg 缺失）→ run_tests(evidence="trace", evidenceReason=…) 降級重跑；\n` +
                  `④ 使用者明寫不要證據 → run_tests(evidence="off", evidenceReason=…)（留痕，最終報告如實標註）。`
              );
            }
          }
        }
        // 用例級結果門禁（generic 執行器）：只有 exit code / 彙總行、解析不出任何具名用例的 run，
        // 不許以 passed 收口——"passed 但報告裡無用例級結果"是報告失信的直接來源
        //（真實事故：整份報告一排「無用例級結果」，讀者無從核對到底測了什麼）。
        if (phase.executor === 'generic') {
          let caseCount = 0;
          try {
            const { result: rr } = findRunResultPath(archiveDir, run.runId);
            caseCount = (rr?.suites || []).reduce((n, s) => n + (s.cases?.length || 0), 0);
          } catch {
            caseCount = 0;
          }
          if (caseCount === 0) {
            fail(
              'E_GATE',
              `階段 "${phaseId}" 最近一次 generic run 沒有任何用例級結果（只有 exit code 或彙總行數字）——「passed 但無用例明細」不可收口。\n` +
                `修沙箱指令碼二選一後重跑：① 逐用例寫環境變數 TESTROUTE_RESULTS_FILE 指向的檔案（JSON 陣列，元素 {name, status: "passed"|"failed"|"skipped", message?}）；\n` +
                `② 逐行輸出 "PASS | 用例名" / "FAIL | 用例名"（也認 "ok - " / "not ok - "）。逐用例結果會進最終報告的「全量用例清單」，無明細 = 報告失信。`
            );
          }
        }
        // ① 數量：最低數 = max(4, ceil(頁面盤點數/4), 流程基線數)，頁面盤點拿不到時公式下限 4；
        // ② 對賬：盤點推導的必測業務流（登入登出/每模組 UI CRUD/表單錯誤態）逐項要有帶
        //    @flow:<id> 標題標籤的用例——純頁面走查沒有標籤，對不上賬。
        // fullFlowWaiver（phase: browser-e2e）整體留痕可豁免兩項。
        // v0.8.2 鍵控修復：按 phase.id==='browser-e2e' 而非 executor==='playwright'——
        // 舊鍵控把 browser-e2e 專屬深度門檻套到任何 playwright 階段（真實事故：compatibility 改
        // playwright 後被要求 ≥16 條 @flow 流程，逼出無意義的 v4 路線修訂）。
        if (route.scope === 'full' && phase.id === 'browser-e2e') {
          const waivedMin = (Array.isArray(route.fullFlowWaiver) ? route.fullFlowWaiver : []).some(
            (w) => w?.phase === 'browser-e2e' && String(w?.reason || '').trim()
          );
          let pagesTotal = null;
          try {
            pagesTotal = loadWebSurface(route.project?.root, archiveDir)?.total ?? null;
          } catch {
            pagesTotal = null;
          }
          let ffApiSurface = null;
          try {
            ffApiSurface = loadApiSurface(route.project?.root, archiveDir);
          } catch {
            ffApiSurface = null;
          }
          const baseline = browserE2eFlowBaseline(ffApiSurface, pagesTotal);
          const caseTotal = run.summary?.total;
          if (!waivedMin && !(Number.isFinite(caseTotal) && caseTotal >= baseline.minCases)) {
            fail(
              'E_GATE',
              `階段 "${phaseId}" 全流程深度門禁未達標（scope=full）：瀏覽器 E2E 至少 ${baseline.minCases} 條流程級用例` +
                `${pagesTotal != null ? `（頁面盤點 ${pagesTotal} 頁、流程基線 ${baseline.flows.length} 條 → max(4, ceil(${pagesTotal}/4), ${baseline.flows.length})）` : '（頁面盤點不可得，取公式下限與流程基線的較大值）'}，` +
                `最近一次 run 解析到 ${Number.isFinite(caseTotal) ? caseTotal : 0} 條。\n` +
                `每條流程級用例覆蓋一個完整業務流（登入登出、核心模組 UI 增刪改查、非同步生成等待、表單錯誤態）；頁面走查最多算 1 條。\n` +
                `出路：① 補流程級用例後重跑（生成用例前先 browser_probe 抓真實 DOM）；` +
                `② 使用者明確確認裁剪 → 在 route.fullFlowWaiver 寫 { phase: "browser-e2e", reason: "<理由>" } 留痕後重新儲存路線。`
            );
          }
          if (!waivedMin && Number.isFinite(caseTotal) && caseTotal > 0) {
            const tagged = new Set();
            try {
              const { result: rr } = findRunResultPath(archiveDir, run.runId);
              for (const suite of rr?.suites || []) {
                for (const c of suite.cases || []) {
                  const re = /@flow:([^\s›]+)/g;
                  let m;
                  while ((m = re.exec(String(c?.name || '')))) tagged.add(m[1]);
                }
              }
            } catch {
              // 結果不可讀 → 視為無標籤，對賬攔下（誠實優先）
            }
            const missingFlows = baseline.flows.filter((f) => !tagged.has(f.id));
            if (missingFlows.length) {
              fail(
                'E_GATE',
                `階段 "${phaseId}" 全流程瀏覽器 E2E 基線對賬未過（scope=full）：以下必測業務流沒有任何帶 @flow:<id> 標籤的用例——` +
                  missingFlows.map((f) => `${f.id}（${f.why}）`).join('、') + `。\n` +
                  `流程清單由專案盤點推導（登入登出/每模組 UI CRUD/表單錯誤態），隨 save_route 響應的 browserE2eFlowBaseline 返回；` +
                  `每條用例標題末尾加 "@flow:<id>"（如 "註冊登入主流程 @flow:auth"），純頁面走查沒有標籤、對不上賬。\n` +
                  `出路：① 按清單補對應用例後重跑（生成用例前先 browser_probe 抓真實 DOM）；` +
                  `② 使用者明確確認裁剪 → 在 route.fullFlowWaiver 寫 { phase: "browser-e2e", reason: "<理由>" } 留痕後重新儲存路線。`
              );
            }
          }
        }
      }
      // 測試指令碼只讀門禁：專案自有測試檔案在歸檔建立後被修改/刪除 → 攔下
      const root = route.project?.root;
      if (root && (phase.kind === 'execute' || phase.kind === 'generate')) {
        const violation = verifyTestGate(root, archiveDir);
        if (violation.enforced && !violation.ok) {
          if (!allowTestFileChanges) {
            gateViolationError(phaseId, violation);
          }
          acknowledgeTestGate(root, archiveDir);
          phase.notes = appendNote(
            phase.notes,
            `[gate] 使用者知情確認測試指令碼改動（modified=${violation.modified.length}, deleted=${violation.deleted.length}），基線已重建`
          );
        }
      }
    }

    phase.status = status;
    if (reason !== undefined) phase.reason = reason;
    if (notes !== undefined) phase.notes = notes;

    // 傳播規則：失敗/跳過階段影響後續階段（由本階段自己的 onFailure 決定）
    const propagated = propagate(route, idx, status);
    if (status === 'failed' && (phase.onFailure || 'block') === 'abort') {
      route.terminated = {
        at: nowIso(),
        byPhase: phase.id,
        reason: phase.reason || `階段 ${phase.id} 失敗（連通性/冒煙未通過，准入鏈路終止）`,
      };
    }
    route.updatedAt = nowIso();
    saveRoute(archiveDir, route);
    return { route, phase, propagated };
  }

  if (notes !== undefined) phase.notes = notes;
  if (reason !== undefined) phase.reason = reason;
  route.updatedAt = nowIso();
  saveRoute(archiveDir, route);
  return { route, phase, propagated: [] };
}

function allFailuresTriagedEnvironment(run) {
  const failedCount = run.summary?.failed ?? 0;
  if (failedCount === 0) return false;
  const cls = run.triage?.classifications || [];
  const envIds = new Set(cls.filter((c) => c.classification === 'environment').map((c) => c.caseId));
  if (envIds.size === 0) return false;
  // 用例級失敗數 <= 已歸因 environment 的去重 caseId 數即視為全部歸因
  return failedCount <= envIds.size;
}

function appendNote(existing, note) {
  const stamp = `[${nowIso()}]`;
  return `${existing ? existing + '\n' : ''}${stamp} ${note}`;
}

function propagate(route, failedIdx, outcome) {
  const phase = route.phases[failedIdx];
  const onFailure = phase.onFailure || 'block';
  const propagated = [];
  if (outcome !== 'failed' && outcome !== 'skipped') return propagated;
  if (outcome === 'failed' && onFailure === 'continue') return propagated;

  for (let j = failedIdx + 1; j < route.phases.length; j++) {
    const later = route.phases[j];
    if (later.status !== 'pending') continue;
    if (outcome === 'skipped') {
      later.status = 'blocked';
      later.reason = `上游階段 "${phase.id}" 被跳過，預設阻斷；如確認無依賴可顯式置回 in-progress`;
      propagated.push({ phaseId: later.id, status: 'blocked' });
    } else if (onFailure === 'block' || onFailure === 'abort') {
      later.status = 'blocked';
      later.reason =
        onFailure === 'abort'
          ? `上游階段 "${phase.id}" 失敗（onFailure=abort，准入鏈路終止）`
          : `上游階段 "${phase.id}" 失敗（onFailure=block）`;
      propagated.push({ phaseId: later.id, status: 'blocked' });
    } else if (onFailure === 'ask') {
      later.status = 'awaiting-approval';
      later.reason = `上游階段 "${phase.id}" 失敗（onFailure=ask），等待使用者指示`;
      propagated.push({ phaseId: later.id, status: 'awaiting-approval' });
    }
  }
  return propagated;
}

// 失敗判定統一口徑：run 狀態失敗 / 退出碼非 0 / 解析出失敗用例，三者任一即視為失敗 run。
export function isFailedRun(run) {
  if (!run) return false;
  return run.status === 'failed' || run.exitCode !== 0 || (run.summary?.failed ?? 0) > 0;
}

// route-reset 會清掉 phase.runs 但保留 runs/ 目錄檔案——執行歷史的權威來源是磁碟。
// route 內引用 + 磁碟 run 合併（按 runId 去重、按時間排序）：歸因繼承、重跑門禁、收口計數
// 都必須看全量歷史，否則 reset 一次就繞過一輪歸因。
export function listDiskRuns(archiveDir, phaseId = null) {
  const runsDir = path.join(archiveDir, 'runs');
  if (!fs.existsSync(runsDir)) return [];
  const out = [];
  for (const name of fs.readdirSync(runsDir)) {
    const resultPath = path.join(runsDir, name, 'result.json');
    if (!fs.existsSync(resultPath)) continue;
    const result = readJson(resultPath);
    if (!result?.runId) continue;
    if (phaseId && result.phaseId !== phaseId) continue;
    out.push({
      runId: result.runId,
      resultPath: toPosixRunRef(result.runId),
      status: result.status,
      exitCode: result.exitCode,
      parseStatus: result.parseStatus || null,
      command: result.command || null,
      summary: result.summary || null,
      triage: result.triage || null,
      // 未歸因 run 的 result.json 不存指紋（指紋只在 record_triage 時落盤）——現場重算，
      // 否則 route-reset 後磁碟上的未歸因失敗 run 沒有指紋，繼承與收口計數都失明。
      fingerprint: result.triage?.fingerprint || result.fingerprint || failureFingerprint(result) || null,
      git: result.git || null,
      coverage: null,
      reusedOf: result.reusedOf || null,
      evidenceGate: result.evidenceGate || null,
      sandboxFingerprint: result.sandboxFingerprint || null,
      startedAt: result.startedAt || '',
      finishedAt: result.finishedAt || '',
      durationMs: result.durationMs ?? null,
      _fromDisk: true,
    });
  }
  out.sort((a, b) => String(a.startedAt || a.finishedAt).localeCompare(String(b.startedAt || b.finishedAt)));
  return out;
}

function toPosixRunRef(runId) {
  return `runs/${runId}/result.json`;
}

export function mergedPhaseRuns(archiveDir, phase) {
  const disk = new Map();
  for (const r of listDiskRuns(archiveDir, phase.id)) disk.set(r.runId, r);
  const known = new Map();
  for (const r of Array.isArray(phase.runs) ? phase.runs : []) {
    if (!r?.runId) continue;
    const d = disk.get(r.runId) || null;
    // route 引用為主（coverage/evidenceGate 等 route 側註解），磁碟迴填引用裡缺的事實欄位
    //（serializeRunRef 不存時間——沒有回填，route-reset 後重新引用的 run 會因空時間排錯序）
    known.set(r.runId, {
      ...r,
      ...(d
        ? {
            startedAt: r.startedAt || d.startedAt || '',
            finishedAt: r.finishedAt || d.finishedAt || '',
            triage: r.triage || d.triage || null,
            fingerprint: r.fingerprint || d.fingerprint || null,
            command: r.command || d.command || null,
            durationMs: r.durationMs ?? d.durationMs ?? null,
            reusedOf: r.reusedOf || d.reusedOf || null,
            evidenceGate: r.evidenceGate || d.evidenceGate || null,
            sandboxFingerprint: r.sandboxFingerprint || d.sandboxFingerprint || null,
          }
        : {}),
    });
  }
  for (const [id, r] of disk) {
    if (!known.has(id)) known.set(id, r);
  }
  return [...known.values()].sort((a, b) =>
    String(a.startedAt || a.finishedAt).localeCompare(String(b.startedAt || b.finishedAt))
  );
}

// 失敗 run 未歸因 → 禁止再次執行。沒有這道門禁，"triage 裡寫已修"與"修復實際生效"之間的
// 落差（重跑仍失敗）會在歸檔裡不可見——失敗 run 必須逐次歸因。
// 視線覆蓋 route-reset 前的磁碟歷史：reset 清 phase.runs 不等於歷史歸因義務消失。
export function requireTriageForRerun(archiveDir, phase) {
  const runs = mergedPhaseRuns(archiveDir, phase);
  const run = runs[runs.length - 1];
  if (!run) return;
  if (isFailedRun(run) && !run.triage) {
    fail(
      'E_TRIAGE_REQUIRED',
      `階段 "${phase.id}" 上一次執行（${run.runId}）失敗且未歸因。請先 record_triage(runId="${run.runId}") ` +
        `逐條歸因（test-bug→修用例重跑；code-bug→標記 failed 阻斷；environment→修復環境後重跑），再重跑本階段。`
    );
  }
}

// 失敗指紋繼承：本次失敗與歷史已歸因失敗的指紋完全一致（同一批用例、同樣報錯字首）→
// 自動繼承該輪歸因並留痕（carriedFrom），宿主不再為同一失敗重複交 record_triage 一輪。
// 指紋不同（修復生效/新失敗）照舊攔截。這是"逐次歸因"的唯一放寬，全程留痕可審計。
// 歷史視線含 route-reset 前的磁碟 runs——reset 不重置歸因義務，也不重置繼承資格。
export function maybeCarryOverTriage(archiveDir, route, phase) {
  const runs = mergedPhaseRuns(archiveDir, phase);
  const last = runs[runs.length - 1];
  if (!last || last.triage) return null;
  if (!isFailedRun(last) || !last.fingerprint) return null;
  for (let i = runs.length - 2; i >= 0; i--) {
    const prev = runs[i];
    if (prev.triage && prev.fingerprint && prev.fingerprint === last.fingerprint) {
      last.triage = { ...prev.triage, carriedFrom: prev.runId, carriedAt: nowIso() };
      delete last.triage.updatedAt;
      // route 內引用同步：last 可能只存在於磁碟（route-reset 後），把繼承結果回寫 route 引用，
      // 保證 route.json 自身就完整記錄該 run 與其歸因（歸檔不依賴重新掃盤才可見）。
      const ref = (phase.runs = Array.isArray(phase.runs) ? phase.runs : []).find((r) => r?.runId === last.runId);
      if (ref) ref.triage = last.triage;
      else phase.runs.push(serializeRunRef({ ...last, triage: last.triage }));
      try {
        const { resultPath, result } = findRunResultPath(archiveDir, last.runId);
        result.triage = last.triage;
        writeJson(resultPath, result);
      } catch {
        // result.json 缺失不阻斷：route 側引用已帶歸因
      }
      route.updatedAt = nowIso();
      saveRoute(archiveDir, route);
      return { runId: last.runId, carriedFrom: prev.runId };
    }
  }
  return null;
}

// 同指紋收口計數：從最近一次 run 往前數，連續失敗且指紋完全一致的 run 數。
// 同一失敗指紋連續多輪＝宿主在原地打轉（修了沒生效/沒修在重試）——達到閾值後 run_tests
// 拒絕再跑，逼著換做法（改變用例/資料/環境使指紋變化）或如實歸因收尾，不許無限重試。
export function consecutiveSameFingerprintFailures(archiveDir, phase) {
  const runs = mergedPhaseRuns(archiveDir, phase);
  let end = runs.length - 1;
  while (end >= 0 && !isFailedRun(runs[end])) end--;
  if (end < 0) return { count: 0, fingerprint: null, runIds: [] };
  const fp = runs[end].fingerprint;
  if (!fp) return { count: 0, fingerprint: null, runIds: [] };
  const runIds = [];
  for (let i = end; i >= 0; i--) {
    const r = runs[i];
    if (!isFailedRun(r) || r.fingerprint !== fp) break;
    runIds.unshift(r.runId);
  }
  // 錨定批次的命令：呼叫方可對比本次命令是否已換做法（換命令/換指令碼 = 已按門禁指引調整，不再攔）
  return { count: runIds.length, fingerprint: fp, runIds, command: runs[end]?.command ?? null };
}

// 零改動重跑收口計數（v0.9.0；v0.10.1 指紋化）：從最近一對相鄰 run 往前數，連續「沙箱與專案樹
// 零改動」的重跑對數。與同指紋門禁互補：失敗指紋抓「敗例集合完全不變」的原地打轉；本計數抓
// 「兩輪之間不存在任何可能改變結果的改動」的賭運氣重跑。沙箱判據以內容指紋為準（mtime 有
// 「後寫覆蓋洗史」盲區——兩份歸檔 18 對回溯信號事後複核全為 test-bug 迭代誤報）；兩輪皆無指紋
// （舊引擎歸檔）才 mtime 回退。放行例外：reuseLastRun 蓋章 run、engine 內建復跑（<5s）、
// prev 全 environment 歸因後的復跑（含等限流窗口）、上輪敗於證據門禁的補錄重跑。
export function consecutiveZeroChangeReruns(archiveDir, phase, nowMs = Date.now()) {
  const runs = mergedPhaseRuns(archiveDir, phase);
  const last = runs[runs.length - 1] || null;
  const lastEvidenceGateFailed = last?.evidenceGate?.compliant === false;
  let pairs = 0;
  const runIds = last ? [last.runId] : [];
  for (let i = runs.length - 1; i >= 1; i--) {
    const prev = runs[i - 1];
    const cur = runs[i];
    if (cur.reusedOf || prev.reusedOf) break; // reuseLastRun 蓋章 run 是設計行為，不是賭 flaky
    const prevCls = prev.triage?.classifications;
    if (
      Array.isArray(prevCls) &&
      prevCls.length > 0 &&
      prevCls.every((c) => c?.classification === 'environment')
    )
      break; // environment 歸因後復跑 = 失敗歸因協議的合規路徑（含等限流窗口）
    const t1 = Date.parse(prev.finishedAt || prev.startedAt || '');
    const t2 = Date.parse(cur.startedAt || cur.finishedAt || '');
    if (!Number.isFinite(t1) || !Number.isFinite(t2) || t2 < t1) break;
    if (t2 - t1 < ENGINE_RETRY_GAP_MS) break; // 引擎內建復跑（retryFailedOnce），不是 agent 重跑決策
    if (prev.sandboxFingerprint != null && cur.sandboxFingerprint != null) {
      if (prev.sandboxFingerprint !== cur.sandboxFingerprint) break; // 指紋不同 = 內容迭代，正當重跑
    } else if (sandboxChangedBetween(archiveDir, phase.id, t1, t2)) break; // 無指紋回退：有改動 = 正當
    if (projectChangedBetween(archiveDir, t1, t2)) break; // 專案樹/測試基線改動同理（用例不一定在沙箱）
    pairs++;
    runIds.unshift(prev.runId);
  }
  // 自上輪收口起是否仍零改動：優先指紋（當前沙箱 vs 上輪記錄的指紋——請求時刻精確，編輯必變指紋）；
  // 無指紋才 mtime 窗口回退。專案樹改動兩種判據下都另外檢查。
  let unchangedSinceLast = false;
  if (last) {
    const tLast = Date.parse(last.finishedAt || last.startedAt || '');
    if (last.sandboxFingerprint != null) {
      unchangedSinceLast = sandboxFingerprint(archiveDir, phase.id) === last.sandboxFingerprint;
    } else if (Number.isFinite(tLast)) {
      unchangedSinceLast = !sandboxChangedBetween(archiveDir, phase.id, tLast, nowMs);
    }
    if (unchangedSinceLast && Number.isFinite(tLast)) {
      unchangedSinceLast = !projectChangedBetween(archiveDir, tLast, nowMs);
    }
  }
  return { pairs, runIds, unchangedSinceLast, lastEvidenceGateFailed };
}

export function approveRoute(archiveDir, { apiSurface = null, fullFlowCtx = null } = {}) {
  const route = loadRoute(archiveDir);
  if (route.status !== 'draft') {
    fail('E_GATE', `只有 draft 路線可以被 approve，當前狀態: ${route.status}`);
  }
  // 預設套裝骨架必須先補齊執行細節才能批准（骨架只是組合完整性佔位，不可直接執行）
  const skeletons = (route.phases || []).filter((p) => p?.suiteSkeleton === true);
  if (skeletons.length) {
    fail(
      'E_GATE',
      `預設套裝成員仍是骨架（${skeletons.map((p) => p.id).join('、')}）：批准前必須補齊執行細節` +
        `（按成員型別填 executor/command/targets/steps，kind 改為 execute 或 manual），並移除 suiteSkeleton 標記後重新 approve。`
    );
  }
  enforceSecurityPolicyOnApprove(route, apiSurface);
  enforceDepthPolicyOnApprove(route, apiSurface);
  enforceFullFlowPolicyOnApprove(route, fullFlowCtx);
  route.status = 'approved';
  route.approvedAt = nowIso();
  route.updatedAt = nowIso();
  saveRoute(archiveDir, route);
  return route;
}

export function computeNextActions(route) {
  const acts = [];
  if (route.terminated) {
    acts.push(
      `鏈路已被階段 "${route.terminated.byPhase}" 終止（${route.terminated.reason}）。處置路徑協議已定死，不詢問使用者：先 record_triage 歸因（code-bug 必劃 P0–P3）——test-bug/environment 是我方用例或環境問題，沙箱內修好後 update_phase(該階段, status="in-progress") 解除終止並重跑；code-bug 是被測產品缺陷，絕不修產品程式碼：換用合法資料/繞開缺陷路徑能讓該階段完成本職驗證就調整沙箱內用例後解除終止重跑（缺陷本體安排在對應深度階段如 negative 如實覆蓋），核心流被阻斷且無替代路徑則直接 finalize_report 如實收尾（outcome=aborted，缺陷置頂）。禁止把"修不修/要不要繼續/跳不跳過"編成選項拋給使用者。`
    );
  }
  if (route.status === 'draft') {
    acts.push('將路線方案（階段列表、每階段範圍與准入門禁）展示給使用者評審；使用者確認後呼叫 save_route(action="approve")。');
  }
  const inProg = route.phases.find((p) => p.status === 'in-progress');
  const awaiting = route.phases.find((p) => p.status === 'awaiting-approval');
  const nextPending = route.phases.find((p) => p.status === 'pending');
  const allTerminal = route.phases.every((p) => TERMINAL.has(p.status));

  if (awaiting) {
    acts.push(`階段 "${awaiting.id}" 處於 awaiting-approval：把失敗情況如實呈現給使用者並等待指示；呈現的選項不得包含"修復被測程式碼"（只測不修，修復建議寫進 triage note 與最終報告即可）。`);
  }
  if (!route.terminated) {
    const blocked = route.phases.find((p) => p.status === 'blocked');
    if (blocked) {
      acts.push(
        `階段 "${blocked.id}" 被 block（${blocked.reason || '上游失敗/跳過傳播'}）。上游按失敗歸因協議處置（test-bug 修沙箱內用例復跑；code-bug 只記錄劃級、不修被測程式碼）後 update_phase(phaseId="${blocked.id}", status="in-progress") 顯式解鎖，處置全程不詢問使用者。`
      );
    }
  }
  if (inProg) {
    if (route.mode === 'generate-only') {
      acts.push(`階段 "${inProg.id}"：僅生成模式下不執行測試；用 host 的寫檔案工具產出用例後 update_phase(status="passed")，或將 execute 類階段標記 skipped。`);
    } else if (inProg.kind === 'execute') {
      const run = lastRunOf(inProg);
      if (!run) {
        acts.push(`階段 "${inProg.id}"（execute）：用例就緒後呼叫 run_tests(phaseId="${inProg.id}")。`);
      } else if (run.status === 'failed' || run.exitCode !== 0 || (run.summary?.failed ?? 0) > 0) {
        const zeroCases = run.exitCode !== 0 && (run.summary?.total ?? 0) === 0;
        if (zeroCases) {
          acts.push(
            `階段 "${inProg.id}" 執行崩潰且解析到 0 個用例（${run.runId}，exit=${run.exitCode}）：通常是命令/環境問題，查 runDir 下 raw/ 與 console-*.log。` +
              `此狀態 environment 歸因無法放行 passed——修復後重跑，或將階段標記 failed / skipped(reason)。`
          );
        } else {
          acts.push(
            `階段 "${inProg.id}" 上次執行失敗（${run.runId}，失敗 ${run.summary?.failed ?? '?'} 條）：record_triage(runId="${run.runId}") 逐條歸因（test-bug→修用例重跑；code-bug→標記 failed 阻斷；environment→修復環境後重跑）。`
          );
        }
      } else {
        acts.push(`階段 "${inProg.id}" 上次執行通過：update_phase(phaseId="${inProg.id}", status="passed")。`);
      }
    } else {
      acts.push(`階段 "${inProg.id}"（${inProg.kind}）：完成該階段的生成/分析工作後 update_phase(status="passed")。`);
    }
  } else if (!allTerminal && nextPending && route.status !== 'draft') {
    acts.push(`update_phase(phaseId="${nextPending.id}", status="in-progress") 開始下一階段。`);
  }
  if (allTerminal && route.status === 'completed') {
    acts.push('本歸檔已完成，報告見 report/00-總覽.md（分冊報告，用例清單在 report/cases/）。有新任務請 init_archive 開新歸檔。');
  } else if (allTerminal && route.status !== 'completed') {
    acts.push('所有階段已終態：呼叫 finalize_report 生成最終彙總報告。');
  }
  return acts;
}

export function findRunResultPath(archiveDir, runId) {
  const runsDir = path.join(archiveDir, 'runs');
  if (!fs.existsSync(runsDir)) {
    fail('E_NOT_FOUND', `歸檔中沒有任何執行記錄（${runsDir} 不存在）`);
  }
  for (const name of fs.readdirSync(runsDir)) {
    const resultPath = path.join(runsDir, name, 'result.json');
    if (!fs.existsSync(resultPath)) continue;
    const result = readJson(resultPath);
    if (result?.runId === runId) return { runDir: path.join(runsDir, name), resultPath, result };
  }
  fail('E_NOT_FOUND', `未找到 runId="${runId}" 的執行記錄`);
}

export { serializeRunRef, lastRunOf, TERMINAL };
