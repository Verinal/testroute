#!/usr/bin/env node
// TestRoute 可攜 CLI 入口——與 server/index.js（MCP stdio）共用同一套工具層，
// 讓宿主不經 MCP 註冊、直接用 Bash 呼叫 18 個測試領域工具。
// 用法:
//   node cli.js <tool> [--root <專案根>] [--args '<json>' | --args @<args.json>] [--list]
//   <tool> 可寫短名（scan_project）或全名（testroute_scan_project）。
//   複雜引數（route 物件、含中文/巢狀結構）建議寫進 JSON 檔用 --args @file 傳入，
//   避免 Windows shell 引號轉義問題；引數檔放系統暫存目錄或歸檔內，不要落專案根。
// stdout: 工具載荷原文（與 MCP 返回的 text 完全一致）；日誌/錯誤走 stderr。
// 退出碼: 0=成功  1=工具錯誤（[E_*] 字首，報錯文本即正確出路）  2=用法錯誤
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TOOL_DEFS, callTool } from './server/tools.js';
import { engineLabel } from './server/version.js';

const USAGE = `TestRoute CLI（零依賴，Node >=18）
用法:
  node cli.js <tool> [--root <專案根>] [--args '<json>' | --args @<args.json>] [--list]
示例:
  node cli.js scan_project --root "D:/my-project"
  node cli.js get_route --root "D:/my-project"
  node cli.js save_route --root "D:/my-project" --args @route-args.json
  node cli.js --list
退出碼: 0=成功 1=工具錯誤([E_*]) 2=用法錯誤`;

function die(message, code = 2) {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

function parseArgv(argv) {
  const opts = { tool: null, root: null, args: null, list: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--list' || a === '-l') opts.list = true;
    else if (a === '--root') opts.root = argv[++i];
    else if (a === '--args') opts.args = argv[++i];
    else if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--version' || a === '-v') opts.version = true;
    else if (!opts.tool && !a.startsWith('--')) opts.tool = a;
    else die(`未知引數: ${a}\n${USAGE}`);
  }
  return opts;
}

function readArgsJson(spec) {
  if (spec == null) return {};
  let text;
  if (spec.startsWith('@')) {
    const file = path.resolve(spec.slice(1));
    if (!fs.existsSync(file)) die(`--args 指向的檔案不存在: ${file}`);
    text = fs.readFileSync(file, 'utf8');
  } else {
    text = spec;
  }
  try {
    const parsed = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      die('--args 必須是 JSON 物件');
    }
    return parsed;
  } catch (e) {
    die(`--args 不是合法 JSON: ${e.message}`);
  }
}

async function main() {
  const opts = parseArgv(process.argv.slice(2));

  // 版本錨：每次呼叫都在 stderr 報引擎身份——多宿主複製漂移當場可見，不用等驗屍
  process.stderr.write(`[testroute] ${engineLabel()}\n`);

  if (opts.version) {
    process.stdout.write(`${engineLabel()}\n`);
    return;
  }

  if (opts.list) {
    for (const t of TOOL_DEFS) {
      const firstLine = String(t.description || '').split('\n')[0];
      process.stdout.write(`${t.name.replace(/^testroute_/, '')}\t${firstLine}\n`);
    }
    return;
  }

  if (opts.help || !opts.tool) die(`${USAGE}\n（--list 檢視全部工具）`);

  // 短名/全名都接受；引數合併順序：args 檔案/內聯 → --root 顯式覆蓋
  const name = opts.tool.startsWith('testroute_') ? opts.tool : `testroute_${opts.tool}`;
  if (!TOOL_DEFS.some((t) => t.name === name)) {
    die(`未知工具: ${opts.tool}\n可用工具:\n${TOOL_DEFS.map((t) => `  ${t.name.replace(/^testroute_/, '')}`).join('\n')}`);
  }

  const args = readArgsJson(opts.args);
  if (opts.root != null) args.root = opts.root;

  try {
    const res = await callTool(name, args);
    const text = res?.content?.[0]?.text;
    process.stdout.write(typeof text === 'string' ? text : JSON.stringify(res, null, 2));
    process.stdout.write('\n');
  } catch (e) {
    process.stderr.write(`[${e?.code || 'E_INTERNAL'}] ${e?.message || String(e)}\n`);
    process.exit(1);
  }
}

const selfDir = path.dirname(fileURLToPath(import.meta.url));
if (!fs.existsSync(path.join(selfDir, 'server', 'tools.js'))) {
  die(`可攜包不完整：缺 ${path.join(selfDir, 'server', 'tools.js')}\n請重新構建（倉庫內 node scripts/build-skill.mjs）或複製完整目錄。`);
}

main();
