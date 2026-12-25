// API 端點面盤點：靜態解析原始碼裡的路由定義（Python: FastAPI/Flask；Node: Express/Fastify/Koa；
// Java: Spring @*Mapping；TS: NestJS 裝飾器；Go: Gin/chi/echo/標準庫 HandleFunc）+ OpenAPI 檔案，
// 給路線規劃提供「必須覆蓋的端點清單」（save_route 深度門禁的基準），給最終報告提供「盤點 vs 實測」覆蓋對照。
// 零依賴正則解析；識別不了就少報——寧缺勿錯（誤報端點會變成永遠測不到的假覆蓋缺口）。
import path from 'node:path';
import fs from 'node:fs';
import { readJson } from './paths.js';

export const APIMAP_MAX_FILES = 1500; // 讀取上限（按 detect walk 的順序取前 N 個原始碼檔案）
export const APIMAP_MAX_ENDPOINTS = 3000;
const MAX_FILE_BYTES = 512 * 1024;

const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];

const OPENAPI_FILE_RE = /(^|\/)(openapi|swagger)\.json$/i;
const PY_SOURCE_RE = /\.py$/i;
const JS_SOURCE_RE = /\.[cm]?[jt]sx?$/i;
const JAVA_SOURCE_RE = /\.java$/i;
const GO_SOURCE_RE = /\.go$/i;

// 端點鍵規範化：METHOD 大寫、去 query、去尾斜線、路徑引數摺疊為 {p}
//（具名引數 {id} / Flask <int:id> / Express :id / ObjectId / UUID / 純數字段 / 前端模板字面 ${id}、{{id}}
// 都歸併為 {p}，讓「宣告路徑」與「實測路徑」可對上——後端 :id 與前端 ${logId}、帶不帶尾斜線是同一個端點）
function collapseSeg(seg) {
  if (/^\{.+\}$/.test(seg) || /^<[^<>]+>$/.test(seg)) return '{p}';
  if (/^[:*]/.test(seg)) return '{p}'; // Express/Fastify/Koa 引數段 :id / *path
  if (seg.includes('${') || seg.includes('{{')) return '{p}'; // JS/Handlebars 模板字面插值段
  if (/^[0-9a-f]{24}$/i.test(seg)) return '{p}';
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(seg)) return '{p}';
  if (/^\d+$/.test(seg)) return '{p}';
  return seg.toLowerCase();
}

export function normalizeEndpoint(method, rawPath) {
  let p = String(rawPath || '').split('?')[0].trim() || '/';
  if (!p.startsWith('/')) p = '/' + p;
  if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1); // 尾斜線正規化：/api/x/ 與 /api/x 同鍵
  const m = String(method || 'GET').toUpperCase();
  return `${m} ${p.split('/').map(collapseSeg).join('/')}`;
}

// 從 e2e 宣告式步驟推導覆蓋端點（URL 裡的 {{變數}} 插值段視為路徑引數）
export function endpointsFromE2eSteps(steps) {
  const keys = new Set();
  for (const s of Array.isArray(steps) ? steps : []) {
    if (!s?.url) continue;
    const raw = String(s.url).replace(/^https?:\/\/[^/]+/i, '');
    const collapsed = raw
      .split('?')[0]
      .split('/')
      .map((seg) => (seg.includes('{{') || seg.includes('__UNIQUE__') ? '{p}' : collapseSeg(seg)))
      .join('/');
    keys.add(normalizeEndpoint(s.method, collapsed || '/'));
  }
  return [...keys].sort();
}

// 讀取沙箱指令碼寫入的 API 覆蓋清單（run_tests 通過環境變數 TESTROUTE_COVERAGE_FILE 告知落點）。
// 接受兩種形態：字串陣列（"GET /api/x" 或 "GET/api/x"）或物件陣列（{method, path, kinds?: [...]}）；
// 也接受 { endpoints: [...] } 包一層。無法解析返回 null。
// 返回 { keys: string[], kinds: { "<METHOD /path>": [kind...] } }——kinds 標記該端點被哪類深度用例觸及
//（functional/negative/boundary/authz），finalize 覆蓋矩陣據此判定「每個端點的每類必需用例」是否齊備。
export function readApiCoverageFile(file) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  const arr = Array.isArray(raw) ? raw : Array.isArray(raw?.endpoints) ? raw.endpoints : null;
  if (!arr) return null;
  const keys = new Set();
  const kinds = {};
  const addKind = (key, list) => {
    if (!Array.isArray(list)) return;
    for (const k of list) {
      if (typeof k !== 'string') continue;
      const kk = k.trim().toLowerCase();
      if (!COVERAGE_KINDS.includes(kk)) continue;
      kinds[key] = kinds[key] || new Set();
      kinds[key].add(kk);
    }
  };
  for (const e of arr) {
    if (typeof e === 'string') {
      const m = /^\s*([a-zA-Z]+)\s+\/?(.*)$/.exec(e);
      if (m) keys.add(normalizeEndpoint(m[1], '/' + m[2]));
      else if (e.trim().startsWith('/')) keys.add(normalizeEndpoint('GET', e));
    } else if (e && typeof e === 'object' && e.method && e.path) {
      const key = normalizeEndpoint(e.method, e.path);
      keys.add(key);
      addKind(key, e.kinds);
    }
  }
  if (!keys.size) return null;
  const kindObj = {};
  for (const [k, set] of Object.entries(kinds)) kindObj[k] = [...set].sort();
  return { keys: [...keys].sort(), kinds: kindObj };
}

function lineOf(content, idx) {
  let line = 1;
  for (let i = 0; i < idx && i < content.length; i++) {
    if (content.charCodeAt(i) === 10) line++;
  }
  return line;
}

function addEndpoint(map, { method, path, module, file, line, auth, hasBody, hasParams }) {
  const m = String(method || 'GET').toUpperCase();
  if (!HTTP_METHODS.includes(m) && m !== 'WS') return;
  if (!path) return;
  let p = String(path).split('?')[0].trim();
  if (!p.startsWith('/')) p = p ? '/' + p : '/'; // FastAPI @router.get("") → 僅 prefix（或根）
  const key = `${m} ${p}`;
  if (!map.has(key)) {
    const ep = { method: m, path: p, module: module || '-', file: file || '-', line: line || 0, auth: auth || 'unknown' };
    if (hasBody) ep.hasBody = true;
    if (hasParams) ep.hasParams = true;
    map.set(key, ep);
  }
}

// Python：FastAPI APIRouter(prefix=…) / Flask Blueprint + @x.get(“/p”) / @x.route(“/p”, methods=[…]) / @x.websocket
function parsePython(content, rel, map) {
  const prefixByVar = new Map();
  const fileLevelAuth = /dependencies\s*=\s*\[\s*Depends\(/.test(content);
  for (const m of content.matchAll(/(\w+)\s*=\s*(?:APIRouter|Blueprint)\s*\(([\s\S]{0,300}?)\)\s*$/gm)) {
    const pm = /prefix\s*=\s*["']([^"']+)["']/.exec(m[2] || '');
    prefixByVar.set(m[1], pm ? pm[1] : '');
  }
  const module = path.basename(rel, path.extname(rel));
  const decRe = /@(\w+)\.(get|post|put|patch|delete|head|options|route|websocket)\s*\(\s*["']([^"']*)["']\s*([\s\S]{0,200}?)\)\s*\n/g;
  for (const m of content.matchAll(decRe)) {
    const [, varName, verb, decPath, rest] = m;
    const line = lineOf(content, m.index);
    const prefix = prefixByVar.get(varName) ?? '';
    const auth = fileLevelAuth || /Depends\(/.test(rest) ? 'protected' : 'unknown';
    if (verb === 'websocket') {
      addEndpoint(map, { method: 'WS', path: prefix + decPath, module, file: rel, line, auth });
    } else if (verb === 'route') {
      const mm = /methods\s*=\s*\[([^\]]*)\]/.exec(rest || '');
      const methods = mm
        ? mm[1].match(/["'](\w+)["']/g)?.map((x) => x.replace(/["']/g, '')) || ['GET']
        : ['GET'];
      for (const meth of methods) {
        addEndpoint(map, { method: meth, path: prefix + decPath, module, file: rel, line, auth });
      }
    } else {
      addEndpoint(map, { method: verb, path: prefix + decPath, module, file: rel, line, auth });
    }
  }
}

// Node：Express/Fastify/Koa 風格 app|router|api|server.get(“/p”, …)（use/all 太泛，不識別）
function parseNode(content, rel, map) {
  const module = path.basename(path.dirname(rel)) !== '.' && /routes?|api|controller/i.test(path.dirname(rel))
    ? path.basename(rel, path.extname(rel))
    : path.basename(rel, path.extname(rel));
  const re = /\b(?:app|router|api|server|fastify)\.(get|post|put|patch|delete|head|options)\s*\(\s*["'`](\/[^"'`\s]*)["'`]/g;
  for (const m of content.matchAll(re)) {
    const auth = /requireAuth|authenticate|verifyToken|passport|isAuth|authMiddleware/i.test(content.slice(m.index, m.index + 400))
      ? 'protected'
      : 'unknown';
    addEndpoint(map, { method: m[1], path: m[2], module, file: rel, line: lineOf(content, m.index), auth });
  }
}

// 字首拼接：class/controller 字首 + 路徑，保證以 / 開頭、不重複斜槓、無尾斜槓（@Get() 空路徑 → 字首本身）
function joinPrefix(prefix, p) {
  const a = String(prefix || '').replace(/\/+$/, '');
  const b = String(p || '');
  let joined = (a + (b.startsWith('/') ? b : `/${b}`)).replace(/\/{2,}/g, '/');
  if (joined.length > 1) joined = joined.replace(/\/+$/, '');
  return joined || '/';
}

// Java Spring：類級 @RequestMapping("prefix") + @GetMapping/@PostMapping/... 或方法級 @RequestMapping(value, method=)
// 方法級 @RequestMapping 不帶 method= 時跳過（按 GET 記會誤報；寧缺勿錯），多方法陣列同理
function parseSpring(content, rel, map) {
  const module = path.basename(rel, path.extname(rel));
  const lines = content.split('\n');
  let classPrefix = '';
  let pendingPrefix = '';
  let pendingPrefixLine = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const sm = /@(Get|Post|Put|Patch|Delete|Head|Options)Mapping\b\s*(?:\(\s*(?:value\s*=\s*)?["']?([^"')]*?)["']?\s*\))?/.exec(line);
    if (sm) {
      const rest = lines.slice(i, i + 6).join('\n');
      const auth = /@PreAuthorize|@Secured|@RolesAllowed/.test(rest) ? 'protected' : 'unknown';
      addEndpoint(map, { method: sm[1].toUpperCase(), path: joinPrefix(classPrefix, sm[2] ?? ''), module, file: rel, line: i + 1, auth });
      continue;
    }
    const mm = /@RequestMapping\s*\([^)]*method\s*=\s*RequestMethod\.(\w+)/.exec(line);
    if (mm) {
      const vm = /@RequestMapping\s*\(\s*(?:value\s*=\s*)?["']([^"']*)["']/.exec(line);
      addEndpoint(map, { method: mm[1].toUpperCase(), path: joinPrefix(classPrefix, vm ? vm[1] : ''), module, file: rel, line: i + 1, auth: 'unknown' });
      continue;
    }
    const reqm = /@RequestMapping\s*\(\s*(?:value\s*=\s*)?["']([^"']*)["']/.exec(line);
    if (reqm) {
      pendingPrefix = reqm[1];
      pendingPrefixLine = i;
    }
    if (/\b(?:public\s+|final\s+|abstract\s+)*class\s+\w+/.test(line) && pendingPrefixLine >= 0 && i - pendingPrefixLine <= 4) {
      classPrefix = pendingPrefix; // 類級字首（@RequestMapping 緊鄰 class 宣告）
      pendingPrefix = '';
      pendingPrefixLine = -1;
    }
  }
}

// NestJS：@Controller('prefix') + @Get('sub') 裝飾器（TS 檔案可能與 Express 風格共存，兩者疊加無害）
// 鑑權啟發式與 parseNode 同一尺度：裝飾器後 300 字元內有 guards/AuthGuard 才記 protected（寧缺勿錯，避免假 authz 缺口）
function parseNest(content, rel, map) {
  if (!/@Controller\s*\(/.test(content)) return;
  const module = path.basename(rel, path.extname(rel)).replace(/\.controller$/i, '');
  const cm = /@Controller\s*\(\s*["']([^"']*)["']\s*\)/.exec(content);
  const prefix = cm ? cm[1] : '';
  for (const m of content.matchAll(/@(All|Get|Post|Put|Patch|Delete|Head|Options)\s*\(\s*["']?([^"')]*?)["']?\s*\)/g)) {
    if (m[1].toUpperCase() === 'ALL') continue; // @All 不對映具體方法，寧缺勿錯
    const verb = m[1].toUpperCase();
    const auth = /UseGuards|AuthGuard|Roles\(/.test(content.slice(m.index, m.index + 300)) ? 'protected' : 'unknown';
    addEndpoint(map, { method: verb, path: joinPrefix(prefix, m[2]), module, file: rel, line: lineOf(content, m.index), auth });
  }
}

// Go：Gin/chi/echo 等 r.GET("/p", h) 風格（方法名大寫）+ 標準庫 http.HandleFunc("/p", h)（Handle* 不分方法，按 GET 記）
// 變數名不限（r/router/e/api/group 都行），但路徑必須以 / 開頭（過濾 cfg.Get(...) 之類的非路由呼叫）
// Group 字首不 join（g := r.Group("/api") 與路由註冊分離，靜態拼不準）——寧缺勿錯，少報不誤報
function parseGo(content, rel, map) {
  const module = path.basename(rel, path.extname(rel));
  for (const m of content.matchAll(/\.\s*(get|post|put|patch|delete|head|options|handle|handlefunc)\s*\(\s*"([^"]+)"/gi)) {
    const p = m[2];
    if (!p.startsWith('/')) continue;
    const upper = m[1].toUpperCase();
    const method = upper === 'HANDLE' || upper === 'HANDLEFUNC' ? 'GET' : upper;
    const auth = /requireAuth|authenticate|verifyToken|passport|isAuth|authMiddleware/i.test(content.slice(m.index, m.index + 300))
      ? 'protected'
      : 'unknown';
    addEndpoint(map, { method, path: p, module, file: rel, line: lineOf(content, m.index), auth });
  }
}

function parseOpenApi(content, rel, map) {
  let doc;
  try {
    doc = JSON.parse(content);
  } catch {
    return;
  }
  const module = path.basename(rel, path.extname(rel));
  for (const [p, item] of Object.entries(doc?.paths || {})) {
    for (const meth of Object.keys(item || {})) {
      const M = meth.toUpperCase();
      if (!HTTP_METHODS.includes(M)) continue;
      const sec = item[meth]?.security;
      const hasBody = !!item[meth]?.requestBody;
      const params = item[meth]?.parameters;
      const hasParams = Array.isArray(params) && params.length > 0;
      const ep = { method: M, path: p, module: item[meth]?.tags?.[0] || module, file: rel, line: 0, auth: sec === undefined ? 'unknown' : sec.length ? 'protected' : 'public' };
      if (hasBody) ep.hasBody = true;
      if (hasParams) ep.hasParams = true;
      addEndpoint(map, ep);
    }
  }
}

// 主入口：root + 相對路徑清單（來自 detect.walk）→ { total, protectedCount, modules[], endpoints[], sources[] }
export function scanApiSurface(root, relFiles) {
  const map = new Map();
  const sources = new Set();
  let read = 0;
  const openApiFirst = relFiles.filter((f) => OPENAPI_FILE_RE.test(f));
  for (const rel of openApiFirst) {
    try {
      const content = fs.readFileSync(path.join(root, rel), 'utf8');
      parseOpenApi(content, rel, map);
      sources.add(`openapi:${rel}`);
      read++;
    } catch {
      /* 讀不了就跳過 */
    }
  }
  for (const rel of relFiles) {
    if (read >= APIMAP_MAX_FILES || map.size >= APIMAP_MAX_ENDPOINTS) break;
    const isPy = PY_SOURCE_RE.test(rel);
    const isJs = JS_SOURCE_RE.test(rel);
    const isJava = JAVA_SOURCE_RE.test(rel);
    const isGo = GO_SOURCE_RE.test(rel);
    if (!isPy && !isJs && !isJava && !isGo) continue;
    if (/(^|\/)(node_modules|dist|build|\.venv|venv|__pycache__|target|vendor)\//.test(rel)) continue;
    try {
      const abs = path.join(root, rel);
      const st = fs.statSync(abs);
      if (st.size > MAX_FILE_BYTES) continue;
      const content = fs.readFileSync(abs, 'utf8');
      read++;
      const before = map.size;
      if (isPy) parsePython(content, rel, map);
      else if (isJava) parseSpring(content, rel, map);
      else if (isGo) parseGo(content, rel, map);
      else {
        parseNode(content, rel, map);
        parseNest(content, rel, map); // TS/JS 裝飾器風格（NestJS）與 Express 風格疊加，識別不了就少報
      }
      if (map.size > before) {
        if (isPy) sources.add('python-decorators');
        else if (isJava) sources.add('spring-annotations');
        else if (isGo) sources.add('go-route-calls');
        else sources.add(/@Controller\s*\(/.test(content) ? 'nestjs-decorators' : 'node-route-calls');
      }
    } catch {
      /* 讀不了就跳過 */
    }
  }

  const endpoints = [...map.values()].slice(0, APIMAP_MAX_ENDPOINTS);
  const byModule = new Map();
  for (const e of endpoints) {
    const m = byModule.get(e.module) || { name: e.module, file: e.file, count: 0 };
    m.count++;
    byModule.set(e.module, m);
  }
  const protectedCount = endpoints.filter((e) => e.auth === 'protected').length;
  return {
    schemaVersion: 1,
    scannedFiles: read,
    sources: [...sources],
    total: endpoints.length,
    protectedCount,
    publicCount: endpoints.filter((e) => e.auth === 'public').length,
    modules: [...byModule.values()].sort((a, b) => b.count - a.count),
    endpoints,
    scannedAt: new Date().toISOString(),
  };
}

// finalize 覆蓋對照的 focus 過濾：按已批准的 focusResolved 快照把盤點縮到點選範圍。
// 只縮宣告過的維度（endpointKeys 非空才縮端點、pagePaths 非空才縮頁面），modules/計數按過濾後重算——
// focus 後端點數可以 <5，呼叫方（finalize）須對 focus 模式無視盤點閾值照算矩陣。
export function applyFocusToSurface(surface, focusResolved) {
  if (!surface || !focusResolved || typeof focusResolved !== 'object') return surface;
  const keys = Array.isArray(focusResolved.endpointKeys) ? focusResolved.endpointKeys : [];
  const pageSel = Array.isArray(focusResolved.pagePaths) ? focusResolved.pagePaths : [];
  const apiFocus = keys.length > 0 && Array.isArray(surface.endpoints);
  const pageFocus = pageSel.length > 0 && Array.isArray(surface.pages);
  if (!apiFocus && !pageFocus) return surface;
  const filtered = { ...surface };
  if (apiFocus) {
    const endpoints = surface.endpoints.filter((e) => keys.includes(`${e.method} ${e.path}`));
    const byModule = new Map();
    for (const e of endpoints) {
      const m = byModule.get(e.module) || { name: e.module, file: e.file, count: 0 };
      m.count++;
      byModule.set(e.module, m);
    }
    filtered.endpoints = endpoints;
    filtered.total = endpoints.length;
    filtered.protectedCount = endpoints.filter((e) => e.auth === 'protected').length;
    filtered.publicCount = endpoints.filter((e) => e.auth === 'public').length;
    filtered.modules = [...byModule.values()].sort((a, b) => b.count - a.count);
  }
  if (pageFocus) {
    filtered.pages = surface.pages.filter((p) => pageSel.includes(p.path));
    filtered.total = filtered.pages.length;
  }
  return filtered;
}

// API 端點面資料來源：優先歸檔裡的 project-map.json（scan_project 在歸檔存在時寫入），
// 缺失時對專案根現場掃描兜底（scan_project 常在 init_archive 之前呼叫，歸檔裡沒有地圖是常態而非異常）。
// save_route 深度門禁、run_tests 覆蓋警告、finalize 覆蓋對照都用它；讀不到（無原始碼可掃）返回 null。
export function loadApiSurface(root, archiveDir) {
  try {
    const mapPath = path.join(archiveDir, 'project-map.json');
    if (fs.existsSync(mapPath)) {
      const map = readJson(mapPath);
      if (map?.apiSurface?.endpoints?.length) return map.apiSurface;
      if (map?.apiSurface && map.apiSurface.total === 0) return null; // 已掃描確認無 API
    }
  } catch {
    /* 地圖缺失/損壞 → 現場掃描 */
  }
  try {
    // 歸檔裡的沙箱/執行產物不該計入盤點：現場掃描時排除 test-archives
    const relFiles = [];
    const visit = (dir, depth) => {
      if (depth > 12 || relFiles.length >= 8000) return;
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (relFiles.length >= 8000) return;
        const abs = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (IGNORE_SCAN_DIRS.has(e.name) || (e.name.startsWith('.') && e.name !== '.github') || e.name === 'test-archives') continue;
          visit(abs, depth + 1);
        } else if (e.isFile()) {
          relFiles.push(path.relative(root, abs).split(path.sep).join('/'));
        }
      }
    };
    visit(root, 0);
    return scanApiSurface(root, relFiles);
  } catch {
    return null;
  }
}

const IGNORE_SCAN_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', '.venv', 'venv', 'env',
  '__pycache__', '.idea', '.vscode', 'coverage', 'target', 'vendor',
  '.next', '.nuxt', '.pytest_cache', '.mypy_cache', 'site-packages', '.tox',
]);

// ---- 覆蓋對照：盤點（基準）vs 實測（沙箱指令碼/e2e steps 上報的端點）----

// 寬鬆匹配：逐段對齊，長度相同但某段不一致時，該段若不是任何盤點路徑的靜態段則視為引數化段；
// 處理「盤點 /collections/{col_id}/recipes」 vs 實測 /collections/665f…/recipes 之外的場景
//（如盤點裡帶具體命名、實測裡是任意 id——collapseSeg 已覆蓋 ObjectId/UUID/數字，這裡兜底剩餘形態）。
// 匯出給 finalize 的豁免匹配複用（coverageWaiver 寫具體 id 也能對上 {p} 缺口）。
export function looseMatch(coverKey, invKey, invStaticSegs) {
  const cPath = coverKey.slice(coverKey.indexOf(' ') + 1);
  const iPath = invKey.slice(invKey.indexOf(' ') + 1);
  if (coverKey.split(' ')[0] !== invKey.split(' ')[0]) return false;
  const c = cPath.split('/');
  const i = iPath.split('/');
  if (c.length !== i.length) return false;
  for (let k = 0; k < c.length; k++) {
    if (c[k] === i[k]) continue;
    if (i[k] === '{p}' && !invStaticSegs.has(c[k])) continue;
    return false;
  }
  return true;
}

// 返回 { total, covered, pct, uncovered[], modules[] }。full=true 時 uncovered 不截斷。
export function coverageAgainstInventory(inventory, coveredKeys, { full = false } = {}) {
  const inv = Array.isArray(inventory?.endpoints) ? inventory.endpoints : [];
  const covered = new Set((coveredKeys || []).map(String));
  if (!inv.length) return { total: 0, covered: 0, pct: null, uncovered: [], modules: [] };
  const invStaticSegs = new Set();
  for (const e of inv) {
    for (const seg of e.path.split('/')) {
      const c = collapseSeg(seg);
      if (c !== '{p}') invStaticSegs.add(c);
    }
  }
  const invKeys = inv.map((e) => normalizeEndpoint(e.method, e.path));
  const invKeySet = new Set(invKeys);
  const hit = new Set();
  for (const ck of covered) {
    if (invKeySet.has(ck)) {
      hit.add(ck);
      continue;
    }
    const loose = invKeys.find((ik) => ik !== ck && looseMatch(ck, ik, invStaticSegs));
    if (loose) hit.add(loose);
  }
  const uncoveredPairs = [];
  invKeys.forEach((k, i) => {
    if (!hit.has(k)) uncoveredPairs.push({ key: k, module: inv[i].module, file: inv[i].file, auth: inv[i].auth });
  });
  const byModule = new Map();
  inv.forEach((e, i) => {
    const m = byModule.get(e.module) || { module: e.module, total: 0, covered: 0 };
    m.total++;
    if (hit.has(invKeys[i])) m.covered++;
    byModule.set(e.module, m);
  });
  const cap = full ? Infinity : 40;
  // covered 按盤點條目數計（total - uncovered），不用 hit.size——盤點內近重複鍵（尾斜槓/同名引數
  // 兩種寫法）會被 Set 去重，hit.size 少計成假缺口（真實案例：125 端點全測了卻報 122/125）。
  const coveredCount = inv.length - uncoveredPairs.length;
  return {
    total: inv.length,
    covered: coveredCount,
    pct: Math.round((coveredCount / inv.length) * 100),
    uncovered: uncoveredPairs.slice(0, cap),
    uncoveredTotal: uncoveredPairs.length,
    modules: [...byModule.values()].sort((a, b) => a.covered / a.total - b.covered / b.total),
  };
}

// ---------- 端點 × 用例深度矩陣（全流程覆蓋門禁的判定基準）----------
// "全流程測過"不只是"端點被觸及過"：每個端點按其輸入面/鑑權標記還欠著哪幾類深度用例
//（負向/邊界/越權），必須可判定、可列缺口。工具層判定，不依賴 LLM 自覺。

// 深度用例種類：functional=正常主流程 / negative=非法輸入 / boundary=極值 / authz=越權
export const COVERAGE_KINDS = ['functional', 'negative', 'boundary', 'authz'];

// 端點輸入面：body（有請求體）/ path（路徑引數）/ query（查詢引數）/ none（無輸入面——負向/邊界對它沒有意義）
export function endpointInput(ep) {
  const key = normalizeEndpoint(ep?.method, ep?.path);
  const method = key.split(' ')[0];
  const pathPart = key.slice(key.indexOf(' ') + 1);
  if (ep?.hasBody || ['POST', 'PUT', 'PATCH'].includes(method)) return 'body';
  if (pathPart.includes('{p}')) return 'path';
  if (ep?.hasParams) return 'query';
  return 'none';
}

// 每個端點必需的深度用例種類：
// functional 恆必需；有輸入面（body/path/query）→ negative + boundary；受保護端點 → authz
export function requiredKindsFor(ep) {
  const req = ['functional'];
  if (endpointInput(ep) !== 'none') req.push('negative', 'boundary');
  if (ep?.auth === 'protected') req.push('authz');
  return req;
}

// 計算覆蓋矩陣。kindCoverage: Map<端點鍵, Set<kind>>（各 run 上報合併）。
// 返回 { total, byKind: { functional: {required, covered}, ... }, gaps: [{key, kind, module, auth, file}] }
export function coverageMatrix(inventory, kindCoverage) {
  const inv = Array.isArray(inventory?.endpoints) ? inventory.endpoints : [];
  const byKind = {};
  for (const k of COVERAGE_KINDS) byKind[k] = { required: 0, covered: 0 };
  const gaps = [];
  const got = kindCoverage instanceof Map ? kindCoverage : new Map(Object.entries(kindCoverage || {}).map(([k, v]) => [k, new Set(v)]));
  for (const ep of inv) {
    const key = normalizeEndpoint(ep.method, ep.path);
    const have = got.get(key) || new Set();
    for (const kind of requiredKindsFor(ep)) {
      byKind[kind].required++;
      if (have.has(kind)) byKind[kind].covered++;
      else gaps.push({ key, kind, module: ep.module, auth: ep.auth, file: ep.file });
    }
  }
  return { total: inv.length, byKind, gaps };
}

// 讀取沙箱指令碼寫入的頁面覆蓋清單（browser-e2e 用例經環境變數 TESTROUTE_PAGES_COVERAGE_FILE 上報訪問過的頁面路由）。
// 接受字串陣列（"/login"）或物件陣列（{path}）。預設按端點口徑摺疊（數字段 {p} + 小寫）；
// 傳入 pageNormalize（detect.js 的 normalizePagePath）時按頁面口徑歸一——頁面路徑大小寫敏感，
// 盤點（web-pages.json）與豁免匹配都走 normalizePagePath，上報側必須同一把尺，否則 /HomePage 會變成 /homepage 對不上。
//
// 返回 { pages, unclean }：
// - pages：規範路徑（計入覆蓋）；
// - unclean：含 "//" 的路徑段（典型成因：BASE 已帶斜槓又拼 '/xxx'、或 route 變數自帶前導斜槓又補 '/'）。
//   這類條目是「用例拼接路徑有 bug」的直接訊號——靜默歸一會把症狀洗掉（真實事故：'//shopping' 被洗成
//   '/shopping' 記成已覆蓋，而截圖證明頁面從未跳轉成功），所以拒收：不計入覆蓋，由呼叫方警告點名。
// 無法解析返回 null。
export function readPagesCoverageFile(file, pageNormalize = null) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  const arr = Array.isArray(raw) ? raw : Array.isArray(raw?.pages) ? raw.pages : null;
  if (!arr) return null;
  const keys = new Set();
  const unclean = new Set();
  for (const e of arr) {
    const rawPath = typeof e === 'string' ? e : e && typeof e === 'object' ? e.path : null;
    if (typeof rawPath !== 'string') continue;
    const p = rawPath.trim().split('?')[0];
    if (!p) continue;
    if (pageNormalize) {
      if (p.includes('//')) {
        unclean.add(p);
        continue;
      }
      const norm = pageNormalize(p);
      if (norm) keys.add(norm);
      continue;
    }
    if (p.includes('//')) {
      unclean.add(p);
      continue;
    }
    keys.add('/' + p.replace(/^\/+/, '').split('/').map(collapseSeg).join('/'));
  }
  if (!keys.size && !unclean.size) return null;
  return { pages: [...keys].sort(), unclean: [...unclean].sort() };
}
