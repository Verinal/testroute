import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 引擎身份（版本錨）：package.json 版本 + build-skill.mjs 同步時生成的 buildinfo.js（構建時間戳）。
// 多宿主複製漂移的驗屍依據——每份 result.json、init 事件與最終報告頭都帶這一行，
// 歸檔因此能回答「這場 run 是哪份複製、什麼版本跑的」（真實事故：三個宿主三份複製，全部自稱 0.2.0，
// 出事後只能靠 git log 和檔案大小反推執行時引擎）。
function readPkgVersion() {
  try {
    const pkgPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
    const v = JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version;
    return typeof v === 'string' && v ? v : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

let build = 'dev';
try {
  ({ ENGINE_BUILD: build } = await import('./buildinfo.js'));
} catch {
  /* 倉庫內開發執行：無 buildinfo.js（build-skill.mjs 組裝可攜包時才生成） */
}

export const ENGINE_VERSION = readPkgVersion();
export const ENGINE_BUILD = build;
export function engineIdentity() {
  return { name: 'testroute', version: ENGINE_VERSION, build: ENGINE_BUILD };
}
export function engineLabel() {
  return `testroute v${ENGINE_VERSION} build ${ENGINE_BUILD}`;
}
