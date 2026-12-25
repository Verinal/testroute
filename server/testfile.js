// 約定資料夾 `.testfile/`（僅專案根目錄生效）：使用者往裡放任何測試資料/配置/要求，
// TestRoute 檢測到就取用，沒有就當不存在（相容，不追問不報錯）。只讀不改——
// 生成的用例仍進沙箱，讀這裡的檔案一律經 TESTROUTE_TESTFILE_DIR 環境變數。
import path from 'node:path';
import fs from 'node:fs';
import { toPosix } from './paths.js';

export const TESTFILE_DIR = '.testfile';

const MAX_LIST = 200;           // 檔案清單上限（防超大資料夾撐爆地圖）
const MAX_TOTAL_BYTES = 256 * 1024 * 1024; // 清單統計口徑，超過不截斷只標記
const INSTRUCTION_MAX_FILES = 4; // 說明類檔案最多內聯幾份
const INSTRUCTION_MAX_BYTES = 4 * 1024;  // 單份說明類檔案內聯上限

// 說明類檔案：頂層（含一級子目錄）的 md/txt —— 使用者的「要求」通常寫在這裡，內聯進地圖讓規劃時必見
const INSTRUCTION_RE = /(^|\/)(readme|instruction|instructions|requirement|requirements|notes?|說明|要求|約定)\.(md|txt|markdown)$/i;

function statSize(abs) {
  try {
    return fs.statSync(abs).size;
  } catch {
    return 0;
  }
}

// 遞迴列 `.testfile/` 全部檔案（相對 posix 路徑 + 位元組數）
export function listTestfiles(root) {
  const base = path.join(root, TESTFILE_DIR);
  let st;
  try {
    st = fs.statSync(base);
  } catch {
    return null;
  }
  if (!st.isDirectory()) return null;

  const files = [];
  let truncated = false;
  const visit = (dir, rel) => {
    if (files.length >= MAX_LIST) {
      truncated = true;
      return;
    }
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (files.length >= MAX_LIST) {
        truncated = true;
        return;
      }
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      const childAbs = path.join(dir, e.name);
      if (e.isDirectory()) visit(childAbs, childRel);
      else if (e.isFile()) files.push({ path: childRel, size: statSize(childAbs) });
    }
  };
  visit(base, '');
  const totalBytes = files.reduce((s, f) => s + (f.size || 0), 0);
  return {
    present: true,
    dir: TESTFILE_DIR,
    files,
    totalFiles: files.length,
    totalBytes,
    truncated,
  };
}

// 內聯說明類檔案內容（截斷標註），讓「要求」直接出現在掃描結果裡
export function inlineInstructions(root, listing) {
  if (!listing) return undefined;
  const picked = listing.files
    .filter((f) => INSTRUCTION_RE.test(f.path) && f.size <= INSTRUCTION_MAX_BYTES)
    .slice(0, INSTRUCTION_MAX_FILES);
  const out = [];
  for (const f of picked) {
    let content = '';
    try {
      content = fs.readFileSync(path.join(root, TESTFILE_DIR, ...f.path.split('/')), 'utf8');
    } catch {
      continue;
    }
    if (content.length > INSTRUCTION_MAX_BYTES) content = content.slice(0, INSTRUCTION_MAX_BYTES) + `…(截斷，全文讀 ${TESTFILE_DIR}/${f.path})`;
    out.push({ path: f.path, content: content.trim() });
  }
  return out.length ? out : undefined;
}

// 彙總入口：無資料夾 → null；有 → { present, dir, files, totalFiles, totalBytes, truncated, instructions? }
export function inspectTestfile(root) {
  const listing = listTestfiles(root);
  if (!listing) return null;
  const instructions = inlineInstructions(root, listing);
  return instructions ? { ...listing, instructions } : listing;
}

// 歸檔留痕：把當時用到的資料夾快照（路徑+大小清單）寫進歸檔，保證報告可對賬
export function testfileManifest(root) {
  const listing = listTestfiles(root);
  if (!listing) return null;
  return { capturedAt: new Date().toISOString(), dir: TESTFILE_DIR, ...listing };
}

// 沙箱指令碼讀取資料的安全提示路徑：絕對路徑給環境變數用
export function testfileAbsDir(root) {
  return path.join(root, TESTFILE_DIR);
}

export function testfileRelPath(root, abs) {
  return toPosix(path.relative(root, abs));
}
