import fs from 'node:fs';
import { summarizeCases, emptySummary } from '../result.js';
import { parseJunitXml } from './junitxml.js';
import { resolveDottedModulePath } from '../paths.js';

function quote(p) {
  return `"${String(p).replace(/"/g, '')}"`;
}

// pytest junit XML 沒有 file 屬性，classname 是點號模組路徑（如 sandbox.unit.test_auth_utils.LoginPage），
// 直接當檔案路徑會導致案例卡提取失敗。這裡對照真實檔案系統還原為相對路徑，並把用例 id 重建成
// pytest nodeid 形式（file::Class::name），使復現命令可直接執行。
function normalizeSuites(root, suites) {
  if (!root) return suites;
  for (const s of suites) {
    for (const c of s.cases || []) {
      const hit = resolveDottedModulePath(root, c.file);
      if (!hit) continue;
      const name = String(c.name || '');
      c.file = hit.file;
      c.id = [hit.file, ...hit.classes, name].filter(Boolean).join('::');
    }
  }
  return suites;
}

export const pytest = {
  id: 'pytest',
  label: 'pytest',
  artifactName: 'pytest-junit.xml',
  // pythonBin 由呼叫方探測（python / py -3）
  buildCommand({ paths, outFile, command, pythonBin = 'python', selectors }) {
    if (command && String(command).trim()) return String(command).trim();
    // file::selector 用例級單點：pytest 原生語法直傳（selector 已在上游過白名單；整體加引號防 shell 轉義；
    // 只傳 selector 條目——同時傳裸檔案路徑會把整檔用例都拉進來）
    const args =
      selectors && selectors.length
        ? selectors.map((s) => quote(`${s.file}::${s.selector}`)).join(' ')
        : (paths || []).map(quote).join(' ');
    // no:cacheprovider：不在 rootdir（通常是專案根）留 .pytest_cache/
    return `${pythonBin} -m pytest -q -p no:cacheprovider --junitxml=${quote(outFile)} ${args}`.replace(/\s+/g, ' ').trim();
  },
  parse({ root, outFile, proc }) {
    let xml = null;
    try {
      if (fs.existsSync(outFile)) xml = fs.readFileSync(outFile, 'utf8');
    } catch {}
    if (xml) {
      const suites = normalizeSuites(root, parseJunitXml(xml));
      const summary = summarizeCases(suites.flatMap((s) => s.cases));
      if (summary.total > 0 || proc.exitCode === 0) {
        return {
          suites,
          summary,
          parseStatus: 'junit-xml',
          artifacts: [{ kind: 'junit-xml', path: outFile }],
          warnings: summary.total === 0 ? ['JUnit XML 無 <testcase>，用例數為 0'] : [],
        };
      }
    }
    return {
      suites: [],
      summary: emptySummary(),
      parseStatus: 'exit-code-only',
      artifacts: xml ? [{ kind: 'junit-xml', path: outFile }] : [],
      warnings: ['未獲得可解析的 JUnit 報告（可能未安裝 pytest），已降級為 exit code 判定'],
    };
  },
};
