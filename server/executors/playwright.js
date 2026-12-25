// Playwright 外部命令介面卡：瀏覽器 E2E（browser-e2e 階段）。
// Playwright 是被測專案的 devDependency，npx 執行 —— TestRoute 自身保持零依賴。
// 報告走內建 json reporter，輸出檔案位置通過 PLAYWRIGHT_JSON_OUTPUT_* 環境變數指定（execute() 注入）；
// --trace on 命令列強制全量 trace（覆蓋專案 config 的 retain-on-failure 類設定），trace.zip 是可拖進
// trace.playwright.dev 逐步重播的證據檔案；--output 把用例產物（trace/影片/截圖/error-context）固定進歸檔，
// 避免 playwright 在專案根生成 test-results/。
// 證據鏈是硬約定（evidence=full 預設）：video/自動截圖沒有 CLI 開關，只能由 config 的 use 開啟——
// evidencePlan() 生成證據 wrapper config（在沙箱 config 基礎上強制 use.trace/video/screenshot）並給命令補
// --trace on/--output/--config；跑完後 verifyEvidenceGate() 按解析出的附件核對證據是否真的落地。
// 關閉/降級證據只能 run_tests { evidence, evidenceReason } 顯式宣告（.testfile/使用者明寫才允許，理由留痕）。
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { parsePlaywrightJson } from './pwjson.js';
import { emptySummary } from '../result.js';
import { nodeProjectDirs } from '../detect.js';

const posix = (p) => String(p).split(path.sep).join('/');
const CONFIG_NAMES = ['playwright.config.mjs', 'playwright.config.mts', 'playwright.config.js', 'playwright.config.cjs', 'playwright.config.ts', 'playwright.config.cts'];
const TS_CONFIG_RE = /\.(mts|cts|ts)$/i;
const WRAPPER_NAME = 'testroute-evidence.config.mjs';

// 沙箱 spec 的包解析橋接：沙箱在 test-archives/ 下，monorepo 佈局（根目錄無 node_modules，
// playwright 裝在 frontend/ 等一層子專案）時，從沙箱向上解析不到包 → spec 的
// import { test } from 'playwright/test' 直接失敗、0 用例。在沙箱 node_modules 放 junction
// 指向真實安裝位置（工具自有領地內操作，不寫專案樹；已存在則跳過，跨平臺：POSIX 上退化為普通符號連結）。
function linkSandboxPlaywright(sandboxDir, root, notes) {
  if (!sandboxDir || !root) return;
  const byName = new Map();
  for (const dir of nodeProjectDirs(root)) {
    for (const name of ['playwright', '@playwright/test']) {
      if (byName.has(name)) continue;
      const src = path.join(dir, 'node_modules', ...name.split('/'));
      try {
        if (fs.statSync(src).isDirectory()) byName.set(name, src);
      } catch { /* 未安裝 → 下一個候選 */ }
    }
  }
  for (const [name, src] of byName) {
    const dest = path.join(sandboxDir, 'node_modules', ...name.split('/'));
    try {
      fs.lstatSync(dest);
      continue; // 已有（上一輪 run 建過 / 使用者自建）→ 不動
    } catch { /* 不存在 → 建 */ }
    try {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.symlinkSync(src, dest, 'junction');
    } catch (e) {
      notes?.push(`沙箱包解析橋接失敗（${name} → ${src}）：${String(e?.message || e).slice(0, 120)}`);
    }
  }
}
// 「playwright test」命令形態：npx playwright test / playwright test / node …/playwright/cli.js test /
// node …/@playwright/test/cli.js test 都算（.cmd shim 不在 PATH 時走 cli.js 是正當路徑）。
// node 自管指令碼（fake-pw.mjs 之類）不算——那是繞開證據注入的掛名。
export const PLAYWRIGHT_TEST_RE =
  /\bplaywright(?:\.cmd)?\s+test\b|\bplaywright[\/\\](?:cli\.js|test[\/\\]cli\.js)\s+test\b/;

function firstExistingConfig(dir) {
  for (const name of CONFIG_NAMES) {
    const p = path.join(dir, name);
    try {
      if (fs.statSync(p).isFile()) return p;
    } catch {
      /* 不存在 → 下一個 */
    }
  }
  return null;
}

// 從命令裡摳出 cd 目標目錄（playwright 的 cwd 可能不是專案根：如 "cd frontend && npx playwright test"）
function cdDirsFromCommand(command, root) {
  const out = [];
  const re = /(?:^|[&;|(])\s*cd\s+("[^"]+"|'[^']+'|[^\s&;|]+)/g;
  let m;
  while ((m = re.exec(String(command || '')))) {
    const raw = m[1].replace(/^["']|["']$/g, '');
    out.push(path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(root, raw));
  }
  return out;
}

// 從 --config=<path> / --config <path> 摳出配置路徑；start/end 圈住值本身（含引號）便於原位回寫
function configRefFromCommand(command) {
  const s = String(command || '');
  let m = /--config=(?:"([^"]+)"|'([^']+)'|([^\s&;|]+))/.exec(s);
  if (m) {
    const raw = m[1] || m[2] || m[3];
    const quoted = m[1] != null || m[2] != null;
    const start = m.index + '--config='.length;
    return { raw, start, end: start + raw.length + (quoted ? 2 : 0) };
  }
  m = /--config\s+(?:"([^"]+)"|'([^']+)'|([^\s&;|]+))/.exec(s);
  if (m) {
    const raw = m[1] || m[2] || m[3];
    const quoted = m[1] != null || m[2] != null;
    return { raw, start: m.index + m[0].length - raw.length - (quoted ? 2 : 0), end: m.index + m[0].length };
  }
  return null;
}

// playwright 快取裡的 ffmpeg（video 錄製依賴，二進位制不隨 npm 包分發）。
// 缺失時強制 video:'on' 會讓每條用例直接報錯——所以先探測，缺了就自動降級 video=off（trace/截圖仍在）。
function ffmpegAvailable({ root, command, baseDir }) {
  // monorepo 佈局：playwright-core 在 frontend/ 等一層子專案裡，從根向上走永遠夠不到 —— 子專案目錄也進候選
  const candidates = [root, ...nodeProjectDirs(root), ...cdDirsFromCommand(command, root), ...(baseDir ? [baseDir] : [])];
  let revision = null;
  outer: for (const start of candidates) {
    let dir = path.resolve(start);
    for (let i = 0; i < 5 && dir; i++, dir = path.dirname(dir)) {
      const bj = path.join(dir, 'node_modules', 'playwright-core', 'browsers.json');
      try {
        if (!fs.statSync(bj).isFile()) continue;
        const data = JSON.parse(fs.readFileSync(bj, 'utf8'));
        const ff = (data.browsers || []).find((b) => b && b.name === 'ffmpeg');
        if (ff?.revision != null) {
          revision = String(ff.revision);
          break outer;
        }
      } catch {
        /* 換下一個候選 */
      }
    }
  }
  if (!revision) return { available: false, reason: '未找到 playwright-core/browsers.json，無法確認 ffmpeg 版本' };
  let cacheDir;
  if (process.env.PLAYWRIGHT_BROWSERS_PATH) cacheDir = process.env.PLAYWRIGHT_BROWSERS_PATH;
  else if (process.platform === 'win32') cacheDir = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'ms-playwright');
  else if (process.platform === 'darwin') cacheDir = path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright');
  else cacheDir = path.join(os.homedir(), '.cache', 'ms-playwright');
  const binNames = process.platform === 'win32' ? ['ffmpeg-win64.exe'] : process.platform === 'darwin' ? ['ffmpeg-mac'] : ['ffmpeg-linux'];
  for (const bin of binNames) {
    const p = path.join(cacheDir, `ffmpeg-${revision}`, bin);
    try {
      if (fs.statSync(p).isFile()) return { available: true, path: p };
    } catch {
      /* 不存在 → 下一個 */
    }
  }
  return {
    available: false,
    reason: `playwright 快取缺 ffmpeg（${posix(path.join(cacheDir, `ffmpeg-${revision}`))}）——受限網路不要 playwright install，按 SKILL 用 @ffmpeg-installer 補或降級 evidence=trace`,
  };
}

// 證據 wrapper config：強制 video/自動截圖的唯一手段（它們沒有 CLI 開關）。
// 只在工具自有領地（沙箱）落檔案，絕不寫入專案樹；與 base config 同目錄，保證 testDir 等
// 相對路徑的解析基準不變。base=null 時給最小 config（testDir 指沙箱）。
function writeEvidenceWrapper({ sandboxDir, baseConfig, videoEnabled }) {
  const targetDir = baseConfig ? path.dirname(baseConfig) : sandboxDir;
  const wrapperPath = path.join(targetDir, WRAPPER_NAME);
  // fail-fast 逾時一併強制：選擇器/導航失敗 5-15 秒內暴露，而不是吃滿 30s 預設——
  // 真實事故：i18n 缺鍵的選擇器等滿 30s 才失敗，一輪除錯貴 6 倍。工具擁有沙箱測試的逾時契約。
  // trace/video 用 retain-on-failure：證據是失敗診斷工具，通過用例不留重播證據（體積與執行時間雙降）。
  const ev =
    videoEnabled
      ? "{ trace: 'retain-on-failure', video: 'retain-on-failure', screenshot: 'on', actionTimeout: 8000, navigationTimeout: 15000 }"
      : "{ trace: 'retain-on-failure', screenshot: 'on', actionTimeout: 8000, navigationTimeout: 15000 }";
  let body;
  if (baseConfig) {
    body = [
      `// TestRoute 證據 wrapper（自動生成，每次 run 覆蓋）：在 ${path.basename(baseConfig)} 基礎上強制開啟證據開關。`,
      `// use 裡 trace/video/screenshot 以本檔案為準；base config 的其餘設定全部保留。刪除本檔案不影響專案。`,
      `import base from './${path.basename(baseConfig)}';`,
      `const EVIDENCE = ${ev};`,
      `const baseObj = base && typeof base === 'object' ? base : {};`,
      `const merged = { ...baseObj, use: { ...(baseObj.use || {}), ...EVIDENCE } };`,
      `if (Array.isArray(baseObj.projects)) merged.projects = baseObj.projects.map((p) => ({ ...p, use: { ...(p.use || {}), ...EVIDENCE } }));`,
      `export default merged;`,
      '',
    ].join('\n');
  } else {
    body = [
      `// TestRoute 證據 wrapper（自動生成，每次 run 覆蓋）：專案/沙箱沒有 playwright config 時的最小證據配置。`,
      `export default {`,
      `  testDir: '${posix(sandboxDir)}',`,
      `  use: ${ev},`,
      `};`,
      '',
    ].join('\n');
  }
  try {
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(wrapperPath, body, 'utf8');
    return wrapperPath;
  } catch {
    return null; // 目錄只讀等異常 → 呼叫方降級為僅 --trace on 兜底
  }
}

// 把 flag 插進命令中 playwright test 所在段（緊跟子命令之後，而不是整條命令尾部——
// 自定義命令常是 "cd frontend && npx playwright test … && post.mjs" 形態，插尾部會落錯命令）。
function insertFlagAfterTest(command, flag) {
  const m = PLAYWRIGHT_TEST_RE.exec(command);
  return command.slice(0, m.index + m[0].length) + flag + command.slice(m.index + m[0].length);
}

// 自定義 command/config 時 json reporter 可能輸出到任意路徑（如 config 裡覆寫了 reporter.outputFile）——
// 在歸檔目錄與專案根找回本次執行新生成的 playwright JSON 報告。
// 只認 mtime 不早於本次執行開始、內容形如 playwright 報告（stats + suites）的檔案；
// 不跟蹤符號連結（沙箱裡可能有指到 node_modules 的 junction），目錄深度與掃描量設上限。
function findReportCandidates({ root, outDir, startedAt }) {
  const earliest = startedAt ? new Date(startedAt).getTime() - 5000 : 0;
  const SKIP_DIRS = new Set([
    'node_modules', '.git', 'test-results', 'playwright-report', 'artifacts', 'coverage', 'dist', 'build',
  ]);
  const NAME_RE = /(report|results?)\.json$/i;
  const found = [];
  const seen = new Set();
  let budget = 800; // 掃描條目上限，防超大歸檔拖慢執行器
  const visit = (dir, depth) => {
    if (depth > 4 || budget <= 0) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (budget <= 0) return;
      budget--;
      if (e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
      const abs = path.join(dir, e.name);
      const key = abs.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      if (e.isDirectory()) {
        if (!e.isSymbolicLink()) visit(abs, depth + 1);
        continue;
      }
      if (!e.isFile() || !NAME_RE.test(e.name)) continue;
      if (earliest) {
        try {
          if (fs.statSync(abs).mtimeMs < earliest) continue;
        } catch {
          continue;
        }
      }
      found.push(abs);
    }
  };
  const roots = [];
  if (outDir) roots.push(path.resolve(outDir, '..', '..')); // <archive>/runs/<run>/raw → 歸檔根
  roots.push(root);
  for (const r of roots) {
    const key = path.resolve(r).toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      visit(r, 0);
    }
  }
  // 新的在前：本次執行的報告 mtime 最大
  return found
    .map((p) => ({ p, m: fs.statSync(p).mtimeMs }))
    .sort((a, b) => b.m - a.m)
    .map((x) => x.p);
}

export const playwright = {
  id: 'playwright',
  label: '瀏覽器 E2E（Playwright）',
  artifactName: 'playwright-report.json',

  // 證據編排（execute() 在 buildCommand 之前呼叫）：決定 wrapper、補丁命令、探測 ffmpeg。
  // evidence: 'full'（trace+video+screenshot，預設）| 'trace'（video 關，ffmpeg 缺失場景）| 'off'（.testfile 明寫才允許）。
  evidencePlan({ root, outDir, command = '', evidence = 'full', retries = 0 }) {
    const notes = [];
    const plan = { level: evidence, wrapperPath: null, videoEnabled: false, notes };
    if (evidence === 'off') {
      notes.push('證據鏈已被顯式關閉（evidence=off，理由見 run 記錄 evidenceReason）——本 run 不產生 trace/video/截圖產物。');
      // JSON 報告與證據檔位無關（結果入賬靠它）：off 也要有，否則跑完整輪才發現報告缺失。
      // 預設命令（command 空）直接交 buildCommand 組裝——insertFlagAfterTest 對空命令找不到 playwright test 段會炸
      if (!command.trim()) {
        plan.command = '';
        return plan;
      }
      plan.command = /(^|\s)--reporter(\s|=)/.test(command) ? command : insertFlagAfterTest(command, ' --reporter=json');
      return plan;
    }
    // outDir = <歸檔>/runs/<run>/raw → 往上三層才是歸檔根（sandbox 與 runs 平級）
    const archiveRoot = outDir ? path.resolve(outDir, '..', '..', '..') : null;
    const sandboxDir = archiveRoot ? path.join(archiveRoot, 'sandbox') : null;
    linkSandboxPlaywright(sandboxDir, root, notes);

    const isDefault = !command.trim();
    const isPwTest = PLAYWRIGHT_TEST_RE.test(command);
    if (!isDefault && !isPwTest) {
      // 非 playwright test 命令（自管指令碼）不注入——證據由指令碼自行落 TESTROUTE_ARTIFACTS_DIR
      plan.command = command;
      return plan;
    }

    // base config：命令裡的 --config 優先，其次沙箱 config；專案樹的 config 只發現不寫入
    let baseConfig = null;
    let baseInsideSandbox = false;
    const cfgRef = configRefFromCommand(command);
    const resolveRaw = (raw) => {
      // 命令裡的路徑常是正斜槓形態（shell 相容寫法），統一 normalize 成本機分隔符再比對
      if (path.isAbsolute(raw)) return fs.existsSync(raw) ? path.normalize(raw) : null;
      for (const dir of [...cdDirsFromCommand(command, root), root]) {
        const p = path.resolve(dir, raw);
        if (fs.existsSync(p)) return p;
      }
      return null;
    };
    if (cfgRef) {
      const resolved = resolveRaw(cfgRef.raw);
      if (resolved) {
        baseConfig = resolved;
        baseInsideSandbox = !!(sandboxDir && resolved.toLowerCase().startsWith(sandboxDir.toLowerCase() + path.sep));
      } else {
        notes.push(`命令裡的 --config=${cfgRef.raw} 不存在，按無 base config 處理。`);
      }
    } else if (sandboxDir) {
      baseConfig = firstExistingConfig(sandboxDir);
      baseInsideSandbox = !!baseConfig;
    }
    if (!baseConfig) {
      const cwdDir = cdDirsFromCommand(command, root)[0] || root;
      const cwdCfg = command.trim() ? firstExistingConfig(cwdDir) : null;
      const rootCfg = firstExistingConfig(root);
      baseConfig = cwdCfg || rootCfg || null; // 只用於提示；專案樹 config 不注入（見下）
    }

    const canInject = sandboxDir && (!baseConfig || (baseInsideSandbox && !TS_CONFIG_RE.test(baseConfig)));
    if (baseConfig && !baseInsideSandbox) {
      notes.push(
        `檢測到專案自有 playwright config（${posix(path.relative(root, baseConfig) || baseConfig)}）——工具不寫入專案樹，video/自動截圖無法注入；` +
          `trace 已由 --trace on 兜底。要全量證據請在沙箱自建 playwright.config.mjs（SKILL 證據規範）。`
      );
    } else if (baseConfig && TS_CONFIG_RE.test(baseConfig)) {
      notes.push(`沙箱 playwright config 是 TypeScript（${path.basename(baseConfig)}），node 無法靜態 import 做證據注入——trace 由 --trace on 兜底，video/截圖請在 config 裡開 use。`);
    }
    if (canInject) {
      if (evidence === 'full') {
        const ff = ffmpegAvailable({ root, command, baseDir: baseConfig ? path.dirname(baseConfig) : sandboxDir });
        plan.videoEnabled = ff.available;
        if (!ff.available) notes.push(`video 證據自動降級關閉：${ff.reason}`);
      } else if (evidence === 'trace') {
        plan.videoEnabled = false;
        notes.push('evidence=trace：video 關閉（理由見 evidenceReason），trace + 截圖照常強制。');
      }
      plan.wrapperPath = writeEvidenceWrapper({ sandboxDir, baseConfig, videoEnabled: plan.videoEnabled });
      if (!plan.wrapperPath) notes.push('證據 wrapper config 寫入失敗（目錄只讀？）——回退為僅 --trace on 兜底。');
    }

    if (isDefault) {
      plan.command = '';
      return plan; // 預設命令由 buildCommand 組裝（含 --config=wrapper）
    }
    let patched = command;
    if (plan.wrapperPath) {
      const ref = configRefFromCommand(patched);
      if (ref) {
        // 原地替換也要帶引號：歸檔路徑常含空格（如 "testing test"），裸路徑會把命令切斷、證據注入靜默失效
        patched = patched.slice(0, ref.start) + `"${posix(plan.wrapperPath)}"` + patched.slice(ref.end);
      } else {
        patched = insertFlagAfterTest(patched, ` --config="${posix(plan.wrapperPath)}"`);
      }
    }
    if (!/(^|\s)--trace(\s|=)/.test(patched)) patched = insertFlagAfterTest(patched, ' --trace retain-on-failure');
    if (!/(^|\s)--output(\s|=)/.test(patched) && outDir) {
      patched = insertFlagAfterTest(patched, ` --output="${posix(path.join(outDir, 'artifacts'))}"`);
    }
    // JSON 報告入賬（逐用例/證據/覆蓋全從報告解析）缺不得：自定義命令沒寫 --reporter 就補上，
    // 帶了非 json 的 --reporter 由 run_tests 啟動前預檢秒拒（見 tools.js）——不等跑完整輪才發現
    if (!/(^|\s)--reporter(\s|=)/.test(patched)) patched = insertFlagAfterTest(patched, ' --reporter=json');
    // 原生 --retries：flaky 只重跑失敗用例（flaky 標記由報告提供，pwjson 已解析）
    if (retries > 0 && !/(^|\s)--retries(\s|=)/.test(patched)) patched = insertFlagAfterTest(patched, ` --retries=${retries}`);
    plan.command = patched;
    return plan;
  },

  buildCommand({ paths, outFile, command, evidence = 'full', plan = null, retries = 0 }) {
    if (command) return command; // 自定義命令已在 evidencePlan() 補丁（--config 指向證據 wrapper + --trace on + --output + --reporter=json + --retries）
    const p = (paths || []).length ? ' ' + paths.join(' ') : '';
    const off = evidence === 'off';
    const out = !off && outFile ? ` --output="${path.dirname(outFile).split(path.sep).join('/')}/artifacts"` : '';
    const trace = off ? '' : ' --trace retain-on-failure';
    const cfg = !off && plan?.wrapperPath ? ` --config="${posix(plan.wrapperPath)}"` : '';
    // 原生 --retries 只重跑失敗用例（flaky 由報告標記、pwjson 已解析），取代昂貴的整輪第二跑
    const retry = retries > 0 && !off ? ` --retries=${retries}` : '';
    return `npx --no-install playwright test${p} --reporter=json${trace}${out}${cfg}${retry}`;
  },

  parse({ root, outFile, proc, startedAt, outDir }) {
    let text = outFile && fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8') : null;
    let warnings = [];
    if (!text) {
      // 自定義 command 時 json 可能直接打到 stdout
      const out = String(proc.stdout || '').trim();
      if (out.startsWith('{')) {
        text = out;
        warnings.push('報告取自 stdout（建議用預設執行方式，報告寫入 runs/<phase>/raw/）');
      }
    }
    if (!text) {
      // 覆蓋 command/config 時報告常被寫到別處——找回本次執行的報告照常解析，不丟用例級結果，
      // 否則只能按 exit code 判定，報告裡 0過/0敗/0跳 會被誤讀成"沒跑測試"
      const shown = (p) => {
        const rel = path.relative(root, p).split(path.sep).join('/');
        return rel && !rel.startsWith('..') ? rel : p;
      };
      for (const cand of findReportCandidates({ root, outDir, startedAt })) {
        let t = null;
        try {
          t = fs.readFileSync(cand, 'utf8');
        } catch {
          continue;
        }
        if (!/^\s*\{/.test(t)) continue;
        let probe;
        try {
          probe = JSON.parse(t);
        } catch {
          continue;
        }
        // 必須形如 playwright JSON 報告（stats + suites），避免誤吃歸檔裡其他執行器的 result.json
        if (!probe || typeof probe !== 'object' || !probe.stats || !Array.isArray(probe.suites)) continue;
        const parsed = parsePlaywrightJson(t, root);
        if (parsed.parseStatus === 'parsed' && parsed.summary.total > 0) {
          return {
            ...parsed,
            artifacts: [...parsed.artifacts, { kind: 'json', path: cand }],
            warnings: [
              ...parsed.warnings,
              `JSON 報告不在預期位置（${outFile}），已從 ${shown(cand)} 找回並解析。自定義 command 時請保留 --reporter=json 並設 PLAYWRIGHT_JSON_OUTPUT_DIR/NAME（config 內勿覆寫 outputFile），讓報告落進 runs/<phase>/raw/。`,
            ],
          };
        }
      }
    }
    if (!text) {
      return {
        suites: [],
        summary: emptySummary(),
        parseStatus: 'exit-code-only',
        artifacts: [],
        warnings: [
          `未找到 Playwright JSON 報告（${outFile}，含歸檔目錄/專案根回退掃描）。若覆蓋了 command，請保留 --reporter=json 並設定 PLAYWRIGHT_JSON_OUTPUT_NAME，或直接讓階段用預設命令。`,
          ...(proc.exitCode === 0 ? [] : ['exitCode 非 0 但無報告可解析']),
        ],
      };
    }
    const parsed = parsePlaywrightJson(text, root);
    return {
      ...parsed,
      artifacts: [
        ...(outFile && fs.existsSync(outFile) ? [{ kind: 'json', path: outFile }] : []),
        ...parsed.artifacts,
      ],
      warnings: [...warnings, ...parsed.warnings],
    };
  },
};

// 證據規範 lint（軟約束，只警告不攔）：證據開關由工具的 evidencePlan 強制注入（trace 命令列兜底、
// video/自動截圖由 wrapper config 注入），但用例檔頭的 test.use 仍是手工復現時的自證寫法，
// page.screenshot 逐步截圖只能由用例自身提供——缺失時通過 lint 提醒補齊。
// 逐步截圖要求限縮到含 @flow 用例的檔案（報告圖文主體）；非流程用例終態自動截圖即可（測試也更快）。
const SPEC_FILE_RE = /\.(mjs|cjs|js|jsx|ts|tsx|mts|cts)$/i;

export function lintSpecs({ root, paths = [] } = {}) {
  const warnings = [];
  const files = (paths || [])
    .map((p) => path.resolve(root, p))
    .filter((f) => {
      if (!SPEC_FILE_RE.test(f)) return false;
      try {
        return fs.statSync(f).isFile();
      } catch {
        return false;
      }
    })
    .slice(0, 20);
  for (const f of files) {
    let text = '';
    try {
      text = fs.readFileSync(f, 'utf8');
    } catch {
      continue;
    }
    const rel = path.relative(root, f).split(path.sep).join('/');
    if (!/test\.use\s*\(/.test(text)) {
      warnings.push(
        `[證據規範] ${rel}: 檔頭缺少 test.use({ trace: 'retain-on-failure', video: 'retain-on-failure', screenshot: 'on' })——工具已注入證據 config，但手工復現（不經 testroute）時靠用例自證；逐步截圖見下條`
      );
    }
    if (FLOW_TAG_RE.test(text)) {
      // v0.8.1（使用者修訂）：@flow 的 trace/video 是報告資產（點擊過程要能重放），恒錄——
      // 全綠收尾的報告也要有完整流程重放，靠用例檔頭 test.use 覆蓋 config 的 retain-on-failure
      if (!/(trace|video)\s*:\s*['"]on['"]/.test(text)) {
        warnings.push(
          `[證據規範] ${rel}: 含 @flow 流程用例但檔頭未恒錄重播證據——請加 test.use({ trace: 'on', video: 'on' })（@flow 的 trace/video 是報告資產，全綠也要能重放點擊過程；非 @flow 用例維持 config 的 retain-on-failure）`
        );
      }
      if (!/screenshot\s*\(/.test(text)) {
        warnings.push(
          `[證據規範] ${rel}: 含 @flow 流程用例但未包含 page.screenshot() 逐步截圖——每個關鍵步驟後呼叫 page.screenshot({ path: process.env.TESTROUTE_ARTIFACTS_DIR + '/NN-步驟名.png' })，NN 遞增、名稱語義化（非流程用例終態自動截圖即可）`
        );
      }
    }
  }
  return warnings;
}

// @flow:<id> 流程標籤（與 route.js 流程對賬同一把尺：用例標題末尾標記，如 "註冊登入主流程 @flow:auth"）
const FLOW_TAG_RE = /@flow:([^\s›]+)/;

// 證據門禁核對（run 結束後）：按解析出的用例附件核對證據是否真的落地，缺了就在 run warnings 裡點名。
// 只警告不改 pass/fail：證據缺失是工具/環境問題，不該把被測系統的結論染紅，但必須無處可藏。
// 證據哲學（v0.8.1，使用者修訂）：**報告與復現是資產，其餘證據是耗材**——
//   截圖逐用例要求（報告圖文本體，量小且自包含進 report/assets）；
//   **@flow 流程用例的 trace/video 恒錄**（報告資產：點擊過程全綠也要能重放——真實教訓：全綠收尾輪
//   retain-on-failure 零重播證據，帶證據的舊輪又被 retention 修剪，報告淪為無圖可看的純文字）；
//   非 @flow 用例維持 retain-on-failure（trace 對失敗用例；通過不留重播證據）。
// 瀏覽器未啟動（launch 階段就失敗）的用例物理上產不出截圖——計入截圖門禁分母會把環境問題偽裝成
// 「證據門禁未達標」，誤導維護者去查 wrapper 注入（真實誤報：compatibility-01/02 四用例全敗於
// `browserType.launch: Executable doesn't exist`（bundled chromium 版本漂移），截圖 0/4 觸發
// [懷疑·證據門禁未達標]）。豁免此類用例並點名，環境問題按失敗歸因處理（v0.8.7）。
const LAUNCH_FAIL_RE = /browserType\.launch:|Executable doesn't exist/;

export function verifyEvidenceGate({ suites = [], level = 'full', videoEnabled = true } = {}) {
  const cases = (suites || []).flatMap((s) => s.cases || []).filter((c) => c.status !== 'skipped');
  const total = cases.length;
  const launchFailed = cases.filter((c) => c.status === 'failed' && LAUNCH_FAIL_RE.test(String(c.message || '')));
  const screenshotPool = launchFailed.length ? cases.filter((c) => !launchFailed.includes(c)) : cases;
  const count = (kind, pool = cases) => pool.filter((c) => (c.attachments || []).some((a) => a.kind === kind)).length;
  const failedCases = cases.filter((c) => c.status === 'failed');
  const flowCases = cases.filter((c) => FLOW_TAG_RE.test(String(c.name || '')));
  // trace 期望池 = @flow（恒錄）∪ 失敗（retain-on-failure）——去重（失敗的 @flow 只算一次）
  const tracePool = [...new Map([...flowCases, ...failedCases].map((c) => [c.id || c.name, c])).values()];
  const expectTrace = level !== 'off' && tracePool.length > 0;
  const expectVideo = level === 'full' && videoEnabled && flowCases.length > 0;
  const warnings = [];
  if (launchFailed.length) {
    warnings.push(
      `[證據門禁] ${launchFailed.length} 條用例瀏覽器未啟動（launch 失敗）——截圖門禁對其豁免（物理上產不出截圖），這是環境/命令問題（如 bundled 瀏覽器未安裝），按失敗歸因處理；瀏覽器優先順序見 docs/phases/browser-e2e.md §2（系統 channel 優先）`
    );
  }
  const expectations = [
    {
      kind: 'trace',
      label: 'trace.zip',
      required: expectTrace,
      pool: tracePool,
      hint: 'trace 對 @flow 用例恒錄（報告重播資產）、對非 @flow 失敗用例要求（retain-on-failure）——--trace 應由工具注入命令 + @flow 檔頭 test.use({ trace: "on" })；被自定義命令覆蓋時請恢復',
    },
    {
      kind: 'screenshot',
      label: '截圖',
      required: screenshotPool.length > 0,
      pool: screenshotPool,
      hint: '自動截圖由證據 wrapper 的 use.screenshot=on 提供；@flow 流程用例的逐步截圖須用例內 page.screenshot（落 TESTROUTE_ARTIFACTS_DIR）',
    },
    {
      kind: 'video',
      label: 'video.webm',
      required: expectVideo,
      pool: flowCases,
      hint: 'video 對 @flow 流程級用例恒錄（報告重播資產，全綠也要有）——@flow 檔頭 test.use({ video: "on" }) 覆蓋 config 的 retain-on-failure；ffmpeg 缺失時工具會自動降級並留 notes',
    },
  ];
  const missing = [];
  for (const e of expectations) {
    if (!e.required) continue;
    const present = count(e.kind, e.pool);
    if (present < e.pool.length) {
      missing.push({ kind: e.kind, present, total: e.pool.length, hint: e.hint });
      warnings.push(`[證據門禁] ${e.label}僅 ${present}/${e.pool.length} 條用例有——${e.hint}`);
    }
  }
  return {
    level,
    videoEnabled: expectVideo,
    total,
    flowCases: flowCases.length,
    failedCases: failedCases.length,
    trace: { present: count('trace'), required: expectTrace },
    screenshot: { present: count('screenshot', screenshotPool), required: screenshotPool.length > 0 },
    video: { present: count('video'), required: expectVideo },
    videoFlow: { present: count('video', flowCases), required: expectVideo ? flowCases.length : 0 },
    missing, // 結構化缺口清單（tools.js 鏡像進路線、報告點名用；空陣列 = 無缺口）
    compliant: total > 0 && missing.length === 0,
    warnings,
  };
}
