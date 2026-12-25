// 歸檔自驗（完整性取證）：獨立只讀檢查器——不復算、不修復、不改任何歸檔檔案。
// 背景：宿主/Agent 可以繞過 testroute 工具手寫歸檔（偽造 manifest 事件、補造 runs/*/result.json、
// 手寫 final-report.md / report/ 分冊）。get_route 的 reportIntegrity 只覆蓋報告封章一處，且只能"被動"發現；
// 這裡把三類證據做成主動自驗入口（MCP: testroute_verify_archive / CLI: scripts/check-archive.mjs）：
//   ① manifest 事件連續性：事件詞表 + detail 格式 + 時間戳單調 + run 三方對賬 + 階段狀態機
//   ② result.json 工具指紋：寫入端（executors/index.js execute()）必填欄位集 + env/command 簽名類
//   ③ 報告封章：report/（舊版單檔 final-report.md）⇄ route.report.sha256 ⇄ finalize 事件三方一致（複用 verifyReportSeal）
// 判定：fail>0 → TAMPERED（任何一條 fail 都足以整份作廢）；warn>0 → SUSPECT；否則 TRUSTED。
// 事件詞表與 detail 格式必須與寫入端同步演進（appendEvent 全部呼叫點在 archive.js / tools.js）。
import path from 'node:path';
import fs from 'node:fs';
import { MANIFEST_FILE, verifyReportSeal } from './archive.js';
import { ROUTE_FILE } from './route.js';
import { readJson } from './paths.js';

// manifest 事件詞表（與寫入端一致；新增事件型別時此處必須同步）
const EVENT_TYPES = new Set([
  'init', 'gitignore', 'scan', 'save-route', 'approve', 're-approve', 'route-reset',
  'phase', 'triage-carry', 'run', 'run-complete', 'snapshot', 'probe',
  'triage', 'provision', 'record-change', 'testgate-ack', 'finalize',
  'fingerprint-loop-override', 'stray-relocate', 'stray-ack', 'residue-cleanup', 'residue-ack',
]);

// 階段狀態詞表（route.json 與 phase 事件共用）
const PHASE_STATUSES = new Set(['pending', 'in-progress', 'awaiting-approval', 'passed', 'failed', 'blocked', 'skipped']);
// run 狀態詞表（result.status 的可能取值，含解析降級態）
const RUN_STATUSES = new Set(['passed', 'failed', 'skipped', 'blocked', 'passed-empty', 'parse-error', 'exit-code-only']);
// 需要前置 in-progress 才算合法推進的終態
const TERMINAL_PHASE = new Set(['passed', 'failed', 'blocked', 'skipped']);

// detail 格式（寫入端是確定性格式，手搓條目幾乎必然對不上）
const RE_RUN = /^階段 (.+) 執行完成: (.+)$/;
const RE_RUN_COMPLETE = /^(.+) → ([a-z-]+)(（復跑識別 flaky: \d+）)?$/;
const RE_PHASE = /^([^:：]+): ([a-z-]+)(（測試指令碼改動已確認，基線重建）)?$/;
const RE_TRIAGE = /^(\S+) 歸因 \d+ 條$/;
const RE_TRIAGE_CARRY = /^(\S+) 繼承 (\S+) 的歸因（失敗指紋一致）$/;
const RE_SNAPSHOT = /^階段 (.+) 快照 \d+ 個檔案$/;
const RE_FINALIZE = /^最終報告已生成，outcome=\S+?(（路線從未被批准，標記 abandoned）)?，report-sha256=[0-9a-f]{16}…$/;
const RE_SAVE_ROUTE = /^路線(已儲存|已批准)（\d+ 個階段）$/;
const RE_RECORD_CHANGE = /^\d+ 條改動記錄（累計 \d+）$/;
const RE_TESTGATE_ACK = /^使用者知情確認測試指令碼改動，基線已重建（modified=\d+, deleted=\d+）$/;
// 寫入端（tools.js stray-relocate 事件）在剪除空殼目錄時會帶「（空殼目錄剪除 N 個）」後綴——
// 驗證端須接受同一格式，否則合法收編事件被誤判 TAMPERED（寫入/驗證格式對齊）
const RE_STRAY_RELOCATE = /^殘留檔 (\d+) 個已收進歸檔 strays\/(（空殼目錄剪除 \d+ 個）)?$/;
const RE_STRAY_ACK = /^殘留檔知情放行 (\d+) 個$/;

// run 事件與 result.finishedAt 的最大合理時差：writeRun 在執行結束的同一時刻落盤
const RUN_EVENT_GAP_WARN_MS = 5 * 60_000;
const RUN_EVENT_GAP_FAIL_MS = 60 * 60_000;
// result.json 的 mtime 不可能早於 finishedAt（先定 finishedAt 再寫檔案）；無 triage 複寫時兩者只差數秒
const MTIME_SKEW_MS = 2 * 60_000;
const MTIME_LATE_WARN_MS = 30 * 60_000;

function finding(level, area, subject, message) {
  return { level, area, subject: subject || '', message };
}

function parseIso(value) {
  if (typeof value !== 'string' || !value) return null;
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : null;
}

// result.json 必填欄位（executors/index.js execute() 無條件寫入的契約面）。
// env/command 不在此列：它們單獨走「工具簽名類」判定（全無 = legacy 可寬容，半有 = 手工拼裝必 fail），
// 若列為必填會把真舊版產出誤判成硬傷，legacy 寬容就失去意義。
const REQUIRED_RESULT_FIELDS = [
  'schemaVersion', 'runId', 'phaseId', 'executor',
  'startedAt', 'finishedAt', 'durationMs', 'exitCode', 'timedOut',
  'status', 'parseStatus', 'summary', 'suites', 'coverage',
  'artifacts', 'raw', 'git', 'warnings',
];

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

// 單個 result.json 的工具指紋核查；返回 { fails, stamped, legacy }（fails 空 = 指紋完好）
function resultFingerprintFails(result, runId) {
  const fails = [];
  const missing = [];
  for (const key of REQUIRED_RESULT_FIELDS) {
    if (result[key] === undefined) missing.push(key);
  }
  if (missing.length) {
    fails.push(`缺必填欄位: ${missing.join(', ')}（寫入端 execute() 無條件寫入這些欄位——缺項說明不是工具產出）`);
  }
  if (result.runId !== undefined && result.runId !== runId) {
    fails.push(`result.runId=${result.runId} 與目錄名 ${runId} 不符`);
  }

  const envOk = isPlainObject(result.env) && typeof result.env.platform === 'string' && typeof result.env.node === 'string';
  const cmdOk = typeof result.command === 'string' && result.command.length > 0;
  if (envOk !== cmdOk) {
    fails.push(`簽名殘缺: env=${envOk ? '有' : '無'} / command=${cmdOk ? '有' : '無'}——半簽名是手工拼裝的典型痕跡`);
  }
  return { fails, stamped: envOk && cmdOk, legacy: !envOk && !cmdOk };
}

// ---------- 殘骸檢測（init_archive 的複用/重置判定用） ----------
// 只讀掃描 manifest 事件流，返回 { corrupt, runEventIds, unknownTypes }：
//   runEventIds = run/run-complete 事件宣告過的 runId（呼叫方結合 runs/ 盤點判斷是否已成孤兒——
//   result.json 全缺時，任何 run 事件都是孤兒，續用會讓事件永遠無法對賬）；
//   unknownTypes = 不在寫入端詞表內的事件型別（偽造痕跡）。
// manifest 損壞時返回 corrupt=true 而不拋錯——殘骸路徑需要"損壞也可判"，不能用 readJson（直接 fail）。
function scanManifestTaints(archiveDir) {
  let manifest = null;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(archiveDir, MANIFEST_FILE), 'utf8'));
  } catch {
    return { corrupt: true, runEventIds: [], unknownTypes: [] };
  }
  const events = Array.isArray(manifest?.events) ? manifest.events : [];
  const runEventIds = new Set();
  const unknownTypes = new Set();
  for (const ev of events) {
    const type = ev?.type;
    const detail = typeof ev?.detail === 'string' ? ev.detail : '';
    if (!EVENT_TYPES.has(type)) {
      unknownTypes.add(String(type ?? '(無 type)'));
      continue;
    }
    if (type === 'run') {
      const m = RE_RUN.exec(detail);
      if (m) runEventIds.add(m[2]);
    } else if (type === 'run-complete') {
      const m = RE_RUN_COMPLETE.exec(detail);
      if (m) runEventIds.add(m[1]);
    }
  }
  return { corrupt: false, runEventIds: [...runEventIds], unknownTypes: [...unknownTypes] };
}

function verifyArchiveIntegrity(archiveDir, { allowLegacy = false } = {}) {
  const fails = [];
  const warns = [];
  const infos = [];

  // ---------- 0. 歸檔骨架 ----------
  const manifestPath = path.join(archiveDir, MANIFEST_FILE);
  const routePath = path.join(archiveDir, ROUTE_FILE);
  const manifest = readJson(manifestPath);
  const route = readJson(routePath);
  if (!manifest) {
    fails.push(finding('fail', 'manifest', 'manifest.json', '缺失或損壞——歸檔無法自證事件流（正常建檔必寫 manifest）'));
    return { archiveDir, verdict: 'TAMPERED', fails, warns, infos, stats: { events: 0, runs: 0, phases: 0 } };
  }
  if (!Array.isArray(manifest.events)) {
    fails.push(finding('fail', 'manifest', 'events', 'manifest.events 不是陣列——事件流被改壞'));
    return { archiveDir, verdict: 'TAMPERED', fails, warns, infos, stats: { events: 0, runs: 0, phases: 0 } };
  }
  if (!route) {
    // 尚未起草路線的正常空檔不算硬傷：init_archive 剛建的歸檔、殘骸就地重置後的歸檔本來就沒有
    // route.json（工具自身認可的狀態）。一旦事件流裡有"應有一條路線"的痕跡（save-route/phase/run/
    // finalize…）或 runs/ 已有產出，route 缺失就是證據被抽走 → 硬傷。
    const SCAFFOLD_TYPES = new Set(['init', 'gitignore', 'scan', 'probe', 'provision', 'record-change']);
    const virgin =
      manifest.events.every((ev) => SCAFFOLD_TYPES.has(ev?.type)) &&
      (!fs.existsSync(path.join(archiveDir, 'runs')) ||
        fs.readdirSync(path.join(archiveDir, 'runs')).every((n) => !fs.statSync(path.join(archiveDir, 'runs', n)).isDirectory())) &&
      !fs.existsSync(path.join(archiveDir, 'final-report.md')) &&
      !fs.existsSync(path.join(archiveDir, 'report', '00-總覽.md'));
    if (virgin) {
      infos.push(finding('info', 'route', 'route.json', '尚未起草路線（save_route 後生成）——空檔正常狀態'));
    } else {
      fails.push(finding('fail', 'route', 'route.json', '缺失或損壞——無路線即無准入與執行依據'));
    }
  }

  const events = manifest.events;
  const stats = {
    events: events.length,
    runs: 0,
    phases: 0,
    stamped: 0,
    legacy: 0,
    // 報告存在性雙形態：v0.7.0 起 report/ 文件夾（入口 00-總覽.md）；歷史歸檔為單檔 final-report.md
    hasReport: fs.existsSync(path.join(archiveDir, 'final-report.md')) || fs.existsSync(path.join(archiveDir, 'report', '00-總覽.md')),
  };

  // ---------- ① manifest 事件連續性 ----------
  const runEvents = new Map(); // runId -> { at, index, phaseId }
  const runCompletes = new Map(); // runId -> [{ at, index, status }]
  const phaseEvents = new Map(); // phaseId -> [{ at, index, status }]
  let prevTs = null;
  let zeroMsRun = 0; // 連續毫秒為 0 的事件數
  let hasNonZeroMs = false;

  events.forEach((ev, index) => {
    const at = ev?.at;
    const type = ev?.type;
    const detail = typeof ev?.detail === 'string' ? ev.detail : '';
    const subject = `events[${index}] ${type || '(無 type)'}`;

    if (!EVENT_TYPES.has(type)) {
      fails.push(finding('fail', 'manifest', subject, `未知事件型別 "${type}"——不在寫入端詞表內（偽造事件）`));
      return;
    }
    const ts = parseIso(at);
    if (ts === null) {
      fails.push(finding('fail', 'manifest', subject, `時間戳非法: ${JSON.stringify(at)}`));
      return;
    }
    if (!detail && !['probe'].includes(type)) {
      fails.push(finding('fail', 'manifest', subject, 'detail 為空——寫入端事件必帶說明'));
    }
    if (prevTs !== null && ts < prevTs) {
      fails.push(finding('fail', 'manifest', subject, `時間戳倒退（${at} 早於上一事件）`));
    }
    prevTs = ts;

    const ms = ts % 1000;
    if (ms === 0) {
      zeroMsRun++;
    } else {
      if (zeroMsRun >= 3 && hasNonZeroMs) {
        warns.push(finding('warn', 'time', `events[${index - zeroMsRun}..${index - 1}]`, `${zeroMsRun} 個連續事件毫秒位全為 .000——真實事件流不會整批落在整秒上（手工編造的典型指紋）`));
      }
      zeroMsRun = 0;
      hasNonZeroMs = true;
    }

    switch (type) {
      case 'run': {
        const m = RE_RUN.exec(detail);
        if (!m) {
          fails.push(finding('fail', 'manifest', subject, `detail 不符合 run 事件格式（期望「階段 <phase> 執行完成: <runId>」）: ${detail}`));
          break;
        }
        if (!m[2].startsWith(`${m[1]}-`)) {
          fails.push(finding('fail', 'manifest', subject, `runId ${m[2]} 與階段 ${m[1]} 字首不符`));
        }
        runEvents.set(m[2], { at: ts, index, phaseId: m[1] });
        break;
      }
      case 'run-complete': {
        const m = RE_RUN_COMPLETE.exec(detail);
        if (!m) {
          fails.push(finding('fail', 'manifest', subject, `detail 不符合 run-complete 格式（期望「<runId> → <狀態>」）: ${detail}`));
          break;
        }
        if (!RUN_STATUSES.has(m[2])) {
          fails.push(finding('fail', 'manifest', subject, `未知 run 狀態 "${m[2]}"`));
        }
        const list = runCompletes.get(m[1]) || [];
        list.push({ at: ts, index, status: m[2] });
        runCompletes.set(m[1], list);
        break;
      }
      case 'phase': {
        const m = RE_PHASE.exec(detail);
        if (!m) {
          fails.push(finding('fail', 'manifest', subject, `detail 不符合 phase 事件格式（期望「<phase>: <狀態>」）: ${detail}`));
          break;
        }
        if (!PHASE_STATUSES.has(m[2])) {
          fails.push(finding('fail', 'manifest', subject, `未知階段狀態 "${m[2]}"`));
        }
        const list = phaseEvents.get(m[1]) || [];
        list.push({ at: ts, index, status: m[2] });
        phaseEvents.set(m[1], list);
        break;
      }
      case 'triage': {
        if (!RE_TRIAGE.test(detail)) {
          fails.push(finding('fail', 'manifest', subject, `detail 不符合 triage 格式（期望「<runId> 歸因 N 條」）: ${detail}`));
        }
        break;
      }
      case 'triage-carry': {
        if (!RE_TRIAGE_CARRY.test(detail)) {
          fails.push(finding('fail', 'manifest', subject, `detail 不符合 triage-carry 格式: ${detail}`));
        }
        break;
      }
      case 'snapshot': {
        if (!RE_SNAPSHOT.test(detail)) {
          fails.push(finding('fail', 'manifest', subject, `detail 不符合 snapshot 格式（期望「階段 <phase> 快照 N 個檔案」）: ${detail}`));
        }
        break;
      }
      case 'finalize': {
        if (!RE_FINALIZE.test(detail)) {
          fails.push(finding('fail', 'manifest', subject, `detail 不符合 finalize 格式（期望「最終報告已生成，outcome=…，report-sha256=…」）: ${detail}`));
        }
        break;
      }
      case 'save-route':
      case 'approve': {
        if (!RE_SAVE_ROUTE.test(detail) && detail !== '重複 approve（冪等：返回現狀，未覆蓋任何內容）') {
          fails.push(finding('fail', 'manifest', subject, `detail 不符合路線儲存/批准格式: ${detail}`));
        }
        break;
      }
      case 'record-change': {
        if (!RE_RECORD_CHANGE.test(detail)) {
          fails.push(finding('fail', 'manifest', subject, `detail 不符合改動記錄格式: ${detail}`));
        }
        break;
      }
      case 'testgate-ack': {
        if (!RE_TESTGATE_ACK.test(detail)) {
          fails.push(finding('fail', 'manifest', subject, `detail 不符合測試指令碼基線確認格式: ${detail}`));
        }
        break;
      }
      case 'stray-relocate': {
        if (!RE_STRAY_RELOCATE.test(detail)) {
          fails.push(finding('fail', 'manifest', subject, `detail 不符合殘留收編格式（期望「殘留檔 N 個已收進歸檔 strays/」）: ${detail}`));
        }
        break;
      }
      case 'stray-ack': {
        if (!RE_STRAY_ACK.test(detail)) {
          fails.push(finding('fail', 'manifest', subject, `detail 不符合殘留知情放行格式（期望「殘留檔知情放行 N 個」）: ${detail}`));
        }
        break;
      }
      default:
        break; // init/gitignore/scan/probe/route-reset/provision：型別已知即可，文案允許演進
    }
  });
  if (zeroMsRun >= 3 && hasNonZeroMs) {
    warns.push(finding('warn', 'time', `events[${events.length - zeroMsRun}..${events.length - 1}]`, `${zeroMsRun} 個連續事件毫秒位全為 .000——手工編造的典型指紋`));
  }

  // ---------- ② run 三方對賬（run 事件 ⇄ run-complete ⇄ runs/ 目錄 ⇄ route 引用） ----------
  const runsDir = path.join(archiveDir, 'runs');
  const runDirs = fs.existsSync(runsDir)
    ? fs.readdirSync(runsDir).filter((n) => fs.statSync(path.join(runsDir, n)).isDirectory())
    : [];
  stats.runs = runDirs.length;

  for (const [runId, ev] of runEvents) {
    const resultPath = path.join(runsDir, runId, 'result.json');
    if (!fs.existsSync(resultPath)) {
      fails.push(finding('fail', 'result', runId, 'manifest 有 run 事件，但 runs/ 下沒有 result.json——執行記錄被抽走'));
      continue;
    }
    const result = readJson(resultPath);
    if (!result || typeof result !== 'object') {
      fails.push(finding('fail', 'result', runId, 'result.json 無法解析'));
      continue;
    }
    const fp = resultFingerprintFails(result, runId);
    for (const message of fp.fails) fails.push(finding('fail', 'result', runId, message));
    if (fp.stamped) stats.stamped++;
    if (fp.legacy) stats.legacy++;

    // 時間自洽：run 事件發生在 writeRun 時刻（≈ finishedAt）；mtime 不可能早於 finishedAt
    const finishedAt = parseIso(result.finishedAt);
    const startedAt = parseIso(result.startedAt);
    if (finishedAt === null) {
      fails.push(finding('fail', 'result', runId, `finishedAt 非法: ${JSON.stringify(result.finishedAt)}`));
    }
    if (startedAt !== null && finishedAt !== null && startedAt > finishedAt) {
      fails.push(finding('fail', 'result', runId, 'startedAt 晚於 finishedAt——時間線倒置'));
    }
    if (finishedAt !== null) {
      const gap = ev.at - finishedAt;
      if (gap < -1000) {
        fails.push(finding('fail', 'time', runId, `run 事件時間早於 result.finishedAt ${Math.round(-gap / 1000)}s——事件不可能先於執行結束`));
      } else if (gap > RUN_EVENT_GAP_FAIL_MS) {
        fails.push(finding('fail', 'time', runId, `run 事件比 finishedAt 晚 ${Math.round(gap / 60000)} 分鐘——writeRun 與執行結束同刻落盤，不可能差這麼久`));
      } else if (gap > RUN_EVENT_GAP_WARN_MS) {
        warns.push(finding('warn', 'time', runId, `run 事件比 finishedAt 晚 ${Math.round(gap / 60000)} 分鐘（正常應秒級）`));
      }
      let mtime = null;
      try {
        mtime = fs.statSync(resultPath).mtimeMs;
      } catch {
        /* 已 existence 檢查過，理論上不會走到 */
      }
      if (mtime !== null) {
        if (mtime + MTIME_SKEW_MS < finishedAt) {
          fails.push(finding('fail', 'time', runId, `result.json 的修改時間早於 claimed finishedAt ${Math.round((finishedAt - mtime) / 60000)} 分鐘——檔案先落盤、時間戳後編造`));
        } else if (!result.triage && mtime - finishedAt > MTIME_LATE_WARN_MS) {
          warns.push(finding('warn', 'time', runId, `result.json 比 finishedAt 晚 ${Math.round((mtime - finishedAt) / 60000)} 分鐘才落盤且無 triage 複寫記錄`));
        }
      }
    }
    if (result.executor === 'playwright' && !isPlainObject(result.evidenceGate)) {
      fails.push(finding('fail', 'result', runId, 'playwright run 缺 evidenceGate——證據門禁結論被抹掉'));
    }
  }

  for (const [runId, list] of runCompletes) {
    if (!runEvents.has(runId)) {
      fails.push(finding('fail', 'manifest', runId, '有 run-complete 事件但沒有對應的 run 事件——無中生有的完成宣告'));
    }
    const resultPath = path.join(runsDir, runId, 'result.json');
    if (!fs.existsSync(resultPath)) {
      fails.push(finding('fail', 'result', runId, 'run-complete 宣告完成，但 runs/ 下沒有 result.json'));
    }
  }

  for (const runId of runDirs) {
    if (runEvents.has(runId)) continue;
    if (fs.existsSync(path.join(runsDir, runId, 'result.json'))) {
      fails.push(finding('fail', 'result', runId, 'runs/ 下存在 result.json，但 manifest 沒有 run 事件——工具鏈外的寫入'));
    } else if (!runCompletes.has(runId)) {
      // 只有目錄（通常含空的 raw/）而無任何事件：run_tests 先建目錄再執行，事件在執行完成後才追加——
      // 這是「執行中」或「被中止」（如宿主逾時殺掉伺服器程式）的正常殘跡，不是偽造特徵
      warns.push(finding('warn', 'result', runId, 'runs/ 下存在無 result.json、無任何 run 事件的空 run 目錄——多半是執行中或被中止的 run（如宿主逾時殺程式），不是偽造特徵；稍後重驗，若長期保持此狀態用 run_tests 重跑該階段'));
    }
    // run-complete 有而 run 事件無的情形已由 runCompletes 迴圈報告
  }
  stats.results = runDirs.filter((n) => fs.existsSync(path.join(runsDir, n, 'result.json'))).length;

  // ---------- ③ 階段狀態機 + route 對賬 ----------
  if (route && isPlainObject(route) && Array.isArray(route.phases)) {
    stats.phases = route.phases.length;
    for (const phase of route.phases) {
      const id = phase?.id;
      if (!id) continue;
      const timeline = phaseEvents.get(id) || [];
      let seenInProgress = false;
      for (const ev of timeline) {
        if (ev.status === 'in-progress') seenInProgress = true;
        else if (ev.status === 'passed' && !seenInProgress) {
          // 只有 passed 是"成功宣告"需要執行憑據；blocked/skipped/failed 可從 pending 直接合法
          // 到達（update_phase 狀態機允許），對偽造者沒有洗白價值，不要求 in-progress 前置
          fails.push(finding('fail', 'manifest', id, '階段事件出現 passed，但此前沒有 in-progress 事件——跳過了真實執行過程（偽造通過）'));
        }
      }
      if (TERMINAL_PHASE.has(phase.status) && phase.status !== 'blocked') {
        // blocked 豁免：上游失敗/跳過時 propagate 直接把下游階段寫成 blocked（設計上不帶事件），
        // 且 blocked 只宣告"未執行"；passed/failed/skipped 仍須有事件憑據
        if (!timeline.some((ev) => ev.status === phase.status)) {
          fails.push(finding('fail', 'route', id, `route 階段狀態為 ${phase.status}，但 manifest 沒有對應 phase 事件`));
        }
      } else if (phase.status === 'in-progress' && !timeline.some((ev) => ev.status === 'in-progress')) {
        warns.push(finding('warn', 'route', id, 'route 階段狀態為 in-progress，但 manifest 無 phase 事件'));
      }
      if (Array.isArray(phase.runs)) {
        for (const ref of phase.runs) {
          const runId = typeof ref === 'string' ? ref : ref?.runId;
          if (!runId) continue;
          if (!runEvents.has(runId)) {
            fails.push(finding('fail', 'route', runId, `route 階段 ${id} 引用了 run ${runId}，但 manifest 沒有它的 run 事件`));
          } else if (!fs.existsSync(path.join(runsDir, runId, 'result.json'))) {
            fails.push(finding('fail', 'route', runId, `route 引用的 run ${runId} 在 runs/ 下沒有 result.json`));
          }
        }
      }
    }
    if (route.approvedAt && !events.some((ev) => ev.type === 'approve')) {
      fails.push(finding('fail', 'route', 'approvedAt', 'route 標記已批准，但 manifest 沒有任何 approve 事件'));
    }
    if (!route.approvedAt && events.some((ev) => ev.type === 'approve' && RE_SAVE_ROUTE.test(ev.detail || '') && ev.detail.includes('批准'))) {
      warns.push(finding('warn', 'route', 'approvedAt', 'manifest 有批准事件，但 route.json 沒有 approvedAt——兩側對不上'));
    }
  }

  // ---------- ④ 報告封章三方一致 ----------
  const finalizeEvents = events.filter((ev) => ev.type === 'finalize');
  // 報告位置雙形態：v0.7.0 起 report/ 文件夾（入口 00-總覽.md）；歷史歸檔為單檔 final-report.md（subject 隨實際形態）
  const reportLabel = fs.existsSync(path.join(archiveDir, 'report', '00-總覽.md')) ? 'report/00-總覽.md' : 'final-report.md';
  const hasReport = stats.hasReport;
  const routeStatus = route?.status;

  if (routeStatus === 'completed' || routeStatus === 'abandoned') {
    if (finalizeEvents.length === 0) {
      fails.push(finding('fail', 'report', 'finalize', `route.status=${routeStatus} 但 manifest 沒有 finalize 事件——完成態是無憑據的宣告`));
    }
    if (!route.report) {
      fails.push(finding('fail', 'report', 'route.report', `route.status=${routeStatus} 但 route.json 沒有 report 封章錨點（finalize_report 必寫）`));
    }
    if (!hasReport) {
      fails.push(finding('fail', 'report', reportLabel, `route.status=${routeStatus} 但最終報告檔案不存在`));
    }
  }
  if (finalizeEvents.length > 0 && !hasReport) {
    fails.push(finding('fail', 'report', reportLabel, '有 finalize 事件但報告檔案不存在——報告被刪除'));
  }
  if (hasReport && finalizeEvents.length === 0 && routeStatus !== 'abandoned') {
    fails.push(finding('fail', 'report', 'finalize', '報告檔案存在但沒有 finalize 事件——報告寫入無憑據（finalize_report 必同時落兩處）'));
  }
  if (hasReport) {
    const seal = verifyReportSeal(archiveDir);
    if (!seal.ok) {
      fails.push(finding('fail', 'report', reportLabel, seal.reason || '報告封章校驗失敗'));
    } else if (!seal.present && (finalizeEvents.length > 0 || route?.report)) {
      fails.push(finding('fail', 'report', reportLabel, '報告檔案存在但沒有封章——手寫報告冒充 finalize_report 產出'));
    } else if (seal.present && !route?.report) {
      fails.push(finding('fail', 'report', 'route.report', '報告帶封章但 route.json 沒有 report 錨點——兩側被拆開'));
    }
  }

  // ---------- 簽名類彙總 ----------
  if (stats.runs > 0) {
    if (stats.stamped > 0 && stats.legacy > 0) {
      fails.push(finding('fail', 'result', '簽名混用', `同一歸檔內 ${stats.stamped} 個 run 帶完整工具簽名、${stats.legacy} 個不帶——兩種來源混裝（部分偽造）`));
    } else if (stats.stamped === 0) {
      const msg = `全部 ${stats.runs} 個 run 都缺工具簽名（env/command）——舊版本工具產出，或整份手工補造`;
      if (allowLegacy) infos.push(finding('info', 'result', '簽名', `${msg}（--allow-legacy 已確認按舊簽名寬容）`));
      else warns.push(finding('warn', 'result', '簽名', `${msg}；確認來自舊版工具可用 --allow-legacy 寬容`));
    }
  }

  const verdict = fails.length > 0 ? 'TAMPERED' : warns.length > 0 ? 'SUSPECT' : 'TRUSTED';
  return { archiveDir, verdict, fails, warns, infos, stats };
}

export { verifyArchiveIntegrity, scanManifestTaints };
