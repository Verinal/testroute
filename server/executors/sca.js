// SCA 依賴漏洞掃描執行器：npm audit --json / pip-audit --format json / cargo audit --json。
// 用例模型：發現漏洞的包 = 一條 failed 用例（逐包定位）；乾淨清單 = 一條 passed 證據用例，
// 名稱帶「N 依賴/套件，0 漏洞」——否則報告裡 0過/0敗/0跳 分不清「掃了且乾淨」和「什麼都沒掃」。
// manifest 從專案根遞迴發現（排除產物目錄，深度≤8）——前後端分離結構（frontend/package.json、
// backend/requirements.txt）同樣能掃。npm≥7 無 lockfile 時 audit 必敗，記警告跳過而不發必敗命令。
// cargo audit 需要本機安裝（Rust 工具鏈）；未安裝走 spawn-error 通用路徑（failed 用例指明掃描器不可用）。
import fs from 'node:fs';
import path from 'node:path';
import { runCommand } from '../run.js';
import { summarizeCases, emptySummary } from '../result.js';

const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', '.venv', 'venv', 'env', 'coverage', 'target',
  'vendor', '__pycache__', '.next', '.nuxt', '.idea', '.pytest_cache', 'site-packages',
  'test-archives', 'test-results', 'playwright-report',
]);
const MAX_MANIFESTS = 8;
const MAX_DEPTH = 8;

function viaText(via) {
  if (!Array.isArray(via)) return '';
  return via
    .map((v) => (typeof v === 'string' ? v : v?.title || v?.name || ''))
    .filter(Boolean)
    .join('; ')
    .slice(0, 300);
}

function relPosix(root, abs) {
  return path.relative(root, abs).split(path.sep).join('/');
}

// pip-audit 的 JSON 有兩種形狀：{dependencies:[...]}（實際輸出）與裸陣列（舊解析假設），統一取依賴列表
function pipDepList(data) {
  if (Array.isArray(data)) return data;
  if (data && typeof data === 'object' && Array.isArray(data.dependencies)) return data.dependencies;
  return null;
}

// cargo audit --json：{results:{list:[{Package, Vulnerabilities:{list:[{ID, Title, url?}]}}]}}（v0.17+ 形狀）
// 形狀不符返回 null（交回通用降級路徑）
function cargoAuditList(data) {
  const list = data?.results?.list;
  if (!Array.isArray(list)) return null;
  return list;
}

function npmDepTotal(data) {
  const t = data?.metadata?.dependencies?.total;
  return typeof t === 'number' && t > 0 ? t : null;
}

// 乾淨清單的通過證據用例：讓「掃了且乾淨」在過/敗計數裡可見（名稱攜帶掃描量）
function cleanManifestCase(kind, file, depCount) {
  const unit = kind === 'npm' ? '依賴' : '套件';
  const scope = typeof depCount === 'number' && depCount > 0 ? `${depCount} ${unit}，0 漏洞` : '0 漏洞';
  return {
    id: `sca::clean::${file || kind}`,
    name: `${kind}:${file || 'audit'}（${scope}）`,
    file: '',
    status: 'passed',
    durationMs: null,
    message: `${file || '依賴清單'} 審計完成，未發現已知漏洞`,
  };
}

function findManifests(root) {
  const list = [];
  let truncated = false;
  const push = (m) => {
    if (list.length >= MAX_MANIFESTS) {
      truncated = true;
      return;
    }
    list.push(m);
  };
  const visit = (dir, depth) => {
    if (depth > MAX_DEPTH) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const files = new Set(entries.filter((e) => e.isFile()).map((e) => e.name));
    if (files.has('package.json')) {
      push({
        kind: 'npm',
        dir,
        file: relPosix(root, path.join(dir, 'package.json')),
        hasLock: files.has('package-lock.json') || files.has('npm-shrinkwrap.json'),
      });
    }
    if (files.has('requirements.txt')) {
      push({ kind: 'pip', dir, file: relPosix(root, path.join(dir, 'requirements.txt')) });
    }
    if (files.has('Cargo.lock')) {
      push({ kind: 'cargo', dir, file: relPosix(root, path.join(dir, 'Cargo.lock')) });
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (SKIP_DIRS.has(e.name) || (e.name.startsWith('.') && e.name !== '.github')) continue;
      visit(path.join(dir, e.name), depth + 1);
    }
  };
  visit(root, 0);
  return { list, truncated };
}

export const sca = {
  id: 'sca',
  label: '依賴漏洞掃描 (SCA)',
  artifactName: null,

  async run({ root, timeoutMs = 300000 }) {
    const { list, truncated } = findManifests(root);
    const warnings = [];
    if (truncated) warnings.push(`依賴清單數量達到上限 ${MAX_MANIFESTS}，超出部分未掃描`);
    const scannable = [];
    for (const m of list) {
      if (m.kind === 'npm' && !m.hasLock) {
        warnings.push(`跳過 ${m.file}：無 package-lock.json / npm-shrinkwrap.json，npm audit 無法判定已安裝版本`);
      } else {
        scannable.push(m);
      }
    }
    if (!scannable.length) {
      const cases = [
        {
          id: 'sca::no-manifest',
          name: '依賴清單缺失',
          file: '',
          status: 'failed',
          durationMs: null,
          message: truncated
            ? `依賴清單數量達到上限 ${MAX_MANIFESTS}，無法執行依賴掃描（triage 建議歸因 environment 並 skipped）`
            : '專案根及子目錄（深度≤8，已排除 node_modules 等產物目錄）未發現可掃描的依賴清單（package.json 需配 lockfile；requirements.txt；Cargo.lock），無法執行依賴掃描（triage 建議歸因 environment 並 skipped）',
        },
      ];
      return {
        proc: { exitCode: 1, stdout: '', stderr: 'sca: 未發現可掃描的依賴清單', timedOut: false, command: '(sca)' },
        parsed: {
          suites: [{ name: 'sca', cases }],
          summary: summarizeCases(cases),
          parseStatus: 'synthetic',
          artifacts: [],
          warnings,
        },
      };
    }

    const suites = [];
    const cases = [];
    const stdouts = [];
    const stderrs = [];
    const cmds = [];
    let exitCode = 0;
    let timedOut = false;
    let spawnError = null;
    let anyJson = false;

    for (const m of scannable) {
      const command =
        m.kind === 'npm' ? 'npm audit --json' : m.kind === 'cargo' ? 'cargo audit --json' : `pip-audit -r "${m.file}" --format json`;
      const cwd = m.kind === 'pip' ? root : m.dir;
      cmds.push(m.kind === 'npm' || m.kind === 'cargo' ? `${command} @ ${relPosix(root, m.dir) || '.'}` : command);
      const proc = await runCommand({ cwd, command, timeoutMs });
      const parsed = this.parse({ proc, manifest: m });
      const src = parsed.suites?.[0];
      if (src) {
        if (parsed.parseStatus === 'json') anyJson = true;
        const relDir = relPosix(root, m.dir);
        const prefix = relDir ? `[${relDir}] ` : '';
        const subCases = src.cases.map((c) => ({ ...c, file: m.file, message: `${prefix}${c.message}` }));
        suites.push({ name: `${src.name} @ ${m.file}`, cases: subCases });
        cases.push(...subCases);
      }
      warnings.push(...(parsed.warnings || []));
      stdouts.push(`----- ${m.file}（exit=${proc.exitCode}${proc.timedOut ? '，超時' : ''}）-----\n${proc.stdout || ''}`);
      if (proc.stderr) stderrs.push(`----- ${m.file} -----\n${proc.stderr}`);
      if (proc.timedOut) timedOut = true;
      if (proc.spawnError) {
        if (!spawnError) spawnError = proc.spawnError;
        // spawn 失敗（掃描器不可用）必須 failed：空輸出解析出 0 用例，exitCode 留 0 會被判成 passed-empty→passed
        exitCode = 1;
        if (!src) {
          cases.push({
            id: `sca::spawn-error::${m.file}`,
            name: `sca:${m.file}（掃描器不可用）`,
            file: m.file,
            status: 'failed',
            durationMs: null,
            message: `掃描器無法啟動: ${proc.spawnError}`,
          });
        }
      }
      if (proc.exitCode !== 0 && proc.exitCode !== -1) exitCode = 1;
    }

    return {
      proc: {
        exitCode: timedOut ? -1 : exitCode,
        stdout: stdouts.join('\n'),
        stderr: stderrs.join('\n'),
        timedOut,
        ...(spawnError ? { spawnError } : {}),
        command: cmds.join(' ; '),
      },
      parsed: {
        suites,
        summary: cases.length ? summarizeCases(cases) : emptySummary(),
        parseStatus: anyJson ? 'json' : 'exit-code-only',
        artifacts: [],
        warnings,
      },
    };
  },

  parse({ proc, manifest }) {
    const text = proc.stdout || '';
    const file = manifest?.file || '';
    // 掃描器 stdout 可能被進度條字元汙染（pip-audit 的 spinner 走 stdout），整段 parse 會失敗——
    // 依次嘗試原文與從首個 '[' / '{' 起的子串，命中即用；全失敗才降級為 exit code 判定
    const attempts = [text];
    for (const i of [text.indexOf('['), text.indexOf('{')].filter((i) => i >= 0).sort((a, b) => a - b)) {
      if (i > 0 && !attempts.includes(text.slice(i))) attempts.push(text.slice(i));
    }
    for (const cand of attempts) {
      let data;
      try {
        data = JSON.parse(cand);
      } catch {
        continue;
      }
      if (data && typeof data === 'object' && data.vulnerabilities) {
        // npm audit --json：vulnerabilities 只含有漏洞的包
        const cases = Object.entries(data.vulnerabilities).map(([name, v]) => ({
          id: `sca::npm::${name}`,
          name: `npm:${name}`,
          file: '',
          status: 'failed',
          durationMs: null,
          message: `[${v?.severity || 'unknown'}] ${viaText(v?.via) || '存在已知漏洞'}`,
        }));
        if (!cases.length) cases.push(cleanManifestCase('npm', file, npmDepTotal(data)));
        return {
          suites: [{ name: 'npm-audit', cases }],
          summary: summarizeCases(cases),
          parseStatus: 'json',
          artifacts: [],
          warnings: [],
        };
      }
      const pipDeps = pipDepList(data);
      if (pipDeps) {
        // pip-audit --format json 實際輸出 {dependencies:[...]} 物件（舊實現只認裸陣列，導致整體解析
        // 失敗被降級為 exit-code-only）；兩種形狀統一按 vulns 欄位過濾，只給有漏洞的包建 failed 用例
        const cases = pipDeps
          .filter((dep) => Array.isArray(dep?.vulns) && dep.vulns.length > 0)
          .map((dep) => {
            const ids = (dep.vulns || []).map((v) => v?.id || '').filter(Boolean).join(', ');
            const fixes = (dep.fixes || [])
              .map((f) => `${f.name || ''} ${f.version || ''}`.trim())
              .filter(Boolean)
              .join(', ');
            return {
              id: `sca::pip::${dep.name}`,
              name: `pip:${dep.name}@${dep.version || ''}`,
              file: '',
              status: 'failed',
              durationMs: null,
              message: [ids || '存在已知漏洞', fixes ? `修復版本: ${fixes}` : ''].filter(Boolean).join('；'),
            };
          });
        if (!cases.length) cases.push(cleanManifestCase('pip', file, pipDeps.length));
        return {
          suites: [{ name: 'pip-audit', cases }],
          summary: summarizeCases(cases),
          parseStatus: 'json',
          artifacts: [],
          warnings: [],
        };
      }
      const cargoList = cargoAuditList(data);
      if (cargoList) {
        // 只給有漏洞的 crate 建 failed 用例（Vulnerabilities.list 空的乾淨包不建）
        const cases = [];
        for (const item of cargoList) {
          const pkg = item?.Package || '';
          const vulns = Array.isArray(item?.Vulnerabilities?.list) ? item.Vulnerabilities.list : [];
          for (const v of vulns) {
            cases.push({
              id: `sca::cargo::${pkg}::${v?.ID || 'unknown'}`,
              name: `cargo:${pkg}（${v?.ID || 'unknown'}）`,
              file: '',
              status: 'failed',
              durationMs: null,
              message: [v?.Title || '存在已知漏洞', v?.url ? `詳情: ${v.url}` : ''].filter(Boolean).join('；'),
            });
          }
        }
        if (!cases.length) cases.push(cleanManifestCase('cargo', file, cargoList.length));
        return {
          suites: [{ name: 'cargo-audit', cases }],
          summary: summarizeCases(cases),
          parseStatus: 'json',
          artifacts: [],
          warnings: [],
        };
      }
    }
    // 降級警告寫實際原因，不猜「可能未安裝」誤導 triage：stdout 空 → 附 stderr 摘要（掃描器不可用）；
    // 有輸出但解析不了 → 附輸出開頭（一眼看出格式不符還是被截斷）
    const trimmed = text.trim();
    const detail = trimmed
      ? `（輸出開頭: ${trimmed.slice(0, 80).replace(/\s+/g, ' ')}）`
      : `（stdout 為空，stderr 摘要: ${String(proc.stderr || '').trim().slice(0, 120) || '無'}）`;
    return {
      suites: [],
      summary: emptySummary(),
      parseStatus: 'exit-code-only',
      artifacts: [],
      warnings: [
        `掃描器輸出無法解析為已知 JSON 格式（npm audit 物件 / pip-audit {dependencies:[...]} / cargo audit {results:{list:[...]}}），按 exit code 判定；請結合 raw/ 日誌核查${detail}`,
      ],
    };
  },
};
