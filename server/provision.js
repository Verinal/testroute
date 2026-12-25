// 依賴安裝臺賬（provision ledger）：TestRoute 為被測專案安裝的任何依賴（如 playwright/chromium）
// 都在這裡記賬 —— 裝之前快照專案狀態（判斷"專案原本就有"），裝之後記錄差量。
// 不做自動解除安裝：最終報告開頭輸出條件化的解除安裝說明塊，解除安裝權留給使用者。
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fail } from './validate.js';
import { readJson, writeJson, nowIso, archivesDir } from './paths.js';
import { playwrightVersionFromNodeModules, nodeProjectDirs } from './detect.js';
import { runCommand } from './run.js';
import { loadRoute } from './route.js';

export const PROVISION_FILE = 'provision.json';
export const PROVISION_SCHEMA_VERSION = 1;

const PLAYWRIGHT_PKGS = ['playwright', 'playwright-core', '@playwright/test'];

// ---------- 狀態探測 ----------

export function detectPackageManager(root) {
  if (fs.existsSync(path.join(root, 'pnpm-lock.yaml'))) return 'pnpm';
  if (fs.existsSync(path.join(root, 'yarn.lock'))) return 'yarn';
  if (fs.existsSync(path.join(root, 'bun.lockb'))) return 'bun';
  if (fs.existsSync(path.join(root, 'package-lock.json'))) return 'npm';
  // 無鎖檔案但有 package.json：按 npm 處理（新專案 / 未提交鎖檔案的專案同樣要能裝依賴）
  if (fs.existsSync(path.join(root, 'package.json'))) return 'npm';
  // 根目錄不是 Node 專案時看一層子專案（monorepo：後端在根、frontend/ 持有 package.json）
  for (const dir of nodeProjectDirs(root)) {
    if (dir !== root && fs.existsSync(path.join(dir, 'package.json'))) return 'npm';
  }
  return null;
}

// 安裝落點：根目錄是 Node 專案就用根；否則用第一個帶 package.json 的一層子目錄（monorepo 佈局）。
export function nodeProjectDir(root) {
  for (const dir of nodeProjectDirs(root)) {
    if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
  }
  return null;
}

export function browsersDir() {
  if (process.env.PLAYWRIGHT_BROWSERS_PATH) return path.resolve(process.env.PLAYWRIGHT_BROWSERS_PATH);
  if (process.platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'ms-playwright');
  }
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright');
  return path.join(os.homedir(), '.cache', 'ms-playwright');
}

function browsersPresent() {
  const dir = browsersDir();
  let names;
  try {
    names = fs.readdirSync(dir).filter((n) => !n.startsWith('.'));
  } catch {
    return false;
  }
  // 只有真正裝完的 chromium 才算數：瀏覽器目錄裡要有 playwright 的 INSTALLATION_COMPLETE 標記。
  // （實測出現過下載中斷殘留的空目錄，按「非點目錄就算有」會誤判快取可用。）
  for (const name of names) {
    if (!/^chromium/i.test(name)) continue;
    try {
      if (fs.existsSync(path.join(dir, name, 'INSTALLATION_COMPLETE'))) return true;
    } catch { /* 忽略不可讀目錄 */ }
  }
  return false;
}

// 系統瀏覽器探測（優先順序第二層）：系統 Chrome/Edge，playwright channel 啟動，零下載。
function detectSystemBrowser() {
  const candidates = [];
  if (process.platform === 'win32') {
    const pf = process.env['ProgramFiles'] || 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const lf = process.env['LocalAppData'] || path.join(os.homedir(), 'AppData', 'Local');
    candidates.push(
      ['chrome', path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe')],
      ['chrome', path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe')],
      ['chrome', path.join(lf, 'Google', 'Chrome', 'Application', 'chrome.exe')],
      ['msedge', path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe')],
      ['msedge', path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe')],
    );
  } else if (process.platform === 'darwin') {
    candidates.push(
      ['chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
      ['msedge', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'],
    );
  } else {
    candidates.push(
      ['chrome', '/usr/bin/google-chrome'],
      ['chrome', '/usr/bin/google-chrome-stable'],
      ['chrome', '/usr/bin/chromium'],
      ['msedge', '/usr/bin/microsoft-edge'],
    );
  }
  for (const [channel, p] of candidates) {
    try {
      if (fs.existsSync(p)) return { channel, path: p };
    } catch { /* 忽略不可讀路徑 */ }
  }
  return null;
}

// 編輯器內建瀏覽器探測（優先順序第一層）：宿主編輯器（Vulcan/VSCode/Cursor/Windsurf…）的內建瀏覽器
// 通過 CDP 附著使用（chromium.connectOverCDP），零下載、不新開瀏覽器程式。
// 端點發現與 builtin-browser MCP 同源：環境變數 BROWSER_MCP_CDP_URL / BROWSER_MCP_USER_DATA_DIR，
// 以及已知宿主 user-data-dir 下的 DevToolsActivePort 檔案。這裡只讀檔案不探活（探活在 browser_probe 裡做，
// 端點失效時探針會按優先順序自動降級到下一層）。
export function detectEditorBrowser() {
  const envUrl = process.env.BROWSER_MCP_CDP_URL;
  if (envUrl && envUrl.trim()) return { endpoint: envUrl.trim(), source: '環境變數 BROWSER_MCP_CDP_URL' };
  const dirs = [];
  if (process.env.BROWSER_MCP_USER_DATA_DIR) dirs.push(process.env.BROWSER_MCP_USER_DATA_DIR);
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  for (const host of ['Vulcan', 'Cursor', 'Code', 'Code - OSS', 'Windsurf']) {
    dirs.push(path.join(appData, host));
  }
  for (const dir of dirs) {
    const file = path.join(dir, 'DevToolsActivePort');
    try {
      if (!fs.existsSync(file)) continue;
      const port = Number(fs.readFileSync(file, 'utf8').split(/\r?\n/)[0]);
      if (Number.isInteger(port) && port > 0) {
        return { endpoint: `http://127.0.0.1:${port}`, source: file };
      }
    } catch { /* 讀不到就跳過 */ }
  }
  return null;
}

function pkgHasPlaywright(root) {
  const found = new Set();
  for (const dir of nodeProjectDirs(root)) {
    const p = path.join(dir, 'package.json');
    if (!fs.existsSync(p)) continue;
    let pkg = null;
    try {
      pkg = JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch {
      continue;
    }
    const deps = { ...(pkg?.dependencies || {}), ...(pkg?.devDependencies || {}) };
    for (const name of PLAYWRIGHT_PKGS) if (deps[name]) found.add(name);
  }
  return [...found];
}

function nodeModulesHasPlaywright(root) {
  const found = new Set();
  for (const dir of nodeProjectDirs(root)) {
    for (const name of PLAYWRIGHT_PKGS) {
      if (fs.existsSync(path.join(dir, 'node_modules', ...name.split('/')))) found.add(name);
    }
  }
  return [...found];
}

// playwright 就緒 = node_modules 可解析包 + 本機有可用瀏覽器。
// 瀏覽器優先順序（與 builtin-browser MCP 一致，逐層降級、不跳級）：
// ① 編輯器內建瀏覽器（CDP 附著）> ② 系統 Chrome/Edge（channel，零下載）> ③ chromium 快取（最後手段）
// > ④ 下載（永遠墊底，本模組絕不主動建議）。
export function checkPlaywrightReady(root) {
  const inModules = nodeModulesHasPlaywright(root);
  const editor = detectEditorBrowser();
  const system = detectSystemBrowser();
  const cache = browsersPresent();
  const browserSource = editor ? 'editor-internal' : system ? 'system-channel' : cache ? 'chromium-cache' : 'none';
  const browserUsable = browserSource !== 'none';
  return {
    ready: inModules.length > 0 && browserUsable,
    packagesInNodeModules: inModules,
    declaredInPackageJson: pkgHasPlaywright(root),
    editorBrowser: editor,
    browsersPresent: cache,
    systemBrowser: system,
    browserSource,
    browsersDir: browsersDir(),
    missing: [
      ...(inModules.length === 0 ? ['playwright npm 包（node_modules 中不可解析）'] : []),
      ...(!browserUsable
        ? ['瀏覽器（編輯器內建 CDP / 系統 Chrome/Edge / chromium 快取三層都未找到；獲取只走 provision_deps 計劃審批，不要自行 npx playwright install）']
        : []),
    ],
  };
}

// ---------- 依賴計劃前置 ----------
// save_route 按路線執行器自動推導「本次測試需要為專案安裝的依賴」，存進 route.provisionPlan，
// 隨批准摘要一次性徵得使用者同意——使用者批准路線=批准依賴計劃；執行中 provision_deps 對計劃內
// 依賴不再發問（preConsented=true）。計劃外依賴（規劃時預見不了的）才允許執行時徵詢。
export function computeProvisionPlan(route, root) {
  const needsPlaywright = (route?.phases || []).some((p) => p.kind !== 'manual' && p.executor === 'playwright');
  if (!needsPlaywright) return [];
  const ready = checkPlaywrightReady(root);
  return [
    {
      id: 'playwright',
      packages: ['playwright'],
      needed: !ready.ready,
      reason: 'browser-e2e 等 playwright 執行器階段生成的瀏覽器用例須在專案內解析 @playwright/test（可進專案 CI 復跑）',
      status: ready.ready
        ? `已就緒（包可解析，瀏覽器來源：${ready.browserSource}），無需安裝`
        : '未就緒：批准路線即同意按 provision_deps 計劃安裝（devDependency 寫入 package.json，PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 不下載瀏覽器，瀏覽器按「編輯器內建 CDP > 系統 Chrome/Edge > chromium 快取 > 下載（永遠最後手段）」優先順序獲取）',
    },
  ];
}

// provision_deps 用：請求的包是否落在已批准路線的 provisionPlan 內（批准摘要已徵得使用者同意）
export function preConsentedByRoute(archiveDir, packages) {
  try {
    const rt = loadRoute(archiveDir);
    const plan = Array.isArray(rt?.provisionPlan) ? rt.provisionPlan : [];
    return (
      rt?.status === 'approved' &&
      plan.some((e) => Array.isArray(e?.packages) && packages.every((p) => e.packages.includes(p)))
    );
  } catch {
    return false; // 無路線 / 未批准 / 損壞 → 一律按計劃外處理
  }
}

function gitPorcelain(root) {
  try {
    const probe = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: root, encoding: 'utf8', shell: false, windowsHide: true });
    if (probe.status !== 0 || String(probe.stdout).trim() !== 'true') return { isRepo: false, lines: [] };
    const status = spawnSync('git', ['status', '--porcelain=v1'], { cwd: root, encoding: 'utf8', shell: false, windowsHide: true, maxBuffer: 10 * 1024 * 1024 });
    if (status.status !== 0) return { isRepo: true, lines: [] };
    return { isRepo: true, lines: String(status.stdout).split(/\r?\n/).filter(Boolean) };
  } catch {
    return { isRepo: false, lines: [] };
  }
}

// finalize 用：對比臺賬快照與當前 git 工作區，找出本次執行期間出現的工作區變化（誠實列示，不自動還原）。
// test-archives/ 下的產物（沙箱/歸檔自身）不算 —— 它們本來就該留在歸檔裡。
export function detectWorkspaceChanges(root, ledger) {
  const now = gitPorcelain(root);
  if (!now.isRepo) return { isRepo: false, changes: [] };
  const before = new Map();
  for (const line of ledger?.preState?.gitStatus || []) {
    before.set(line.slice(3), line.slice(0, 2));
  }
  const archivesPrefix = archivesDir(root).split(path.sep).join('/') + '/';
  const changes = [];
  for (const line of now.lines) {
    const x = line[0];
    const y = line[1];
    let p = line.slice(3);
    const rename = /^[^ ]+ -> (.*)$/.exec(p);
    if (rename) p = rename[1];
    p = p.replace(/^"|"$/g, '');
    const posix = p.split(path.sep).join('/');
    if (posix.startsWith(archivesPrefix)) continue;
    const beforeStatus = before.get(posix);
    if (beforeStatus === x + y || beforeStatus === y + x) continue; // 執行前就已存在的未提交改動
    changes.push({ path: posix, status: x === '?' || y === '?' ? '新增（未跟蹤）' : x + y });
  }
  return { isRepo: true, changes };
}

function capturePreState(root) {
  return {
    capturedAt: nowIso(),
    packageJsonExists: fs.existsSync(path.join(root, 'package.json')),
    packageManager: detectPackageManager(root),
    declaredPlaywright: pkgHasPlaywright(root),
    nodeModulesPlaywright: nodeModulesHasPlaywright(root),
    browsersPresent: browsersPresent(),
    browsersDir: browsersDir(),
    gitStatus: gitPorcelain(root).lines,
  };
}

// ---------- 臺賬讀寫 ----------

export function provisionPath(archiveDir) {
  return path.join(archiveDir, PROVISION_FILE);
}

export function loadProvision(archiveDir) {
  return readJson(provisionPath(archiveDir));
}

function saveProvision(archiveDir, ledger) {
  ledger.updatedAt = nowIso();
  writeJson(provisionPath(archiveDir), ledger);
  return ledger;
}

export function ensureProvision(root, archiveDir) {
  let ledger = loadProvision(archiveDir);
  if (!ledger) {
    ledger = {
      schemaVersion: PROVISION_SCHEMA_VERSION,
      createdAt: nowIso(),
      preState: capturePreState(root),
      installs: [],
      modifications: [],
    };
    saveProvision(archiveDir, ledger);
  }
  return ledger;
}

export function recordModification(root, archiveDir, changes) {
  const ledger = ensureProvision(root, archiveDir);
  for (const c of changes) {
    ledger.modifications.push({
      path: String(c.path).split(path.sep).join('/'),
      kind: c.kind,
      at: nowIso(),
      note: c.note || '',
    });
  }
  saveProvision(archiveDir, ledger);
  return ledger.modifications.length;
}

// ---------- 安裝 ----------

export function buildInstallPlan(root, packages) {
  const manager = detectPackageManager(root);
  if (!manager) {
    return { ok: false, reason: '未發現 package.json / 鎖檔案（根目錄與一層子目錄都沒有），不是 Node.js 專案，無法安裝 npm 包' };
  }
  const projectDir = nodeProjectDir(root) || root;
  const npmPkgs = [...packages];
  const wantsBrowser = npmPkgs.includes('playwright');
  const readiness = checkPlaywrightReady(root);
  const commands = [];
  if (manager === 'npm') commands.push(`npm install -D ${npmPkgs.join(' ')}`);
  else if (manager === 'yarn') commands.push(`yarn add -D ${npmPkgs.join(' ')}`);
  else if (manager === 'pnpm') commands.push(`pnpm add -D ${npmPkgs.join(' ')}`);
  else if (manager === 'bun') commands.push(`bun add -d ${npmPkgs.join(' ')}`);
  // 瀏覽器獲取優先順序：① 編輯器內建瀏覽器（CDP 附著，零下載）> ② 系統 Chrome/Edge（channel，零下載）
  // > ③ chromium 快取（最後手段）> ④ 下載（永遠墊底，僅前三層全無才進計劃，且須使用者 confirm）。
  let browsersInstall = false;
  if (wantsBrowser && readiness.browserSource === 'none') {
    commands.push('npx playwright install chromium');
    browsersInstall = true;
  }
  const browserNote = !wantsBrowser
    ? ''
    : readiness.browserSource === 'editor-internal'
      ? `瀏覽器優先附著編輯器內建瀏覽器（CDP: ${readiness.editorBrowser.endpoint}，來自 ${readiness.editorBrowser.source}）；探針/指令碼用 chromium.connectOverCDP，接不上自動降級系統瀏覽器`
      : readiness.browserSource === 'system-channel'
        ? `瀏覽器複用系統 ${readiness.systemBrowser.channel === 'chrome' ? 'Chrome' : 'Edge'}（channel: ${readiness.systemBrowser.channel}，零下載）；相關配置/用例需以 channel 啟動瀏覽器`
        : readiness.browserSource === 'chromium-cache'
          ? '瀏覽器複用本機已有 chromium 快取（零下載，最後手段）'
          : '本機編輯器內建 CDP、系統 Chrome/Edge、chromium 快取三層均不可用，下載 chromium 屬永遠的最後手段（受限網路下常失敗）；僅此情形才進安裝計劃，且須使用者 confirm';
  return {
    ok: true,
    manager,
    commands,
    packages: npmPkgs,
    browsersInstall,
    // 安裝落點：monorepo 佈局時是一層子目錄（如 frontend/），單包專案是根目錄本身
    cwd: projectDir,
    // 阻止 playwright 包 postinstall 自動下載瀏覽器（下載只允許上面那條顯式命令、且僅最後手段時出現）。
    env: { PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1' },
    notes: [
      'playwright 以 devDependency 寫入專案 package.json（供生成的瀏覽器用例在專案內解析、可進專案 CI 復跑）',
      `安裝執行目錄：${projectDir}` + (path.resolve(projectDir) !== path.resolve(root) ? '（monorepo 子專案，package.json 在子目錄）' : ''),
      'npm 安裝帶 PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1，瀏覽器獲取按「編輯器內建（CDP）> 系統 Chrome/Edge > chromium 快取 > 下載（永遠最後）」優先順序，不隨包下載',
      ...(browserNote ? [browserNote] : []),
    ],
  };
}

// 解除安裝說明塊：順序關鍵 —— 必須先 npx playwright uninstall（此時 playwright 還可解析），再卸 npm 包
export function buildUninstallBlock(root, ledger) {
  if (!ledger || !ledger.installs || ledger.installs.length === 0) {
    const pre = ledger?.preState;
    if (pre?.declaredPlaywright?.length || pre?.nodeModulesPlaywright?.length) {
      return '本次測試**未安裝任何依賴**（playwright 為專案原有，勿按任何解除安裝說明刪除）。';
    }
    return '本次測試未安裝任何依賴。';
  }
  const allPkgs = new Set();
  let browsersInstalled = false;
  for (const inst of ledger.installs) {
    for (const p of inst.packages || []) allPkgs.add(p);
    if (inst.browsersInstall) browsersInstalled = true;
  }
  const manager = ledger.installs.at(-1).manager || detectPackageManager(root) || 'npm';
  const uninstallCmd =
    manager === 'yarn'
      ? `yarn remove ${[...allPkgs].join(' ')}`
      : manager === 'pnpm'
        ? `pnpm remove ${[...allPkgs].join(' ')}`
        : manager === 'bun'
          ? `bun remove ${[...allPkgs].join(' ')}`
          : `npm uninstall ${[...allPkgs].join(' ')}`;
  const lines = ['本次測試為專案安裝了以下依賴（保留在專案中以便復跑與 CI 使用；如不再需要，按順序執行）：', '', '```bash'];
  if (browsersInstalled) {
    lines.push('npx playwright uninstall   # 先刪除瀏覽器二進位制（此時 playwright 仍可解析）');
  }
  lines.push(`${uninstallCmd.padEnd(26)} # 再移除 devDependency（更新 package.json）`);
  lines.push('```');
  if (browsersInstalled) {
    lines.push('');
    lines.push(
      `> 注意：瀏覽器二進位制在使用者級共享快取（\`${browsersDir()}\`），刪除會影響本機其他使用 playwright 的專案。`
    );
  }
  return lines.join('\n');
}

// ---------- 主流程 ----------

export async function provisionDeps(root, archiveDir, { packages = ['playwright'], confirm = false, purpose = '' } = {}) {
  if (!Array.isArray(packages) || packages.length === 0) {
    fail('E_INVALID_ARGS', 'packages 必須是非空 string 陣列（如 ["playwright"]）');
  }
  const ledger = ensureProvision(root, archiveDir);
  const readiness = checkPlaywrightReady(root);
  const wantsBrowser = packages.includes('playwright');
  const pwVersion = playwrightVersionFromNodeModules(root);

  if (wantsBrowser && readiness.ready) {
    const sourceLabel =
      readiness.browserSource === 'editor-internal'
        ? `編輯器內建瀏覽器，CDP 附著（${readiness.editorBrowser.endpoint}）`
        : readiness.browserSource === 'system-channel'
          ? '系統 Chrome/Edge，channel 啟動'
          : 'chromium 快取（最後手段）';
    return {
      status: 'ready',
      via: 'pre-existing',
      readiness,
      ...(pwVersion ? { playwrightVersion: pwVersion } : {}),
      message:
        `playwright 包與瀏覽器均已就緒（瀏覽器來源：${sourceLabel}），無需安裝。`,
    };
  }

  const plan = buildInstallPlan(root, packages);
  if (!plan.ok) fail('E_GATE', plan.reason);

  if (!confirm) {
    const preConsented = preConsentedByRoute(archiveDir, packages);
    return {
      status: 'consent-required',
      preConsented,
      readiness,
      plan,
      message:
        `需要使用者同意後才能向專案安裝依賴（寫入 package.json；瀏覽器按「編輯器內建（CDP）> 系統 Chrome/Edge > chromium 快取 > 下載」優先順序獲取，預設不下載）。` +
        (preConsented
          ? `該依賴已隨路線批准（route.provisionPlan，批准摘要已徵得使用者同意）：向用戶展示本計劃留痕後直接 confirm=true 重新呼叫，不再發問。`
          : `該依賴不在已批准路線的 provisionPlan 內（計劃外依賴）：向用戶展示 plan（將執行的命令與影響），徵得同意後帶 confirm=true 重新呼叫。`),
    };
  }

  const results = [];
  let ok = true;
  for (const command of plan.commands) {
    const t0 = Date.now();
    const proc = await runCommand({ cwd: plan.cwd || root, command, timeoutMs: 600000, env: plan.env });
    const success = proc.exitCode === 0;
    ok = ok && success;
    results.push({
      command,
      exitCode: proc.exitCode,
      durationMs: Date.now() - t0,
      ok: success,
      stderrTail: String(proc.stderr || '').trim().slice(-800),
    });
    if (!success) break; // 失敗即停，後續命令依賴前者成功
  }

  const entry = {
    id: `prov-${String(ledger.installs.length + 1).padStart(2, '0')}`,
    at: nowIso(),
    packages: plan.packages,
    manager: plan.manager,
    browsersInstall: plan.browsersInstall,
    ...(pwVersion ? { playwrightVersion: pwVersion } : {}),
    purpose: purpose || '',
    ok,
    results,
  };
  ledger.installs.push(entry);
  saveProvision(archiveDir, ledger);

  const after = checkPlaywrightReady(root);
  return {
    status: ok ? 'installed' : 'install-failed',
    entryId: entry.id,
    results,
    readinessAfter: after,
    uninstallBlock: buildUninstallBlock(root, ledger),
    message: ok
      ? '安裝完成，已記入臺賬 provision.json（最終報告會輸出解除安裝說明）。'
      : '安裝失敗，失敗命令與 stderr 尾部已記入臺賬（triage 建議 environment）。',
  };
}
