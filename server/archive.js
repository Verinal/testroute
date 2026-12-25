// 歸檔腳手架：目錄結構由工具確定性建立（不允許 LLM 手搓），manifest 記錄事件流。
import path from 'node:path';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { fail, truncate } from './validate.js';
import { engineIdentity, engineLabel } from './version.js';
import { compileSkillInsights } from './insights.js';
import { appendLive, appendProgress, ensureLiveHeader } from './diagnostics.js';
import {
  ensureDir,
  nowIso,
  nowStamp,
  archivesDir,
  listArchives,
  resolveArchiveDir,
  slug,
  readJson,
  writeJson,
  fileExists,
  relFrom,
  toPosix,
  resolveDottedModulePath,
} from './paths.js';
import { loadRoute, saveRoute, findRunResultPath, securityCoverage, fullFlowContext, fullFlowCoverage, browserE2eMinCases, mergedPhaseRuns, maybeCarryOverTriage, isFailedRun, ROUTE_FILE } from './route.js';
import { failureFingerprint } from './result.js';
import { loadProvision, buildUninstallBlock, detectWorkspaceChanges, recordModification } from './provision.js';
import { snapshotStrayBaseline, scanStrays, acknowledgeStrays, STRAYS_LOG_FILE } from './strays.js';
import { snapshotTestGate, verifyTestGate, acknowledgeTestGate, gateViolationError } from './testgate.js';
import { testfileManifest } from './testfile.js';
import { getStage } from './stages.js';
import { coverageAgainstInventory, coverageMatrix, loadApiSurface, normalizeEndpoint, looseMatch, applyFocusToSurface } from './apimap.js';
import { loadWebSurface, normalizePagePath } from './detect.js';
import { scanManifestTaints } from './integrity.js';

export const STRUCTURE_VERSION = 1;
export const MANIFEST_FILE = 'manifest.json';
export const SANDBOX_DIR = 'sandbox';
// LLM 會話臨時檔約定去處（引數檔/重定向檔/日誌/一次性腳本/中間產物）——finalize 時整目錄清理
export const WORKTMP_DIR = 'worktmp';

// 解析降級態：此時 summary 計數不代表真實用例數（0過/0敗/0跳 ≠ 未執行），報告必須明示
const UNPARSED_PARSE = new Set(['exit-code-only', 'parse-error']);

// 階段 → 覆蓋深度種類預設歸類（與 tools.js 的 kindsForPhase 同一語義）：run 上報的端點若未顯式
// 宣告 kinds，按所在階段計入對應深度（negative 階段的觸及=negative 用例；其餘=functional）。
const PHASE_KIND_DEFAULT = { negative: ['negative'], boundary: ['boundary'], authz: ['authz'] };

export function sandboxDirOf(archiveDir) {
  return path.join(archiveDir, SANDBOX_DIR);
}

// ---------- worktmp 收納與清理 ----------
// LLM 會話的引數檔/重定向檔/日誌/一次性腳本等臨時產物約定放 worktmp/（SKILL.md 臨時檔約定）。
// finalize 時：歸檔根目錄未被引擎識別的散檔先併入 worktmp/，再整目錄刪除——中間產物不入正式證據鏈
// （manifest/runs/報告封章都不引用它們），但刪除清單如實回報，透明可追責。子目錄一律不動（證據本體）。
const WORKTMP_KEEP = new Set([
  MANIFEST_FILE,
  ROUTE_FILE,
  'api-coverage.json',
  'api-endpoints.json',
  'web-pages.json',
  'workspace-changes.json',
  'testfile-hashes.json',
  'testfile-manifest.json',
  'provision.json',
  'strays-baseline.json',
  'strays-log.json',
  'final-report.md',
  'final-report.html',
]);

function listFilesRel(dir, prefix, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) listFilesRel(path.join(dir, e.name), rel, out);
    else out.push(rel);
  }
}

export function tidyWorktmp(archiveDir) {
  const worktmp = path.join(archiveDir, WORKTMP_DIR);
  const removed = [];
  // 先記錄 worktmp/ 既有內容（將隨目錄一起刪除的臨時檔）
  if (fs.existsSync(worktmp)) listFilesRel(worktmp, WORKTMP_DIR, removed);
  let entries;
  try {
    entries = fs.readdirSync(archiveDir, { withFileTypes: true });
  } catch {
    entries = [];
  }
  for (const e of entries) {
    if (!e.isFile()) continue;
    if (WORKTMP_KEEP.has(e.name) || /^(manifest|route)-residual-/.test(e.name)) continue;
    ensureDir(worktmp);
    try {
      fs.renameSync(path.join(archiveDir, e.name), path.join(worktmp, e.name));
      removed.push(`${WORKTMP_DIR}/${e.name}`);
    } catch {
      /* 併入失敗（檔案佔用等）不阻塞 finalize，留在原地 */
    }
  }
  if (fs.existsSync(worktmp)) {
    try {
      fs.rmSync(worktmp, { recursive: true, force: true });
    } catch {
      /* 刪除失敗不阻塞 finalize */
    }
  }
  return { removed };
}

function applyGitignore(root, archiveDir) {
  const gi = path.join(root, '.gitignore');
  let content = '';
  if (fs.existsSync(gi)) content = fs.readFileSync(gi, 'utf8');
  if (/^test-archives\/?$/m.test(content)) return false;
  const line = 'test-archives/\n';
  fs.writeFileSync(gi, content + (content.endsWith('\n') || !content ? '' : '\n') + line, 'utf8');
  appendEvent(archiveDir, 'gitignore', '已將 test-archives/ 追加到 .gitignore');
  // 唯一一次對專案檔案的改動，登記進臺賬（final-report 的改動登記表會列出；刪除 test-archives/ 後該行可留可刪）
  recordModification(root, archiveDir, [{ path: '.gitignore', kind: 'modified', note: '追加 test-archives/ 忽略行（gitignore=true），防歸檔進 git' }]);
  return true;
}

// runs/ 下遞迴統計 result.json——執行證據的唯一口徑（只有空 raw/ 目錄不算執行記錄）
function countRunResults(archiveDir) {
  const runsDir = path.join(archiveDir, 'runs');
  if (!fs.existsSync(runsDir)) return 0;
  let n = 0;
  const stack = [runsDir];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.isDirectory()) stack.push(path.join(dir, e.name));
      else if (e.isFile() && e.name === 'result.json') n++;
    }
  }
  return n;
}

// route 引用但 runs/ 下已無 result.json 的 runId（殘骸判定用；route 缺失/損壞返回 []，損壞由呼叫方另行標記）
function phantomRunRefs(archiveDir, route) {
  if (!route || !Array.isArray(route.phases)) return [];
  const missing = [];
  for (const p of route.phases) {
    for (const r of p.runs || []) {
      const runId = typeof r === 'string' ? r : r?.runId;
      if (runId && !fs.existsSync(path.join(archiveDir, 'runs', String(runId), 'result.json'))) {
        missing.push(String(runId));
      }
    }
  }
  return missing;
}

export function initArchive(root, { label = '', gitignore = false } = {}) {
  const archivesRoot = archivesDir(root);
  const latestName = listArchives(root)[0];
  const latest = latestName ? path.join(archivesRoot, latestName) : null;
  let forkedFrom = null;

  // 最新歸檔的四種狀態（執行證據一律以 runs/ 下的 result.json 計數）：
  //   ① 空殼（無路線、零執行證據、事件流乾淨）→ 冪等複用。否則重複 init 會靜默切到第二個空歸檔，
  //     後續預設 archiveDir 的呼叫狀態"看起來全丟了"。
  //   ② 殘骸（零執行證據，但留有執行嘗試或損壞痕跡：孤兒 run 事件 / route 引用不存在的 run /
  //     未知事件型別 / manifest 或 route 損壞）→ 就地重置：舊 manifest/route 備份留證後重建，歸檔名
  //     不變。典型成因是宿主把 test-archives/ 刪除或部分還原（編輯器 checkpoint 回滾會按舊賬本把
  //     manifest/route 復活，執行記錄卻已隨目錄消失）——續用會讓 run 事件永遠無法對賬（整份歸檔
  //     永久 TAMPERED），靜默分叉則製造"一次測試兩個結果"的困惑，重置是唯一兩全的出口。
  //   ③ 純草稿殘留（有路線、零執行證據、無任何執行嘗試痕跡）→ 另開新歸檔（尊重 label 分叉語義），
  //     響應帶 forkedFrom 說明，不再靜默。
  //   ④ 已有執行記錄/報告 → 另開新歸檔（歷史證據不可擾動），響應帶 forkedFrom 說明。
  if (latest && fs.existsSync(path.join(latest, MANIFEST_FILE))) {
    const runResults = countRunResults(latest);
    // 報告存在性雙形態：v0.7.0 起 report/ 文件夾（入口 00-總覽.md）；歷史歸檔為單檔 final-report.md
    const hasReport =
      fs.existsSync(path.join(latest, 'final-report.md')) || fs.existsSync(path.join(latest, 'report', '00-總覽.md'));
    if (runResults > 0 || hasReport) {
      forkedFrom = {
        archive: latestName,
        archiveDir: latest,
        reason: `最新歸檔 ${latestName} 已有${runResults > 0 ? ` ${runResults} 份執行記錄` : ''}${
          hasReport ? `${runResults > 0 ? '與' : ''}最終報告` : ''
        }——保留為歷史證據，本次另開新歸檔（後續預設 archiveDir 落在新歸檔）。`,
      };
    } else {
      const routeFile = path.join(latest, ROUTE_FILE);
      const routeFileExists = fs.existsSync(routeFile);
      let route = null;
      if (routeFileExists) {
        try {
          route = JSON.parse(fs.readFileSync(routeFile, 'utf8'));
        } catch {
          route = null; // 損壞 → 按殘骸處理（readJson 會直接拋錯，殘骸判定必須"損壞也可判"）
        }
      }
      const taints = scanManifestTaints(latest);
      const phantom = phantomRunRefs(latest, route);
      const traces =
        taints.corrupt ||
        (routeFileExists && !route) ||
        taints.runEventIds.length > 0 ||
        taints.unknownTypes.length > 0 ||
        phantom.length > 0;

      if (!routeFileExists && !traces) {
        // ① 空殼冪等複用
        const ignored = gitignore ? applyGitignore(root, latest) : false;
        appendEvent(latest, 'init', 'init_archive 複用空歸檔（冪等，未新建）');
        return {
          archiveDir: latest,
          archiveName: latestName,
          manifestPath: path.join(latest, MANIFEST_FILE),
          sandboxDir: sandboxDirOf(latest),
          reused: true,
          ...(ignored ? { gitignoreAdded: true } : {}),
        };
      }

      if (traces) {
        // ② 殘骸就地重置
        const stamp = nowStamp();
        const reasons = [];
        if (taints.corrupt) reasons.push('manifest.json 損壞');
        if (routeFileExists && !route) reasons.push('route.json 損壞');
        if (taints.runEventIds.length) {
          reasons.push(`manifest 留有 ${taints.runEventIds.length} 個 run 事件但執行記錄（result.json）已全部缺失`);
        }
        if (phantom.length) reasons.push(`route 引用了 ${phantom.length} 個不存在的 run（${phantom.slice(0, 3).join('、')}）`);
        if (taints.unknownTypes.length) reasons.push(`manifest 含未知事件型別（${taints.unknownTypes.join('、')}）`);
        // 備份留證：殘骸不銷燬證據，只移出主位
        const backedUp = [];
        if (fs.existsSync(path.join(latest, MANIFEST_FILE))) {
          const bak = `manifest-residual-${stamp}.json`;
          fs.copyFileSync(path.join(latest, MANIFEST_FILE), path.join(latest, bak));
          backedUp.push(bak);
        }
        if (routeFileExists) {
          const bak = `route-residual-${stamp}.json`;
          fs.copyFileSync(routeFile, path.join(latest, bak));
          fs.rmSync(routeFile);
          backedUp.push(bak);
        }
        // 只讀基線缺失時重建（殘骸常連 testfile-hashes.json 一起丟失）；基線尚存時不覆蓋，
        // 避免把專案測試指令碼在此期間的改動靜默吸收進基線
        let gateFileCount = null;
        if (!fs.existsSync(path.join(latest, 'testfile-hashes.json'))) {
          gateFileCount = snapshotTestGate(root, latest);
        }
        for (const sub of ['runs', 'testcases', 'manual-cases', 'diagnostics', SANDBOX_DIR, WORKTMP_DIR]) {
          ensureDir(path.join(latest, sub));
        }
        ensureLiveHeader(latest); // 空殼複用：即時視窗檔頭預建（殘留檔按冪等語義保留原內容）
        writeJson(path.join(latest, MANIFEST_FILE), {
          archiveId: latestName,
          structureVersion: STRUCTURE_VERSION,
          createdAt: nowIso(),
          projectRoot: root,
          ...(gateFileCount !== null ? { testGateFiles: gateFileCount } : {}),
          events: [
            {
              at: nowIso(),
              type: 'init',
              detail: `殘骸歸檔已就地重置（${reasons.join('；')}）——零執行證據，續用會讓 run 事件永遠無法對賬；舊 manifest/route 備份為 ${backedUp.join('、') || '（無）'}，本歸檔繼續使用`,
            },
          ],
        });
        const ignored = gitignore ? applyGitignore(root, latest) : false;
        return {
          archiveDir: latest,
          archiveName: latestName,
          manifestPath: path.join(latest, MANIFEST_FILE),
          sandboxDir: sandboxDirOf(latest),
          huskReset: {
            reasons,
            orphanRunEvents: taints.runEventIds.length,
            phantomRunRefs: phantom.length,
            unknownEventTypes: taints.unknownTypes,
            manifestCorrupt: taints.corrupt,
            backedUp,
          },
          ...(ignored ? { gitignoreAdded: true } : {}),
        };
      }

      // ③ 純草稿殘留 → 另開新歸檔（label 分叉語義），說明原因
      forkedFrom = {
        archive: latestName,
        archiveDir: latest,
        reason: `最新歸檔 ${latestName} 有路線但零執行記錄（純草稿/規劃殘留，無執行嘗試痕跡）——按 label 語義另開新歸檔，舊歸檔保留備查。`,
      };
    }
  }

  const name = `${nowStamp()}${label ? '-' + slug(label) : ''}`;
  const dir = path.join(archivesRoot, name);
  if (fs.existsSync(dir)) fail('E_CONFLICT', `歸檔目錄已存在: ${dir}`);
  ensureDir(dir);
  ensureDir(path.join(dir, 'runs'));
  ensureDir(path.join(dir, 'testcases'));
  ensureDir(path.join(dir, 'manual-cases'));
  ensureDir(path.join(dir, 'diagnostics')); // 工具報錯側車（skill 自檢資料源）；舊歸檔由寫入端懶建兜底
  ensureLiveHeader(dir); // 即時視窗兩份檔預建（skill-insights-live 兩層語義 / progress-live 純進度）——空檔自解釋
  ensureDir(sandboxDirOf(dir));
  ensureDir(path.join(dir, WORKTMP_DIR));

  // 只讀門禁基線：專案自有測試指令碼雜湊快照（沙箱在 test-archives/ 下，天然排除在外）
  const gateFileCount = snapshotTestGate(root, dir);

  // 殘留檔門禁基線：專案樹檔案清單快照（finalize 時對比找「本次測試新建、散落歸檔外」的檔案）
  let strayFileCount = 0;
  try {
    strayFileCount = snapshotStrayBaseline(root, dir);
  } catch {
    /* 基線失敗不阻塞建檔：finalize 掃描會走 created-at-fallback */
  }

  // 約定資料夾 .testfile/ 快照留痕：記錄當時檢測到的檔案清單，報告可對賬（只記錄，不復制內容）
  let testfileNote = '';
  try {
    const tf = testfileManifest(root);
    if (tf) {
      writeJson(path.join(dir, 'testfile-manifest.json'), tf);
      testfileNote = `；.testfile/ 資料夾已登記（${tf.totalFiles} 個檔案，清單見 testfile-manifest.json）`;
    }
  } catch {
    /* 檢測失敗不阻塞建檔 */
  }

  const manifest = {
    archiveId: name,
    structureVersion: STRUCTURE_VERSION,
    createdAt: nowIso(),
    projectRoot: root,
    testGateFiles: gateFileCount,
    engine: engineIdentity(),
    events: [{ at: nowIso(), type: 'init', detail: `歸檔目錄已建立（測試指令碼只讀基線 ${gateFileCount} 個檔案${strayFileCount ? `；殘留掃描基線 ${strayFileCount} 個檔案` : ''}）${testfileNote}｜引擎 ${engineLabel()}` }],
  };
  writeJson(path.join(dir, MANIFEST_FILE), manifest);

  if (gitignore) applyGitignore(root, dir);

  return {
    archiveDir: dir,
    archiveName: name,
    manifestPath: path.join(dir, MANIFEST_FILE),
    sandboxDir: sandboxDirOf(dir),
    ...(forkedFrom ? { forkedFrom } : {}),
  };
}

export function getArchiveContext(root, archiveDir) {
  const dir = resolveArchiveDir(root, archiveDir || '');
  if (!dir) {
    fail(
      'E_NOT_FOUND',
      `未找到歸檔目錄（${archiveDir || 'root 下無歸檔'}）。請先呼叫 init_archive 建立歸檔。`
    );
  }
  const manifestPath = path.join(dir, MANIFEST_FILE);
  const manifest = readJson(manifestPath);
  if (!manifest) fail('E_CORRUPT', `manifest.json 缺失或損壞: ${manifestPath}`);
  return { dir, name: path.basename(dir), manifest, manifestPath };
}

export function appendEvent(ctxOrDir, type, detail = '') {
  const dir = typeof ctxOrDir === 'string' ? ctxOrDir : ctxOrDir.dir;
  const manifestPath = path.join(dir, MANIFEST_FILE);
  const manifest = readJson(manifestPath) || { events: [] };
  manifest.events = manifest.events || [];
  manifest.events.push({ at: nowIso(), type, detail });
  writeJson(manifestPath, manifest);
}

// ---------- 執行記錄 ----------

export function nextRunSlot(archiveDir, phaseId) {
  const runsDir = path.join(archiveDir, 'runs');
  ensureDir(runsDir);
  let max = 0;
  const re = new RegExp(`^${phaseId}-(\\d+)$`);
  for (const name of fs.readdirSync(runsDir)) {
    const m = re.exec(name);
    if (m) max = Math.max(max, parseInt(m[1], 10));
  }
  const index = max + 1;
  const runId = `${phaseId}-${String(index).padStart(2, '0')}`;
  const runDir = path.join(runsDir, runId);
  return { index, runId, runDir };
}

// 預分配槽位並建好 raw 目錄（執行器在命令執行前就需要寫出路徑）
export function prepareRun(archiveDir, phaseId) {
  const slot = nextRunSlot(archiveDir, phaseId);
  const rawDir = path.join(slot.runDir, 'raw');
  ensureDir(rawDir);
  // 用例顯式逐步截圖（TESTROUTE_ARTIFACTS_DIR）與 playwright 產物（--output）的共同落點，先建好
  ensureDir(path.join(rawDir, 'artifacts'));
  return { ...slot, rawDir };
}

export function writeRun(archiveDir, phaseId, result, proc, slot) {
  if (!slot) slot = prepareRun(archiveDir, phaseId);
  const rawDir = slot.rawDir || path.join(slot.runDir, 'raw');
  ensureDir(rawDir);

  result.runId = slot.runId;

  // 證據收養（reuse 輪）：沿用重驗的 result 複製自上輪，附件路徑與 --output 都指向上輪 raw/——
  // 把上輪 raw/ 的內容收養進本輪槽位（rename，同卷零拷貝），路徑改指本輪。配合 retention
  // 「舊輪 raw/ 即刪」，證據跟著最新輪走，報告（只列最近一輪）引用永遠有效。
  if (result.reusedOf && slot.runId !== result.reusedOf) {
    try {
      const prevRaw = path.join(archiveDir, 'runs', String(result.reusedOf), 'raw');
      if (fs.existsSync(prevRaw)) {
        for (const e of fs.readdirSync(prevRaw, { withFileTypes: true })) {
          const src = path.join(prevRaw, e.name);
          const dst = path.join(rawDir, e.name);
          if (!fs.existsSync(dst)) {
            fs.renameSync(src, dst);
          } else if (e.isDirectory()) {
            // prepareRun 預建了空 artifacts/——同名目錄逐項併入（rename 整目錄會被擋），不可漏拷
            for (const e2 of fs.readdirSync(src, { withFileTypes: true })) {
              const s2 = path.join(src, e2.name);
              const d2 = path.join(dst, e2.name);
              if (!fs.existsSync(d2)) fs.renameSync(s2, d2);
            }
          }
        }
        fs.rmSync(prevRaw, { recursive: true, force: true });
      }
      const fromWin = prevRaw;
      const fromPosix = toPosix(prevRaw);
      const toWin = rawDir;
      const toPosixStr = toPosix(rawDir);
      const fix = (v) => {
        if (typeof v !== 'string') return v;
        if (v.startsWith(fromWin)) return toWin + v.slice(fromWin.length);
        if (v.startsWith(fromPosix)) return toPosixStr + v.slice(fromPosix.length);
        return v;
      };
      // --output 幽靈指針：複製的命令仍指來源輪的 artifacts——重寫成本輪（收養後檔案就在這），
      // 否則 result.json 的命令像「證據寫進了別輪」的 bug（run-28 教訓）
      result.command = String(result.command || '').replace(
        /--output(?:=|\s+)"[^"]*"/,
        `--output="${toPosix(path.join(rawDir, 'artifacts'))}"`
      );
      for (const s of result.suites || []) {
        for (const c of s.cases || []) {
          for (const a of c.attachments || []) a.path = fix(a.path);
        }
      }
      for (const a of result.artifacts || []) {
        if (a && typeof a === 'object' && a.path) a.path = fix(a.path);
      }
    } catch {
      /* 收養失敗不影響 run 記錄本身——沿用輪的證據仍在來源輪槽位（若未被修剪） */
    }
  }

  if (proc) {
    if (proc.stdout) fs.writeFileSync(path.join(rawDir, 'console-stdout.log'), proc.stdout, 'utf8');
    if (proc.stderr) fs.writeFileSync(path.join(rawDir, 'console-stderr.log'), proc.stderr, 'utf8');
  }

const resultPath = path.join(slot.runDir, 'result.json');
writeJson(resultPath, result);
appendEvent(archiveDir, 'run', `階段 ${phaseId} 執行完成: ${slot.runId}`);
// 即時進度檔（diagnostics/progress-live.md）：每 run 一行 + run 級信號；非封章工作檔，權威統計以最終報告為準
try {
  const s = result.summary || {};
  appendProgress(archiveDir, `[${result.finishedAt}] ${slot.runId}: ${result.status}（${s.passed ?? '?'}過/${s.failed ?? '?'}敗/${s.skipped ?? '?'}跳）`);
  if (result.reusedOf) appendProgress(archiveDir, `  ↳ 沿用 run ${result.reusedOf} 產物重驗（未執行測試）`);
  if (result.timedOut) {
    // 懷疑層（v0.8.2 兩層 live）：誰的鍋待裁決——agent 傳的預算/引擎預設/專案真耗時
    appendLive(
      archiveDir,
      `[懷疑·超時作廢] ${slot.runId} @ ${result.finishedAt}`,
      `執行超時被終止（${Math.round((result.durationMs || 0) / 1000)}s）——timeoutMs 預算 vs 實際耗時，責任待裁決（agent 傳值/引擎預設/專案真實耗時）；反覆全軍覆沒時先調大 timeoutMs。`,
    );
  }
  const eg = result.evidenceGate;
  if (eg && eg.compliant === false) {
    const miss = Array.isArray(eg.missing) && eg.missing.length ? eg.missing.map((m) => `${m.kind} ${m.present}/${m.total}`).join('、') : '見 warnings';
    appendLive(
      archiveDir,
      `[懷疑·證據門禁未達標] ${slot.runId} @ ${result.finishedAt}`,
      `level=${eg.level}，缺：${miss}——可能是 wrapper 注入失敗（skill）、agent 刪旗標、或環境缺 ffmpeg，待裁決；出路見 update_phase 的 E_GATE 提示。`,
    );
  }
  // 確定層：報告找回 fallback 打響 = 引擎承諾的報告落點契約失守
  const rescueHit = (result.warnings || []).find((w) => /未找到 Playwright JSON 報告|JSON 報告不在預期位置/.test(String(w)));
  if (rescueHit) {
    appendLive(archiveDir, `[確定·報告找回] ${slot.runId} @ ${result.finishedAt}`, String(rescueHit).slice(0, 300));
  }
  // 懷疑層：配置性重跑即時偵測（輕量版）——與上一輪同階段 run 比核心命令（剝工具注入旗標），沙箱零改動。
  // 豁免與 finalize 版（insights.js）同一視線（v0.8.7 對齊，此前 live 誤報 7/10）：
  // ① 引擎內建復跑（retryFailedOnce）：與上輪間隔 < 5s = 進程內自動復跑，不是 agent 決策（真實誤報：
  //   integration-02/boundary-02/negative-02 間隔僅 7-10ms 被記成配置性重跑）；
  // ② environment 歸因後的復跑：失敗歸因協議的合規路徑（等限流窗口/修環境），動機已留痕在 prev triage；
  // ③ 沙箱時間窗用「prev 結束 ~ 本輪開始」雙邊界——單邊界會把本輪自己的產物寫入（pytest __pycache__ 等）
  //   算成「有改動」，同一對 run 時報時不報（真實不一致：integration-07/api-functional-06 因此漏報）。
  try {
    const runsRoot = path.join(archiveDir, 'runs');
    const re = new RegExp(`^${phaseId}-(\\d+)$`);
    let prevRunId = null;
    for (const name of fs.readdirSync(runsRoot)) {
      const m = re.exec(name);
      if (m && name !== slot.runId && Number(m[1]) < slot.index) {
        if (!prevRunId || Number(m[1]) > Number(re.exec(prevRunId)[1])) prevRunId = name;
      }
    }
    if (prevRunId) {
      const prev = readJson(path.join(runsRoot, prevRunId, 'result.json'));
      const strip = (cmd) =>
        String(cmd || '')
          .replace(/--reporter[=\s][^\s"]+/g, '')
          .replace(/--trace[=\s][^\s"]+/g, '')
          .replace(/--output[=\s]"[^"]*"/g, '')
          .replace(/--output[=\s][^\s"]+/g, '')
          .replace(/--config[=\s]"[^"]*"/g, '')
          .replace(/--config[=\s][^\s"]+/g, '')
          .replace(/\s+/g, ' ')
          .trim();
      const t1 = Date.parse(prev.finishedAt || '');
      const t2 = Date.parse(result.startedAt || '');
      // 引擎內建復跑：時間戳不可讀按保守「不報」（與 insights.js 同）；間隔閾值同 insights.js ENGINE_RETRY_GAP_MS
      const engineRetry = !(Number.isFinite(t1) && Number.isFinite(t2) && t2 >= t1) || t2 - t1 < 5000;
      const prevCls = prev.triage?.classifications;
      const envSanctioned =
        Array.isArray(prevCls) && prevCls.length > 0 && prevCls.every((c) => c?.classification === 'environment');
      let sandboxTouched = false;
      if (!engineRetry && !envSanctioned) {
        try {
          const sandboxDir = path.join(archiveDir, SANDBOX_DIR, phaseId);
          const walk = (d) => {
            for (const e of fs.readdirSync(d, { withFileTypes: true })) {
              const fp2 = path.join(d, e.name);
              if (e.isDirectory()) {
                if (walk(fp2)) return true;
              } else {
                const mtime = fs.statSync(fp2).mtimeMs;
                if (mtime > t1 && mtime <= t2) return true;
              }
            }
            return false;
          };
          sandboxTouched = fs.existsSync(sandboxDir) ? walk(sandboxDir) : false;
        } catch {
          /* 沙箱不可讀 → 不比對，不報 */
        }
      }
      if (
        !engineRetry &&
        !envSanctioned &&
        !sandboxTouched &&
        strip(prev.command) &&
        strip(prev.command) === strip(String(result.command || '')) &&
        !result.reusedOf &&
        !result.onlyFailed
      ) {
        appendLive(
          archiveDir,
          `[懷疑·配置性重跑] ${slot.runId}（與 ${prevRunId} 同命令、沙箱零改動）@ ${result.finishedAt}`,
          '零改動重跑 = 賭 flaky/環境——可能是迭代經濟學指引沒被執行（skill 引導問題）或 agent 決策（知情複驗也屬此類，留痕供裁決）。引擎復跑與 environment 歸因後的復跑已豁免；專案樹比對留待 finalize 全量版。',
        );
      }
    }
  } catch {
    /* 即時比對失敗不影響主流程 */
  }
} catch {
  /* 即時檔失敗不影響主流程 */
}

  // run retention（證據=耗材）：同階段只要出了更新一輪，舊輪 raw/ 直接刪（不分成敗）——
  // 報告只引用最近一輪的證據；舊輪留 result.json（用例級結論）與 manifest 事件時間線即可。
  // reuse 輪的證據已先收養進本輪槽位，此處刪除不傷及。
  try {
    const runsRoot = path.join(archiveDir, 'runs');
    const prefix = `${phaseId}-`;
    for (const e of fs.readdirSync(runsRoot, { withFileTypes: true })) {
      if (!e.isDirectory() || !e.name.startsWith(prefix)) continue;
      const suffix = e.name.slice(prefix.length);
      if (e.name === slot.runId || !/^\d+$/.test(suffix)) continue;
      const staleRaw = path.join(runsRoot, e.name, 'raw');
      if (fs.existsSync(staleRaw)) fs.rmSync(staleRaw, { recursive: true, force: true });
    }
  } catch {
    /* 修剪失敗不影響記錄（空間問題，非正確性問題） */
  }

  return { runId: slot.runId, runDir: slot.runDir, resultPath, rawDir };
}

export function saveTriage(archiveDir, runId, triage) {
  const { resultPath, result } = findRunResultPath(archiveDir, runId);
  const fingerprint = failureFingerprint(result);
  result.triage = { ...triage, ...(fingerprint ? { fingerprint } : {}), updatedAt: nowIso() };
  writeJson(resultPath, result);
  return { resultPath, fingerprint };
}

// ---------- 用例快照 ----------

export function snapshotFiles(archiveDir, phaseId, root, files) {
  const written = [];
  const sandbox = sandboxDirOf(archiveDir);
  for (const rel of files) {
    const abs = path.isAbsolute(rel) ? rel : path.join(root, rel);
    if (!fileExists(abs)) fail('E_NOT_FOUND', `快照原始檔不存在: ${rel}`);
    // 沙箱內檔案按沙箱相對路徑歸檔（否則會帶上 test-archives/<id>/ 長字首）
    const sourceBase = abs.toLowerCase().startsWith(sandbox.toLowerCase()) ? sandbox : root;
    const dest = path.join(archiveDir, 'testcases', phaseId, relFrom(sourceBase, abs));
    ensureDir(path.dirname(dest));
    fs.copyFileSync(abs, dest);
    written.push({ from: relFrom(root, abs), to: toPosix(relFrom(archiveDir, dest)) });
  }
  appendEvent(archiveDir, 'snapshot', `階段 ${phaseId} 快照 ${written.length} 個檔案`);
  return written;
}

// ---------- 案例卡 ----------
// 生成的測試檔案檔頭註釋（SKILL 證據規範強制）：@testroute 案例 + 目的/前置/步驟/資料/預期/清理。
// 相容 JS/TS 塊註釋與行註釋、Python docstring/行註釋、簡繁鍵名；缺卡返回 null（報告如實標註，不虛構）。
const CARD_LINE_RE =
  /^\s*(?:\/\/+|#+|\*+|"""|''')?\s*(目的|前置|步驟|步驟|資料|資料|資料|資料|預期|預期|清理)\s*[:：]\s*(.+?)\s*$/;
const CARD_KEY_MAP = {
  目的: '目的', 前置: '前置', 步驟: '步驟', 步驟: '步驟',
  資料: '資料', 資料: '資料', 資料: '資料', 資料: '資料',
  預期: '預期', 預期: '預期', 清理: '清理',
};

function cardFromFile(abs) {
  let text = '';
  try {
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return null;
    text = fs.readFileSync(abs, 'utf8');
  } catch {
    return null;
  }
  const markerAt = text.search(/@testroute\s*(案例|case)/i);
  if (markerAt < 0) return null;
  const card = {};
  for (const line of text.slice(markerAt, markerAt + 4000).split('\n').slice(0, 40)) {
    const m = CARD_LINE_RE.exec(line);
    if (!m) continue;
    const key = CARD_KEY_MAP[m[1]] || m[1];
    if (!card[key]) card[key] = truncate(m[2], 300);
  }
  return Object.keys(card).length ? card : null;
}

function extractCaseCard(root, relFile, extraRoots = []) {
  // 查詢順序：gateRoot → 歸檔 sandbox（沙箱生成的用例，run 結果裡的 c.file 常是沙箱相對路徑）→ 點號模組路徑還原
  const bases = [root, ...extraRoots].filter(Boolean);
  for (const base of bases) {
    const abs = path.isAbsolute(relFile) ? relFile : path.join(base, relFile);
    const card = cardFromFile(abs);
    if (card) return card;
  }
  // 舊資料相容：pytest junit 的點號模組路徑曾被當作檔案路徑存進 run 結果，對照真實檔案還原
  const hit = resolveDottedModulePath(root, relFile);
  if (hit) return cardFromFile(path.join(root, hit.file));
  return null;
}

// 證據檔案轉報告內連結：歸檔內的用歸檔相對路徑（報告就在歸檔根），外的退回原路徑展示
function evidenceLink(archiveDir, absPath, assetMap = null) {
  // 報告自包含：被收進 report/assets/ 的截圖一律連 assets 副本（規範形，寫盤時按分冊深度改寫前綴）——
  // run retention 修剪舊輪 raw/ 後，報告圖像不失效
  if (assetMap) {
    const hit = assetMap.get(String(absPath));
    if (hit) return `report/assets/${hit}`;
  }
  try {
    const rel = path.relative(archiveDir, String(absPath));
    if (rel && !rel.startsWith('..')) return toPosix(rel);
  } catch {
    /* 非法路徑退回原樣 */
  }
  return toPosix(String(absPath).split(path.sep).join('/'));
}

// 報告資產規劃（finalize）：掃各階段最近一輪（報告只渲染最近一輪）用例截圖附件，登記 src→assetName；
// 只規劃不複製——實體複製在 report/ 目錄重建後（finalizeReport 會先整目錄 rmSync）由 materializeReportAssets 執行。
// trace/video 不進 assets：retain-on-failure 留在最新輪 raw/，報告連結照舊指 raw 相對路徑。
function planReportAssets(archiveDir, route) {
  const map = new Map(); // src 絕對路徑 → asset 檔名
  const taken = new Set();
  for (const p of route?.phases || []) {
    const runs = p.runs || [];
    if (!runs.length) continue;
    const last = runs[runs.length - 1];
    let result = null;
    try {
      ({ result } = findRunResultPath(archiveDir, last.runId));
    } catch {
      continue;
    }
    const safeRun = String(last.runId).replace(/[^\w-]/g, '') || 'run';
    for (const s of result?.suites || []) {
      for (const c of s.cases || []) {
        for (const a of c.attachments || []) {
          if (!a || a.kind !== 'screenshot' || !a.path) continue;
          const src = String(a.path);
          if (map.has(src)) continue;
          try {
            if (!fs.existsSync(src)) continue;
            const base = path.basename(src);
            let name = `${safeRun}-${base}`;
            if (taken.has(name)) name = `${safeRun}-${map.size}-${base}`;
            if (taken.has(name)) continue;
            map.set(src, name);
            taken.add(name);
          } catch {
            /* 單張規劃失敗不阻斷 finalize——連結退回原 raw 路徑 */
          }
        }
      }
    }
  }
  return map;
}

function materializeReportAssets(archiveDir, assetMap) {
  if (!assetMap || !assetMap.size) return 0;
  const assetsDir = path.join(archiveDir, 'report', 'assets');
  ensureDir(assetsDir);
  let n = 0;
  for (const [src, name] of assetMap) {
    try {
      fs.copyFileSync(src, path.join(assetsDir, name));
      n++;
    } catch {
      /* 來源檔消失（已被修剪）——連結仍在但圖缺失，如實呈現 */
    }
  }
  return n;
}

// 內建執行器沒有“生成的測試檔案”：案例卡不適用，復現統一走 testroute_run_tests
const BUILTIN_EXECUTORS = new Set(['health', 'sca', 'secrets', 'e2e']);

// markdown 表格單元格淨化：管道符轉義、換行摺疊為空格。
// 單元格里出現裸換行會把表格行拆成兩行、整表錯位；truncate() 的截斷字尾自帶換行，故表格內停用 truncate。
function mdCell(s) {
  return String(s ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\s*[\r\n]+\s*/g, ' ');
}

// 用例級復現指令：playwright/vitest/jest/pytest 精確到單條用例；其餘執行器復現整個 run。
// 回傳 bash fence 內的行陣列：開頭是 # 註釋（工作目錄/檔案位置等說明），末行是命令本體——
// 復現命令必須「複製貼上即可執行」，所以命令行不帶反引號或中文括注（說明一律註釋化）。
function caseReproLines(p, c, result, root = null) {
  const title = String(c.name || c.id).split('›').pop().trim().replace(/"/g, "'");
  const notes = ['# 工作目錄 = 專案根'];
  if (p.executor === 'playwright' && c.file) {
    notes.push(`# 本用例在 ${toPosix(String(c.file))}（按用例名 --grep 過濾）`);
    return [...notes, `npx --no-install playwright test ${toPosix(String(c.file))} --grep "${title}"`];
  }
  if (p.executor === 'vitest' && c.file) {
    notes.push(`# 本用例在 ${toPosix(String(c.file))}`);
    return [...notes, `npx vitest run ${toPosix(String(c.file))} -t "${title}"`];
  }
  if (p.executor === 'jest' && c.file) {
    notes.push(`# 本用例在 ${toPosix(String(c.file))}`);
    return [...notes, `npx jest ${toPosix(String(c.file))} -t "${title}"`];
  }
  if (p.executor === 'pytest' && String(c.id).includes('::')) {
    let nodeid = String(c.id);
    // 舊資料相容：id 頭部若是點號模組路徑（pytest junit 無 file 屬性），還原為真實檔案路徑的 nodeid
    const idx = nodeid.indexOf('::');
    const head = nodeid.slice(0, idx);
    const hit = root ? resolveDottedModulePath(root, head) : null;
    if (hit) nodeid = [hit.file, ...hit.classes, nodeid.slice(idx + 2)].filter(Boolean).join('::');
    return [...notes, `pytest "${nodeid.replace(/"/g, "'")}"`];
  }
  if (BUILTIN_EXECUTORS.has(p.executor)) {
    notes.push(
      `# 內建執行器${p.executor === 'e2e' ? '，宣告式 steps 見 route.json 可逐條評審' : ''}——透過 CLI/MCP 工具重跑該階段`
    );
    return [...notes, `testroute_run_tests { phaseId: "${p.id}" }`];
  }
  // 換行摺疊為空格（截斷字尾自帶換行會拆斷命令）；反引號換單引號防 bash 命令替換
  const cmd = result?.command
    ? String(result.command).replace(/`/g, "'").replace(/\s*[\r\n]+\s*/g, ' ')
    : null;
  if (!cmd) {
    return [...notes, `testroute_run_tests { phaseId: "${p.id}" }`];
  }
  if (c.file) notes.push(`# 本用例在 ${toPosix(String(c.file))}`);
  return [...notes, cmd];
}

// ---------- 最終報告 ----------

// ---------- 跨輪對比（finalize 時對同專案上一輪已完成歸檔） ----------
// 找同專案時間上緊鄰本歸檔之前的最近一個已完成歸檔（status=completed 且帶報告封章）
function findPrevCompletedArchive(root, currentName) {
  if (!root) return null;
  const all = listArchives(root); // mtime 降序
  const idx = all.findIndex((n) => n === currentName);
  if (idx === -1) return null;
  for (let i = idx + 1; i < all.length; i++) {
    const dir = path.join(archivesDir(root), all[i]);
    try {
      const rt = loadRoute(dir);
      if (rt.status === 'completed' && rt.report?.sha256) return { name: all[i], dir, route: rt };
    } catch {
      /* 無路線/損壞 → 繼續找更早的 */
    }
  }
  return null;
}

// 收集一個歸檔路線的結果事實：階段狀態、失敗用例名集合、code-bug 優先順序計數
function collectRunFacts(rt, dir) {
  const stageStatus = {};
  const failedCaseNames = new Set();
  const defectCounts = { P0: 0, P1: 0, P2: 0, P3: 0 };
  for (const p of rt.phases || []) {
    stageStatus[p.id] = p.status;
    for (const run of p.runs || []) {
      for (const c of run.triage?.classifications || []) {
        if (c.classification === 'code-bug' && c.priority && defectCounts[c.priority] !== undefined) defectCounts[c.priority]++;
      }
      if (run.status === 'failed' || (run.summary?.failed ?? 0) > 0) {
        try {
          const { result } = findRunResultPath(dir, run.runId);
          for (const s of result?.suites || []) {
            for (const c of s.cases || []) {
              if (c.status === 'failed' && (c.name || c.id)) failedCaseNames.add(c.name || c.id);
            }
          }
        } catch {
          /* result 缺失 → 以 run 級為準 */
        }
      }
    }
  }
  return { stageStatus, failedCaseNames, defectCounts };
}

export function finalizeReport(archiveDir, { acknowledgeTestFileChanges = false, acknowledgeStrayFiles = false } = {}) {
  const route = loadRoute(archiveDir);
  const { manifest } = { manifest: readJson(path.join(archiveDir, MANIFEST_FILE)) || {} };

  // route-reset 會清 phase.runs 但保留 runs/ 目錄——執行歷史的權威來源是磁碟。報告統計前先把
  // 磁碟 run 合併回各階段（按 runId 去重、按時間排序）並嘗試同指紋歸因繼承：否則 reset 一次，
  // 報告就丟失此前全部失敗歸因與執行計數（真實案例：10 次 run 的歸檔，報告只統計 reset 後 1 次）。
  for (const p of route.phases) {
    const carried = maybeCarryOverTriage(archiveDir, route, p);
    if (carried) {
      appendEvent(archiveDir, 'triage-carry', `${carried.runId} finalize 時繼承 ${carried.carriedFrom} 的歸因（失敗指紋一致）`);
    }
    p.runs = mergedPhaseRuns(archiveDir, p);
  }

  // 收尾門禁：任一階段最近一次執行是失敗且未歸因 → 拒絕出報告。沒有這道門，reset 後未歸因的
  // 失敗會靜默從報告裡消失（真實案例：reset 後失敗 run 未歸因，報告隻字未提）。歷史失敗已被
  // 同指紋繼承歸因（上方 carry）或被後續通過的 run 收口的不攔——只攔"未收口且未歸因"。
  for (const p of route.phases) {
    const runs = Array.isArray(p.runs) ? p.runs : [];
    const last = runs[runs.length - 1];
    if (last && isFailedRun(last) && !last.triage) {
      fail(
        'E_TRIAGE_REQUIRED',
        `階段 "${p.id}" 最近一次執行（${last.runId}）失敗且未歸因，無法生成最終報告。` +
          `請先 record_triage(runId="${last.runId}") 逐條歸因（test-bug→修用例重跑；code-bug→標記 failed 並劃優先順序；environment→修復環境後重跑）。`
      );
    }
  }

  // 缺陷優先順序門禁：code-bug 歸因必須劃 P0–P3，否則拒絕出報告（報告的核心交付物之一）。
  // 同一用例被多輪 triage/繼承重複歸因時以最近一次為準（按 caseId 去重）——缺陷清單按缺陷計數，
  // 不按歸因輪次計數，否則 P1×2 會被繼承鏈放大成 P1×6。
  const PRIORITIES = ['P0', 'P1', 'P2', 'P3'];
  const bugByCase = new Map();
  for (const p of route.phases) {
    for (const run of p.runs || []) {
      for (const c of run.triage?.classifications || []) {
        if (c.classification === 'code-bug') {
          bugByCase.set(c.caseId, { phaseId: p.id, runId: run.runId, caseId: c.caseId, priority: c.priority || null, note: c.note || '' });
        }
      }
    }
  }
  const bugItems = [...bugByCase.values()];
  const missingPriority = bugItems.filter((b) => !b.priority);
  if (missingPriority.length) {
    fail(
      'E_GATE',
      `以下 code-bug 缺陷未劃優先順序，無法生成最終報告（門禁：報告必須給出 P0–P3 分級）:\n  - ` +
        missingPriority.map((b) => `${b.phaseId}/${b.runId}/${b.caseId}`).join('\n  - ') +
        `\n請用 record_triage 重新歸因並補上 priority: P0（阻斷：主流程不可用/安全漏洞/資料丟失）、P1（嚴重：核心功能缺陷）、P2（一般：次要功能/邊界）、P3（輕微：體驗/建議）。`
    );
  }
  const prioCounts = {};
  for (const b of bugItems) prioCounts[b.priority] = (prioCounts[b.priority] || 0) + 1;
  const prioSummary = PRIORITIES.filter((pr) => prioCounts[pr])
    .map((pr) => `${pr}×${prioCounts[pr]}`)
    .join('，');

  // ---------- 殘留檔門禁（strays）：本次測試新建、散落歸檔外的疑似產物必須收編或知情放行 ----------
  // 真實事故：compatibility 腳本截圖落進專案子目錄（TESTROUTE_ARTIFACTS_DIR 未注入 generic 所致），
  // 8 張 png 散落專案樹、報告隻字未提——workspace-changes.json 早已偵測到卻純記錄不攔截。
  // 門禁對象只限 suspects（截圖/trace/測試檔等模式命中）；其他新檔進 others 僅提醒不攔，
  // 避免把使用者並行操作的不相關檔案誤傷。出路：testroute_stray_files relocate 收編，或
  // finalize 帶 acknowledgeStrayFiles:true 知情放行（stray-ack 事件 + strays-log.json 留痕）。
  const projectRoot = route.project?.root || manifest.projectRoot || null;
  let strayScan = { baselineSource: 'none', suspects: [], others: [] };
  if (projectRoot) {
    try {
      strayScan = scanStrays(projectRoot, archiveDir, { createdAt: manifest.createdAt });
    } catch {
      /* 掃描失敗不攔 finalize：門禁是兜底不是新增故障點，錯誤側車可查 */
    }
    if (strayScan.suspects.length) {
      if (acknowledgeStrayFiles) {
        const acked = acknowledgeStrays(projectRoot, archiveDir, strayScan.suspects.map((s) => s.path), 'finalize acknowledgeStrayFiles');
        appendEvent(archiveDir, 'stray-ack', `殘留檔知情放行 ${acked} 個`);
        strayScan.acknowledged = acked;
      } else {
        const shown = strayScan.suspects.slice(0, 10).map((s) => `  - ${s.path}${s.bytes ? `（${s.bytes} B）` : ''}`);
        const othersShown = strayScan.others.slice(0, 10).map((s) => `  - ${s.path}${s.bytes ? `（${s.bytes} B）` : ''}`);
        fail(
          'E_GATE',
          `專案樹發現 ${strayScan.suspects.length} 個本次測試新建的疑似測試產物（殘留門禁：測試產物不得散落歸檔之外）:\n` +
            shown.join('\n') +
            (strayScan.suspects.length > 10 ? `\n（其餘 ${strayScan.suspects.length - 10} 個用 testroute_stray_files 的 scan 檢視）` : '') +
            `\n出路二選一：\n` +
            `1. testroute_stray_files { action: "relocate", files: [上述相對路徑] } —— 搬進本歸檔 strays/（臺賬留痕，推薦）；\n` +
            `2. 確認確非本次測試產物（使用者並行放入的檔案）→ finalize_report 傳 acknowledgeStrayFiles: true 知情放行（stray-ack 事件留痕）。` +
            (strayScan.others.length
              ? `\n另：殘留掃描還發現 ${strayScan.others.length} 個非產物類新檔（未命中產物模式，僅提醒不攔）:\n` +
                othersShown.join('\n') +
                (strayScan.others.length > 10 ? `\n（其餘 ${strayScan.others.length - 10} 個用 testroute_stray_files 的 scan 檢視）` : '') +
                `\n——逐檔核對：agent 臨場除錯產物（診斷 dump/日誌/臨時腳本等，真實事故：TOKEN 診斷檔 diag_token.txt 遺留專案根無人認領）同樣收編或刪除，不得遺留；使用者並行操作的向用戶說明。`
              : '')
        );
      }
    }
    if (strayScan.others.length > 20) strayScan.others = strayScan.others.slice(0, 20);
  }


  // ---------- 全流程覆蓋對照（盤點 vs 實測）+ 覆蓋硬門禁 ----------
  // "測了多少條用例"說不出覆蓋面，"125 個端點只測了 33 個"才說得出——而它必須攔在 finalize，
  // 不只是寫進報告：此前覆蓋只有 26% 也能出"completed"報告（真實案例），門禁化後不可能。
  // 覆蓋 = 端點 × 深度用例種類（functional/negative/boundary/authz）+ 前端頁面。
  // 各 run 上報合併；kinds 未宣告時按階段預設歸類。authz/functional 缺口恆攔；
  // negative/boundary 僅在路線含對應非跳過階段時攔（階段被裁剪/豁免 → 該類要求整體降級）；
  // 頁面僅在前端盤點 ≥5 頁且路線含非跳過 browser-e2e 時攔。逐項豁免走 route.coverageWaiver。
  // 門禁只在"路線走完且未終止"時強制：aborted/incomplete 的報告不宣稱完成，如實標註缺口即可。
  const apiRoot = route.project?.root;
  // 點範圍（focus）：盤點先按已批准的 focusResolved 快照過濾再對賬——
  // 矩陣只對範圍內端點要求深度（範圍內照常全維度），範圍外不入賬（報告標注總量，不宣稱全覆蓋）。
  const focusOn = route.focusResolved || null;
  const apiInv = apiRoot ? applyFocusToSurface(loadApiSurface(apiRoot, archiveDir), focusOn) : null;
  const webInv = apiRoot ? applyFocusToSurface(loadWebSurface(apiRoot, archiveDir), focusOn) : null;
  // focus 模式無視 ≥5 盤點閾值：使用者明確宣告了端點/頁面範圍，即使只圈 2 個端點也要逐個對賬深度
  const apiFocusDeclared = !!(focusOn && Array.isArray(focusOn.endpointKeys) && focusOn.endpointKeys.length > 0);
  const pageFocusDeclared = !!(focusOn && Array.isArray(focusOn.pagePaths) && focusOn.pagePaths.length > 0);
  let apiCmp = null;
  let apiCovRuns = [];
  let apiCoveredKeys = [];
  const covByKind = new Map(); // 端點鍵 → Set<kind>（全部 run 上報合併）
  const pagesCovered = new Set(); // 歸一化頁面路徑
  if (apiInv && Array.isArray(apiInv.endpoints) && (apiInv.total >= 5 || (apiFocusDeclared && apiInv.total > 0))) {
    const coveredKeys = [];
    for (const p of route.phases) {
      const phaseKinds = PHASE_KIND_DEFAULT[p.id] || ['functional'];
      for (const r of p.runs || []) {
        try {
          const { result } = findRunResultPath(archiveDir, r.runId);
          if (Array.isArray(result?.apiCoverage?.endpoints) && result.apiCoverage.endpoints.length) {
            coveredKeys.push(...result.apiCoverage.endpoints);
            apiCovRuns.push(`${r.runId}(${result.apiCoverage.total})`);
            for (const k of result.apiCoverage.endpoints) {
              const set = covByKind.get(k) || new Set();
              for (const kind of result.apiCoverage.kinds?.[k] || phaseKinds) set.add(kind);
              covByKind.set(k, set);
            }
          }
          if (Array.isArray(result?.pageCoverage?.pages)) {
            for (const pg of result.pageCoverage.pages) pagesCovered.add(String(pg));
          }
        } catch {
          /* result.json 缺失不阻塞報告 */
        }
      }
    }
    if (coveredKeys.length) {
      apiCoveredKeys = coveredKeys;
      apiCmp = coverageAgainstInventory(apiInv, coveredKeys, { full: false });
    }
  }
  const matrix = apiInv && (apiInv.total >= 5 || (apiFocusDeclared && apiInv.total > 0)) ? coverageMatrix(apiInv, covByKind) : null;

  // 覆蓋豁免（route.coverageWaiver）：endpoint（"METHOD /path"，寫 {p} 或具體 id 都能對上）或 page。
  // 豁免不改變矩陣統計，只把對應缺口從門禁裡除名，報告原樣引用理由——豁免是留痕的例外，不是刪除。
  const waivers = Array.isArray(route.coverageWaiver) ? route.coverageWaiver : [];
  const waivedEndpoints = [];
  const waivedPages = [];
  for (const w of waivers) {
    if (w?.endpoint) {
      // "METHOD /path"（也容忍缺前導斜槓/缺方法）；與盤點同走 normalizeEndpoint（數字/UUID 段摺疊 {p}）再精確對上
      const raw = String(w.endpoint).trim();
      const m = /^([a-zA-Z]+)\s+\/?(.*)$/.exec(raw);
      const key = m ? normalizeEndpoint(m[1], '/' + m[2]) : normalizeEndpoint('GET', raw);
      waivedEndpoints.push({ key, reason: String(w.reason || '') });
    }
    if (w?.page) {
      const norm = normalizePagePath(String(w.page)) || String(w.page).trim();
      if (norm) waivedPages.push({ key: norm, reason: String(w.reason || '') });
    }
  }
  const matchEndpointWaiver = (gapKey) => {
    const hit = waivedEndpoints.find((w) => w.key === gapKey);
    if (hit) return hit.reason;
    const staticSegs = new Set(
      gapKey
        .slice(gapKey.indexOf(' ') + 1)
        .split('/')
        .filter((s) => s && s !== '{p}')
    );
    const loose = waivedEndpoints.find((w) => w.key !== gapKey && looseMatch(w.key, gapKey, staticSegs));
    return loose ? loose.reason : null;
  };
  const matchPageWaiver = (pagePath) => {
    const hit = waivedPages.find((w) => w.key === pagePath);
    if (hit) return hit.reason;
    const a = pagePath.split('/');
    const loose = waivedPages.find((w) => {
      const b = w.key.split('/');
      if (a.length !== b.length) return false;
      return a.every((seg, i) => seg === b[i] || seg === '{p}' || b[i] === '{p}');
    });
    return loose ? loose.reason : null;
  };

  const phaseActive = (id) => route.phases.some((p) => p.id === id && p.status !== 'skipped');
  const TERMINAL_STATUSES = new Set(['passed', 'failed', 'blocked', 'skipped']);
  const allTerminalNow = route.phases.every((p) => TERMINAL_STATUSES.has(p.status));
  const coverageGateApplies = route.mode === 'generate-and-execute' && allTerminalNow && !route.terminated;

  // 深度用例種類缺口（僅統計"必須"的種類——維度要求跟隨路線實際包含的階段）：
  // scope=full：functional 恆必需（功能主流程階段在強制集內，缺席會被 approve 門禁先攔），
  //   negative/boundary/authz 在對應階段缺席/跳過時整體降級不攔；
  // scope=targeted（組合/單獨）：嚴格按所選——functional 僅在 api-functional/e2e/integration 任一
  //   被選且未跳過時要求（「只測 unit」不被迫補全端點功能覆蓋），其餘維度同樣跟隨所選階段。
  const targetedScope = route.scope === 'targeted';
  const requireKind = {
    functional: targetedScope ? phaseActive('api-functional') || phaseActive('e2e') || phaseActive('integration') : true,
    negative: phaseActive('negative'),
    boundary: phaseActive('boundary'),
    authz: phaseActive('authz'),
  };
  const hardGaps = [];
  const waivedGapItems = [];
  if (matrix) {
    for (const g of matrix.gaps) {
      if (!requireKind[g.kind]) continue;
      const reason = matchEndpointWaiver(g.key);
      if (reason) waivedGapItems.push({ ...g, reason });
      else hardGaps.push(g);
    }
  }
  // 頁面缺口（browser-e2e 已納入且盤點 ≥5 頁時強制；focus 宣告了頁面範圍時無視閾值逐頁對賬）
  const pageGateApplies = !!webInv && (webInv.total >= 5 || (pageFocusDeclared && webInv.total > 0)) && phaseActive('browser-e2e');
  const pageGaps = [];
  const pageWaivedItems = [];
  if (pageGateApplies) {
    for (const pg of webInv.pages) {
      const covered = pagesCovered.has(pg.path) || [...pagesCovered].some((c) => {
        const a = c.split('/');
        const b = pg.path.split('/');
        return a.length === b.length && a.every((seg, i) => seg === b[i] || seg === '{p}' || b[i] === '{p}');
      });
      if (covered) continue;
      const reason = matchPageWaiver(pg.path);
      if (reason) pageWaivedItems.push({ page: pg.path, reason });
      else pageGaps.push(pg.path);
    }
  }

  if (coverageGateApplies && (hardGaps.length || (pageGateApplies && pageGaps.length))) {
    const byKindLine = Object.entries(matrix.byKind)
      .map(([k, v]) => `${k} ${v.covered}/${v.required}`)
      .join(' · ');
    const parts = [];
    if (hardGaps.length) {
      parts.push(
        `API 覆蓋矩陣缺口 ${hardGaps.length} 項（${byKindLine}）——每端點按輸入面/鑑權要求 深度用例：維度要求跟隨路線所選階段（scope=full：functional 恆必需；scope=targeted：僅被選階段對應的維度）；有輸入面需 negative+boundary、受保護需 authz`
      );
    }
    if (pageGateApplies && pageGaps.length) {
      parts.push(`頁面覆蓋缺口 ${pageGaps.length}/${webInv.total}（browser-e2e 用例須經 TESTROUTE_PAGES_COVERAGE_FILE 上報訪問過的頁面）`);
    }
    fail(
      'E_GATE',
      `全流程覆蓋門禁未達標，無法生成最終報告:\n- ` +
        parts.join('\n- ') +
        `\n處理：補測到缺口清零——沙箱指令碼按環境變數 TESTROUTE_ENDPOINTS_FILE 指向的盤點清單逐端點鋪滿，` +
        `把觸及端點寫入 TESTROUTE_COVERAGE_FILE（"METHOD /path" 或 {method, path, kinds:[…]}）；` +
        `browser-e2e 把訪問頁面寫入 TESTROUTE_PAGES_COVERAGE_FILE；然後重跑相關階段、重新 finalize。` +
        `\n個別端點/頁面確實無法測試（第三方代理端點、只讀賬號缺憑據等）時，在 route.coverageWaiver 逐項登記 ` +
        `{ endpoint: "METHOD /path" 或 page: "頁面路徑", reason: "<理由>" }（save_route 儲存，報告如實標註豁免理由）。` +
        `\n豁免與本攔截不同：豁免是逐項、留痕、有理由的例外；整條路線不測完就收工不被允許。`
    );
  }

  // 全流程完整性對照（scope=full）：強制集逐項對賬——納入/狀態/run 數/豁免，報告裡無處遁形。
  // finalize 時重判條件（執行中可能變化，如 provisioning 觸發 gitDirty → regression 成為必需）；
  // 有缺口不攔 finalize（誠實原則優先：aborted/incomplete 本就不宣稱完成），但缺什麼必須寫出來。
  const fullFlowApplies = route.scope === 'full' && route.mode === 'generate-and-execute';
  let ffCov = null;
  let ffCtx = null;
  if (fullFlowApplies && route.project?.root) {
    try {
      ffCtx = fullFlowContext(route.project.root, archiveDir);
      ffCov = fullFlowCoverage(route, ffCtx);
    } catch {
      ffCov = null;
      ffCtx = null;
    }
  }

  // 跨輪對比：讀同專案上一輪已完成歸檔 → 階段結果/缺陷計數/失敗用例/覆蓋對照（失敗即無上一輪，整段缺席）
  let comparison = null;
  try {
    const prev = findPrevCompletedArchive(route.project?.root, path.basename(archiveDir));
    if (prev) {
      const curFacts = collectRunFacts(route, archiveDir);
      const prevFacts = collectRunFacts(prev.route, prev.dir);
      const commonStages = Object.keys(curFacts.stageStatus).filter((id) => prevFacts.stageStatus[id]);
      const curCoverage =
        apiInv?.total >= 5 && (matrix || apiCmp)
          ? `${matrix ? matrix.byKind.functional.covered : apiCmp.covered}/${apiInv.total}`
          : null;
      let prevCoverage = null;
      try {
        const prevCov = JSON.parse(fs.readFileSync(path.join(prev.dir, 'api-coverage.json'), 'utf8'));
        if (Number.isFinite(prevCov?.covered) && Number.isFinite(prevCov?.inventoryTotal)) {
          prevCoverage = `${prevCov.covered}/${prevCov.inventoryTotal}`;
        }
      } catch {
        /* 上一輪無覆蓋檔案 → 略 */
      }
      comparison = {
        prevArchive: prev.name,
        stageRows: commonStages.map((id) => ({ id, prev: prevFacts.stageStatus[id], cur: curFacts.stageStatus[id] })),
        defects: { prev: prevFacts.defectCounts, cur: curFacts.defectCounts },
        persistFailed: [...curFacts.failedCaseNames].filter((n) => prevFacts.failedCaseNames.has(n)).slice(0, 10),
        newFailed: [...curFacts.failedCaseNames].filter((n) => !prevFacts.failedCaseNames.has(n)).slice(0, 10),
        ...(curCoverage || prevCoverage ? { coverage: { cur: curCoverage || '-', prev: prevCoverage || '-' } } : {}),
      };
    }
  } catch {
    comparison = null;
  }

  // 只讀門禁：專案自有測試指令碼在歸檔建立後被修改/刪除 → 拒絕出報告（使用者知情確認後可重建基線）
  const gateRoot = route.project?.root;
  let changesBlock = '';
  if (gateRoot) {
    const violation = verifyTestGate(gateRoot, archiveDir);
    if (violation.enforced && !violation.ok) {
      if (!acknowledgeTestFileChanges) {
        gateViolationError(null, violation);
      }
      acknowledgeTestGate(gateRoot, archiveDir);
      appendEvent(
        archiveDir,
        'testgate-ack',
        `使用者知情確認測試指令碼改動，基線已重建（modified=${violation.modified.length}, deleted=${violation.deleted.length}）`
      );
    }

    // 改動與解除安裝說明塊（報告開頭 + 要求最終答覆原樣引用）
    const ledger = loadProvision(archiveDir);
    const lines2 = ['## 本次對專案的改動與解除安裝說明', ''];
    lines2.push(buildUninstallBlock(gateRoot, ledger));
    lines2.push('');
    lines2.push(
      '本次測試的全部產物（生成的用例、日誌、報告、覆蓋率、截圖等）都寫在歸檔目錄 `test-archives/` 內：不需要時**刪除整個 test-archives/ 目錄**即完成清理。專案裡可能殘留的改動只有上方登記的依賴安裝與檔案改動（按上方說明處理）。'
    );
    if ((manifest.events || []).some((e) => e.type === 'gitignore')) {
      lines2.push('專案 `.gitignore` 裡追加過一行 `test-archives/`（防歸檔進 git），可保留或隨手刪除。');
    }
    const recorded = ledger?.modifications || [];
    if (recorded.length) {
      lines2.push('');
      lines2.push('TestRoute 記錄的對專案檔案的改動（**不會自動還原**，請自行審閱保留或回退）：');
      lines2.push('');
      lines2.push('| 檔案 | 型別 | 說明 |');
      lines2.push('| --- | --- | --- | --- |');
      // 上下文預算：表格封頂 20 行，全量在 provision.json
      const shownRecorded = recorded.slice(0, 20);
      for (const m of shownRecorded) {
        lines2.push(`| ${m.path} | ${m.kind} | ${mdCell(m.note) || '-'} |`);
      }
      if (recorded.length > shownRecorded.length) {
        lines2.push(`（另有 ${recorded.length - shownRecorded.length} 條改動記錄未逐一列出，完整見歸檔內 \`provision.json\`）`);
      }
    }
    const ws = detectWorkspaceChanges(gateRoot, ledger);
    if (ws.isRepo && ws.changes.length) {
      // 工作區變化只落盤備查，不進報告：沒有執行前基線時無法區分「本次新增」與「執行前已有」，展示出來會誤導
      const added = ws.changes.filter((c) => c.status === '新增（未跟蹤）');
      const others = ws.changes.filter((c) => c.status !== '新增（未跟蹤）');
      writeJson(path.join(archiveDir, 'workspace-changes.json'), {
        generatedAt: nowIso(),
        baseline: ledger?.preState?.gitStatus?.length
          ? 'provision.preState（執行前 git status 快照）'
          : 'none（無執行前快照：addedFiles 為當前全部未跟蹤檔案，不一定是本次執行建立）',
        addedFiles: added,
        modifiedOrDeleted: others,
      });
    }
    changesBlock = lines2.join('\n');
  }

  const TERMINAL = new Set(['passed', 'failed', 'blocked', 'skipped']);
  const allTerminal = route.phases.every((p) => TERMINAL.has(p.status));
  const failedOrBlocked = route.phases.some((p) => p.status === 'failed' || p.status === 'blocked');
  // skipped 放行不是“通過”：結論與下一步必須如實呈現，否則“全部階段通過”會誤導
  const skippedPhases = route.phases.filter((p) => p.status === 'skipped');
  const outcome = route.terminated
    ? 'aborted'
    : !allTerminal
      ? 'incomplete'
      : route.mode === 'generate-only'
        ? 'planned-only'
        : failedOrBlocked
          ? 'with-issues'
          : 'passed';

  // 從未批准的草稿路線收尾 → abandoned（誠實：不能謊報 completed）
  const wasDraft = route.status === 'draft' || route.status === 'abandoned';
  route.status = wasDraft ? 'abandoned' : 'completed';
  route.outcome = outcome;
  route.completedAt = nowIso();

  const lines = [];
  // 章節登記器：登記標題與其在 lines 中的元素下標（分冊切片錨點；條件化章節如實出現/缺席）。
  // 注意：標題必須以獨立元素 push（changesBlock 這類整塊字串的章節要單獨登記下標，見下方改動段）
  const sections = [];
  const sectionStarts = [];
  const section = (title) => {
    sectionStarts.push(lines.length);
    sections.push(title);
    lines.push(title);
  };
  lines.push(`# 最終測試報告`);
  lines.push('');
  lines.push(`- 歸檔: \`${path.basename(archiveDir)}\``);
  lines.push(`- 專案: ${route.project?.name || '-'}（\`${route.project?.root || '-'}\`）`);
  lines.push(`- 模式: ${route.mode === 'generate-only' ? '僅生成' : '生成+執行'}`);
  lines.push(`- 結論: **${outcome}**（aborted=准入鏈路終止 / incomplete=存在未完成階段 / planned-only=僅規劃未執行 / passed=全部通過 / with-issues=存在失敗或阻斷）`);
  if (outcome === 'passed' && (skippedPhases.length || bugItems.length)) {
    const parts = [];
    if (skippedPhases.length) {
      parts.push(`階段 ${skippedPhases.map((p) => p.id).join('、')} 以 skipped 放行（原因見「階段備註與檢查點」）`);
    }
    if (bugItems.length) {
      parts.push(`存在待修缺陷 ${prioSummary}（見「缺陷優先順序」段，TestRoute 只測不修）`);
    }
    lines.push(`- 保留項: ${parts.join('；')}——“passed”僅指納入路線的階段最終全部通過，不包含上述保留項`);
  }
  if (route.terminated) {
    lines.push(`- 終止: 階段 **${route.terminated.byPhase}** 於 ${route.terminated.at} 終止全鏈路（${route.terminated.reason}）`);
  }
  lines.push(`- 生成時間: ${manifest.createdAt || '-'} | 報告時間: ${route.completedAt}`);
  lines.push(`- 引擎: ${engineLabel()}`);
  if (route.userRequest) lines.push(`- 使用者請求（原話）: 「${route.userRequest.trim()}」`);
  lines.push(
    `- 範圍: scope=${route.scope === 'targeted' ? `targeted${route.scopeReason ? `（${route.scopeReason}）` : ''}` : 'full（全流程預設契約，超出使用者點名範圍的部分由標準鏈路補齊）'} · 階段 ${(route.phases || []).length} 個: ${(route.phases || []).map((p) => p.id).join('、')}`
  );
  if (route.project?.techStack) lines.push(`- 技術棧: ${route.project.techStack}`);
  if (bugItems.length) lines.push(`- 缺陷優先順序: ${prioSummary}（P0=阻斷級，最高優先修復；分級標準見「缺陷詳情」段）`);
  if (apiInv?.total >= 5) {
    // 頭條口徑與矩陣一致（矩陣是權威；coverageAgainstInventory 同樣按盤點條目計數，兩處數字必須能對上）
    const funcCovered = matrix ? matrix.byKind.functional.covered : apiCmp ? apiCmp.covered : 0;
    const funcPct = matrix ? Math.round((funcCovered / Math.max(1, apiInv.total)) * 1000) / 10 : apiCmp ? apiCmp.pct : null;
    lines.push(
      apiCmp || matrix
        ? `- API 覆蓋: ${funcCovered}/${apiInv.total} 端點（${funcPct}%）（見「API 覆蓋對照」段）`
        : `- API 覆蓋: 盤點 ${apiInv.total} 個端點，但無 run 上報觸及端點，無法統計（見「API 覆蓋對照」段）`
    );
    if (matrix) {
      lines.push(`- 覆蓋矩陣: ${Object.entries(matrix.byKind).map(([k, v]) => `${k} ${v.covered}/${v.required}`).join(' · ')}（端點 × 深度用例種類，見「覆蓋矩陣」段）`);
    }
  }
  if (pageGateApplies) {
    lines.push(`- 頁面覆蓋: ${webInv.total - pageGaps.length - pageWaivedItems.length}/${webInv.total} 頁面實測訪問過${pageWaivedItems.length ? `（另豁免 ${pageWaivedItems.length}）` : ''}（見「頁面覆蓋對照」段）`);
  }
  if (ffCov) {
    const ffBits = [];
    if (ffCov.missing.length) ffBits.push(`缺 ${ffCov.missing.map((m) => m.id).join('、')}`);
    if (ffCov.waived.length) ffBits.push(`豁免 ${ffCov.waived.map((w) => w.id).join('、')}`);
    if (ffCov.skipped.length) ffBits.push(`跳過 ${ffCov.skipped.map((s) => s.id).join('、')}`);
    lines.push(
      `- 全流程完整性: scope=full 必需階段 ${ffCov.counts.present}/${ffCov.counts.required} 納入` +
        (ffBits.length ? `（${ffBits.join('；')}，見「全流程完整性對照」段）` : '（見「全流程完整性對照」段）')
    );
  } else if (route.scope === 'targeted' && route.mode === 'generate-and-execute') {
    // 組合/單獨模式：報告頭部顯式宣告範圍——結論只覆蓋所選階段，不宣稱全流程
    const suiteLabel = route.preset ? `預設套裝「${route.preset}」` : '自由組合';
    const phaseIds = (route.phases || []).map((p) => p.id).join('、');
    lines.push(`- 測試範圍: ${suiteLabel}（scope=targeted）——僅覆蓋所選階段（${phaseIds}），不宣稱全流程；追加方面請新開歸檔重測`);
    // 點範圍（focus）：範圍軸聲明如實上報——結論只覆蓋點選範圍，範圍外端點/頁面未測是本報告的已知邊界
    if (route.focusResolved) {
      const fr = route.focusResolved;
      const dims = [];
      if (fr.matched?.modules?.length) dims.push(`模組 ${fr.matched.modules.join('、')}`);
      if (fr.matched?.files?.length) dims.push(`檔案 ${fr.matched.files.join('、')}`);
      if (fr.matched?.endpoints?.length) dims.push(`端點 ${fr.matched.endpoints.length} 個`);
      if (fr.matched?.pages?.length) dims.push(`頁面 ${fr.matched.pages.length} 個`);
      lines.push(
        `- 點範圍: focus 生效（${dims.join(' + ') || '（未匹配到盤點項）'}）——覆蓋結論僅及範圍內（${fr.endpointKeys.length}/${fr.apiTotal} 端點、${fr.pagePaths.length}/${fr.pageTotal} 頁面）；` +
          `範圍外未測試，不在本報告結論內。理由（route.focus.reason）: 「${route.focus?.reason || ''}」`
      );
    }
  }

  // —— 執行摘要（讀報入口：結論一行 + 關鍵數字 + P0/P1 各一行）——目錄在全文拼裝完成後回填到此處
  section(`## 執行摘要`);
  lines.push('');
  lines.push(
    `- 結論: **${outcome}**${route.terminated ? `（${route.terminated.byPhase} 終止全鏈路）` : ''}${wasDraft ? '（草稿路線未經批准，本報告僅供參考）' : ''}`
  );
  const phaseCount = { passed: 0, failed: 0, blocked: 0, skipped: 0, unfinished: 0 };
  for (const p of route.phases) {
    if (p.status === 'passed') phaseCount.passed++;
    else if (p.status === 'failed' || p.status === 'blocked') phaseCount.failed++;
    else if (p.status === 'skipped') phaseCount.skipped++;
    else phaseCount.unfinished++;
  }
  lines.push(
    `- 階段: ${(route.phases || []).length} 個（通過 ${phaseCount.passed} / 失敗阻斷 ${phaseCount.failed} / 跳過 ${phaseCount.skipped}${phaseCount.unfinished ? ` / 未走完 ${phaseCount.unfinished}` : ''}）`
  );
  if (bugItems.length) {
    lines.push(`- 缺陷: ${prioSummary}——逐缺陷定位與修復方向見「缺陷詳情」段`);
    for (const b of bugItems.filter((x) => x.priority === 'P0' || x.priority === 'P1').slice(0, 8)) {
      lines.push(`  - **${b.priority}** ${b.phaseId}/${mdCell(b.caseId)}${b.note ? `——${String(b.note).replace(/\|/g, '\\|').slice(0, 140)}` : ''}`);
    }
  } else {
    lines.push(`- 缺陷: 無 code-bug 歸因${failedOrBlocked ? '（存在失敗 run，見「失敗與歸因」段）' : ''}`);
  }
  if (apiInv?.total >= 5 && (matrix || apiCmp)) {
    const fc = matrix ? matrix.byKind.functional.covered : apiCmp.covered;
    lines.push(`- API 覆蓋: ${fc}/${apiInv.total} 端點（見「API 覆蓋對照」段）`);
  }
  lines.push(`- 證據: 全量用例逐條帶做法/復現/證據（「全量用例清單」分冊於 report/cases/）；本報告帶防偽封章（verify_archive 可驗）`);
  lines.push('');

  if (changesBlock) {
    // changesBlock 是整塊多行字串（首行即章節標題），不能經 section() 以獨立元素 push——
    // 單獨登記元素下標，讓分冊切片把整塊歸入所屬章節
    sectionStarts.push(lines.length);
    sections.push('## 本次對專案的改動與解除安裝說明');
    lines.push(changesBlock);
    lines.push('');
  }
  section(`## 下一步怎麼做（按當前結論）`);
  lines.push('');
  lines.push(
    outcome === 'passed'
      ? `全部階段完成${skippedPhases.length ? `（${skippedPhases.map((p) => p.id).join('、')} 以 skipped 放行）` : ''}：本歸檔可作為測試基線留檔。後續程式碼變更時用 read_changes 做增量分析，復跑 regression 階段即可。` +
        (bugItems.length
          ? `\n\n注意：仍有待修缺陷 ${prioSummary}（TestRoute 只測不修，見「缺陷優先順序」段），應由專案維護者修復後復跑相關階段。`
          : '')
      : outcome === 'with-issues'
        ? '存在失敗或阻斷：開啟下方「失敗與歸因」表逐條處理——test-bug→修復用例後重跑；code-bug→**TestRoute 只測不修**，由專案維護者按「缺陷優先順序」段（P0 最先）修復業務程式碼後返工重跑（TestRoute 絕不為讓測試通過去改程式碼或改測試）；environment→修復環境後重跑（全部失敗歸因 environment 時工具允許放行）。'
        : outcome === 'aborted'
          ? '准入鏈路已終止（連通性/冒煙失敗）：缺陷已在「失敗與歸因」表記錄劃級（TestRoute 只測不修）；由專案維護者修復服務問題後，再把終止階段 update_phase 回 in-progress 解除終止並重跑驗證。'
          : outcome === 'planned-only'
            ? '僅生成模式：全部用例已生成並歸檔，但未執行。可切換 generate-and-execute 模式執行，或人工執行 manual-cases/ 裡的清單。'
            : '鏈路未走完：用 get_route 檢視 nextActions，從斷點繼續推進（階段 notes 裡有 checkpoint）。'
  );
  if (wasDraft) {
    lines.push('');
    lines.push(`**注意**：本路線從未被使用者批准（儲存草稿後直接收尾，已標記 abandoned）。本報告僅供排查，不構成正式測試結論。`);
  }
  lines.push('');
  section(`## 階段彙總`);
  lines.push('');
  lines.push(`| 階段 | 層 | 型別 | 執行器 | 狀態 | 執行次數 | 最近結果 |`);
  lines.push(`| --- | --- | --- | --- | --- | --- | --- |`);
  for (const p of route.phases) {
    const last = Array.isArray(p.runs) && p.runs.length ? p.runs[p.runs.length - 1] : null;
    const unparsed = last && UNPARSED_PARSE.has(last.parseStatus) ? '，用例未解析' : '';
    const lastStr = last ? `${last.status}（exit=${last.exitCode}${unparsed}）` : '-';
    lines.push(
      `| ${p.id} | ${getStage(p.id)?.group || '自定義'} | ${p.kind} | ${p.executor || '-'} | ${p.status} | ${p.runs?.length || 0} | ${lastStr} |`
    );
  }
  lines.push('');
  // 安全覆蓋段：安全專項不自動執行，納入/未納入/豁免必須顯式呈現（Skill 承諾 securityWaiver 進最終報告）
  const secCov = securityCoverage(route);
  section(`## 安全測試`);
  lines.push('');
  lines.push(
    `安全目錄 ${secCov.allSecurity.length} 個階段，本次路線納入 ${secCov.included.length} 個；未納入的安全專項不自動執行。`
  );
  if (route.securityWaiver?.reason) {
    lines.push('');
    lines.push(`安全段豁免（securityWaiver）：${String(route.securityWaiver.reason).replace(/\|/g, '\\|')}`);
  }
  lines.push('');
  lines.push(`| 階段 | 定位 | 狀態 | 結果摘要 |`);
  lines.push(`| --- | --- | --- | --- |`);
  for (const id of secCov.allSecurity) {
    const meta = getStage(id);
    const p = route.phases.find((x) => x.id === id);
    if (!p) {
      lines.push(`| ${id} | ${meta?.title || id} | 未納入 | - |`);
      continue;
    }
    const last = Array.isArray(p.runs) && p.runs.length ? p.runs[p.runs.length - 1] : null;
    let summary;
    if (last?.summary) {
      const s = last.summary;
      const counts = {};
      for (const c of last.triage?.classifications || []) {
        counts[c.classification] = (counts[c.classification] || 0) + 1;
      }
      const tri = Object.entries(counts)
        .map(([k, v]) => `${k}×${v}`)
        .join('、');
      const unparsed = UNPARSED_PARSE.has(last.parseStatus) ? '；用例未解析' : '';
      summary = `${s.passed ?? 0} 過 / ${s.failed ?? 0} 敗 / ${s.skipped ?? 0} 跳${tri ? `；歸因 ${tri}` : ''}${unparsed}`;
    } else {
      summary = p.reason ? truncate(p.reason, 80) : '-';
    }
    lines.push(`| ${id} | ${mdCell(meta?.title || id)} | ${p.status} | ${mdCell(summary) || '-'} |`);
  }
  lines.push('');
  // 通過證據：通過用例不進失敗歸因表，只看「N 過」分不清「掃了且乾淨」和「什麼都沒掃」——
  // 把安全階段 passed 用例名列出來（名稱自帶掃描量，如「npm:frontend/package.json（856 依賴，0 漏洞）」）
  for (const id of secCov.allSecurity) {
    const p = route.phases.find((x) => x.id === id);
    const last = p && Array.isArray(p.runs) && p.runs.length ? p.runs[p.runs.length - 1] : null;
    if (!last) continue;
    try {
      const { result } = findRunResultPath(archiveDir, last.runId);
      if (!result || UNPARSED_PARSE.has(result.parseStatus)) continue;
      const evidence = (result.suites || [])
        .flatMap((s) => s.cases || [])
        .filter((c) => c.status === 'passed')
        .map((c) => String(c.name || c.id))
        .slice(0, 8);
      if (evidence.length) lines.push(`- ${id} 通過證據: ${evidence.join('；')}`);
    } catch {
      /* result.json 缺失/損壞不阻塞報告生成 */
    }
  }
  lines.push('');
  // 全流程完整性對照（scope=full）：強制集逐項對賬——批准門禁攔的是 save/approve 時點，
  // 執行中條件會變（如 provisioning 觸發 git-dirty）、階段也可能中途被 skipped；finalize 如實對賬。
  if (ffCov) {
    section(`## 全流程完整性對照（scope=full）`);
    lines.push('');
    lines.push(
      `全流程（scope=full）的強制集由引擎逐項判定：條件適用的階段必須納入，條件不滿足的自動不要求（下表「不要求」行），` +
        `resilience/chaos/pentest/canary/dast 等保持 opt-in。`
    );
    lines.push('');
    lines.push(`| 階段 | 層 | 納入原因 | 狀態 | 執行次數 | 說明 |`);
    lines.push(`| --- | --- | --- | --- | --- | --- |`);
    for (const r of ffCov.required) {
      const p = route.phases.find((x) => x.id === r.id);
      if (p) {
        const last = Array.isArray(p.runs) && p.runs.length ? p.runs[p.runs.length - 1] : null;
        const s = last?.summary;
        const note =
          p.status === 'skipped'
            ? `skipped: ${mdCell(p.reason || '（未給理由）')}`
            : s
              ? `${s.passed ?? 0} 過 / ${s.failed ?? 0} 敗 / ${s.skipped ?? 0} 跳`
              : '-';
        lines.push(`| ${r.id} | ${r.group} | ${mdCell(r.why)} | ${p.status} | ${p.runs?.length || 0} | ${note} |`);
      } else {
        const w = ffCov.waived.find((x) => x.id === r.id);
        lines.push(`| ${r.id} | ${r.group} | ${mdCell(r.why)} | 未納入 | 0 | ${w ? `豁免: ${mdCell(w.reason)}` : '**缺失（未豁免）**'} |`);
      }
    }
    lines.push('');
    if (ffCtx?.pagesTotal != null && route.phases.some((p) => p.id === 'browser-e2e' && p.status !== 'skipped' && !ffCov.waived.some((w) => w.id === 'browser-e2e'))) {
      const b = route.phases.find((p) => p.id === 'browser-e2e');
      const lastB = Array.isArray(b.runs) && b.runs.length ? b.runs[b.runs.length - 1] : null;
      const caseTotal = lastB?.summary?.total;
      const min = browserE2eMinCases(ffCtx.pagesTotal);
      lines.push(
        `- 瀏覽器 E2E 流程級用例: ${Number.isFinite(caseTotal) ? caseTotal : 0}/${min} 條（頁面盤點 ${ffCtx.pagesTotal} 頁 → max(4, ceil(${ffCtx.pagesTotal}/4))；每條覆蓋一個完整業務流，頁面走查最多算 1 條）`
      );
      lines.push('');
    }
    if (ffCov.skipped.length) {
      lines.push(
        `**注意**：必需階段 ${ffCov.skipped.map((s) => s.id).join('、')} 以 skipped 放行（理由見上表與「階段備註與檢查點」）——結論不含這些階段，不是完整全流程。`
      );
      lines.push('');
    }
    if (ffCov.missing.length) {
      lines.push(
        `**缺失（未豁免）**：${ffCov.missing.map((m) => m.id).join('、')}——批准後被裁剪，或條件在執行中變化（如依賴安裝觸發 git-dirty 使 regression 成為必需）。報告如實呈現；此狀態不構成完整的全流程測試。`
      );
      lines.push('');
    }
    if (ffCov.waived.length) {
      lines.push(`豁免均逐項留痕（fullFlowWaiver，理由見上表），豁免是經使用者確認的例外，不是刪除。`);
      lines.push('');
    }
    if (ffCov.inapplicable.length) {
      lines.push(`條件不滿足、本次不要求: ${ffCov.inapplicable.map((x) => `${x.id}（${x.condition}）`).join('、')}。`);
      lines.push('');
    }
    lines.push(`保持 opt-in（本次未納入不攔報告，需要時顯式加進路線）: ${ffCov.optional.join('、')}。`);
    lines.push('');
  }
  if (bugItems.length) {
    section(`## 缺陷詳情（P0 → P3）`);
    lines.push('');
    lines.push(
      `分級標準：**P0**=阻斷級（主流程不可用/安全漏洞/資料丟失/服務崩潰，必須最先修復）· **P1**=嚴重（核心功能缺陷，主要場景受影響）· **P2**=一般（次要功能或邊界條件）· **P3**=輕微（體驗問題/建議項）。` +
        `TestRoute 只測不修：以下缺陷由專案維護者修復，本報告只提供定位與修復方向。`
    );
    lines.push('');
    lines.push(`| 優先順序 | 階段 | Run | 用例 | 說明 |`);
    lines.push(`| --- | --- | --- | --- | --- |`);
    for (const pr of PRIORITIES) {
      for (const b of bugItems.filter((x) => x.priority === pr)) {
        lines.push(`| **${pr}** | ${b.phaseId} | ${b.runId} | ${mdCell(b.caseId)} | ${mdCell(b.note) || '-'} |`);
      }
    }
    lines.push('');
    // 逐缺陷小節：每個缺陷一塊——說明/失敗資訊/日誌/復現指引集中在一處（「失敗與歸因」表按 run 維度，這裡按缺陷維度）
    lines.push(`### 逐缺陷詳情`);
    lines.push('');
    for (const pr of PRIORITIES) {
      for (const b of bugItems.filter((x) => x.priority === pr)) {
        lines.push(`#### 【${pr}】${mdCell(b.caseId)}（${b.phaseId} · ${b.runId}）`);
        lines.push('');
        lines.push(`- 說明/修復方向: ${mdCell(b.note) || '（triage 未附說明——結合 raw/ 日誌與失敗資訊定位）'}`);
        let failMsg = '';
        try {
          const { result: bugResult } = findRunResultPath(archiveDir, b.runId);
          const allCases = (bugResult?.suites || []).flatMap((s) => s.cases || []);
          const hit = allCases.find((c) => (c.id || c.name) === b.caseId || c.name === b.caseId);
          if (hit?.message) failMsg = String(hit.message).replace(/\|/g, '\\|').slice(0, 300);
        } catch {
          /* result 缺失 → 略 */
        }
        if (failMsg) lines.push(`- 失敗資訊: \`${failMsg}\``);
        lines.push(`- 日誌與證據: \`runs/${b.runId}/raw/\`（控制台日誌、trace/截圖等附件）`);
        lines.push(`- 復現: 按「復現指南」段 ${b.phaseId} 的階段命令重跑該用例；用例做法見「全量用例清單」${b.phaseId} 小節`);
        lines.push('');
      }
    }
  }
  section(`## 程式碼版本（測試執行時錨點）`);
  lines.push('');
  const gitRows = [];
  const gitAnchors = new Set();
  for (const p of route.phases) {
    for (const r of p.runs || []) {
      if (r.git?.head) {
        gitAnchors.add(`${r.git.head}|${r.git.branch || ''}|${r.git.dirty ? 1 : 0}`);
        gitRows.push(`| ${p.id} | ${r.runId} | \`${String(r.git.head).slice(0, 10)}\` | ${r.git.branch || '-'} | ${r.git.dirty ? '有未提交改動' : '乾淨'} |`);
      }
    }
  }
  if (gitRows.length === 0) {
    lines.push(`非 git 倉庫或無執行記錄，未錨定程式碼版本。`);
  } else if (gitAnchors.size === 1) {
    // 全程同一錨點：折疊成一行；逐行表只在錨點真的出現分歧（中途 commit 過）時才有意義
    const g = route.phases.flatMap((p) => p.runs || []).find((r) => r.git?.head).git;
    lines.push(`全部 ${gitRows.length} 個 run 均在同一錨點：commit \`${String(g.head).slice(0, 10)}\`（${g.branch || '-'}，${g.dirty ? '有未提交改動' : '工作區乾淨'}）。`);
  } else {
    lines.push(`| 階段 | Run | commit | 分支 | 工作區 |`);
    lines.push(`| --- | --- | --- | --- | --- |`);
    lines.push(...gitRows);
  }
  lines.push('');
  section(`## 程式碼覆蓋率`);
  lines.push('');
  let cov = null;
  let covPhase = null;
  for (const p of route.phases) {
    for (const r of p.runs || []) {
      if (r.coverage?.type === 'lcov') {
        covPhase = p.id;
        // 路線 runRef 裡只存 totals；報告需要檔案級明細，從該 run 的 result.json 取全量
        try {
          const { result } = findRunResultPath(archiveDir, r.runId);
          cov = result?.coverage?.type === 'lcov' ? result.coverage : r.coverage;
        } catch {
          cov = r.coverage;
        }
      }
    }
  }
  if (!cov) {
    lines.push(`本次執行未解析覆蓋率。可選：目標專案配置 lcov 輸出後，run_tests 傳 coverageFile（或不傳自動探測 coverage/lcov.info）。`);
  } else {
    const cell = (v, extra) => (v === null || v === undefined ? '-' : `${v}%${extra || ''}`);
    lines.push(`來源: \`${cov.source}\`（階段 ${covPhase}，LCOV）`);
    lines.push('');
    lines.push(`| 指標 | 覆蓋率 | 命中/總數 |`);
    lines.push(`| --- | --- | --- |`);
    lines.push(`| 行 | ${cell(cov.totals.linesPct)} | ${cov.totals.linesHit}/${cov.totals.linesFound} |`);
    lines.push(`| 函式 | ${cell(cov.totals.functionsPct)} | ${cov.totals.functionsHit}/${cov.totals.functionsFound} |`);
    lines.push(`| 分支 | ${cell(cov.totals.branchesPct)} | ${cov.totals.branchesHit}/${cov.totals.branchesFound} |`);
    const worst = (cov.files || [])
      .filter((f) => f.linesPct !== null)
      .sort((a, b) => a.linesPct - b.linesPct)
      .slice(0, 10);
    if (worst.length) {
      lines.push('');
      lines.push(`覆蓋最低的檔案（前 ${worst.length}，補測試優先從這裡下手）：`);
      lines.push('');
      lines.push(`| 檔案 | 行覆蓋率 |`);
      lines.push(`| --- | --- |`);
      for (const f of worst) lines.push(`| ${f.file} | ${cell(f.linesPct)} |`);
    }
  }
  lines.push('');

  // API 覆蓋對照（盤點 vs 實測）：資料已在上文算好（apiInv / apiCmp / apiCovRuns / matrix）
  if (apiInv && Array.isArray(apiInv.endpoints) && apiInv.total >= 5) {
    section(`## API 覆蓋對照（盤點 vs 實測）`);
    lines.push('');
    if (!apiCmp) {
      lines.push(
        `盤點到 **${apiInv.total} 個端點**（${apiInv.modules.length} 個模組，來源 ${(apiInv.sources || []).join('、')}），` +
          `但沒有任何 run 上報觸及端點——本段無法統計。` +
          `沙箱指令碼應把觸及端點寫入環境變數 \`TESTROUTE_COVERAGE_FILE\` 指向的檔案（JSON 陣列，"METHOD /path"），重跑後此段才會給出真實覆蓋面。`
      );
    } else {
      const cmp = apiCmp;
      lines.push(
        `- 盤點基準: project-map.json（${apiInv.total} 端點 / ${apiInv.modules.length} 模組，來源 ${(apiInv.sources || []).join('、')}）`
      );
      lines.push(`- 上報來源: ${apiCovRuns.join('、')}`);
      lines.push(`- **端點覆蓋: ${cmp.covered}/${cmp.total}（${cmp.pct}%）**`);
      if (cmp.modules.length) {
        lines.push('');
        lines.push(`| 模組 | 已測/總數 | 覆蓋率 |`);
        lines.push(`| --- | --- | --- |`);
        for (const m of cmp.modules) {
          lines.push(`| ${m.module} | ${m.covered}/${m.total} | ${Math.round((m.covered / m.total) * 100)}% |`);
        }
      }
      if (cmp.uncoveredTotal > 0) {
        lines.push('');
        lines.push(
          `**未覆蓋端點 ${cmp.uncoveredTotal} 個**（補測優先順序：auth=protected 的高於 unknown）——以下前 ${cmp.uncovered.length} 個，全量清單見歸檔 \`api-coverage.json\`：`
        );
        lines.push('');
        lines.push(`| 端點 | 模組 | 鑑權 | 定義位置 |`);
        lines.push(`| --- | --- | --- | --- |`);
        for (const u of cmp.uncovered) {
          lines.push(`| ${u.key} | ${u.module} | ${u.auth} | ${u.file} |`);
        }
      }
      lines.push('');
    }
    // 端點 × 深度用例矩陣：functional/negative/boundary/authz 逐類給 required/covered，
    // 「每個端點的每類必需用例是否齊備」可判定、可列缺口——補測清單按 kind 分組給全量
    if (matrix) {
      lines.push(`### 覆蓋矩陣（端點 × 深度用例種類）`);
      lines.push('');
      if (apiFocusDeclared) {
        lines.push(
          `**點範圍（focus）生效**：本矩陣僅對賬範圍內 ${apiInv.total} 個端點（全專案盤點 ${focusOn.apiTotal ?? apiInv.total} 個）。` +
            `範圍內深度要求不降級；範圍外端點未測試、未入賬——結論不含它們，全量覆蓋請另開全流程歸檔。`
        );
        lines.push('');
      }
      lines.push(
        `每端點必需的深度用例：functional 恆必需；有輸入面（body/path/query）→ negative + boundary；受保護端點 → authz。` +
          `negative/boundary/authz 在對應階段被裁剪或跳過時該類要求整體降級（如實標註）。`
      );
      lines.push('');
      lines.push(`| 深度用例 | 已覆蓋/必需 | 缺口 |`);
      lines.push(`| --- | --- | --- |`);
      for (const [kind, v] of Object.entries(matrix.byKind)) {
        const note = !requireKind[kind] && kind !== 'functional' ? '（對應階段未納入/已跳過，要求降級）' : '';
        lines.push(`| ${kind}${note} | ${v.covered}/${v.required} | ${v.required - v.covered} |`);
      }
      if (waivedGapItems.length) {
        lines.push('');
        lines.push(`**覆蓋豁免（coverageWaiver，逐項留痕）** ${waivedGapItems.length} 項：`);
        lines.push('');
        lines.push(`| 端點 | 缺失深度 | 豁免理由 |`);
        lines.push(`| --- | --- | --- |`);
        for (const w of waivedGapItems.slice(0, 40)) {
          lines.push(`| ${w.key} | ${w.kind} | ${mdCell(w.reason)} |`);
        }
        if (waivedGapItems.length > 40) lines.push(`（其餘 ${waivedGapItems.length - 40} 項見 api-coverage.json）`);
      }
      if (hardGaps.length) {
        lines.push('');
        lines.push(
          `**門禁缺口 ${hardGaps.length} 項**（本報告得以生成說明這些缺口已被補測或豁免——若為歷史歸檔重新生成，以下清單即補測優先順序）：`
        );
        lines.push('');
        lines.push(`| 端點 | 缺失深度 | 模組 | 鑑權 |`);
        lines.push(`| --- | --- | --- | --- |`);
        for (const g of hardGaps.slice(0, 40)) {
          lines.push(`| ${g.key} | ${g.kind} | ${g.module} | ${g.auth} |`);
        }
        if (hardGaps.length > 40) lines.push(`（其餘 ${hardGaps.length - 40} 項見 api-coverage.json）`);
      }
      lines.push('');
    }
    // 全量未覆蓋清單落盤備查（報告表格截斷前 40）
    const fullCmp = coverageAgainstInventory(apiInv, apiCoveredKeys, { full: true });
    writeJson(path.join(archiveDir, 'api-coverage.json'), {
      generatedAt: nowIso(),
      ...(apiFocusDeclared ? { focus: true, focusedTotal: apiInv.total, inventoryTotalAll: focusOn.apiTotal ?? null } : {}),
      inventoryTotal: apiInv.total,
      covered: matrix ? matrix.byKind.functional.covered : apiCmp ? apiCmp.covered : 0,
      pct: matrix ? Math.round((matrix.byKind.functional.covered / Math.max(1, apiInv.total)) * 1000) / 10 : apiCmp ? apiCmp.pct : null,
      uncoveredTotal: fullCmp.uncoveredTotal,
      uncovered: fullCmp.uncovered,
      reportedByRun: apiCovRuns,
      ...(matrix
        ? {
            matrix: {
              byKind: matrix.byKind,
              gapsTotal: matrix.gaps.length,
              hardGaps: hardGaps.slice(0, 500),
              waivedGaps: waivedGapItems,
              requirementDowngraded: Object.entries(requireKind)
                .filter(([k, v]) => !v && k !== 'functional')
                .map(([k]) => k),
            },
          }
        : {}),
      ...(pageGateApplies
        ? {
            pages: {
              inventoryTotal: webInv.total,
              covered: [...pagesCovered].filter((p) => !pageGaps.includes(p) && !pageWaivedItems.some((w) => w.page === p)),
              uncovered: pageGaps,
              waived: pageWaivedItems,
            },
          }
        : {}),
      coverageWaiver: waivers,
    });
  }
  // 頁面覆蓋對照（前端盤點 vs browser-e2e 實測）：browser-e2e 納入路線且盤點 ≥5 頁時強制對照
  if (pageGateApplies) {
    section(`## 頁面覆蓋對照（盤點 vs 實測）`);
    lines.push('');
    lines.push(
      `- 頁面盤點: ${webInv.total} 個（來源 ${(webInv.sources || []).join('、')}，全量見 project-map.json 的 webSurface.pages）` +
        `\n- 實測訪問: ${webInv.total - pageGaps.length - pageWaivedItems.length} 個（browser-e2e 用例經 TESTROUTE_PAGES_COVERAGE_FILE 上報）` +
        (pageWaivedItems.length ? `\n- 豁免 ${pageWaivedItems.length} 個（逐項理由見下方「頁面覆蓋豁免」表，全量落盤 api-coverage.json 的 pages.waived）` : '')
    );
    if (pageGaps.length) {
      lines.push('');
      lines.push(`**未訪問頁面 ${pageGaps.length} 個**（歷史歸檔重生成時即補測優先順序，前 ${Math.min(pageGaps.length, 40)} 個）：`);
      lines.push('');
      lines.push(`| 頁面 |`);
      lines.push(`| --- |`);
      for (const pg of pageGaps.slice(0, 40)) lines.push(`| ${pg} |`);
    }
    if (pageWaivedItems.length) {
      // 頁面豁免逐項留痕進報告（理由原樣引用，與端點豁免同級呈現，不允許只留一句彙總）
      lines.push('');
      lines.push(`**頁面覆蓋豁免（coverageWaiver，逐項留痕）** ${pageWaivedItems.length} 頁：`);
      lines.push('');
      lines.push(`| 頁面 | 豁免理由 |`);
      lines.push(`| --- | --- |`);
      for (const w of pageWaivedItems.slice(0, 40)) {
        lines.push(`| ${w.page} | ${mdCell(w.reason)} |`);
      }
      if (pageWaivedItems.length > 40) lines.push(`（其餘 ${pageWaivedItems.length - 40} 頁見 api-coverage.json 的 pages.waived）`);
    }
    lines.push('');
  }
  // 跨輪對比：同專案上一輪已完成歸檔的階段結果/缺陷計數/失敗用例/覆蓋對照（無上一輪則整段缺席）
  if (comparison) {
    section(`## 與上一輪對比（${comparison.prevArchive}）`);
    lines.push('');
    lines.push(`對比基準: 上一輪已完成歸檔 \`${comparison.prevArchive}\`（同專案、時間上緊鄰本歸檔之前）。`);
    lines.push('');
    if (comparison.stageRows.length) {
      lines.push(`| 階段 | 上一輪 | 本輪 |`);
      lines.push(`| --- | --- | --- |`);
      for (const s of comparison.stageRows) lines.push(`| ${s.id} | ${s.prev} | ${s.cur} |`);
      lines.push('');
    }
    const dc = comparison.defects;
    lines.push(
      `- 缺陷計數（code-bug 按優先順序）: 上一輪 P0×${dc.prev.P0} · P1×${dc.prev.P1} · P2×${dc.prev.P2} · P3×${dc.prev.P3} → 本輪 P0×${dc.cur.P0} · P1×${dc.cur.P1} · P2×${dc.cur.P2} · P3×${dc.cur.P3}`
    );
    if (comparison.coverage) lines.push(`- API 端點覆蓋: 上一輪 ${comparison.coverage.prev} → 本輪 ${comparison.coverage.cur}`);
    if (comparison.persistFailed.length) lines.push(`- 持續失敗（兩輪都失敗，修復優先）: ${comparison.persistFailed.join('、')}`);
    if (comparison.newFailed.length) lines.push(`- 新失敗（上一輪通過或未測）: ${comparison.newFailed.join('、')}`);
    if (!comparison.persistFailed.length && !comparison.newFailed.length) {
      lines.push(`- 失敗用例: 本輪無失敗 run${comparison.stageRows.length ? '' : '（兩輪無同名共同階段，對照僅供參考）'}`);
    }
    lines.push('');
  }
  section(`## 失敗與歸因（含全部失敗 run）`);
  lines.push('');
  const failureRows = [];
  for (const p of route.phases) {
    for (const run of p.runs || []) {
      const isFailed = run.status === 'failed' || run.exitCode !== 0 || (run.summary?.failed ?? 0) > 0;
      if (!isFailed) continue;
      const cls = run.triage?.classifications || [];
      const attribution = mdCell(
        cls.length
          ? cls.map((c) => `${c.caseId}=${c.classification}${c.priority ? `（${c.priority}）` : ''}`).join('; ')
          : '**未歸因**'
      );
      const note = mdCell(cls.map((c) => c.note).filter(Boolean).join(' / '));
      const hasCodeBug = cls.some((c) => c.classification === 'code-bug');
      const noteFull = note && note !== '-' ? `${note}${hasCodeBug ? '；缺陷定位見「缺陷詳情」段' : ''}` : hasCodeBug ? '缺陷定位見「缺陷詳情」段' : '-';
      failureRows.push(`| ${p.id} | ${run.runId} | ${attribution} | ${noteFull} |`);
    }
  }
  if (failureRows.length === 0) {
    lines.push(`無失敗 run。`);
  } else {
    lines.push(`| 階段 | Run | 歸因 | 備註 |`);
    lines.push(`| --- | --- | --- | --- |`);
    lines.push(...failureRows);
  }
  lines.push('');
  // 全量用例清單：通過與失敗都寫明做法與復現方式（資深測試專家標準——測試報告是可復現的操作手冊，
  // 不是隻有失敗才值得記錄）。列最近一次 run 的全部用例；更早 run 見 runs/ 與失敗歸因表。
  section(`## 全量用例清單（逐用例：結論・做法・復現・證據）`);
  lines.push('');
  lines.push(
    `每個執行過的階段列出其最近一次 run 的全部用例，**通過與失敗都寫明做法與復現方式**。` +
      `trace.zip 拖進 https://trace.playwright.dev 即可逐步重播（瀏覽器端渲染，不上傳；離線用 \`npx playwright show-trace <路徑>\`），video.webm 直接拖進瀏覽器播放。`
  );
  lines.push('');
  let listedCases = 0;
  // 殘留帳（v0.8.3）：逐用例收集案例卡「清理」欄申報，finalize 末尾彙編成 08-測試殘留.md 分冊
  const residueLedger = [];
  // 報告自包含資產規劃：引用到的截圖統一連 report/assets/（實體複製在分冊寫盤後）
  const assetMap = planReportAssets(archiveDir, route);
  for (const p of route.phases) {
    const runs = p.runs || [];
    if (!runs.length) continue;
    const last = runs[runs.length - 1];
    let result = null;
    try {
      ({ result } = findRunResultPath(archiveDir, last.runId));
    } catch {
      result = null;
    }
    const cases = (result?.suites || []).flatMap((s) => s.cases || []);
    lines.push(
      `### ${p.id}（${p.executor || p.kind} · ${last.runId}${runs.length > 1 ? `，共 ${runs.length} 次執行，列最近一次` : ''}）`
    );
    lines.push('');
    lines.push(`缺陷用例的逐缺陷分析（定位/修復方向/證據）見「缺陷詳情」段；本清單保留逐用例全量記錄，失敗用例排在階段清單最前。`);
    lines.push('');
    // 證據鏈統計（playwright）：證據門禁按解析出的附件核對 trace/截圖/video 是否真的落地
    // （v0.7.7 失敗聚焦語義：trace/video 只對失敗用例要求，通過用例不留重播證據）
    const gate = result?.evidenceGate;
    if (result?.reusedOf) {
      lines.push(
        `- 執行方式: **沿用重驗**（本輪未執行測試——沿用 run ${result.reusedOf} 的報告與附件按 evidence="${gate?.level || 'full'}" 重核證據門禁；證據已收養至本輪槽位）`
      );
      lines.push('');
    }
    if (p.executor === 'playwright' && gate) {
      const n = gate.total ?? cases.filter((c) => c.status !== 'skipped').length;
      const fN = Number.isFinite(gate.failedCases) ? gate.failedCases : n; // 舊格式 gate 無 failedCases，退回全量口徑
      const vfN = Number.isFinite(gate.videoFlow?.required) ? gate.videoFlow.required : fN;
      const chain =
        gate.level === 'off'
          ? `證據鏈已關閉（evidence=off${gate.reason ? `，理由：${gate.reason}` : ''}）——本階段無 trace/video/截圖產物`
          : [
              `截圖 ${gate.screenshot?.present ?? 0}/${n}`,
              gate.trace?.required
                ? `trace ${gate.trace.present ?? 0}/${fN}（@flow 恒錄＋失敗用例）`
                : 'trace 免（無 @flow／無失敗用例）',
              gate.video?.required
                ? `video ${gate.video.present ?? 0}/${vfN}（@flow 恒錄，全綠也有重放）`
                : 'video 免',
            ].join(' · ') +
            `（evidence=${gate.level || 'full'}）${gate.compliant ? ' —— 證據門禁達標' : ' —— **⚠ 證據門禁未達標**（見 run warnings）'}`;
      lines.push(`- 證據鏈: ${chain}`);
      lines.push('');
    }
    if (!result || !cases.length) {
      lines.push(
        result && UNPARSED_PARSE.has(result.parseStatus)
          ? `用例未解析（${result.parseStatus}）：用例級清單不可用，通過與否以 exit code 判定，詳情見 raw/ 日誌。`
          : `無用例級結果。`
      );
      lines.push('');
      continue;
    }
    const caseRank = (s) => (s === 'failed' ? 0 : 1); // 失敗用例排階段清單最前（穩定排序，組內保持原序）
    for (const c of [...cases].sort((a, b) => caseRank(a.status) - caseRank(b.status))) {
      listedCases++;
      const icon =
        c.status === 'passed'
          ? c.flaky
            ? '🔁 flaky（重跑後通過）'
            : '✅ 通過'
          : c.status === 'failed'
            ? '❌ 失敗'
            : '⏭ 跳過';
      lines.push(`#### ${icon}｜${c.name || c.id}`);
      lines.push('');
      // 舊資料相容：pytest junit 的點號模組路徑曾被當檔案路徑儲存，展示/提卡前先還原為真實相對路徑
      let cFile = c.file ? String(c.file) : '';
      if (cFile && gateRoot && !cFile.includes('/') && !cFile.includes('\\')) {
        const hit = resolveDottedModulePath(gateRoot, cFile);
        if (hit) cFile = hit.file;
      }
      if (cFile) lines.push(`- 用例檔案: \`${toPosix(cFile)}\``);
      if (Number.isFinite(c.durationMs) && c.durationMs > 0) lines.push(`- 耗時: ${c.durationMs}ms`);
      // 提卡優先 gateRoot，再試歸檔 sandbox（沙箱生成的用例 c.file 常為沙箱相對路徑）
      const card =
        cFile && gateRoot ? extractCaseCard(gateRoot, cFile, [path.join(archiveDir, SANDBOX_DIR)]) : null;
      // 殘留帳收集：有檔案的非跳過用例才計（內建執行器無卡通道；口徑與下方「案例卡缺失」標註一致）
      if (cFile && c.status !== 'skipped' && !BUILTIN_EXECUTORS.has(p.executor)) {
        residueLedger.push({
          phase: p.id,
          case: c.name || c.id || '(未命名)',
          cleanup: card?.清理 ? String(card.清理) : null,
        });
      }
      if (card) {
        lines.push(`- 做法:`);
        for (const k of ['目的', '前置', '步驟', '資料', '預期', '清理']) {
          if (card[k]) lines.push(`  - ${k}: ${String(card[k]).replace(/\|/g, '\\|')}`);
        }
      } else if (c.status !== 'skipped' && cFile && !BUILTIN_EXECUTORS.has(p.executor)) {
        // 無檔案路徑的用例（connectivity/health/e2e steps/sca/secrets 等內建執行器）與被掃描的目標檔案
        // 本就無案例卡可言，不打擾；只有「有測試檔案卻沒寫卡」才如實標註
        lines.push(`- 做法: （案例卡缺失——生成用例時應在檔頭寫 \`@testroute 案例\` 註釋：目的/前置/步驟/資料/預期/清理）`);
      }
      lines.push(`- 復現:`);
      lines.push('');
      lines.push('  ```bash');
      for (const rl of caseReproLines(p, c, result, gateRoot)) lines.push(`  ${rl}`);
      lines.push('  ```');
      const atts = c.attachments || [];
      if (atts.length) {
        lines.push(`- 證據:`);
        for (const a of atts.slice(0, 20)) {
          const link = evidenceLink(archiveDir, a.path, assetMap);
          const note =
            a.kind === 'trace'
              ? '（拖進 https://trace.playwright.dev 逐步重播；離線 `npx playwright show-trace <路徑>`）'
              : a.kind === 'video'
                ? '（拖進瀏覽器直接播放）'
                : '';
          lines.push(`  - [${a.kind}] \`${link}\`${note}`);
        }
        for (const s of atts.filter((a) => a.kind === 'screenshot').slice(0, 5)) {
          lines.push(`  ![步驟截圖](${encodeURI(evidenceLink(archiveDir, s.path, assetMap))})`);
        }
      } else if (p.executor === 'playwright' && c.status !== 'skipped') {
        lines.push(
          `- 證據: （無附件——工具已強制注入證據配置（evidence=${result?.evidenceGate?.level || 'full'}）：trace/video/截圖開關由 evidence wrapper config 提供、--trace on/--output 由命令兜底。仍缺失時查 run warnings 與歸檔 raw/artifacts/；手工復現（不經 testroute）需用例 test.use({ video: 'on', screenshot: 'on' }) 且命令帶 --trace on）`
        );
      }
    }
    lines.push('');
  }
  if (listedCases === 0) {
    lines.push(`本次無可解析的已執行用例（僅生成模式，或准入鏈路未走完）。`);
    lines.push('');
  }
  // 復現指南：環境指紋 + 前置條件 + 逐階段命令——任何人按此可從頭復現整條路線
  section(`## 復現指南（環境・前置・逐階段命令）`);
  lines.push('');
  let envRow = null;
  for (const p of route.phases) {
    const runs = p.runs || [];
    if (!runs.length) continue;
    try {
      const { result } = findRunResultPath(archiveDir, runs[runs.length - 1].runId);
      if (result?.env) envRow = { phaseId: p.id, ...result.env };
    } catch {
      /* result.json 缺失不阻塞報告 */
    }
  }
  lines.push(
    envRow
      ? `- 執行環境: ${envRow.platform || '-'} / Node ${envRow.node || '-'}（取自 run ${envRow.phaseId} 的環境指紋）`
      : `- 執行環境: 本次 run 未記錄環境指紋。`
  );
  try {
    const probesDir = path.join(archiveDir, 'probes');
    const probeFiles = fs.existsSync(probesDir)
      ? fs.readdirSync(probesDir).filter((n) => n.endsWith('.json')).map((n) => path.join(probesDir, n))
      : [];
    probeFiles.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    const probe = probeFiles.length ? readJson(probeFiles[0]) : null;
    if (probe && (probe.browserVia || probe.playwrightVersion || probe.browserVersion)) {
      lines.push(
        `- 瀏覽器/依賴: ${probe.browserVia || '未知來源'}${
          probe.browserVersion ? `（瀏覽器 ${probe.browserVersion}）` : ''
        }${probe.playwrightVersion ? ` · Playwright ${probe.playwrightVersion}` : ''}（來自 browser_probe，完整探針見 \`probes/\`）`
      );
    }
  } catch {
    /* 探針缺失不阻塞報告 */
  }
  lines.push(`- 依賴安裝與解除安裝: 見開頭「改動與解除安裝說明」（臺賬 \`provision.json\`）`);
  const connPhase = route.phases.find((x) => x.id === 'connectivity');
  if (connPhase?.targets?.length) {
    lines.push(`- 被測服務: ${connPhase.targets.join('、')}（服務啟動方式見「階段備註與檢查點」各階段 notes）`);
  }
  lines.push('');
  lines.push(`| 階段 | Run | 復現命令 | 最近結果 |`);
  lines.push(`| --- | --- | --- | --- |`);
  for (const p of route.phases) {
    const runs = p.runs || [];
    if (!runs.length) continue;
    const last = runs[runs.length - 1];
    let cmd = null;
    let sum = null;
    try {
      const { result } = findRunResultPath(archiveDir, last.runId);
      cmd = result?.command;
      sum = result?.summary;
    } catch {
      /* 不阻塞 */
    }
    const s = sum || last.summary || {};
    const resultStr = `${s.passed ?? 0} 過 / ${s.failed ?? 0} 敗 / ${s.skipped ?? 0} 跳`;
    // 復現命令必須完整可複製執行，不截斷（截斷的命令沒法用，截斷字尾的換行還會拆散表格）；
    // 反引號換成單引號防程式碼 span 提前閉合，mdCell 保證單元格單行
    const repro = cmd && !String(cmd).startsWith('(內建')
      ? `\`${mdCell(String(cmd).replace(/`/g, "'"))}\``
      : `\`testroute_run_tests { phaseId: "${p.id}" }\``;
    lines.push(`| ${p.id} | ${last.runId} | ${repro} | ${resultStr} |`);
  }
  lines.push('');
  lines.push(`- 用例級復現與證據見「全量用例清單」逐條；工作目錄均為專案根。`);
  lines.push('');
  section(`## 階段備註與檢查點`);
  lines.push('');
  for (const p of route.phases) {
    if (p.notes || p.reason || p.checkpoint) {
      lines.push(`### ${p.id}（${p.status}）`);
      if (p.reason) lines.push(`- 原因: ${p.reason}`);
      if (p.checkpoint) lines.push(`- 檢查點: ${p.checkpoint}`);
      // 解析透明度：最近一次執行若結果未解析或有執行器警告，必須如實列出——否則“0過/0敗/0跳”會被讀成“沒有測試”
      const last = Array.isArray(p.runs) && p.runs.length ? p.runs[p.runs.length - 1] : null;
      if (last) {
        try {
          const { result: lastResult } = findRunResultPath(archiveDir, last.runId);
          const warns = (lastResult?.warnings || []).slice(0, 5);
          if (UNPARSED_PARSE.has(lastResult?.parseStatus) || warns.length) {
            lines.push(
              `- 結果解析: ${lastResult.parseStatus}${
                UNPARSED_PARSE.has(lastResult?.parseStatus)
                  ? '（用例級結果未解析：計數不代表執行了個數，通過與否以 exit code 判定，詳情見 raw/ 日誌）'
                  : ''
              }`
            );
            for (const w of warns) {
              lines.push(`  - 警告: ${truncate(String(w), 200).replace(/\n/g, ' ')}`);
            }
          }
        } catch {
          /* result.json 缺失/損壞不阻塞報告生成 */
        }
      }
      if (p.notes) lines.push(`- 備註:\n\n  ${p.notes.replace(/\n/g, '\n  ')}`);
      lines.push('');
    }
  }
  section(`## 產物索引`);
  lines.push('');
  lines.push(`- 測試報告: \`report/\`（入口 \`report/00-總覽.md\`；全量用例清單按階段分冊於 \`report/cases/<階段id>.md\`）`);
  lines.push(`- 路線計劃: \`route.json\``);
  if (fs.existsSync(path.join(archiveDir, 'project-map.json'))) {
    lines.push(`- 專案地圖: \`project-map.json\``);
  }
  lines.push(`- 執行記錄: \`runs/<階段>-<序號>/result.json\`（含原始日誌 raw/）`);
  // 瀏覽器證據目錄：有內容才列（trace.zip=逐步重播 · video.webm=影片 · NN-*.png=逐步截圖）
  try {
    const runsDir = path.join(archiveDir, 'runs');
    const withArtifacts = [];
    if (fs.existsSync(runsDir)) {
      for (const n of fs.readdirSync(runsDir)) {
        const ad = path.join(runsDir, n, 'raw', 'artifacts');
        try {
          if (fs.statSync(ad).isDirectory() && fs.readdirSync(ad).length) {
            withArtifacts.push(`\`runs/${n}/raw/artifacts/\``);
          }
        } catch {
          /* 非目錄或不可讀跳過 */
        }
      }
    }
    if (withArtifacts.length) {
      lines.push(`- 瀏覽器證據: ${withArtifacts.join('、')}（trace.zip=拖進 trace.playwright.dev 逐步重播 · video.webm=瀏覽器直接播放 · NN-*.png=逐步截圖）`);
    }
  } catch {
    /* 不阻塞報告 */
  }
  const tcDir = path.join(archiveDir, 'testcases');
  const tcPhases = fs.existsSync(tcDir)
    ? fs.readdirSync(tcDir).filter((n) => {
        try {
          return fs.statSync(path.join(tcDir, n)).isDirectory() && fs.readdirSync(path.join(tcDir, n)).length > 0;
        } catch {
          return false;
        }
      })
    : [];
  if (tcPhases.length) {
    lines.push(`- 用例快照: \`testcases/<階段>/\`（本次: ${tcPhases.join('、')}）`);
  }
  const mcDir = path.join(archiveDir, 'manual-cases');
  const mcCount = fs.existsSync(mcDir) ? fs.readdirSync(mcDir).filter((n) => !n.startsWith('.')).length : 0;
  if (mcCount) {
    lines.push(`- 人工用例: \`manual-cases/\`（${mcCount} 個檔案）`);
  }
  lines.push(
    fs.existsSync(path.join(archiveDir, 'workspace-changes.json'))
      ? `- 工作區變化全量清單: \`workspace-changes.json\``
      : `- 工作區變化全量清單: 未落盤（非 git 倉庫，或對比臺賬快照本次無新增工作區變化）`
  );
  lines.push('');

  // ---------- 報告分冊寫盤：全文按 section() 邊界切進 report/ 文件夾 ----------
  // 正文拼裝邏輯不變（lines 仍是完整全文），只改寫盤形態：實戰中單檔可達 4700+ 行（大頭是逐用例清單），
  // 拆為「00 總覽 + 主題分冊 + cases/ 用例按階段分冊」，閱讀壓力集中在 00 總覽，用例清單變按需查詢。
  // 報告封章：各分冊正文按 files 順序串接後的 sha256，同時寫進 00 總覽尾註、route.report 與 manifest 事件
  // ——三處對不上 = 報告被手改/偽造，get_route 會亮紅。語義仍是「全文雜湊」，三方校驗性質不變。
  const REPORT_DIR = 'report';
  const REPORT_ENTRY = '00-總覽.md';
  const reportDir = path.join(archiveDir, REPORT_DIR);
  // sectionStarts 由章節登記器在拼裝時記錄（元素下標）——切片按元素進行，整塊字串章節（changesBlock）也精確歸屬
  // 章節 → 分冊歸屬（前綴序號 = 閱讀順序；條件化章節缺席時該分冊不生成）
  const bucketOf = (title) => {
    if (title === '## 執行摘要' || title.startsWith('## 本次對專案的改動') || title.startsWith('## 下一步怎麼做')) return REPORT_ENTRY;
    if (
      title === '## 階段彙總' ||
      title === '## 安全測試' ||
      title.startsWith('## 全流程完整性對照') ||
      title === '## 程式碼版本（測試執行時錨點）' ||
      title === '## 程式碼覆蓋率' ||
      title.startsWith('## 與上一輪對比')
    ) {
      return '01-階段與安全.md';
    }
    if (title.startsWith('## 缺陷詳情')) return '02-缺陷詳情.md';
    if (title.startsWith('## API 覆蓋對照') || title.startsWith('## 頁面覆蓋對照')) return '03-覆蓋對照.md';
    if (title.startsWith('## 失敗與歸因')) return '04-失敗與歸因.md';
    if (title.startsWith('## 全量用例清單')) return 'cases';
    if (title.startsWith('## 復現指南')) return '05-復現指南.md';
    return '06-備註與產物索引.md'; // 階段備註/產物索引/未知章節兜底——保證全文無損落盤
  };
  const fileBodies = new Map(); // relPath → string[]（插入順序 = 封章串接的規範順序 = 文檔順序）
  const pushTo = (rel, arr) => {
    if (!fileBodies.has(rel)) fileBodies.set(rel, []);
    fileBodies.get(rel).push(...arr);
  };
  const entryParts = [...lines.slice(0, sectionStarts.length ? sectionStarts[0] : lines.length)];
  let entryTocAt = null; // TOC 插入點：第一個總覽章節（執行摘要）之後
  for (let i = 0; i < sections.length; i++) {
    const end = i + 1 < sectionStarts.length ? sectionStarts[i + 1] : lines.length;
    const segText = lines.slice(sectionStarts[i], end);
    const bucket = bucketOf(sections[i]);
    if (bucket === 'cases') {
      // 「全量用例清單」按 ### 階段小節再拆：cases/<階段id>.md；小節前的引言併入 00 總覽
      let cur = null;
      let curId = null;
      const flush = () => {
        if (cur && curId) pushTo(`cases/${curId}.md`, [`# 用例清單：${curId}`, '', ...cur]);
      };
      for (const line of segText) {
        const m = /^### ([^（(]+)/.exec(line);
        if (m) {
          flush();
          curId = m[1].trim().replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '') || 'phase';
          cur = [line];
        } else if (cur) {
          cur.push(line);
        } else {
          entryParts.push(line); // 小節前的引言（trace 重播說明等）
        }
      }
      flush();
    } else {
      if (bucket === REPORT_ENTRY && entryTocAt === null) entryTocAt = entryParts.length + segText.length;
      if (bucket === REPORT_ENTRY) entryParts.push(...segText);
      else pushTo(bucket, segText);
    }
  }
  // skill 自檢分冊（只觀察，不攔截）：引擎確定性編譯，與其他分冊一同進封章集（route.report.files +
  // canonical hash + TOC）——seal 後才落盤的新 .md 會被 verifySealFolder 判 TAMPERED，必須在此進清單。
  // 編譯失敗絕不阻斷 finalize——落佔位分冊留痕。
  try {
    const insights = compileSkillInsights(archiveDir);
    pushTo('07-skill-insights.md', insights.markdown.split('\n'));
  } catch (e) {
    pushTo('07-skill-insights.md', [
      '# Skill 自檢（skill-insights）',
      '',
      `（自檢編譯失敗，不影響報告封章：${String(e?.message || e).split('\n')[0]}）`,
    ]);
  }
  // 測試殘留清單分冊（v0.8.3）：測試會在被測系統內留下業務資料（DB 行/上傳檔等）——案例卡「清理」欄的
  // 申報彙編成清單進報告，供維護者決定清理。引擎只彙總申報：不驗證實際狀態、更不執行刪除（只測不刪）。
  // 口徑：清理欄以「無殘留」開頭 = 無殘留；有欄位 = 申報；缺欄位 = 未申報（生成違規，逐用例清單已標註）。
  const residue = { declared: [], cleanCount: 0, undeclared: [] };
  for (const e of residueLedger) {
    const text = (e.cleanup || '').trim();
    if (text && !/^無殘留/.test(text)) residue.declared.push(e);
    else if (text) residue.cleanCount++;
    else residue.undeclared.push(e);
  }
  // 清理記錄與新鮮度（v0.8.6 無痕收尾重排）：finalize 不再被清理狀態攔截——清理是最後一步，
  // 在報告封章之後執行（先清後報曾逼 agent 拆掉測試環境後才撞上其他門禁，重跑無門）。
  // 清理後重出報告（regenerate）08 分冊即翻牌「已清理」；get_route 持續催辦未完成的收尾。
  const cleanupRec = readJson(path.join(archiveDir, 'diagnostics', 'residue-cleanup.json'));
  const lastRunAt = ((manifest.events || []).filter((e) => e?.type === 'run').map((e) => e.at).sort().pop()) || null;
  const cleanupStale = !!(cleanupRec?.at && lastRunAt && cleanupRec.at < lastRunAt);
  {
    const r = ['# 測試殘留清單', ''];
    r.push(
      `> 引擎聲明：本分冊僅彙總各用例案例卡「清理」欄的申報——引擎不驗證資料庫/檔案系統的實際狀態，**也不執行任何刪除**。`,
      `> 測試建立、測試內清理不掉的業務資料（DB 行、上傳檔等）會留在被測系統裡；是否清理、何時清理，由專案維護者決定。`,
      ''
    );
    r.push(`## 殘留申報（${residue.declared.length} 條用例）`);
    r.push('');
    if (residue.declared.length) {
      r.push(`| 階段 | 用例 | 清理欄申報 |`);
      r.push(`| --- | --- | --- |`);
      for (const e of residue.declared) {
        r.push(`| ${mdCell(e.phase)} | ${mdCell(e.case)} | ${mdCell(e.cleanup)} |`);
      }
    } else {
      r.push(`無用例申報業務資料殘留。`);
    }
    r.push('');
    r.push(`## 未申報（${residue.undeclared.length} 條用例）`);
    r.push('');
    if (residue.undeclared.length) {
      r.push(
        `以下用例有測試檔案但案例卡缺「清理」欄（或整卡缺失）——生成違規，逐用例清單已標註；下次生成按 docs/case-card.md 補齊（無持久化寫「無殘留」）：`
      );
      r.push('');
      r.push(residue.undeclared.map((e) => `${e.phase}/${e.case}`).join('、'));
    } else {
      r.push(`全部用例的案例卡都有「清理」欄申報。`);
    }
    r.push('');
    r.push(`（另 ${residue.cleanCount} 條用例申報「無殘留」。）`);
    r.push('');
    r.push(`## 清理狀態`);
    r.push('');
    if (cleanupRec && cleanupRec.clean === true && !cleanupStale) {
      const deletedSummary = cleanupRec.result?.deleted != null ? `，刪除 ${JSON.stringify(cleanupRec.result.deleted)}` : '';
      r.push(`✅ **已清理**（${cleanupRec.at}${deletedSummary}）——復掃 0 命中，本輪測試業務數據無痕。`);
    } else if (cleanupRec && cleanupRec.clean === true && cleanupStale) {
      r.push(`⚠ 清理記錄（${cleanupRec.at}）早於最後一次測試執行——清理後又跑了測試，須重跑 cleanup_residue。`);
    } else if (cleanupRec) {
      r.push(`❌ 清理未歸零（復掃 ${cleanupRec.result?.remaining ?? '?'} 命中）——詳見 \`diagnostics/residue-cleanup.json\`。`);
    } else if (route.residueCleanup === true) {
      r.push(`⏳ **待清理（finalize 後執行）**——收尾 cleanup_residue（dry-run 對賬 → confirm 真刪，復掃 0 命中）後**重出報告**（finalize_report 再呼叫一次，regenerate）即翻牌「已清理」。`);
    } else {
      r.push(`ℹ 未啟用自動清理（route.residueCleanup 未開）——上表殘留仍在系統內，按標記手動清理或啟用無痕測試。`);
    }
    r.push('');
    r.push(`## 備註`);
    r.push('');
    r.push(`- 標記約定：測試建立的業務資料一律帶可識別標記——email 用 \`testroute-*@test.local\` 域、資源名 \`testroute-\` 前綴；按標記一次性清理最穩。`);
    r.push(`- 步驟式階段（e2e 內建執行器）無案例卡通道，其業務資料持久化在路線階段備註申報。`);
    r.push(`- **未經專案維護者授權，任何一方（含測試代理）不得據本清單執行刪除。**`);
    r.push('');
    pushTo('08-測試殘留.md', r);
  }
  // 文件目錄：列出實際生成的分冊（相對 report/ 的檔名連結），替代單檔時代的錨點目錄
  const orderedFiles = [[REPORT_ENTRY, null]];
  for (const [rel, arr] of fileBodies) orderedFiles.push([rel, arr]);
  const toc = ['## 目錄', ''];
  toc.push(`- [${REPORT_ENTRY}](${REPORT_ENTRY})（本檔：元資訊・執行摘要・下一步）`);
  for (const [rel] of orderedFiles) {
    if (rel === REPORT_ENTRY) continue;
    toc.push(`- [${rel}](${rel})${rel.startsWith('cases/') ? '——全量用例清單分冊' : ''}`);
  }
  toc.push('');
  entryParts.splice(entryTocAt ?? entryParts.length, 0, ...toc);
  const norm = (s) => s.replace(/\n+$/, '');
  // assets 連結按分冊深度改寫前綴（規範形 report/assets/x → 該分冊視角的可解析相對路徑）：
  // 00-總覽/主題分冊在 report/ 下 → assets/x；cases/ 用例分冊 → ../assets/x。
  // 改寫在雜湊前完成（canonical 含改寫後正文），verify 從磁碟重算同規範，封章自洽。
  const assetLinkDepth = (text, rel) =>
    text.replace(/\((report\/assets\/[^)\s]+)\)/g, (m, p) => `(${rel.startsWith('cases/') ? `../${p.slice('report/'.length)}` : p.slice('report/'.length)})`);
  const orderedBodies = orderedFiles.map(([rel, arr]) => {
    const body = rel === REPORT_ENTRY ? entryParts.join('\n') : arr.join('\n');
    return assetLinkDepth(body, rel);
  });
  const canonical = orderedBodies.map(norm).join('\n') + '\n';
  const reportSha = createHash('sha256').update(canonical, 'utf8').digest('hex');
  route.report = {
    path: REPORT_DIR,
    entry: REPORT_ENTRY,
    files: orderedFiles.map(([rel]) => rel),
    sha256: reportSha,
    at: route.completedAt,
  };
  saveRoute(archiveDir, route);
  appendEvent(archiveDir, 'finalize', `最終報告已生成，outcome=${outcome}${wasDraft ? '（路線從未被批准，標記 abandoned）' : ''}，report-sha256=${reportSha.slice(0, 16)}…`);
  fs.rmSync(reportDir, { recursive: true, force: true });
  fs.mkdirSync(reportDir, { recursive: true });
  // 截圖資產實體落地（目錄重建後）：finalizeReport 先整目錄 rmSync，規劃期不能先複製
  try {
    materializeReportAssets(archiveDir, assetMap);
  } catch {
    /* 資產複製失敗不影響報告與封章——連結如實指向缺失圖 */
  }
  for (const [rel, b] of orderedFiles.map(([rel2], idx) => [rel2, orderedBodies[idx]])) {
    if (rel === REPORT_ENTRY) continue;
    const fp = path.join(reportDir, rel);
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.writeFileSync(fp, `${norm(b)}\n`, 'utf8');
  }
  fs.writeFileSync(path.join(reportDir, REPORT_ENTRY), `${norm(orderedBodies[0])}\n<!-- testroute-report-seal sha256=${reportSha} -->\n`, 'utf8');
  // HTML 伴生報告：由同一封章分冊串接正文派生的單檔閱讀副本——與分冊同住 report/（連結基準=report/，
  // 左側目錄跳轉各分冊/章節）。舊版落歸檔根，遷移期順手清掉根目錄殘留。
  let htmlPath = null;
  try {
    fs.rmSync(path.join(archiveDir, 'final-report.html'), { force: true });
    fs.writeFileSync(
      path.join(reportDir, 'final-report.html'),
      renderReportHtml(archiveDir, reportSha, orderedFiles.map(([rel], idx) => [rel, orderedBodies[idx]])),
      'utf8'
    );
    htmlPath = path.join(reportDir, 'final-report.html');
  } catch {
    /* HTML 派生失敗不影響 md 報告與封章 */
  }
  // 臨時檔收納清理：根目錄未識別散檔併入 worktmp/ 後整目錄刪除（清單如實回報）
  const cleaned = tidyWorktmp(archiveDir);
  return { reportPath: path.join(reportDir, REPORT_ENTRY), htmlPath, outcome, route, changesBlock, cleaned, strayScan };
}

// ---------- HTML 伴生報告（零依賴受限渲染） ----------
// 有限語法：標題/表格/程式碼塊/列表/圖片/粗體/行內碼/目錄錨點；歸檔內產物路徑轉相對連結（trace/video/截圖可直接開啟）。
// 本檔位於 report/ 內（連結基準 = report/）：runs/ 等產物 → ../runs/…，assets → assets/…。
// 左側固定目錄：每個分冊一節（section#folio-N）＋節內 h2 錨點，純 CSS 無 JS，點擊跳轉。
function renderReportHtml(archiveDir, seal, folios) {
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  // 分冊側欄標籤（引擎 bucketOf 的固定分冊集；cases/<id>.md 動態展開）
  const FOLIO_LABELS = new Map([
    ['00-總覽.md', '總覽（結論・執行摘要）'],
    ['01-階段與安全.md', '階段與安全'],
    ['02-缺陷詳情.md', '缺陷詳情（P0 置頂）'],
    ['03-覆蓋對照.md', '覆蓋對照'],
    ['04-失敗與歸因.md', '失敗與歸因'],
    ['05-復現指南.md', '復現指南'],
    ['06-備註與產物索引.md', '備註與產物索引'],
    ['07-skill-insights.md', 'Skill 自檢'],
    ['08-測試殘留.md', '測試殘留清單'],
  ]);
  const folioLabel = (rel) => {
    if (FOLIO_LABELS.has(rel)) return FOLIO_LABELS.get(rel);
    if (rel.startsWith('cases/')) return `用例清單：${rel.slice('cases/'.length, -'.md'.length)}`;
    return rel.replace(/\.md$/, '');
  };
  // 路徑基準換算：任意寫法（report/…、../…、assets/…、根相對）先歸一成「相對歸檔根」再判存在性，
  // 落 href 時再轉成「相對 report/」——html 搬進 report/ 後兩種基準差一層。
  const toRootRel = (p) => {
    let q = String(p);
    if (q.startsWith('../')) q = q.slice('../'.length);
    if (/^assets\//.test(q)) q = `report/${q}`;
    return q;
  };
  const existsInArchive = (rootRel) => {
    try {
      const clean = decodeURIComponent(String(rootRel));
      if (!clean || clean.includes('..')) return false;
      return fs.statSync(path.join(archiveDir, clean)).isFile();
    } catch {
      return false;
    }
  };
  const toHref = (p) => {
    const root = toRootRel(decodeURIComponent(String(p)));
    return root.startsWith('report/') ? root.slice('report/'.length) : `../${root}`;
  };
  const inline = (s) => {
    let t = esc(s);
    t = t.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (m0, alt, src) => {
      const href = toHref(src);
      return existsInArchive(toRootRel(decodeURIComponent(src)))
        ? `<img src="${encodeURI(href)}" alt="${esc(alt)}" style="max-width:720px;border:1px solid #ddd;border-radius:6px">`
        : `<code>${src}</code>`;
    });
    t = t.replace(/\[([^\]]+)\]\(#([^)]*)\)/g, '<a href="#$2">$1</a>');
    // md 連結指向分冊檔（00 總覽的「目錄」段）→ 跳到側欄對應 folio 錨點
    t = t.replace(/\[([^\]]+)\]\(([^)]+\.md)\)/g, (m0, text, target) => {
      const rel = toRootRel(decodeURIComponent(target));
      const idx = folioIndex.get(rel);
      return idx != null ? `<a href="#folio-${idx}">${text}</a>` : m0;
    });
    t = t.replace(/`([^`]+)`/g, (m0, code) => {
      const c = code.trim();
      if (/^(runs|testcases|sandbox|manual-cases|probes|report|assets)\//.test(c) && existsInArchive(toRootRel(c))) {
        return `<code><a href="${encodeURI(toHref(c))}">${code}</a></code>`;
      }
      return `<code>${code}</code>`;
    });
    t = t.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    return t;
  };
  const folioIndex = new Map(); // 分冊 rel → section 序號（00 總覽「目錄」段的 md 連結跳轉用）
  // 先全量登記再渲染——00 總覽的目錄段引用後續分冊，渲染順序不能影響查表
  folios.forEach(([rel], i) => folioIndex.set(rel, i));
  const navEntries = [];
  const sections = [];
  for (const [rel, body] of folios) {
    const fi = sections.length;
    folioIndex.set(rel, fi);
    const out = [];
    const subs = []; // 側欄二級條目：{text, id}
    let inCode = false;
    let listOpen = false;
    let tableBuf = [];
    const closeList = () => {
      if (listOpen) {
        out.push('</ul>');
        listOpen = false;
      }
    };
    const flushTable = () => {
      if (!tableBuf.length) return;
      const rows = tableBuf.filter((r) => !/^\s*\|?[\s:|-]*-{2,}[\s:|-]*\|?\s*$/.test(r) || r.replace(/[^|]/g, '').length === 0);
      out.push('<table>');
      rows.forEach((r, i) => {
        const cells = r
          .replace(/^\s*\|/, '')
          .replace(/\|\s*$/, '')
          .split('|')
          .map((c) => inline(c.trim()));
        out.push(`<tr>${cells.map((c) => `<${i === 0 ? 'th' : 'td'}>${c}</${i === 0 ? 'th' : 'td'}>`).join('')}</tr>`);
      });
      out.push('</table>');
      tableBuf = [];
    };
    for (const raw of String(body).split('\n')) {
      const line = raw.replace(/\s+$/, '');
      if (/^```/.test(line.trim())) {
        if (inCode) {
          out.push('</code></pre>');
          inCode = false;
        } else {
          flushTable();
          closeList();
          out.push('<pre><code>');
          inCode = true;
        }
        continue;
      }
      if (inCode) {
        out.push(esc(line));
        continue;
      }
      if (/^\s*\|/.test(line)) {
        closeList();
        tableBuf.push(line);
        continue;
      }
      flushTable();
      const h = /^(#{1,4})\s+(.*)$/.exec(line);
      if (h) {
        closeList();
        const slug = h[2].replace(/[（(）)・：:，、]/g, '').replace(/\s+/g, '-');
        if (h[1].length === 2) subs.push({ text: h[2], id: slug });
        out.push(`<h${h[1].length} id="${esc(slug)}">${inline(h[2])}</h${h[1].length}>`);
        continue;
      }
      if (/^\s*-\s+/.test(line)) {
        if (!listOpen) {
          out.push('<ul>');
          listOpen = true;
        }
        out.push(`<li>${inline(line.replace(/^\s*-\s+/, ''))}</li>`);
        continue;
      }
      closeList();
      if (!line.trim()) continue;
      out.push(`<p>${inline(line)}</p>`);
    }
    flushTable();
    closeList();
    if (inCode) out.push('</code></pre>');
    sections.push(`<section id="folio-${fi}">\n${out.join('\n')}\n</section>`);
    navEntries.push({ label: folioLabel(rel), id: `folio-${fi}`, subs });
  }
  const nav = ['<nav class="toc">', '<div class="toc-title">目錄</div>'];
  for (const e of navEntries) {
    nav.push(`<a class="toc-folio" href="#${e.id}">${esc(e.label)}</a>`);
    for (const s of e.subs) nav.push(`<a class="toc-sub" href="#${esc(s.id)}">${esc(s.text)}</a>`);
  }
  nav.push('</nav>');
  return [
    '<!doctype html><html lang="zh"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    '<title>TestRoute 最終測試報告</title>',
    '<style>',
    'html{scroll-behavior:smooth}',
    'body{font-family:-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;margin:0;display:flex;align-items:flex-start;color:#1f2328}',
    'nav.toc{width:240px;flex:0 0 240px;position:sticky;top:0;max-height:100vh;overflow-y:auto;padding:16px 12px 28px;border-right:1px solid #d0d7de;background:#f6f8fa;font-size:13px;box-sizing:border-box}',
    'nav.toc .toc-title{font-weight:600;color:#57606a;margin:0 6px 8px}',
    'nav.toc a{display:block;color:#1f2328;text-decoration:none;padding:3px 6px;border-radius:4px;line-height:1.45}',
    'nav.toc a:hover{background:#eaeef2;color:#0969da}',
    'nav.toc a.toc-folio{font-weight:600;margin-top:6px}',
    'nav.toc a.toc-sub{padding-left:20px;font-weight:400;color:#57606a;font-size:12.5px}',
    'main{flex:1;min-width:0;max-width:920px;margin:0 auto;padding:24px 20px 12px;line-height:1.65}',
    'h1{border-bottom:2px solid #d0d7de;padding-bottom:8px} h2{border-bottom:1px solid #d0d7de;padding-bottom:6px;margin-top:32px} h4{margin-bottom:4px}',
    'table{border-collapse:collapse;width:100%;margin:8px 0} th,td{border:1px solid #d0d7de;padding:6px 10px;text-align:left;vertical-align:top;font-size:14px} th{background:#f6f8fa}',
    'pre{background:#f6f8fa;padding:10px 12px;border-radius:6px;overflow:auto} code{background:#f6f8fa;padding:1px 4px;border-radius:4px;font-size:13px} pre code{padding:0;background:none}',
    'img{display:block;margin:6px 0} a{color:#0969da}',
    'footer{margin-top:40px;color:#656d76;font-size:12px;border-top:1px solid #d0d7de;padding-top:8px}',
    '@media (max-width:900px){body{display:block}nav.toc{position:static;max-height:none;width:auto;border-right:none;border-bottom:1px solid #d0d7de}}',
    '</style></head><body>',
    ...nav,
    '<main>',
    ...sections,
    `<footer>由 report/ 分冊報告派生的單檔閱讀副本（位於 report/final-report.html，封章 sha256=${String(seal).slice(0, 16)}…）。report/ 分冊 md 是權威與防偽物件，本檔案可隨歸檔刪除；trace/video 經相對連結直接開啟。</footer>`,
    '</main></body></html>',
  ].join('\n');
}

// 校驗最終報告封章：分冊串接正文的 sha256 必須與 00 總覽尾註一致，且與 route.report.sha256 對得上。
// 雙形態相容：新格式 report/ 文件夾（route.report.path='report'，v0.7.0 起）；
// 舊格式單檔 final-report.md（歷史歸檔不遷移，仍可驗）。
// 返回 { ok, present, reason? }；報告不存在不算篡改（present=false）。
const RE_SEAL = /\n?<!-- testroute-report-seal sha256=([0-9a-f]{64}) -->\s*$/;
const normTail = (s) => s.replace(/\n+$/, '');

function verifySealFolder(archiveDir, route) {
  const reportDir = path.join(archiveDir, 'report');
  const entry = route.report?.entry || '00-總覽.md';
  const entryPath = path.join(reportDir, entry);
  const entryText = fs.readFileSync(entryPath, 'utf8');
  const m = RE_SEAL.exec(entryText);
  if (!m) return { ok: false, present: true, reason: `report/${entry} 沒有 testroute 封章——報告不是 finalize_report 生成（手寫報告），或封章被刪除` };
  const seal = m[1];
  const files = Array.isArray(route.report?.files) && route.report.files.length ? route.report.files : null;
  if (!files) {
    // route.report 錨點被拆（無 files 清單）：無法串接重算，只確認封章在場；
    // 「帶封章但 route.report 被拆」由呼叫方（integrity.js 報告段）點名，保持與舊版單檔語義一致
    return { ok: true, present: true };
  }
  // 檔案清單對賬：目錄裡多出/短缺 md 檔 = 歸檔被手改
  const actual = [];
  try {
    for (const e of fs.readdirSync(reportDir, { withFileTypes: true })) {
      if (e.isFile() && e.name.endsWith('.md')) actual.push(e.name);
      else if (e.isDirectory()) {
        for (const e2 of fs.readdirSync(path.join(reportDir, e.name))) {
          if (e2.endsWith('.md')) actual.push(`${e.name}/${e2}`);
        }
      }
    }
  } catch {
    return { ok: false, present: true, reason: 'report/ 無法讀取——歸檔被手改或損壞' };
  }
  const expected = new Set(files);
  const extra = actual.filter((n) => !expected.has(n));
  const missing = files.filter((n) => !actual.includes(n));
  if (extra.length || missing.length) {
    return {
      ok: false,
      present: true,
      reason: `report/ 檔案清單與 route.report.files 對不上（${[missing.length ? `缺 ${missing.join('、')}` : '', extra.length ? `多 ${extra.join('、')}` : ''].filter(Boolean).join('；')}）——分冊被增刪（歸檔被手改）`,
    };
  }
  // 逐分冊讀回，按 files 順序串接重算總雜湊（與寫入端同一規範：去尾換行後以 '\n' 相接、補結尾換行）
  const bodies = [];
  for (const rel of files) {
    const fp = path.join(reportDir, rel);
    if (!fs.existsSync(fp)) return { ok: false, present: true, reason: `report/${rel} 缺失——分冊被抽走（歸檔被手改）` };
    let text = fs.readFileSync(fp, 'utf8');
    if (rel === entry) {
      const mm = RE_SEAL.exec(text);
      if (!mm) return { ok: false, present: true, reason: `report/${rel} 沒有 testroute 封章——分冊被手改` };
      if (mm[1] !== seal) return { ok: false, present: true, reason: `report/${rel} 封章與 00 總覽封章不一致——分冊清單與封章對不上（歸檔被手改）` };
      text = text.slice(0, mm.index);
    }
    bodies.push(normTail(text));
  }
  const bodyHash = createHash('sha256').update(bodies.join('\n') + '\n', 'utf8').digest('hex');
  if (bodyHash !== seal) return { ok: false, present: true, reason: 'report/ 分冊正文與封章 sha256 不符——報告在生成後被改動' };
  if (route.report?.sha256 && route.report.sha256 !== seal) {
    return { ok: false, present: true, reason: 'report/ 封章與 route.report.sha256 不符——route.json 與報告對不上（歸檔被手改）' };
  }
  return { ok: true, present: true };
}

export function verifyReportSeal(archiveDir) {
  const folderEntry = path.join(archiveDir, 'report');
  const legacyPath = path.join(archiveDir, 'final-report.md');
  if (!fs.existsSync(folderEntry) && !fs.existsSync(legacyPath)) return { ok: true, present: false };
  const route = loadRoute(archiveDir);
  if (fs.existsSync(folderEntry)) return verifySealFolder(archiveDir, route);
  // 舊格式單檔封章（歷史歸檔）
  const text = fs.readFileSync(legacyPath, 'utf8');
  const m = RE_SEAL.exec(text);
  if (!m) return { ok: false, present: true, reason: 'final-report.md 沒有 testroute 封章——報告不是 finalize_report 生成（手寫報告），或封章被刪除' };
  const seal = m[1];
  const bodyHash = createHash('sha256').update(text.slice(0, m.index) + '\n', 'utf8').digest('hex');
  if (bodyHash !== seal) return { ok: false, present: true, reason: 'final-report.md 正文與封章 sha256 不符——報告在生成後被改動' };
  if (route.report?.sha256 && route.report.sha256 !== seal) {
    return { ok: false, present: true, reason: 'final-report.md 封章與 route.report.sha256 不符——route.json 與報告對不上（歸檔被手改）' };
  }
  return { ok: true, present: true };
}

export { listArchives, truncate, planReportAssets, materializeReportAssets };
