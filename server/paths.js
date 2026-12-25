import path from 'node:path';
import fs from 'node:fs';
import { fail } from './validate.js';

export function resolveRoot(root) {
  const r = path.resolve(String(root));
  if (!fs.existsSync(r) || !fs.statSync(r).isDirectory()) {
    fail('E_NOT_FOUND', `專案根目錄不存在或不是目錄: ${r}`);
  }
  return r;
}

export function ensureDir(p) {
  fs.mkdirSync(p, { recursive: true });
  return p;
}

export function toPosix(p) {
  return String(p).split(path.sep).join('/');
}

export function relFrom(root, p) {
  return toPosix(path.relative(root, p));
}

// —— Windows cmd 相容性 ——
// cmd.exe（spawn shell:true 在 win32 的宿主 shell）無法執行「命令位置」帶正斜線的路徑——
// 把 'backend/venv/Scripts/python.exe' 的 / 解析為開關，直接 0 用例失敗；Linux/macOS 與
// 引數位置則不受影響（引數裡的 / 是開關、URL、測試路徑，必須原樣保留）。
// 因此只認「命令位置」token：段首（&&、||、| 之後，忽略空白）的第一個 token。
const WIN_CMD_DELIM = ' \t"&|';

function scanWinCommandTokens(cmd) {
  const tokens = [];
  let i = 0;
  let atCmdPos = true;
  while (i < cmd.length) {
    const ch = cmd[i];
    if (ch === ' ' || ch === '\t') {
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < cmd.length && cmd[j] !== ch) j++;
      tokens.push({ text: cmd.slice(i + 1, j), quote: ch, cmdPos: atCmdPos, start: i, end: Math.min(j + 1, cmd.length) });
      i = j + 1;
      atCmdPos = false;
      continue;
    }
    if (ch === '&' || ch === '|') {
      i += cmd[i + 1] === ch ? 2 : 1;
      atCmdPos = true;
      continue;
    }
    let j = i;
    while (j < cmd.length && !WIN_CMD_DELIM.includes(cmd[j])) j++;
    tokens.push({ text: cmd.slice(i, j), quote: '', cmdPos: atCmdPos, start: i, end: j });
    i = j;
    atCmdPos = false;
  }
  return tokens;
}

// 把命令位置 token 的 / 轉為 \，其餘（引數、開關、URL）逐字保留。無 / 時原樣返回。
// 僅在 win32 執行前呼叫；引號 token 保留引號、只轉內容。
export function normalizeWinCommand(command) {
  const cmd = String(command ?? '');
  if (!cmd.includes('/')) return cmd;
  let out = '';
  let last = 0;
  for (const t of scanWinCommandTokens(cmd)) {
    if (!t.cmdPos || !t.text.includes('/')) continue;
    const fixed = t.text.split('/').join('\\');
    out += cmd.slice(last, t.start) + (t.quote ? t.quote + fixed + t.quote : fixed);
    last = t.end;
  }
  return out + cmd.slice(last);
}

// 校驗用：回傳命令位置含 / 的 token（原樣，含引號），供 save_route 在 win32 給出 E_INVALID_ROUTE。
export function winCommandSlashTokens(command) {
  const cmd = String(command ?? '');
  if (!cmd.includes('/')) return [];
  return scanWinCommandTokens(cmd)
    .filter((t) => t.cmdPos && t.text.includes('/'))
    .map((t) => (t.quote ? t.quote + t.text + t.quote : t.text));
}

// pytest 的 junit XML 只有 classname（點號模組路徑，相對 rootdir），沒有 file 屬性。
// 把點號模組路徑還原為真實檔案相對路徑；classname 尾部可能帶類名（類用例），逐級裁掉重試。
// 命中返回 { file, classes }（file 為 posix 相對路徑，classes 為裁掉的類名段）；不命中返回 null。
export function resolveDottedModulePath(root, file) {
  const f = String(file || '').trim();
  if (!root || !f || path.isAbsolute(f) || f.includes('/') || f.includes('\\') || !f.includes('.')) return null;
  const parts = f.split('.');
  for (let drop = 0; drop < Math.min(2, parts.length); drop++) {
    const segs = parts.slice(0, parts.length - drop);
    if (!segs.length) break;
    const candidate = path.join(root, ...segs) + '.py';
    try {
      if (fileExists(candidate)) {
        return { file: relFrom(root, candidate), classes: parts.slice(parts.length - drop) };
      }
    } catch {
      /* 路徑非法繼續裁下一級 */
    }
  }
  return null;
}

export function slug(s, maxLen = 30) {
  return String(s)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen)
    .replace(/-+$/, '');
}

export function nowStamp(d = new Date()) {
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return (
    `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}` +
    `-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
  );
}

export function nowIso(d = new Date()) {
  return d.toISOString();
}

export function archivesDir(root) {
  return path.join(root, 'test-archives');
}

export function listArchives(root) {
  const dir = archivesDir(root);
  if (!fs.existsSync(dir)) return [];
  // 按 manifest.json 的 mtime（最近活躍）降序，而非目錄名——同一秒建立的歸檔按名字排序會顛倒
  // 真實先後（如 "e2e-fail" < "e2e-http"），導致預設解析落到舊歸檔。名字僅作 tie-break。
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .map((e) => {
      let t = 0;
      try {
        t = fs.statSync(path.join(dir, e.name, 'manifest.json')).mtimeMs;
      } catch {
        t = 0; // 無 manifest 的殘目錄排最後
      }
      return { name: e.name, t };
    })
    .sort((a, b) => b.t - a.t || (a.name < b.name ? 1 : -1))
    .map((x) => x.name);
}

export function findLatestArchive(root) {
  const names = listArchives(root);
  if (names.length === 0) return null;
  return path.join(archivesDir(root), names[0]);
}

// 歸檔目錄解析（不存在返回 null，由呼叫方決定報錯還是忽略）。
export function resolveArchiveDir(root, archiveDir = '') {
  if (archiveDir) {
    const d = path.isAbsolute(archiveDir) ? archiveDir : path.join(archivesDir(root), archiveDir);
    return fs.existsSync(d) ? d : null;
  }
  return findLatestArchive(root);
}

export function readJson(p) {
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) {
    fail('E_CORRUPT', `JSON 檔案解析失敗: ${p}（${e.message}）`);
  }
}

export function writeJson(p, data) {
  ensureDir(path.dirname(p));
  // 原子寫（v0.8.6）：先寫同目錄臨時檔再 rename——進程被殺/SIGPIPE 管道截斷（真實事故：
  // `| head -1` 提前關閉管道把 route.json 的 runs 引用寫丟）只會留下完整舊檔或完整新檔，
  // 不會再產生截斷的半檔。同目錄保證同磁碟分割，rename 原子性成立。
  const tmp = `${p}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, p);
  } catch (e) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* 臨時檔清理失敗不掩蓋原錯 */
    }
    throw e;
  }
  return p;
}

export function fileExists(p) {
  return fs.existsSync(p) && fs.statSync(p).isFile();
}
