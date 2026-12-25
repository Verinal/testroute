// 測試指令碼只讀門禁（雜湊錨定）：歸檔建立時對專案自有測試檔案做 sha256 快照，
// 階段標 passed / finalize 前驗證未被修改或刪除。TestRoute 生成的用例一律進沙箱
// （test-archives/<id>/sandbox/），不在此快照範圍內 —— 專案自己的測試指令碼對 testroute 只讀。
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { fail } from './validate.js';
import { IGNORE_DIRS, looksLikeTestFile } from './detect.js';
import { readJson, writeJson, nowIso } from './paths.js';

export const TESTGATE_FILE = 'testfile-hashes.json';
const MAX_FILES = 3000;
const MAX_DEPTH = 12;

function walkTestFiles(root) {
  const found = [];
  const visit = (dir, depth) => {
    if (depth > MAX_DEPTH || found.length >= MAX_FILES) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (found.length >= MAX_FILES) return;
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (IGNORE_DIRS.has(e.name) || e.name === 'test-archives' || (e.name.startsWith('.') && e.name !== '.github')) continue;
        visit(abs, depth + 1);
      } else if (e.isFile()) {
        const rel = path.relative(root, abs).split(path.sep).join('/');
        if (looksLikeTestFile(rel)) found.push({ rel, abs });
      }
    }
  };
  visit(root, 0);
  return found;
}

function sha256File(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

export function hashTestFiles(root) {
  const files = {};
  for (const { rel, abs } of walkTestFiles(root)) {
    try {
      files[rel] = sha256File(abs);
    } catch {
      /* 不可讀檔案跳過（許可權等），不阻塞歸檔 */
    }
  }
  return files;
}

export function testGatePath(archiveDir) {
  return path.join(archiveDir, TESTGATE_FILE);
}

// 歸檔建立時呼叫：快照當前專案自有測試檔案基線
export function snapshotTestGate(root, archiveDir) {
  const files = hashTestFiles(root);
  writeJson(testGatePath(archiveDir), {
    schemaVersion: 1,
    capturedAt: nowIso(),
    root,
    fileCount: Object.keys(files).length,
    truncatedNote: Object.keys(files).length >= MAX_FILES ? `掃描達到上限 ${MAX_FILES} 個測試檔案，基線為抽樣估計` : null,
    files,
  });
  return Object.keys(files).length;
}

export function loadTestGate(archiveDir) {
  return readJson(testGatePath(archiveDir));
}

// 驗證基線未被修改/刪除。新增檔案不算違規（可能是使用者自己的工作）。
export function verifyTestGate(root, archiveDir) {
  const baseline = loadTestGate(archiveDir);
  if (!baseline) return { ok: true, enforced: false, modified: [], deleted: [], note: '無基線（舊歸檔），跳過驗證' };
  const current = hashTestFiles(root);
  const modified = [];
  const deleted = [];
  for (const [rel, hash] of Object.entries(baseline.files)) {
    if (!(rel in current)) deleted.push(rel);
    else if (current[rel] !== hash) modified.push(rel);
  }
  return { ok: modified.length === 0 && deleted.length === 0, enforced: true, modified, deleted };
}

// 使用者知情後顯式確認變更（allowTestFileChanges=true）→ 重建基線，後續以此為準
export function acknowledgeTestGate(root, archiveDir) {
  const count = snapshotTestGate(root, archiveDir);
  return { acknowledged: true, baselineRebuilt: true, fileCount: count };
}

export function gateViolationError(phaseId, violation) {
  const fmt = (list) => list.slice(0, 20).join('\n  - ') + (list.length > 20 ? `\n  - …共 ${list.length} 個` : '');
  const parts = [];
  if (violation.modified.length) parts.push(`被修改:\n  - ${fmt(violation.modified)}`);
  if (violation.deleted.length) parts.push(`被刪除:\n  - ${fmt(violation.deleted)}`);
  return fail(
    'E_GATE',
    `專案自有測試指令碼被改動（門禁：測試指令碼對 TestRoute 只讀，生成的用例必須放沙箱 test-archives/<歸檔>/sandbox/）。` +
      `${phaseId ? `階段 "${phaseId}" 不能標 passed。` : '不能生成最終報告。'}\n` +
      `${parts.join('\n')}\n` +
      `請還原這些檔案，或確認改動來自使用者本人後，帶 allowTestFileChanges=true / acknowledgeTestFileChanges=true 重新呼叫（將記錄確認事件並重建基線）。`
  );
}
