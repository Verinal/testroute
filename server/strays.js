// 殘留檔掃描（strays）：本次測試在專案樹新建、散落在歸檔之外的檔案的偵測、分類與收編。
// 背景（真實事故）：compatibility 腳本把截圖寫進 CWD（專案子目錄），8 張 png 散落專案樹——
// 「禁止落專案樹」此前只是 SKILL.md 散文，引擎無人把關。本模組把規則門禁化：
//   init_archive 時 snapshotStrayBaseline() 記基線 → finalize 時 scanStrays() 對比
//   → suspects（截圖/trace/測試檔等疑似產物）非空 = E_GATE 拒出報告；
//     收編走 relocateStrays()（搬進歸檔 strays/，臺賬留痕）；確非本次產物 → finalize 帶
//     acknowledgeStrayFiles:true 知情放行（stray-ack 事件留痕）。
// 只抓「新建」檔案：修改/刪除歸 testgate（測試指令碼基線）與 record_change（知情改動）管轄。
import path from 'node:path';
import fs from 'node:fs';
import { IGNORE_DIRS, looksLikeTestFile } from './detect.js';
import { ensureDir, readJson, toPosix, writeJson } from './paths.js';
import { fail } from './validate.js';
import { recordModification } from './provision.js';

export const STRAYS_BASELINE_FILE = 'strays-baseline.json';
export const STRAYS_LOG_FILE = 'strays-log.json';
export const STRAYS_DIR = 'strays';

// 與 testgate 的走樹上限對齊：殘留偵測不需要完整普查，超限即止（誤漏由 acknowledge 出路兜底）
const MAX_FILES = 8000;
const MAX_DEPTH = 12;

// 疑似測試產物分類（保守：寧可落 others 提醒，不可誤傷使用者並行放入的檔案）
const SUSPECT_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.webm', '.mp4', '.avi', '.zip', '.har']);
const SUSPECT_PREFIX = /^(compat|screenshot|screenshots?|shot|trace|video|evidence|probe)[-_.]/i;
const SUSPECT_DIRS = new Set(['test-results', 'playwright-report', 'artifacts', 'screenshots']);

function skipDirName(name) {
  if (IGNORE_DIRS.has(name) || name === 'test-archives') return true;
  return name.startsWith('.') && name !== '.github';
}

// 專案樹走查（相對 posix 路徑 → { size, mtimeMs }），複製 testgate walkTestFiles 的剪枝規則
function walkProject(root) {
  const out = new Map();
  const visit = (dir, rel, depth) => {
    if (depth > MAX_DEPTH || out.size >= MAX_FILES) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // 無權限/已消失的目錄不阻塞
    }
    for (const e of entries) {
      if (out.size >= MAX_FILES) return;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!skipDirName(e.name)) visit(path.join(dir, e.name), r, depth + 1);
      } else if (e.isFile()) {
        try {
          const st = fs.statSync(path.join(dir, e.name));
          out.set(r, { size: st.size, mtimeMs: st.mtimeMs });
        } catch {
          /* 競態消失的檔案跳過 */
        }
      }
    }
  };
  visit(root, '', 0);
  return out;
}

// strongOnly：無基線回退掃描用——只認「測試工具命名」級強信號（前綴/測試目錄/測試檔名）。
// 圖片/影片等副檔名在回退模式下是誤報大戶（真實案例：專案種子資料圖 backend/data/recipe_images/*.jpg
// 全被當產物），弱信號只留在有基線的 diff 路徑——那裡「本次新建」已經確立。
function classifySuspect(relPath, strongOnly = false) {
  const segs = relPath.split('/');
  const base = segs[segs.length - 1];
  if (!strongOnly && SUSPECT_EXTS.has(path.extname(base).toLowerCase())) return true;
  if (looksLikeTestFile(relPath)) return true;
  if (SUSPECT_PREFIX.test(base)) return true;
  for (let i = 0; i < segs.length - 1; i++) {
    if (SUSPECT_DIRS.has(segs[i])) return true;
  }
  return false;
}

// init_archive 時的基線快照：記路徑+大小（不哈希——只需回答「這個路徑當時存在嗎」）
export function snapshotStrayBaseline(root, archiveDir) {
  const files = walkProject(root);
  const rel = {};
  for (const [k, v] of files) rel[k] = v.size;
  writeJson(path.join(archiveDir, STRAYS_BASELINE_FILE), {
    schemaVersion: 1,
    capturedAt: new Date().toISOString(),
    fileCount: files.size,
    files: rel,
  });
  return files.size;
}

// 殘留掃描：current 對比基線 → 只列新建檔案。
// 無基線（本功能上線前的舊歸檔）回退：按模式掃全樹，只收歸檔建立後 mtime 命中的疑似產物，
// others 恆空（無基線分不清「新建」與「本來就有」，不拿噪音煩人）。
export function scanStrays(root, archiveDir, { createdAt = '' } = {}) {
  const baseline = readJson(path.join(archiveDir, STRAYS_BASELINE_FILE));
  const current = walkProject(root);
  const suspects = [];
  const others = [];
  // 知情放行過的檔案不再重複列（strays-log.json 的 acknowledge 紀錄）——否則每次 re-finalize
  // （報告重出是常規流程）都會被同一批檔案重複攔，逼 agent 反覆傳 acknowledgeStrayFiles。
  const log = readJson(path.join(archiveDir, STRAYS_LOG_FILE));
  const acked = new Set();
  if (log && Array.isArray(log.entries)) {
    for (const e of log.entries) {
      if (e?.action === 'acknowledge' && Array.isArray(e.files)) {
        for (const f of e.files) if (f) acked.add(String(f).trim().replace(/\\/g, '/'));
      }
    }
  }
  if (baseline && baseline.files && typeof baseline.files === 'object') {
    for (const [rel, st] of current) {
      if (Object.prototype.hasOwnProperty.call(baseline.files, rel) || acked.has(rel)) continue;
      (classifySuspect(rel) ? suspects : others).push({ path: rel, bytes: st.size });
    }
    return { baselineSource: 'init', suspects, others };
  }
  const since = Date.parse(createdAt || '') - 5 * 60_000; // 5 分鐘容差：時鐘/時區抖動
  if (Number.isFinite(since)) {
    for (const [rel, st] of current) {
      if (!acked.has(rel) && st.mtimeMs >= since && classifySuspect(rel, true)) suspects.push({ path: rel, bytes: st.size });
    }
  }
  return { baselineSource: 'created-at-fallback', suspects, others };
}

// 收編：把專案樹裡的殘留檔搬進歸檔 strays/<原相對路徑>（保留目錄語境，證據不散）。
// 逐檔白名單校驗（相對路徑、無 ..、不出專案根、不在 test-archives 內）——收編只進不出，
// 不刪任何東西；搬移後記 provision 臺賬（專案側視為 deleted，去向寫進 note）+ strays-log.json。
export function relocateStrays(root, archiveDir, files) {
  const list = Array.isArray(files) ? files : [];
  if (!list.length) fail('E_INVALID_ARGS', 'files 不可為空（要搬移的檔案清單，來自 testroute_stray_files scan 響應）');
  const moved = [];
  for (const raw of list) {
    const original = String(raw ?? '');
    const rel = original.trim().replace(/\\/g, '/');
    if (
      !rel ||
      rel.includes('..') ||
      path.posix.isAbsolute(rel) ||
      path.win32.isAbsolute(original.trim()) ||
      /^[a-zA-Z]:/.test(original.trim())
    ) {
      fail('E_INVALID_ARGS', `非法路徑（須為專案內相對路徑，不得絕對/含 ..）: ${original}`);
    }
    if (rel === 'test-archives' || rel.startsWith('test-archives/')) {
      fail('E_INVALID_ARGS', `歸檔內的檔案不需要收編: ${rel}`);
    }
    const src = path.resolve(root, ...rel.split('/'));
    if (src !== root && !src.startsWith(root + path.sep)) {
      fail('E_INVALID_ARGS', `路徑越出專案根: ${original}`);
    }
    if (!fs.existsSync(src) || !fs.statSync(src).isFile()) {
      fail('E_NOT_FOUND', `檔案不存在或不是檔案（先 scan 核對現狀）: ${rel}`);
    }
    const dest = path.join(archiveDir, STRAYS_DIR, ...rel.split('/'));
    ensureDir(path.dirname(dest));
    try {
      fs.renameSync(src, dest);
    } catch {
      fs.copyFileSync(src, dest);
      fs.rmSync(src, { force: true });
    }
    moved.push({ from: rel, to: toPosix(path.relative(archiveDir, dest)), bytes: fs.statSync(dest).size });
  }
  if (moved.length) {
    recordModification(
      root,
      archiveDir,
      moved.map((m) => ({ path: m.from, kind: 'deleted', note: `殘留檔收編：已移入歸檔 ${m.to}` }))
    );
    const logPath = path.join(archiveDir, STRAYS_LOG_FILE);
    const log = readJson(logPath) || { schemaVersion: 1, entries: [] };
    log.entries.push({ at: new Date().toISOString(), action: 'relocate', moved });
    writeJson(logPath, log);
  }
  // 空殼剪除（v0.8.4）：收編逐檔案 rename，搬空的目錄殼會留在專案樹（真實案例：
  // frontend/test-results/ 收編後留 5 個空目錄殼）。保守剪除：僅限有 init 基線的歸檔，
  // 且目錄已空 + 基線裡該目錄下沒有任何檔案（測試前就存在的目錄一律不動）→ 從最深處往根剪。
  let pruned = 0;
  if (moved.length) {
    const baseline = readJson(path.join(archiveDir, STRAYS_BASELINE_FILE));
    const baselineFiles =
      baseline?.files && typeof baseline.files === 'object' ? Object.keys(baseline.files) : null;
    if (baselineFiles) {
      const dirs = new Set();
      for (const m of moved) {
        let dir = path.posix.dirname(m.from);
        while (dir && dir !== '.' && dir !== '/') {
          dirs.add(dir);
          dir = path.posix.dirname(dir);
        }
      }
      for (const rel of [...dirs].sort((a, b) => b.length - a.length)) {
        if (baselineFiles.some((f) => f === rel || f.startsWith(`${rel}/`))) continue;
        try {
          const abs = path.resolve(root, ...rel.split('/'));
          if (abs === root || !abs.startsWith(`${root}${path.sep}`)) continue;
          if (fs.readdirSync(abs).length === 0) {
            fs.rmdirSync(abs);
            pruned++;
          }
        } catch {
          /* 已消失/非空/無權限——不阻塞收編 */
        }
      }
    }
  }
  return { moved, pruned };
}

// 知情放行留痕（finalize acknowledgeStrayFiles:true 時呼叫）：檔案原地保留，清單進 strays-log.json
export function acknowledgeStrays(root, archiveDir, files, note = '') {
  const list = (Array.isArray(files) ? files : []).map((f) => String(f ?? ''));
  const logPath = path.join(archiveDir, STRAYS_LOG_FILE);
  const log = readJson(logPath) || { schemaVersion: 1, entries: [] };
  log.entries.push({ at: new Date().toISOString(), action: 'acknowledge', files: list, note: note || '' });
  writeJson(logPath, log);
  return list.length;
}
