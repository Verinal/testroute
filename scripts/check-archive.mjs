#!/usr/bin/env node
// 歸檔自驗 CLI——獨立於 MCP 工具鏈（宿主 MCP 逾時/離線時也能取證）。
// 用法: node scripts/check-archive.mjs <歸檔目錄 | 專案根> [--json] [--allow-legacy]
//   傳專案根時自動取 test-archives/ 下最新歸檔。
//   --allow-legacy   全部 run 都缺工具簽名（env/command）時按舊版工具寬容（降為備註）
//   --json           輸出機器可讀 JSON（欄位見 server/integrity.js）
// 退出碼: 0=TRUSTED 1=SUSPECT 2=TAMPERED 3=用法/IO 錯誤
// 判定語義：TRUSTED 未發現偽造痕跡；SUSPECT 有疑點（引用結論前先複核）；TAMPERED 存在硬傷，整份作廢。
import path from 'node:path';
import fs from 'node:fs';
import { verifyArchiveIntegrity } from '../server/integrity.js';
import { MANIFEST_FILE, listArchives } from '../server/archive.js';
import { archivesDir } from '../server/paths.js';

const argv = process.argv.slice(2);
const asJson = argv.includes('--json');
const allowLegacy = argv.includes('--allow-legacy');
const targets = argv.filter((a) => !a.startsWith('--'));

function die(message) {
  if (asJson) console.log(JSON.stringify({ error: message }));
  else console.error(`用法: node scripts/check-archive.mjs <歸檔目錄 | 專案根> [--json] [--allow-legacy]\n${message}`);
  process.exit(3);
}

if (targets.length !== 1) die('請提供恰好一個目標路徑');
let target = path.resolve(targets[0]);
if (!fs.existsSync(path.join(target, MANIFEST_FILE))) {
  const root = target;
  if (!fs.existsSync(archivesDir(root))) die(`既不是歸檔目錄（無 manifest.json），也沒有 test-archives/: ${root}`);
  const latest = listArchives(root)[0];
  if (!latest) die(`test-archives/ 下沒有歸檔: ${archivesDir(root)}`);
  target = path.join(archivesDir(root), latest);
  if (!asJson) console.error(`(未直接命中歸檔，取最新歸檔: ${latest})`);
}

let report;
try {
  report = verifyArchiveIntegrity(target, { allowLegacy });
} catch (err) {
  die(`自驗失敗: ${err?.stack || err}`);
}

if (asJson) {
  console.log(JSON.stringify(report, null, 2));
} else {
  const { verdict, fails, warns, infos, stats } = report;
  console.log(`歸檔自驗: ${target}`);
  console.log(`判定: ${verdict}（硬傷 ${fails.length} / 疑點 ${warns.length}）`);
  console.log('');
  const dump = (title, list) => {
    if (list.length === 0) return;
    console.log(`【${title}】`);
    for (const f of list) console.log(`  [${f.area}]${f.subject ? ` ${f.subject}:` : ''} ${f.message}`);
    console.log('');
  };
  dump('硬傷（fail）——任一即整份作廢', fails);
  dump('疑點（warn）——引用結論前先複核', warns);
  dump('備註（info）', infos);
  console.log(`統計: 事件 ${stats.events} 條 | run 目錄 ${stats.runs} 個 / result ${stats.results ?? stats.stamped + stats.legacy} 份（完整工具簽名 ${stats.stamped} / 無簽名 ${stats.legacy}）| 階段 ${stats.phases} 個 | 最終報告: ${stats.hasReport ? '有' : '無'}`);
  if (verdict === 'TRUSTED') console.log('TRUSTED：歸檔自洽，未發現偽造痕跡。');
  if (verdict === 'SUSPECT') console.log('SUSPECT：歸檔有疑點，未構成硬傷；先複核再引用結論。');
  if (verdict === 'TAMPERED') console.log('TAMPERED：歸檔存在硬傷，整份作廢——不得引用其結論；按缺口用工具重跑或重建。');
}

process.exit(report.verdict === 'TRUSTED' ? 0 : report.verdict === 'SUSPECT' ? 1 : 2);
