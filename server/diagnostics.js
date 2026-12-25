// 工具錯誤診斷落檔（skill 自檢的資料源）。
// 設計約束：
// - 側車檔 diagnostics/tool-errors.jsonl，**不進 manifest 事件流**——integrity.js 的 EVENT_TYPES
//   詞表是硬封閉（未知型別直接判 TAMPERED），診斷資料不該牽動歸檔完整性語義。
// - 一切 best-effort：歸檔解析不出（無 root / 無歸檔 / 磁碟異常）就靜默跳過，絕不反過來影響工具結果。
// - 呼叫時機在 callTool 的 catch（withArchiveLock 已釋放、鎖外寫入）：單 CLI 程序序列呼叫為主，
//   理論併發由 appendFileSync 的單行原子性 + 吞錯兜底，不追求嚴格多寫者安全。
import fs from 'node:fs';
import path from 'node:path';
import { resolveArchiveDir, nowIso } from './paths.js';

const DIAG_DIR = 'diagnostics';
const TOOL_ERRORS_FILE = 'tool-errors.jsonl';
const LIVE_INSIGHTS_FILE = 'skill-insights-live.md';
const PROGRESS_FILE = 'progress-live.md';

// live 檔分級（v0.8.2，使用者定案兩層——「確定 + 懷疑是 skill」才寫，agent 錯誤一律不進）：
// - [確定]：E_INTERNAL / E_CORRUPT（引擎崩潰/歸檔損壞）、報告找回 fallback（落點契約失守）——機器實錘；
// - [懷疑]：證據門禁未達標 run、超時作廢 run、配置性重跑對（writeRun 收口即時比對）——可能是 skill 的
//   引導/設計問題，寫下供維護者裁決；
// - agent 用法錯誤（E_INVALID_ARGS/E_GATE/E_TRIAGE_REQUIRED/E_BUSY…）一律不進本檔（不論反覆幾次，
//   舊升級規則廢除）——全量在 tool-errors.jsonl，finalize 時彙編成 07-skill-insights §3 合規統計；
// - run 純進度在 progress-live.md（writeRun），本檔不摻進度。
const SKILL_CONFIRMED_CODES = new Set(['E_INTERNAL', 'E_CORRUPT']);

export function toolErrorsPath(archiveDir) {
  return path.join(archiveDir, DIAG_DIR, TOOL_ERRORS_FILE);
}

const LIVE_HEADER =
  '# Skill 自檢（即時）\n\n' +
  '> 非封章工作檔，兩層語義：**[確定]** = 引擎崩潰/歸檔損壞/報告找回（機器實錘）；' +
  '**[懷疑]** = 證據門禁未達標/超時作廢/配置性重跑（可能是 skill 的引導或設計問題，供維護者裁決）。\n' +
  '> agent 用法錯誤不進本檔——全量在 tool-errors.jsonl（finalize 彙編成 §3 合規統計）；run 純進度在 progress-live.md。' +
  '權威版本為 finalize 後的 report/07-skill-insights.md。安靜 = 到目前為止零 skill 端信號。\n';

// 檔頭預建（init_archive/husk 即建，消除「檔案不存在=被刪了」的困惑）
export function ensureLiveHeader(archiveDir) {
  try {
    const dir = path.join(archiveDir, DIAG_DIR);
    fs.mkdirSync(dir, { recursive: true });
    const fp = path.join(dir, LIVE_INSIGHTS_FILE);
    if (!fs.existsSync(fp)) fs.writeFileSync(fp, LIVE_HEADER, 'utf8');
    const pp = path.join(dir, PROGRESS_FILE);
    if (!fs.existsSync(pp)) {
      fs.writeFileSync(
        pp,
        '# 測試進度（即時）\n\n> 非封章工作檔——**純進度**：每 run 一行（時間/runId/狀態/過敗跳），不含錯誤與門禁訊號' +
          '（分別在 tool-errors.jsonl 與 skill-insights-live.md）。權威統計以最終報告「階段彙總」為準。\n',
        'utf8',
      );
    }
  } catch {
    /* 預建失敗不影響主流程（寫入端懶建兜底） */
  }
}

// 即時病歷（人讀）：確定/懷疑兩層信號追加一節。非封章工作檔——權威版本是 finalize 時的 07-skill-insights.md。
export function appendLive(archiveDir, heading, body) {
  try {
    ensureLiveHeader(archiveDir);
    const fp = path.join(archiveDir, DIAG_DIR, LIVE_INSIGHTS_FILE);
    fs.appendFileSync(fp, `\n### ${heading}\n${String(body || '').slice(0, 400)}\n`, 'utf8');
  } catch {
    /* 即時視窗失敗不影響主流程 */
  }
}

// 即時進度（人讀）：每 run 一行（純進度，不含錯誤/門禁訊號）。非封章工作檔——權威統計以最終報告為準。
export function appendProgress(archiveDir, line) {
  try {
    ensureLiveHeader(archiveDir);
    const fp = path.join(archiveDir, DIAG_DIR, PROGRESS_FILE);
    fs.appendFileSync(fp, `${line}\n`, 'utf8');
  } catch {
    /* 同上 */
  }
}

// 讀取側車檔（不存在/損壞行容錯）：insights 編譯器與本模組共用
export function readToolErrors(archiveDir) {
  const entries = [];
  let text = '';
  try {
    text = fs.readFileSync(toolErrorsPath(archiveDir), 'utf8');
  } catch {
    return entries; // 檔案不存在 = 本引擎版本起才有的資料，呼叫方按「無信號」處理
  }
  for (const line of text.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    try {
      const e = JSON.parse(s);
      if (e && typeof e === 'object' && e.code) entries.push(e);
    } catch {
      /* 半行寫入（程序中斷）等損壞行：跳過，不讓髒資料進統計 */
    }
  }
  return entries;
}

export function appendToolError(archiveDir, entry) {
  try {
    const dir = path.join(archiveDir, DIAG_DIR);
    fs.mkdirSync(dir, { recursive: true }); // 舊歸檔沒有此目錄，懶建兜底
    fs.appendFileSync(path.join(dir, TOOL_ERRORS_FILE), `${JSON.stringify(entry)}\n`, 'utf8');
  } catch {
    /* 診斷留痕失敗不影響主流程 */
  }
}

// callTool catch 的鉤點：從 args 解析歸檔（可能不存在 → null 靜默跳過）
export function logToolErrorBestEffort({ tool, args, code, message, stack }) {
  try {
    const root = args && args.root ? String(args.root) : null;
    if (!root) return;
    const archiveDir = resolveArchiveDir(path.resolve(root), args && args.archiveDir ? String(args.archiveDir) : '');
    if (!archiveDir) return;
    const msgHead = String(message || '').split('\n')[0].slice(0, 300);
    const entry = {
      at: nowIso(),
      tool: String(tool || ''),
      code: String(code || 'E_INTERNAL'),
      ...(args && args.phaseId ? { phase: String(args.phaseId) } : {}),
      message: msgHead,
      // 堆疊入側車（前 6 幀）：伺服器 stderr 使用者看不到，「完整堆疊見 stderr」是診斷死胡同
      ...(stack ? { stack: String(stack).split('\n').slice(0, 6).join(' | ').slice(0, 500) } : {}),
    };
    appendToolError(archiveDir, entry);
    // live 檔分級（v0.8.2 兩層）：只有確定層（引擎崩潰/歸檔損壞）直寫——agent 用法錯誤與門禁攔截
    // 一律不進 live（全量在側車，finalize 彙編 §3）。懷疑層由 writeRun 的 run 級信號負責。
    if (SKILL_CONFIRMED_CODES.has(entry.code)) {
      appendLive(
        archiveDir,
        `[確定·${entry.code}] ${tool || '?'}${args && args.phaseId ? ' / ' + args.phaseId : ''} @ ${entry.at}`,
        [String(message || '').slice(0, 300), stack ? `堆疊：${entry.stack}` : ''].filter(Boolean).join('\n'),
      );
    }
  } catch {
    /* 同上：留痕失敗不影響主流程 */
  }
}
