// 專案地圖掃描：給 LLM 規劃路線用的壓縮摘要（不回傳原始碼內容，控制上下文預算）。
import path from 'node:path';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { toPosix } from './paths.js';
import { scanApiSurface } from './apimap.js';
import { inspectTestfile } from './testfile.js';

export const IGNORE_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', '.venv', 'venv', 'env',
  '__pycache__', '.idea', '.vscode', 'coverage', 'target', 'vendor',
  '.next', '.nuxt', '.pytest_cache', '.mypy_cache', 'site-packages', '.tox',
]);

export const SOURCE_EXTS = new Set([
  '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.vue', '.svelte',
  '.py', '.go', '.java', '.kt', '.cs', '.rb', '.php',
]);

export function looksLikeTestFile(relPath) {
  const segs = relPath.split('/');
  const base = segs[segs.length - 1];
  if (/\.(test|spec)\.[cm]?[jt]sx?$/i.test(base)) return true;
  if (/^(test|spec)_[^/]*\.py$|[^/]*_(test|spec)\.py$|^conftest\.py$/i.test(base)) return true;
  if (/_(test|spec)\.go$|_test\.rs$/i.test(base)) return true;
  if (/(Test|Tests|IT)\.(java|kt)$/i.test(base)) return true;
  // 位於 tests / test / __tests__ / spec(s) 目錄中的任何檔案
  for (let i = 0; i < segs.length - 1; i++) {
    if (/^(tests?|__tests__|specs?)$/i.test(segs[i])) return true;
  }
  return false;
}

function tryCmd(cmd, args) {
  try {
    const r = spawnSync(`${cmd} ${args.join(' ')}`, {
      timeout: 6000,
      shell: process.platform === 'win32',
      encoding: 'utf8',
      windowsHide: true,
    });
    if (r.status === 0) {
      return { available: true, version: String(r.stdout || '').split(/\r?\n/)[0].slice(0, 60) };
    }
    return { available: false };
  } catch {
    return { available: false };
  }
}

function walk(root, cb, { maxFiles = 8000, maxDepth = 12 } = {}) {
  let count = 0;
  const visit = (dir, depth) => {
    if (depth > maxDepth || count >= maxFiles) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (count >= maxFiles) return;
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (IGNORE_DIRS.has(e.name) || e.name.startsWith('.') && e.name !== '.github') continue;
        visit(abs, depth + 1);
      } else if (e.isFile()) {
        count++;
        cb(toPosix(path.relative(root, abs)), abs);
      }
    }
  };
  visit(root, 0);
  return count;
}

// 供 apimap 等模組複用：列出專案內全部檔案（相對 posix 路徑）
export function listProjectFiles(root, { maxFiles = 8000 } = {}) {
  const files = [];
  walk(root, (rel) => files.push(rel), { maxFiles });
  return files;
}

function readPkgJson(root) {
  const p = path.join(root, 'package.json');
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

function readTextIfExists(p) {
  try {
    return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
  } catch {
    return '';
  }
}

function detectTestFrameworks(root, pkg) {
  const found = new Set();
  const deps = { ...(pkg?.dependencies || {}), ...(pkg?.devDependencies || {}) };
  for (const fw of ['vitest', 'jest', 'mocha', '@playwright/test', 'cypress', '@vue/test-utils']) {
    if (deps[fw]) found.add(fw.replace(/^@/, '').replace('/', ':'));
  }
  const pyText =
    readTextIfExists(path.join(root, 'requirements.txt')) +
    readTextIfExists(path.join(root, 'pyproject.toml')) +
    readTextIfExists(path.join(root, 'setup.py'));
  if (/pytest/i.test(pyText)) found.add('pytest');
  if (fs.existsSync(path.join(root, 'go.mod'))) found.add('go-test');
  if (fs.existsSync(path.join(root, 'Cargo.toml'))) found.add('cargo-test');
  return [...found];
}

function detectPackageManager(root) {
  if (fs.existsSync(path.join(root, 'pnpm-lock.yaml'))) return 'pnpm';
  if (fs.existsSync(path.join(root, 'yarn.lock'))) return 'yarn';
  if (fs.existsSync(path.join(root, 'package-lock.json'))) return 'npm';
  if (fs.existsSync(path.join(root, 'bun.lockb'))) return 'bun';
  return null;
}

// 前端訊號：決定是否建議開啟 browser-e2e（寫 specials）。dep/構建器/框架檔案/元件副檔名任一命中即算。
// pkg/files 預設時自行探測（browserE2eSuggested 等呼叫方手上沒有現成掃描結果）。
export function detectFrontend(root, pkg, files) {
  const signals = [];
  pkg = pkg === undefined ? readPkgJson(root) : pkg;
  if (!Array.isArray(files)) {
    files = [];
    walk(root, (rel) => files.push(rel));
  }
  const deps = { ...(pkg?.dependencies || {}), ...(pkg?.devDependencies || {}) };
  for (const key of ['react', 'vue', 'svelte', '@angular/core', 'next', 'nuxt', 'preact', 'solid-js']) {
    if (deps[key]) signals.push(`dep:${key}`);
  }
  for (const key of ['vite', 'webpack', '@vue/cli-service', '@angular-devkit/build-angular', 'rollup', 'esbuild']) {
    if (deps[key]) signals.push(`bundler:${key}`);
  }
  for (const f of ['index.html', 'vite.config.js', 'vite.config.ts', 'webpack.config.js', 'next.config.js', 'nuxt.config.ts', 'angular.json']) {
    if (files.includes(f)) signals.push(`file:${f}`);
  }
  // 子目錄裡的頁面入口也算前端訊號（如 public/index.html 靜態頁）
  const htmlIndex = files.find((f) => /^(public|src|app|pages|static|www)\/index\.html$/i.test(f));
  if (htmlIndex) signals.push(`file:${htmlIndex}`);
  const uiFiles = files.filter((f) => /\.(tsx|jsx|vue|svelte)$/i.test(f)).slice(0, 5);
  if (uiFiles.length) signals.push(`files:${uiFiles.join(', ')}`);
  return { detected: signals.length > 0, signals: signals.slice(0, 12) };
}

// Node 專案定位：根目錄本身，其次一層子目錄裡的 package.json / node_modules（monorepo /
// 前端子專案佈局，如 FastAPI 後端在根、frontend/ 持有 package.json）。只下一層，不做全樹掃描。
export function nodeProjectDirs(root) {
  const dirs = [];
  if (fs.existsSync(path.join(root, 'package.json')) || fs.existsSync(path.join(root, 'node_modules'))) dirs.push(root);
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return dirs; // 根都讀不了 → 只有根候選
  }
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith('.') || e.name === 'node_modules') continue;
    const child = path.join(root, e.name);
    if (fs.existsSync(path.join(child, 'package.json')) || fs.existsSync(path.join(child, 'node_modules'))) dirs.push(child);
  }
  return dirs;
}

// 從專案 node_modules 讀 playwright 系包版本（復現指南與依賴臺賬用；讀不到返回 null）。
// 依次看根與一層子專案目錄（monorepo 佈局 playwright 常裝在 frontend/ 等子目錄）。
export function playwrightVersionFromNodeModules(root) {
  for (const dir of nodeProjectDirs(root)) {
    for (const name of ['playwright', 'playwright-core', '@playwright/test']) {
      try {
        const pkgPath = path.join(dir, 'node_modules', ...name.split('/'), 'package.json');
        const v = JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version;
        if (v) return String(v);
      } catch {}
    }
  }
  return null;
}

// browser-e2e 可行性：專案宣告瞭 playwright 或本機 npx 可跑；儘量帶上版本號
function detectPlaywright(root, pkg) {
  const deps = { ...(pkg?.dependencies || {}), ...(pkg?.devDependencies || {}) };
  if (deps['playwright'] || deps['@playwright/test'] || deps['playwright-core']) {
    const version = playwrightVersionFromNodeModules(root);
    return { available: true, via: 'package.json', ...(version ? { version } : {}) };
  }
  const probe = tryCmd('npx', ['--no-install', 'playwright', '--version']);
  const version = probe.available ? probe.version || null : playwrightVersionFromNodeModules(root);
  return { available: probe.available, via: probe.available ? 'npx' : null, ...(version ? { version } : {}) };
}

export function scanProject(root) {
  const pkg = readPkgJson(root);
  const files = [];
  const total = walk(root, (rel) => files.push(rel));

  const extHist = {};
  const testFiles = [];
  const sourceFiles = [];
  for (const rel of files) {
    const ext = path.extname(rel).toLowerCase();
    if (ext) extHist[ext] = (extHist[ext] || 0) + 1;
    if (looksLikeTestFile(rel)) testFiles.push(rel);
    else if (SOURCE_EXTS.has(ext)) sourceFiles.push(rel);
  }

  // 測試分佈：按頂層目錄聚組
  const byDir = {};
  for (const rel of testFiles) {
    const top = rel.includes('/') ? rel.split('/')[0] : '.';
    byDir[top] = byDir[top] || { dir: top, count: 0, samples: [] };
    byDir[top].count++;
    if (byDir[top].samples.length < 5) byDir[top].samples.push(rel);
  }

  // 原始碼分佈
  const srcByDir = {};
  for (const rel of sourceFiles) {
    const top = rel.includes('/') ? rel.split('/')[0] : '.';
    srcByDir[top] = (srcByDir[top] || 0) + 1;
  }

  const manifests = {
    packageJson: !!pkg,
    pyproject: fs.existsSync(path.join(root, 'pyproject.toml')),
    requirementsTxt: fs.existsSync(path.join(root, 'requirements.txt')),
    goMod: fs.existsSync(path.join(root, 'go.mod')),
    cargoToml: fs.existsSync(path.join(root, 'Cargo.toml')),
    pomXml: fs.existsSync(path.join(root, 'pom.xml')),
    gradle: fs.existsSync(path.join(root, 'build.gradle')) || fs.existsSync(path.join(root, 'build.gradle.kts')),
    csproj: files.filter((f) => f.endsWith('.csproj')).slice(0, 5),
    dockerCompose: fs.existsSync(path.join(root, 'docker-compose.yml')) || fs.existsSync(path.join(root, 'docker-compose.yaml')),
    ci: ['.github/workflows', '.gitlab-ci.yml', '.circleci'].some((p) => fs.existsSync(path.join(root, p))),
  };

  const scripts = {};
  if (pkg?.scripts) {
    for (const [k, v] of Object.entries(pkg.scripts)) {
      if (/test|e2e|smoke|check/i.test(k)) scripts[k] = v;
    }
  }

  let runtime = null;
  if (manifests.packageJson) runtime = 'node';
  else if (manifests.pyproject || manifests.requirementsTxt) runtime = 'python';
  else if (manifests.goMod) runtime = 'go';
  else if (manifests.cargoToml) runtime = 'rust';
  else if (manifests.pomXml || manifests.gradle) runtime = 'java';
  else if (manifests.csproj.length) runtime = 'dotnet';

  const readiness = {
    node: tryCmd('node', ['--version']),
    npm: tryCmd('npm', ['--version']),
    python: tryCmd('python', ['--version']),
    py: tryCmd('py', ['--version']),
    git: tryCmd('git', ['--version']),
    docker: tryCmd('docker', ['--version']),
  };

  const frontend = detectFrontend(root, pkg, files);
  const playwrightReady = detectPlaywright(root, pkg);
  readiness.playwright = playwrightReady;

  // API 端點面盤點：靜態解析路由定義（FastAPI/Flask/Express/Fastify/OpenAPI），
  // 作為路線深度門禁與報告「盤點 vs 實測」覆蓋對照的基準
  let apiSurface = { schemaVersion: 1, total: 0, protectedCount: 0, publicCount: 0, modules: [], endpoints: [], sources: [], scannedFiles: 0 };
  try {
    apiSurface = scanApiSurface(root, files);
  } catch {
    /* 盤點失敗不阻塞掃描，按無 API 處理 */
  }

  // 前端頁面面盤點：頁面/路由清單（Next 約定、pages/views 目錄、靜態 html、路由表絕對路徑），
  // 作為 browser-e2e 頁面覆蓋門禁與報告「頁面覆蓋對照」的基準
  let webSurface = { schemaVersion: 1, total: 0, pages: [], sources: [] };
  if (frontend.detected) {
    try {
      webSurface = scanWebSurface(root, files);
    } catch {
      /* 盤點失敗不阻塞掃描 */
    }
  }

  // 約定資料夾 .testfile/（僅根目錄生效）：有就取用，沒有就不提
  let testfile = null;
  try {
    testfile = inspectTestfile(root);
  } catch {
    /* 檢測失敗不阻塞掃描 */
  }

  const warnings = [];
  if (apiSurface.total > 0 && testFiles.length === 0) {
    warnings.push(`盤點到 ${apiSurface.total} 個 API 端點（${apiSurface.modules.length} 個模組）但專案無測試檔案：全流程路線必須覆蓋功能主流程 + negative + boundary（受保護端點還須 authz），由 save_route 深度門禁強制`);
  }
  if (testfile) {
    warnings.push(`檢測到約定資料夾 .testfile/（${testfile.totalFiles} 個檔案${testfile.truncated ? '，清單截斷' : ''}）：其中資料/配置生成用例時優先取用（只讀，勿改），說明類檔案（readme/要求等）視為使用者的測試要求，規劃路線前必讀`);
  }
  if (total >= 8000) warnings.push(`檔案數達到掃描上限（${total}+），分佈統計為抽樣估計`);
  if (runtime === 'node' && !fs.existsSync(path.join(root, 'node_modules'))) {
    warnings.push('未發現 node_modules，執行測試前可能需要安裝依賴');
  }
  if (runtime === 'python' && !readiness.python.available && !readiness.py.available) {
    warnings.push('未檢測到可用的 python 直譯器');
  }
  if (frontend.detected && !playwrightReady.available) {
    warnings.push('檢測到前端專案但 playwright 不可用：browser-e2e 前用 testroute_provision_deps 安裝 playwright（瀏覽器按「編輯器內建 CDP > 系統 Chrome/Edge > chromium 快取 > 下載（最後）」優先順序獲取，不要自行 npx playwright install）');
  }

  const sortedExt = Object.entries(extHist)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([ext, n]) => ({ ext, count: n }));

  const entryHints = [];
  if (pkg?.main) entryHints.push(pkg.main);
  for (const cand of ['src/index.ts', 'src/index.js', 'src/main.ts', 'src/main.py', 'index.js', 'main.py', 'app.py']) {
    if (fs.existsSync(path.join(root, cand))) entryHints.push(cand);
  }

  return {
    schemaVersion: 1,
    root,
    name: pkg?.name || path.basename(root),
    runtime,
    techStack: {
      runtime,
      packageManager: detectPackageManager(root),
      testFrameworks: detectTestFrameworks(root, pkg),
      buildTool: manifests.gradle ? 'gradle' : manifests.pomXml ? 'maven' : manifests.cargoToml ? 'cargo' : null,
    },
    manifests,
    npmTestScripts: scripts,
    entryHints,
    frontend,
    apiSurface,
    webSurface,
    testfile,
    languageHistogram: sortedExt,
    fileStats: { walked: total, sourceFiles: sourceFiles.length, testFiles: testFiles.length },
    existingTests: {
      total: testFiles.length,
      byDir: Object.values(byDir)
        .sort((a, b) => b.count - a.count)
        .slice(0, 40),
    },
    sourceLayout: Object.entries(srcByDir)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 40)
      .map(([dir, count]) => ({ dir, sourceFileCount: count })),
    readiness,
    warnings,
    scannedAt: new Date().toISOString(),
  };
}

// ---------- 前端頁面面盤點（webSurface）----------
// browser-e2e 頁面覆蓋門禁的基準：「前端有哪些頁面/路由」與「實測訪問過哪些」對照。
// 寧缺勿錯：只認高置信來源（Next.js 頁面約定、pages/views 目錄約定、靜態 html、路由檔案裡的絕對路徑宣告），
// 解析不了就少報——誤報頁面會變成永遠測不到的假覆蓋缺口。
export const WEBSURFACE_MAX_PAGES = 500;

function collapsePageSeg(seg) {
  if (/^\[\.{0,3}[^\]]*\]$/.test(seg)) return '{p}'; // Next.js [id] / [...slug]
  if (/^[:*][\w.-]*$/.test(seg)) return '{p}'; // React/Vue :id / *path
  if (/^\{.+\}$/.test(seg)) return '{p}';
  return seg;
}

// 頁面路徑歸一化（匯出給豁免匹配用）：去 query/hash、引數段摺疊為 {p}，與盤點/上報同一口徑
export function normalizePagePath(rawPath) {
  let p = String(rawPath || '').split(/[?#]/)[0].trim();
  if (!p || !p.startsWith('/')) return null; // 相對路徑段無法獨立定位 → 不要（寧缺勿錯）
  const parts = p.split('/').map(collapsePageSeg).filter((s) => s !== '');
  return '/' + parts.join('/');
}

const APP_PAGE_RE = /(^|\/)app\/(.+)\/page\.[cm]?[jt]sx?$/i;
const PAGES_DIR_RE = /(?:^|\/)(pages|views)\/(.+)\.(tsx|jsx|vue|svelte)$/i;
const HTML_RE = /^(?:(public|static|www)\/)?[^/]*\.html$/i;
const ROUTER_FILE_RE = /(^|\/)(router|routes|app|App|main|Root|Layout)\.[cm]?[jt]sx?$/i;
const ROUTER_INDICATOR_RE = /createBrowserRouter|createWebHistory|createWebHashHistory|<Routes[\s>]|<Route[\s]|new VueRouter|new Router\(|routes\s*:\s*\[/;
const ROUTE_PATH_RE = /\bpath\s*[:=]\s*["'`]([^"'`\n]+)["'`]/g;

export function scanWebSurface(root, relFiles) {
  const pages = new Map();
  let read = 0;
  // pages/views 目錄約定先暫存（defer）：目錄裡的 modal/子元件會被目錄約定誤判成頁面，
  // 等路由表解析完按「是否被路由 import 引用」過濾後再落榜（路由表 ≥3 頁時才過濾）。
  const pagesDirEntries = [];
  const addPage = (rawPath, file, source, defer = false) => {
    const norm = normalizePagePath(rawPath);
    if (!norm || norm === '/*') return;
    if (pages.size >= WEBSURFACE_MAX_PAGES) return;
    if (defer) {
      if (pages.size + pagesDirEntries.length < WEBSURFACE_MAX_PAGES) pagesDirEntries.push({ path: norm, file, source });
      return;
    }
    if (!pages.has(norm)) pages.set(norm, { path: norm, file, source });
  };

  for (const rel of relFiles) {
    // 1) Next.js app 路由約定：app/**/page.tsx（段裡排除 api 與圓括號分組）
    const appM = APP_PAGE_RE.exec(rel);
    if (appM) {
      const segs = appM[2]
        .split('/')
        .filter((s) => s && s !== 'api' && !/^\(.*\)$/.test(s));
      addPage('/' + segs.join('/'), rel, 'next-app-router');
      continue;
    }
    // 2) pages/views 目錄約定（Next pages 路由 / Nuxt / 手寫路由的頁面目錄，目錄深度 ≤ 3）
    const pagesM = PAGES_DIR_RE.exec(rel);
    if (pagesM) {
      const before = rel.slice(0, pagesM.index).split('/').filter(Boolean);
      if (before.length <= 3) {
        const rest = pagesM[2].split('/');
        if (rest.some((s) => s === 'api' || /^_(app|document|layout|error|loader)$/.test(s))) continue;
        const base = rest[rest.length - 1].replace(/\.(tsx|jsx|vue|svelte)$/i, '');
        const segs = [...rest.slice(0, -1), ...(base === 'index' ? [] : [base])];
        addPage('/' + segs.join('/'), rel, `${pagesM[1]}-dir`, true);
      }
      continue;
    }
    // 3) 靜態 html 頁（根目錄 / public|static|www 下）；index.html → /
    const htmlM = HTML_RE.exec(rel);
    if (htmlM) {
      const inPublicDir = /^(public|static|www)$/i.test(htmlM[1] || '');
      const base = (inPublicDir ? rel.replace(/^(public|static|www)\//i, '') : rel).replace(/\.html$/i, '');
      addPage(base === 'index' ? '/' : '/' + base, rel, 'static-html');
      continue;
    }
  }

  // 4) 路由檔案解析（React/Vue 路由表裡的路徑宣告）：只讀候選檔名/router 目錄，讀前先查線索。
  // 巢狀路由的相對子段（react-router: 父 path="/" 內的 path="home"）掛到最近一個已宣告的絕對
  // 父路徑下組合——SPA 手寫路由裡這是常態，只認絕對路徑會把真實頁面漏光。
  let lastAbs = null;
  for (const rel of relFiles) {
    if (read >= 60 || pages.size >= WEBSURFACE_MAX_PAGES) break;
    if (!/\.[cm]?[jt]sx?$/i.test(rel) && !/\.vue$/i.test(rel)) continue;
    if (!/(^|\/)(router|routes)(\/|\.)/i.test(rel) && !ROUTER_FILE_RE.test(rel)) continue;
    try {
      const abs = path.join(root, rel);
      const st = fs.statSync(abs);
      if (st.size > 256 * 1024) continue;
      const content = fs.readFileSync(abs, 'utf8');
      read++;
      if (!ROUTER_INDICATOR_RE.test(content)) continue;
      for (const m of content.matchAll(ROUTE_PATH_RE)) {
        const raw = m[1];
        if (raw.startsWith('/')) {
          addPage(raw, rel, 'router-config');
          const norm = normalizePagePath(raw);
          if (norm) lastAbs = norm;
        } else if (lastAbs) {
          addPage(lastAbs.replace(/\/+$/, '') + '/' + raw, rel, 'router-config');
        }
      }
    } catch {
      /* 讀不了就跳過 */
    }
  }

  // 5) pages/views 目錄條目落榜：路由表已給出 ≥3 個頁面時，目錄約定整體讓位——手寫 SPA 的
  // components/pages/ 目錄裡檔名≠路由（HomePage 的真實路由是 /home），按檔名派生的路徑
  // 只會造出假頁面（真實案例：16 個元件/彈窗被當成頁面，全靠豁免表遮蓋）。
  // 路由表缺失或解析不動（<3 頁）時目錄約定全量保留（Next pages / Nuxt 的檔案即路由）。
  const routerPageCount = [...pages.values()].filter((e) => e.source === 'router-config').length;
  if (routerPageCount < 3) {
    for (const entry of pagesDirEntries) {
      if (!pages.has(entry.path)) pages.set(entry.path, entry);
    }
  }

  const list = [...pages.values()].sort((a, b) => a.path.localeCompare(b.path));
  return {
    schemaVersion: 1,
    total: list.length,
    pages: list,
    sources: [...new Set(list.map((e) => e.source))],
    scannedAt: new Date().toISOString(),
  };
}

// webSurface 資料來源：優先歸檔裡的 project-map.json（scan_project 在歸檔存在時寫入），
// 缺失時對專案根現場掃描兜底。頁面覆蓋門禁與最終報告對照段用它；讀不到返回 null。
export function loadWebSurface(root, archiveDir) {
  try {
    const mapPath = path.join(archiveDir, 'project-map.json');
    if (fs.existsSync(mapPath)) {
      const map = readJsonMap(mapPath);
      if (map?.webSurface && Array.isArray(map.webSurface.pages)) {
        return map.webSurface.total > 0 ? map.webSurface : null; // 已掃描確認無頁面 → null
      }
    }
  } catch {
    /* 地圖缺失/損壞 → 現場掃描 */
  }
  try {
    const relFiles = listProjectFiles(root);
    const surface = scanWebSurface(root, relFiles);
    return surface.total > 0 ? surface : null;
  } catch {
    return null;
  }
}

function readJsonMap(p) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}
