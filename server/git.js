// git 變更識別（增量友好）：基於 git status --porcelain，含未跟蹤檔案。
import { spawnSync } from 'node:child_process';
import { SOURCE_EXTS, looksLikeTestFile } from './detect.js';

function git(root, args) {
  const r = spawnSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    maxBuffer: 10 * 1024 * 1024,
  });
  return r;
}

export function isGitRepo(root) {
  const r = git(root, ['rev-parse', '--is-inside-work-tree']);
  return r.status === 0 && String(r.stdout).trim() === 'true';
}

// 測試執行時的程式碼版本錨點：結果要能回答"這次全綠對應哪版程式碼"。
export function gitState(root) {
  if (!isGitRepo(root)) return null;
  const headRes = git(root, ['rev-parse', 'HEAD']);
  if (headRes.status !== 0) return null;
  const branchRes = git(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const status = git(root, ['status', '--porcelain=v1']);
  return {
    head: String(headRes.stdout).trim(),
    branch: String(branchRes.stdout || '').trim() || null,
    dirty: status.status === 0 ? String(status.stdout).trim().length > 0 : null,
  };
}

// 全量變更解析（不截斷、含 untracked）：suggest_focus 的推薦依據——新加的功能檔往往是
// untracked（??），與 hasTrackedChanges 的語義（untracked 不計）相反，不可複用。
export function allChangedFiles(root) {
  if (!isGitRepo(root)) {
    return { isRepo: false, branch: null, items: [], summary: { note: '不是 git 倉庫，無法做增量分析' } };
  }
  const branchRes = git(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const status = git(root, ['status', '--porcelain=v1']);
  if (status.status !== 0) {
    return { isRepo: true, branch: null, items: [], summary: { note: `git status 失敗: ${status.stderr}` } };
  }

  const items = [];
  for (const line of String(status.stdout).split(/\r?\n/)) {
    if (!line.trim()) continue;
    const x = line[0];
    const y = line[1];
    let rest = line.slice(3);
    let oldPath = null;
    const rename = /^[^ ]+ -> (.*)$/.exec(rest);
    if (rename) {
      oldPath = rest.slice(0, rename.index).trim();
      rest = rename[1];
    }
    const item = { x, y, path: rest.replace(/^"|"$/g, ''), oldPath };
    item.isTest = looksLikeTestFile(item.path);
    item.isSource = SOURCE_EXTS.has(
      item.path.includes('.') ? '.' + item.path.split('.').pop().toLowerCase() : ''
    );
    items.push(item);
  }

  const summary = { modified: 0, added: 0, deleted: 0, untracked: 0, renamed: 0, source: 0, tests: 0 };
  for (const it of items) {
    if (it.x === '?' || it.y === '?') summary.untracked++;
    else if (it.x === 'A' || it.y === 'A') summary.added++;
    else if (it.x === 'D' || it.y === 'D') summary.deleted++;
    else if (it.x === 'R' || it.y === 'R') summary.renamed++;
    else summary.modified++;
    if (it.isTest) summary.tests++;
    else if (it.isSource) summary.source++;
  }

  return {
    isRepo: true,
    branch: String(branchRes.stdout || '').trim() || null,
    items,
    truncated: false,
    total: items.length,
    summary,
  };
}

export function changedFiles(root) {
  const full = allChangedFiles(root);
  if (!full.isRepo) return full;
  return {
    ...full,
    // 宿主上下文預算：髒工作區可能上百條，內聯只留前 50 條，全量由 git status 可隨時再取
    items: full.items.slice(0, 50),
    truncated: full.items.length > 50,
  };
}

// 全流程門停用（scope=full 的 regression 納入判定）：工作區是否存在「真實原始碼變更」。
// 不走 changedFiles（items 截斷 50 條，截斷後無法可靠判定），直接全量 porcelain 逐行核對：
// untracked（??）不計（測試產物/歸檔隨時新增，不代表原始碼被改）；
// 排除 test-archives/** 與 exclude 列表（provision 臺賬記錄的安裝/改動路徑——playwright 安裝自己觸發的假陽性）。
export function hasTrackedChanges(root, exclude = []) {
  if (!isGitRepo(root)) return false;
  const status = git(root, ['status', '--porcelain=v1']);
  if (status.status !== 0) return false;
  const excl = new Set(exclude.map((p) => String(p)));
  for (const line of String(status.stdout).split(/\r?\n/)) {
    if (!line.trim()) continue;
    const x = line[0];
    const y = line[1];
    if (x === '?' || y === '?') continue;
    let rest = line.slice(3);
    const rename = /^[^ ]+ -> (.*)$/.exec(rest);
    if (rename) rest = rename[1];
    const p = rest.replace(/^"|"$/g, '');
    if (excl.has(p)) continue;
    if (p === 'test-archives' || p.startsWith('test-archives/')) continue;
    return true;
  }
  return false;
}
