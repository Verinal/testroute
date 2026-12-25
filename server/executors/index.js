// 執行器登入檔 + 統一執行入口（構建命令 → 執行 → 解析 → 規範化 TestResult）。
// 支援兩類執行器：外部命令型（buildCommand + parse）與內建型（run 直接管執行，如 health/sca）。
import path from 'node:path';
import fs from 'node:fs';
import { runCommand } from '../run.js';
import { truncate } from '../validate.js';
import { statusFromRun } from '../result.js';
import { vitest, jestAdapter } from './jsonreport.js';
import { pytest } from './pytest.js';
import { generic } from './generic.js';
import { health } from './health.js';
import { sca } from './sca.js';
import { e2e } from './e2e.js';
import { playwright, verifyEvidenceGate } from './playwright.js';
import { secrets } from './secrets.js';
import { securityProbe } from './securityprobe.js';
import { engineIdentity } from '../version.js';

export const EXECUTORS = {
  vitest,
  jest: jestAdapter,
  pytest,
  generic,
  health,
  sca,
  e2e,
  playwright,
  secrets,
  'security-probe': securityProbe,
};

export function getExecutor(id) {
  const ex = EXECUTORS[id];
  if (!ex) {
    const ids = Object.keys(EXECUTORS).join(' | ');
    throw new Error(`未知執行器 "${id}"（可選: ${ids}）`);
  }
  return ex;
}

export async function execute({
  root,
  executorId,
  command,
  paths = [],
  selectors = [],
  testPattern = null,
  outDir,
  timeoutMs = 300000,
  pythonBin,
  targets = [],
  steps = [],
  archiveDir,
  config = {},
  evidence = 'full',
  evidenceReason = '',
  retries = 0,
}) {
  const ex = getExecutor(executorId);
  const startedAt = new Date().toISOString();
  const t0 = Date.now();

  let cmd;
  let proc;
  let parsed;
  let outFile = null;
  let plan = null; // playwright 證據編排結果（wrapper 路徑/命令補丁/notes）

  if (typeof ex.run === 'function') {
    // 內建執行器：自帶執行邏輯（archiveDir/config 供 security-probe 等讀取盤點與階段配置）
    ({ proc, parsed } = await ex.run({ root, targets, steps, timeoutMs, archiveDir, config }));
    cmd = proc.command || `(內建執行器 ${ex.id})`;
  } else {
    outFile = ex.artifactName ? path.join(outDir, ex.artifactName) : null;
    // playwright：證據鏈硬約定（evidence=full 預設）——先做證據編排（生成證據 wrapper config、
    // 給自定義命令補 --trace on/--output/--config、探測 ffmpeg 決定 video 開關），再據此構建命令
    if (ex.id === 'playwright' && typeof ex.evidencePlan === 'function') {
      plan = ex.evidencePlan({ root, outDir, command, evidence, retries });
      command = plan.command ?? command;
    }
    cmd = executorId === 'generic' ? command : ex.buildCommand({ paths, outFile, command, pythonBin, evidence, plan, retries, selectors, testPattern });
    const env = {
      // API 覆蓋清單落點（全部外部執行器共用）：沙箱指令碼把本次觸及的端點寫入這個檔案（JSON 陣列），
      // run_tests 收集進 run 記錄，finalize 報告據此生成「盤點 vs 實測」API 覆蓋對照
      TESTROUTE_COVERAGE_FILE: path.join(outDir, 'api-coverage.json'),
    };
    // 端點/頁面盤點快照落點（run_tests 在呼叫前把盤點寫入歸檔）：存在才注入，
    // 沙箱指令碼據此對齊盤點路徑（路徑引數用 {p}），系統性鋪滿端點而不是憑感覺挑幾個
    try {
      if (archiveDir && fs.statSync(path.join(archiveDir, 'api-endpoints.json')).isFile()) {
        env.TESTROUTE_ENDPOINTS_FILE = path.join(archiveDir, 'api-endpoints.json');
      }
    } catch {
      /* 無盤點快照 → 不設變數 */
    }
    try {
      if (archiveDir && fs.statSync(path.join(archiveDir, 'web-pages.json')).isFile()) {
        env.TESTROUTE_PAGES_FILE = path.join(archiveDir, 'web-pages.json');
      }
    } catch {
      /* 無頁面盤點 → 不設變數 */
    }
    // 頁面覆蓋上報落點：browser-e2e 用例把實際訪問過的頁面路由寫入（JSON 陣列，"/login" 或 {path}）
    env.TESTROUTE_PAGES_COVERAGE_FILE = path.join(outDir, 'pages-coverage.json');
    // 逐用例結果上報落點：generic 指令碼把每個用例的 {name, status, message?} 寫入（JSON 陣列）——
    // 只打彙總行/只有 exit code 的 run 沒有用例級結果，update_phase 標 passed 會被門禁攔下
    env.TESTROUTE_RESULTS_FILE = path.join(outDir, 'case-results.json');
    // 約定資料夾 .testfile/（僅根目錄生效）：存在時暴露絕對路徑給沙箱指令碼只讀取用
    try {
      if (fs.statSync(path.join(root, '.testfile')).isDirectory()) {
        env.TESTROUTE_TESTFILE_DIR = path.join(root, '.testfile');
      }
    } catch {
      /* 無 .testfile → 不設變數（相容） */
    }
    // 顯式截圖/產物落點：**全執行器注入**（不只 playwright）——沙箱腳本一律用這個絕對路徑落證據，
    // 禁止相對路徑或 `|| '.'` 式回退（真實事故：generic 腳本寫 `env.TESTROUTE_ARTIFACTS_DIR || '.'`，
    // 引擎未注入 → 回退 CWD=專案子目錄，8 張相容性截圖散落專案樹；finalize 殘留門禁由此而設）
    env.TESTROUTE_ARTIFACTS_DIR = path.join(outDir, 'artifacts');
    if (executorId === 'playwright' && outFile) {
      env.PLAYWRIGHT_JSON_OUTPUT_DIR = outDir;
      env.PLAYWRIGHT_JSON_OUTPUT_NAME = path.basename(outFile);
    }
    proc = await runCommand({ cwd: root, command: cmd, timeoutMs, env });
    parsed = ex.parse({ root, outFile, proc, command: cmd, startedAt, outDir });
  }

  const durationMs = Date.now() - t0;
  const finishedAt = new Date().toISOString();

  const summary = parsed.summary || { total: 0, passed: 0, failed: 0, skipped: 0, durationMs: 0 };
  if (!summary.durationMs) summary.durationMs = durationMs; // 執行器未給出用例耗時 → 回退為整次執行牆鍾時長

  let status = statusFromRun({ exitCode: proc.exitCode, summary });
  if (status === 'passed-empty' && proc.exitCode === 0) status = 'passed';
  if (parsed._status && summary.total === 0) status = parsed._status;
  if (proc.timedOut) status = 'failed';

  const result = {
    schemaVersion: 1,
    engine: engineIdentity(), // 版本錨：這份 result.json 由哪個版本/哪次構建的引擎產出
    runId: null, // writeRun 時回填
    phaseId: null, // 呼叫方回填
    executor: executorId,
    command: cmd,
    startedAt,
    finishedAt,
    durationMs,
    exitCode: proc.exitCode,
    timedOut: !!proc.timedOut,
    status,
    parseStatus: parsed.parseStatus,
    summary: {
      total: summary.total,
      passed: summary.passed,
      failed: summary.failed,
      skipped: summary.skipped,
      durationMs: summary.durationMs || 0,
    },
    suites: parsed.suites || [],
    coverage: { type: 'none' },
    artifacts: parsed.artifacts || [],
    raw: {
      stdoutTail: truncate(proc.stdout, 4000),
      stderrTail: truncate(proc.stderr, 4000),
    },
    triage: null,
    warnings: [
      ...(parsed.warnings || []),
      ...(plan?.notes || []),
      ...(proc.timedOut ? [`執行超時（>${timeoutMs}ms），程式樹已被終止`] : []),
      ...(proc.spawnError ? [`spawn 異常: ${proc.spawnError}`] : []),
    ],
  };

  // 證據門禁（playwright）：run 結束後核對 trace/截圖/video 附件是否真的落地；off 時只留痕不核對
  if (ex.id === 'playwright') {
    if (evidence === 'off') {
      result.evidenceGate = { level: 'off', reason: evidenceReason, compliant: null };
      result.warnings.push('證據鏈已顯式關閉（evidence=off）——本 run 無 trace/video/截圖證據，理由已留痕。');
    } else {
      const gate = verifyEvidenceGate({ suites: parsed.suites || [], level: evidence, videoEnabled: plan ? plan.videoEnabled : true });
      result.evidenceGate = { ...gate, reason: evidenceReason || null };
      result.warnings.push(...gate.warnings);
    }
  }

  return { result, proc, outFile, command: cmd };
}
