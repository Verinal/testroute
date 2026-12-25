// skill 自檢編譯器（純只讀，零依賴）：把歸檔內的工具側信號編譯成 markdown 病歷。
// 取代 2026-12-23 的手工 stub（該 stub 僅為模組可解析而存在，行為中性）。
// 三紅線（見 SKILL 維護約定）：①只觀察——絕不攔截 finalize 或觸發重跑；②確認項必須掛機器證據，
// 寧缺勿濫；③三分類（確認 skill 缺陷 / 待歸因信號 / agent 合規統計）。
// 資料源（全部容錯，缺了按「無信號」處理）：route.json、runs/*/result.json、manifest.json 事件、
// diagnostics/tool-errors.jsonl（v0.7.2 起才有，舊歸檔側車為空屬正常）。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { readJson, nowIso } from './paths.js';
import { engineLabel } from './version.js';
import { readToolErrors } from './diagnostics.js';

const MAX_ITEMS = 15; // 每段最多逐條列出；超出只給計數（全量在歸檔 runs/ 與 diagnostics/）
export const ENGINE_RETRY_GAP_MS = 5000; // 兩 run 間隔小於此 = retryFailedOnce 的引擎內建復跑（retryOf 只進響應不落盤，按時間差判）；agent 重跑至少隔一輪思考往返

const readJsonSafe = (p) => {
  try {
    return readJson(p);
  } catch {
    return null;
  }
};

// 剝掉工具注入的旗標後比對「核心命令」——旗標差異 = 配置性重跑的特徵
export const stripInjectedFlags = (cmd) =>
  String(cmd || '')
    .replace(/--reporter[=\s][^\s"]+/g, '')
    .replace(/--trace[=\s][^\s"]+/g, '')
    .replace(/--output[=\s]"[^"]*"/g, '')
    .replace(/--output[=\s][^\s"]+/g, '')
    .replace(/--config[=\s]"[^"]*"/g, '')
    .replace(/--config[=\s][^\s"]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();

const msToMin = (ms) => (ms < 120000 ? `${Math.round(ms / 1000)} 秒` : `${Math.round(ms / 60000)} 分鐘`);

// 沙箱內容指紋（v0.10.1）：對 sandbox/<phaseId>/ 全部檔案（排序後 relpath+size+sha256(content)）做 sha256。
// 雙消費：run_tests 執行前寫進 result.json（重跑對/零改動門禁的精確判據）；本檔 pair 判定優先用指紋。
// 動機：mtime 回溯有「後寫覆蓋洗史」盲區——每輪的新編輯會覆蓋 mtime，事後回看歷史窗口全部「顯得」
// 零改動（真實教訓：兩份歸檔 18 對「重跑對」事後複核全為 test-bug 迭代誤報）。排除執行期易變物：
// __pycache__/.pytest_cache/node_modules 與點檔（.last-run.json 每輪重寫，不是用例改動）。
export const sandboxFingerprint = (archiveDir, phaseId) => {
  const root = path.join(archiveDir, 'sandbox', String(phaseId || ''));
  const h = crypto.createHash('sha256');
  const visit = (d, rel) => {
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    const items = entries
      .filter((e) => !e.name.startsWith('.') && !['__pycache__', '.pytest_cache', 'node_modules'].includes(e.name))
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const e of items) {
      const fp = path.join(d, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) visit(fp, r);
      else {
        try {
          const buf = fs.readFileSync(fp);
          h.update(r);
          h.update('\0');
          h.update(String(buf.length));
          h.update('\0');
          h.update(buf);
          h.update('\u0001');
        } catch {
          /* 讀不到的檔案按缺席計 */
        }
      }
    }
  };
  visit(root, '');
  return h.digest('hex');
};

// 兩 run 之間沙箱用例是否有實質改動（mtime 落在時間窗內；啟發式，目錄缺失按無改動）
// 雙消費：本檔事後編譯重跑對信號；route.js 的零改動重跑門禁在 run_tests 當下用同一判準。
// v0.10.1 起僅作為「兩輪都無沙箱指紋」時的回退——有指紋一律指紋比對（mtime 有洗史盲區）。
export const sandboxChangedBetween = (archiveDir, phaseId, t1Ms, t2Ms) => {
  const dir = path.join(archiveDir, 'sandbox', String(phaseId || ''));
  const walk = (d) => {
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const e of entries) {
      const fp = path.join(d, e.name);
      if (e.isDirectory()) {
        if (walk(fp)) return true;
      } else {
        try {
          const m = fs.statSync(fp).mtimeMs;
          if (m > t1Ms && m <= t2Ms) return true;
        } catch {
          /* 忽略 */
        }
      }
    }
    return false;
  };
  return walk(dir);
};

// 兩 run 之間「專案內相關檔案」是否有實質改動：testfile-hashes.json 基線檔 + 專案樹剪枝掃描
// （程式/測試副檔名；剪除 node_modules/.git/dist 等重目錄）。
// 配置性重跑對的判定依賴「零改動」——只看沙箱會誤傷跑專案原生套件的階段：用例不在沙箱、
// 修復落在專案樹（真實事故：api-functional 六輪有效迭代 84→112 過被誤判成配置性重跑、16 分鐘被記成浪費）。
const PROJECT_SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'coverage', 'test-archives', '.venv', 'venv', '__pycache__',
]);
const PROJECT_CODE_FILE_RE = /\.(py|ts|tsx|js|mjs|cjs|jsx|feature)$/i;
export const projectChangedBetween = (archiveDir, t1Ms, t2Ms) => {
  let root = null;
  // ① 基線覆蓋的專案測試檔（含「基線後被刪除」——刪除也是改動）
  try {
    const tfh = JSON.parse(fs.readFileSync(path.join(archiveDir, 'testfile-hashes.json'), 'utf8'));
    root = tfh.root || null;
    for (const rel of Object.keys(tfh.files || {})) {
      try {
        const m = fs.statSync(path.join(tfh.root, rel)).mtimeMs;
        if (m > t1Ms && m <= t2Ms) return true;
      } catch {
        return true; // 檔案消失 = 被刪/改名，視為改動
      }
    }
  } catch {
    /* 無基線檔，只做 ② */
  }
  // ② 專案樹剪枝掃描：任何程式/測試檔在時間窗內動過 = 內容迭代，不是配置性重跑
  if (!root) root = path.dirname(path.dirname(archiveDir)); // <專案根>/test-archives/<歸檔> 慣例
  const walk = (d, depth) => {
    if (depth > 12) return false;
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (PROJECT_SKIP_DIRS.has(e.name) || e.name.startsWith('.')) continue;
        if (walk(path.join(d, e.name), depth + 1)) return true;
      } else if (PROJECT_CODE_FILE_RE.test(e.name)) {
        try {
          const m = fs.statSync(path.join(d, e.name)).mtimeMs;
          if (m > t1Ms && m <= t2Ms) return true;
        } catch {
          /* 忽略 */
        }
      }
    }
    return false;
  };
  return walk(root, 0);
};

const evidenceLevelOf = (ref, result) => String(result?.evidenceGate?.level || ref?.evidence || 'full');

export function compileSkillInsights(archiveDir) {
  const route = readJsonSafe(path.join(archiveDir, 'route.json')) || {};
  const manifest = readJsonSafe(path.join(archiveDir, 'manifest.json')) || { events: [] };
  const events = Array.isArray(manifest.events) ? manifest.events : []; // 形狀錯亂容錯（manifest.events 非陣列按無事件）
  const toolErrors = readToolErrors(archiveDir);
  const phases = Array.isArray(route.phases) ? route.phases : [];

  // 逐 run 詳情收集（route runRefs 為準；result.json 讀不到仍計入，詳情標缺失）。
  // 形狀容錯：route.json/manifest.json 被手改成形狀錯亂的 JSON 時不得炸——自檢工具自己變 E_INTERNAL 是最大的失信
  const runs = [];
  for (const phase of phases) {
    const phaseRuns = Array.isArray(phase.runs) ? phase.runs : [];
    for (const ref of phaseRuns) {
      const result =
        ref && typeof ref.resultPath === 'string' ? readJsonSafe(path.join(archiveDir, ref.resultPath)) : null;
      runs.push({ phaseId: String(phase?.id ?? '?'), executor: phase?.executor || '', ref: ref || {}, result });
    }
  }
  const warningsOf = (r) => (Array.isArray(r.result?.warnings) ? r.result.warnings : []);
  const engineOf = (r) => {
    const e = r.result?.engine;
    return e ? `${e.version || '?'} build ${e.build || '?'}` : '（未知版本）';
  };

  // ---------- 信號提取 ----------
  // §1a E_INTERNAL：引擎未處理異常（確認缺陷）
  const internalErrors = toolErrors.filter((t) => t.code === 'E_INTERNAL');
  // §1b 報告找回 fallback：引擎承諾的報告落點失守，靠掃描找回（確認缺陷；文本為引擎自產）
  const reportRescue = runs.filter((r) =>
    warningsOf(r).some((w) => /JSON 報告不在預期位置|未找到 Playwright JSON 報告/.test(String(w))),
  );
  // 重跑對：同階段相鄰兩 run，核心命令全等且期間沙箱零改動
  const rerunPairs = [];
  const byPhase = new Map();
  for (const r of runs) {
    if (!byPhase.has(r.phaseId)) byPhase.set(r.phaseId, []);
    byPhase.get(r.phaseId).push(r);
  }
  for (const [phaseId, list] of byPhase) {
    for (let i = 1; i < list.length; i++) {
      const prev = list[i - 1];
      const cur = list[i];
      const cmd1 = prev.result?.command ?? '';
      const cmd2 = cur.result?.command ?? '';
      if (!cmd1 || !cmd2) continue;
      if (stripInjectedFlags(cmd1) !== stripInjectedFlags(cmd2)) continue;
      const t1 = Date.parse(prev.result?.finishedAt || '');
      const t2 = Date.parse(cur.result?.startedAt || '');
      if (!Number.isFinite(t1) || !Number.isFinite(t2) || t2 < t1) continue;
      if (t2 - t1 < ENGINE_RETRY_GAP_MS) continue; // 引擎內建復跑（retryFailedOnce），不是 agent 的重跑決策
      if (cur.result?.reusedOf || prev.result?.reusedOf) continue; // reuseLastRun 蓋章 run：命令不變、只換證據檔位是設計行為，不是配置性重跑
      // environment 歸因後的復跑 = 失敗歸因協議的合規路徑（「environment→修環境重跑」，含等限流窗口）——
      // 命令與沙箱特徵與配置性重跑相同，但動機已留痕在 prev run 的 triage 裡，不算賭 flaky（v0.8.7；
      // 真實誤報：boundary/negative 註冊限流 429，environment 歸因後等窗口重跑全綠，被記成配置性重跑對）
      const prevCls = prev.result?.triage?.classifications;
      if (
        Array.isArray(prevCls) &&
        prevCls.length > 0 &&
        prevCls.every((c) => c?.classification === 'environment')
      )
        continue;
      // 沙箱改動判據（v0.10.1）：兩輪都有沙箱指紋 → 指紋比對（精確，免疫 mtime 洗史）；
      // 任一輪缺指紋（舊引擎歸檔）→ mtime 回退（有盲區，渲染時標低可信）。
      const fpBased = prev.result?.sandboxFingerprint != null && cur.result?.sandboxFingerprint != null;
      if (fpBased) {
        if (prev.result.sandboxFingerprint !== cur.result.sandboxFingerprint) continue; // 指紋不同 = 內容迭代，正當重跑
      } else if (sandboxChangedBetween(archiveDir, phaseId, t1, t2)) continue; // 有改動 = 內容迭代，正當重跑
      if (projectChangedBetween(archiveDir, t1, t2)) continue; // 專案樹/測試基線有改動同理（用例不一定在沙箱）
      const gates = toolErrors.filter(
        (t) => t.code === 'E_GATE' && Date.parse(t.at) > t1 && Date.parse(t.at) <= t2,
      );
      const evidenceOnly =
        cmd1.trim() === cmd2.trim() &&
        evidenceLevelOf(prev.ref, prev.result) !== evidenceLevelOf(cur.ref, cur.result);
      rerunPairs.push({
        phaseId,
        prevRunId: prev.ref.runId,
        curRunId: cur.ref.runId,
        fingerprintBased: fpBased,
        evidenceOnly,
        evidence: `${evidenceLevelOf(prev.ref, prev.result)} → ${evidenceLevelOf(cur.ref, cur.result)}`,
        gateMessages: gates.slice(0, 2).map((g) => g.message),
        wastedMs: (prev.result?.durationMs || 0) + (cur.result?.durationMs || 0),
        engines: [engineOf(prev), engineOf(cur)],
      });
    }
  }
  // §1c 證據檔位重蓋章（確認缺陷）：命令逐字相同、沙箱零改動、只有 evidence 檔位變了——
  // 兩輪之間不存在任何可能改變結果的資訊，重跑唯一作用是讓門禁的「查最近一次 run」重新蓋章。
  // v0.7.1 起應由 reuseLastRun 吸收；本信號在新版仍增長 = 門禁設計回歸，優先查。
  const restampPairs = rerunPairs.filter((p) => p.evidenceOnly);
  const configPairs = rerunPairs.filter((p) => !p.evidenceOnly);
  // §2 待歸因：超時作廢 / 反循環強制重跑 / 證據門禁未達標
  const timedOut = runs.filter((r) => r.result?.timedOut);
  const loopOverrides = events.filter((e) => e.type === 'fingerprint-loop-override');
  const gateUncompliant = runs.filter((r) => r.result?.evidenceGate && r.result.evidenceGate.compliant === false);
  // §3 合規統計：側車 E_* 按 code 計數
  const byCode = new Map();
  for (const t of toolErrors) {
    if (!byCode.has(t.code)) byCode.set(t.code, []);
    byCode.get(t.code).push(t);
  }

  // ---------- markdown 組裝 ----------
  const L = [];
  const range =
    events.length && events[0].at
      ? `${events[0].at} ~ ${events[events.length - 1].at}`
      : '（無事件）';
  L.push(`# Skill 自檢（skill-insights）`);
  L.push('');
  L.push(`- 歸檔：\`${path.basename(archiveDir)}\`｜專案根：\`${path.resolve(archiveDir, '..', '..')}\``);
  L.push(`- 編譯時間：${nowIso()}｜編譯引擎：${engineLabel()}｜資料範圍：${range}`);
  L.push(`- 定位：**只觀察、不攔截**——本檔不影響任何門禁與 finalize；隨最終報告封章。`);
  L.push(`- 消費方式：確認項連同引擎版本戳交給 skill 維護者修復；修復後版本提升，同類信號應歸零。`);
  L.push('');

  const cap = (items, render) => {
    items.slice(0, MAX_ITEMS).forEach((it, idx) => L.push(render(it, idx)));
    if (items.length > MAX_ITEMS) L.push(`  - …其餘 ${items.length - MAX_ITEMS} 項省略（全量見歸檔 runs/ 與 diagnostics/）`);
  };

  L.push(`## 1. 確認的 skill 缺陷（機器信號，附證據）`);
  L.push('');
  let confirmed = 0;
  if (internalErrors.length) {
    confirmed++;
    L.push(`### E_INTERNAL：引擎未處理異常 ×${internalErrors.length}`);
    cap(internalErrors, (t) => `- \`${t.at}\` ${t.tool}${t.phase ? `/${t.phase}` : ''}：${t.message}`);
    L.push('');
  }
  if (reportRescue.length) {
    confirmed++;
    L.push(`### 報告找回 fallback 被打響 ×${reportRescue.length}`);
    L.push(`引擎承諾 JSON 報告落在 runs/<run>/raw/，實際要靠目錄掃描找回——落點契約失守（命令覆蓋/報告器覆寫均可觸發）。`);
    cap(reportRescue, (r) => `- \`${r.ref.runId}\`（${r.phaseId}，${engineOf(r)}）`);
    L.push('');
  }
  if (restampPairs.length) {
    confirmed++;
    L.push(`### 證據檔位重蓋章重跑 ×${restampPairs.length}`);
    L.push(`命令逐字相同、沙箱零改動、僅 evidence 檔位變化——重跑唯一作用是過門禁的「查最近一次 run」。`);
    cap(restampPairs, (p, i) =>
      `- ${i + 1}. \`${p.prevRunId}\` → \`${p.curRunId}\`（${p.phaseId}，evidence ${p.evidence}，浪費 ${msToMin(p.wastedMs)}，引擎 ${p.engines[1]}）${p.gateMessages[0] ? `；攔截訊息：${p.gateMessages[0].slice(0, 120)}` : ''}`,
    );
    L.push('');
  }
  if (!confirmed) L.push(`（無——本檔確認項只認機器可判定信號，寧缺勿濫。）`);
  L.push('');

  L.push(`## 2. 待歸因信號（附證據，供人工裁決）`);
  L.push('');
  let pending = 0;
  if (configPairs.length) {
    pending++;
    L.push(`### 配置性重跑對 ×${configPairs.length}（核心命令相同、旗標差異、沙箱零改動）`);
    L.push(`門禁攔截與旗標補正共同作用，責任可能在門禁設計（文件承諾自動補而未補）也可能在 agent 覆寫命令——按攔截訊息裁決。`);
    if (configPairs.some((p) => !p.fingerprintBased)) {
      L.push(
        `⚠ 本段含 mtime 回溯判定（歸檔早於沙箱指紋 v0.10.1）——mtime 有「後寫覆蓋洗史」盲區，` +
          `真實教訓：兩份歸檔 18 對此類信號事後複核全為 test-bug 迭代誤報。**定罪前必先逐輪對照 triage note**（封章的權威迭代記錄）。`,
      );
    }
    cap(configPairs, (p, i) =>
      `- ${i + 1}. \`${p.prevRunId}\` → \`${p.curRunId}\`（${p.phaseId}，浪費 ${msToMin(p.wastedMs)}）${p.gateMessages[0] ? `；攔截訊息：${p.gateMessages[0].slice(0, 140)}` : '；無期間攔截記錄（側車未涵蓋或未經 update_phase）'}`,
    );
    L.push('');
  }
  if (timedOut.length) {
    pending++;
    L.push(`### 超時整輪作廢 ×${timedOut.length}（預算 vs 專案耗時 vs 引擎預設，待裁決）`);
    cap(timedOut, (r) => `- \`${r.ref.runId}\`（${r.phaseId}，詳情見 run 記錄）`);
    L.push('');
  }
  if (loopOverrides.length) {
    pending++;
    L.push(`### 同指紋循環強制重跑 ×${loopOverrides.length}（agent 打轉或 flaky 用例，待裁決）`);
    cap(loopOverrides, (e) => `- \`${e.at}\` ${e.detail}`);
    L.push('');
  }
  if (gateUncompliant.length) {
    pending++;
    L.push(`### 證據門禁未達標 run ×${gateUncompliant.length}（含已修復的歷史病理，附 missing 明細）`);
    cap(gateUncompliant, (r) => {
      const miss = (r.result.evidenceGate.missing || []).map((m) => `${m.kind} ${m.present}/${m.total}`).join('、');
      const gateWarn = warningsOf(r).find((w) => String(w).includes('證據門禁'));
      const detail = miss || (gateWarn ? `警告：${String(gateWarn).slice(0, 90)}` : '見 warnings');
      return `- \`${r.ref.runId}\`（${r.phaseId}，level=${r.result.evidenceGate.level}，${detail}，引擎 ${engineOf(r)}）`;
    });
    L.push('');
  }
  if (!pending) L.push(`（無。）`);
  L.push('');

  L.push(`## 3. agent 合規統計（工具報錯按碼計數；反覆出現 = 規則下沉引擎候選）`);
  L.push('');
  if (byCode.size) {
    for (const [code, list] of [...byCode.entries()].sort((a, b) => b[1].length - a[1].length)) {
      L.push(`- \`${code}\` ×${list.length}：${list.slice(0, 3).map((t) => `${t.tool}${t.phase ? `/${t.phase}` : ''}「${t.message.slice(0, 80)}」`).join('；')}${list.length > 3 ? `（…等 ${list.length} 條）` : ''}`);
    }
    L.push('');
    L.push(`註：exit-2 用法錯誤（--args JSON 解析失敗、未知工具等）在 callTool 之前就被 CLI 攔下，不落側車、不在本統計內。`);
  } else {
    L.push(`（側車無記錄——歸檔早於 v0.7.2 或期間無工具報錯。）`);
  }
  L.push('');

  L.push(`## 4. 附錄`);
  L.push('');
  L.push(
    `- 信號總量：確認 ${confirmed} 類｜待歸因 ${pending} 類｜側車報錯 ${toolErrors.length} 條｜重跑對 ${rerunPairs.length} 對（浪費約 ${msToMin(rerunPairs.reduce((s, p) => s + p.wastedMs, 0))}）`,
  );
  L.push(`- 原始資料：runs/<runId>/result.json（逐 run 詳情）、diagnostics/tool-errors.jsonl（逐條報錯）、manifest.json（事件流）。`);
  L.push(`- 本檔由引擎確定性編譯，無 LLM 參與判斷；分類規則見 server/insights.js 註釋。`);

  const stats = {
    confirmedKinds: confirmed,
    pendingKinds: pending,
    toolErrors: toolErrors.length,
    rerunPairs: rerunPairs.length,
    restampPairs: restampPairs.length,
    wastedMs: rerunPairs.reduce((s, p) => s + p.wastedMs, 0),
  };
  return { markdown: L.join('\n'), stats };
}
