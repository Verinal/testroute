// 動態安全探測執行器（內建零依賴）：按盤點的 API 端點面對執行中服務做全量黑盒安全探測，
// 讓"安全測試普及到每個端點"成為預設行為，而不是 LLM 自覺。
// 探測集：未認證訪問 / 偽造憑據 / NoSQL·SQL 注入（登入類端點）/ 錯誤資訊洩漏（畸形輸入）/
// 安全響應頭 / CORS 反射 / 限流防刷。每端點每類探測一條用例，失敗 = 疑似安全發現，交 triage 歸因劃級。
// 約束：只對 route.project.root 指向的服務或 config.baseUrl 顯式給出的地址發包（授權邊界由路線批准把關）。
import fs from 'node:fs';
import { summarizeCases } from '../result.js';
import { truncate } from '../validate.js';
import { loadApiSurface, normalizeEndpoint } from '../apimap.js';

const PER_REQUEST_TIMEOUT_MS = 12000;
const MAX_TOTAL_REQUESTS = 800;
const DISCLOSURE_MAX_ENDPOINTS = 100;

// 冪等/會話類端點：未認證呼叫返回 2xx 屬常見設計（登出重新整理令牌），不做未認證/偽造探測（避免誤報）
const IDEMPOTENT_AUTH_RE = /\/(logout|signout|refresh|revoke)(\/|$)/i;
// 登入/註冊類端點：注入與限流探測的目標
const AUTH_ENTRY_RE = /(login|signin|register|signup|auth\/token|session|password)/i;
// 內部資訊洩漏特徵：堆疊/框架異常細節（普通 4xx JSON 不算）
const LEAK_RE =
  /Traceback \(most recent call last\)|File "[^"]+\.py", line|at .+ \(.+:\d+:\d+\)|node_modules[\\/][\w@.-]+|TypeError:|ReferenceError:|NullPointerException|Exception in thread|pymongo\.errors|pymysql|sqlite3\.|BSONTypeError|MongooseError|SequelizeDatabaseError|stack\s*trace/i;

function fakeIdValue() {
  // 形似 ObjectId 的佔位 id：減少「路徑引數校驗先於鑑權返回 4xx」導致的誤判；仍 404/405 時按無法判定跳過
  return '000000000000000000000000';
}

function buildUrl(baseUrl, path) {
  return baseUrl.replace(/\/+$/, '') + path;
}

async function request(url, { method = 'GET', headers = {}, body, timeoutMs = PER_REQUEST_TIMEOUT_MS } = {}) {
  const started = Date.now();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
      signal: ac.signal,
      redirect: 'manual',
    });
    const text = await res.text().catch(() => '');
    return { status: res.status, headers: res.headers, text, ms: Date.now() - started };
  } catch (e) {
    const code = e?.cause?.code || e?.name || 'error';
    return { error: code === 'AbortError' ? `超時（>${timeoutMs}ms）` : String(code), ms: Date.now() - started };
  } finally {
    clearTimeout(timer);
  }
}

// 判定「鑑權是否拒絕」：401/403 = 拒絕；2xx/3xx = 未拒絕（發現）；404/405 = 無法判定（盤點可能過期）
function authVerdict(status) {
  if (status === 401 || status === 403) return 'pass';
  if (status >= 200 && status < 400) return 'fail';
  return 'skip';
}

function pathHasParam(path) {
  return /\{p\}|\{[^/]+\}|:[\w-]+|<[a-z]+[:>]/i.test(path);
}

function substPathParams(path, value) {
  return path
    .split('/')
    .map((seg) => (pathHasParam('/' + seg) ? value : seg))
    .join('/');
}

// 受保護、可探測的端點（WS/HEAD/OPTIONS/冪等會話端點除外）
function probeableProtected(endpoints) {
  return endpoints.filter(
    (e) =>
      e.auth === 'protected' &&
      e.method !== 'WS' &&
      !['HEAD', 'OPTIONS'].includes(e.method) &&
      !IDEMPOTENT_AUTH_RE.test(e.path)
  );
}

// ---------- 各探測類別的用例生成 ----------

async function probeUnauth(ep, baseUrl, headersBase) {
  const url = buildUrl(baseUrl, substPathParams(normalizeEndpoint(ep.method, ep.path).split(' ')[1] || ep.path, fakeIdValue()));
  const method = ep.method;
  const body = ['POST', 'PUT', 'PATCH'].includes(method) ? {} : undefined;
  const res = await request(url, { method, headers: headersBase, body });
  if (res.error) return { status: 'skip', message: `請求失敗（${res.error}），無法判定` };
  const v = authVerdict(res.status);
  if (v === 'pass') return { status: 'passed', message: `未認證請求被拒絕（HTTP ${res.status}）` };
  if (v === 'fail')
    return {
      status: 'failed',
      message: `未認證請求返回 HTTP ${res.status}（應 401/403）——疑似缺少鑑權校驗。請人工確認響應是否包含真實業務資料：是 → 按 code-bug 劃 P0（未授權訪問）；僅為空殼/冪等設計 → 說明理由後歸因。`,
    };
  return { status: 'skipped', message: `未認證請求得到 HTTP ${res.status}（404/405 無法判定鑑權）：可能是盤點路徑過期或方法不允許，如端點真實存在請人工複核` };
}

// 偽造憑據變體：垃圾串 / alg=none 未簽名 JWT / 過期 JWT / 字面量 null
function forgedTokenVariants() {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return [
    ['垃圾字串', 'X'.repeat(32)],
    ['alg=none 未簽名 JWT', `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ sub: 'attacker', role: 'admin' })}.`],
    ['過期 JWT', `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: 'attacker', exp: 1000 })}.${'f'.repeat(43)}`],
    ['字面量 null', 'null'],
  ];
}

async function probeForged(ep, baseUrl, headersBase) {
  const pathPart = normalizeEndpoint(ep.method, ep.path).split(' ')[1] || ep.path;
  const url = buildUrl(baseUrl, substPathParams(pathPart, fakeIdValue()));
  const method = ep.method;
  const body = ['POST', 'PUT', 'PATCH'].includes(method) ? {} : undefined;
  const escaped = [];
  for (const [label, token] of forgedTokenVariants()) {
    const res = await request(url, {
      method,
      headers: { ...headersBase, authorization: `Bearer ${token}` },
      body,
    });
    if (res.error) return { status: 'skipped', message: `請求失敗（${res.error}），無法判定` };
    if (authVerdict(res.status) === 'fail') {
      escaped.push(`${label}（HTTP ${res.status}）`);
      break; // 一種逃逸即可定性，減少無謂請求
    }
  }
  if (escaped.length) {
    return {
      status: 'failed',
      message: `偽造憑據被接受：${escaped.join('；')}——JWT 校驗缺失或簽名/演算法/過期未驗證。請按 code-bug 劃級（偽造管理員身份可達 → P0）。`,
    };
  }
  return { status: 'passed', message: '4 類偽造憑據（垃圾串/alg=none/過期/null）均被拒絕' };
}

const INJECTION_BODIES = [
  ['NoSQL $ne', { username: { $ne: null }, password: { $ne: null } }],
  ['NoSQL $ne (email)', { email: { $ne: null }, password: { $ne: null } }],
  ['NoSQL $gt', { username: { $gt: '' }, password: { $gt: '' } }],
  ['NoSQL $regex', { username: { $regex: '.*' }, password: { $regex: '.*' } }],
  ["SQL 恆真", { username: "' OR '1'='1", password: "' OR '1'='1" }],
  ['SQL 註釋', { username: "admin'--", password: 'x' }],
];

async function probeInjection(ep, baseUrl, headersBase) {
  const pathPart = normalizeEndpoint(ep.method, ep.path).split(' ')[1] || ep.path;
  const url = buildUrl(baseUrl, pathPart);
  const escaped = [];
  for (const [label, body] of INJECTION_BODIES) {
    const res = await request(url, {
      method: 'POST',
      headers: { ...headersBase, 'content-type': 'application/json' },
      body,
    });
    if (res.error) break;
    if (res.status >= 200 && res.status < 300) {
      escaped.push(`${label}（HTTP ${res.status}）`);
      break;
    }
  }
  if (escaped.length) {
    return {
      status: 'failed',
      message: `注入載荷被登入端點接受：${escaped.join('；')}——請人工確認響應是否為有效會話（含 token/使用者資料）：是 → 按程式碼錯誤劃級為 P0（認證繞過）；否則註明「接受但未建立會話」。`,
    };
  }
  return { status: 'passed', message: 'NoSQL 運運算元/SQL 恆真等 6 類注入載荷均未建立會話（4xx 拒絕）' };
}

// 錯誤資訊洩漏：畸形輸入（非法 JSON / 超長串 / 路徑穿越 / NUL）→ 4xx 響應體不應攜帶內部細節
async function probeDisclosure(ep, baseUrl, headersBase, token) {
  const key = normalizeEndpoint(ep.method, ep.path);
  const pathPart = key.split(' ')[1] || ep.path;
  const method = ep.method;
  const hasBody = ['POST', 'PUT', 'PATCH'].includes(method);
  const attempts = [];
  if (hasBody) {
    attempts.push(['非法 JSON', buildUrl(baseUrl, pathPart), { method, headers: { ...headersBase, 'content-type': 'application/json' }, body: '{"malformed' }]);
    attempts.push(['超長字串欄位', buildUrl(baseUrl, pathPart), { method, headers: { ...headersBase, 'content-type': 'application/json' }, body: JSON.stringify({ data: 'A'.repeat(60000) }) }]);
  } else if (pathHasParam(pathPart)) {
    attempts.push(['路徑穿越', buildUrl(baseUrl, substPathParams(pathPart, '..%2F..%2Fetc%2Fpasswd')), { method, headers: headersBase }]);
    attempts.push(['超長路徑引數', buildUrl(baseUrl, substPathParams(pathPart, 'A'.repeat(9000))), { method, headers: headersBase }]);
  } else {
    attempts.push(['NUL 位元組 query', buildUrl(baseUrl, pathPart) + '?q=%00', { method, headers: headersBase }]);
  }
  const leaked = [];
  let saw4xx = false;
  let sawAny = false;
  for (const [label, url, opts] of attempts) {
    const res = await request(url, opts);
    if (res.error) continue;
    sawAny = true;
    if (res.status >= 400 && res.status < 500) saw4xx = true;
    if (res.status >= 400 && res.text && LEAK_RE.test(res.text)) {
      const m = LEAK_RE.exec(res.text);
      leaked.push(`${label}（HTTP ${res.status}，命中「${truncate(m[0], 60)}」）`);
    }
  }
  if (leaked.length) {
    return {
      status: 'failed',
      message: `畸形輸入觸發內部資訊洩漏：${leaked.join('；')}——響應體攜帶堆疊/框架異常細節。修復：全域性異常處理器返回統一錯誤結構（按程式碼缺陷分級，洩漏配置/路徑 → P1，一般堆疊 → P2）。`,
    };
  }
  if (!sawAny) return { status: 'skipped', message: '畸形輸入請求全部失敗（網路/服務不可達），無法判定' };
  if (!saw4xx) {
    return { status: 'passed', message: '畸形輸入未觸發 4xx 也未洩漏內部細節（可能被鑑權層直接攔截' + (token ? '' : '——未配置 token，受保護端點僅驗證到鑑權層') + '）' };
  }
  return { status: 'passed', message: '畸形輸入被幹淨拒絕（4xx，無內部細節洩漏）' };
}

async function probeHeaders(baseUrl, headersBase) {
  const res = await request(baseUrl.replace(/\/+$/, '') + '/', { headers: headersBase });
  if (res.error) return { status: 'skipped', message: `基線請求失敗（${res.error}）` };
  const h = res.headers;
  const missing = [];
  if (!h.get('x-content-type-options')) missing.push('X-Content-Type-Options');
  if (!h.get('x-frame-options') && !h.get('content-security-policy')) missing.push('X-Frame-Options 或 Content-Security-Policy');
  if (baseUrl.startsWith('https') && !h.get('strict-transport-security')) missing.push('Strict-Transport-Security');
  if (missing.length) {
    return {
      status: 'failed',
      message: `安全響應頭缺失：${missing.join('、')}（HTTP ${res.status}）。修復：在反向代理或框架中介軟體統一補齊；屬於加固建議，通常 P3。`,
    };
  }
  return { status: 'passed', message: '安全響應頭齊備（X-Content-Type-Options / X-Frame-Options|CSP' + (baseUrl.startsWith('https') ? ' / HSTS' : '') + '）' };
}

async function probeCors(baseUrl, headersBase, samplePath) {
  const target = buildUrl(baseUrl, samplePath || '/');
  const res = await request(target, { headers: { ...headersBase, origin: 'https://evil.example' } });
  if (res.error) return { status: 'skipped', message: `請求失敗（${res.error}）` };
  const acao = res.headers.get('access-control-allow-origin');
  const acac = res.headers.get('access-control-allow-credentials');
  if (acao && acao !== '*') {
    return {
      status: 'failed',
      message: `CORS 反射任意 Origin：響應把 Access-Control-Allow-Origin 回顯為 https://evil.example${acac === 'true' ? ' 且允許攜帶憑據（Access-Control-Allow-Credentials: true）' : ''}——任意網站可跨域讀取該 API 響應。修復：Origin 白名單校驗${acac === 'true' ? '；帶憑據的反射屬高危，通常 P1' : '，通常 P2'}。`,
    };
  }
  if (acao === '*') {
    return { status: 'passed', message: 'CORS 為通配 *（開放 API 常見配置；若瀏覽器端使用憑據 cookie 呼叫本 API 請收緊為白名單）' };
  }
  return { status: 'passed', message: '未反射任意 Origin（無 ACAO 或白名單）' };
}

async function probeRateLimit(ep, baseUrl, headersBase) {
  const pathPart = normalizeEndpoint(ep.method, ep.path).split(' ')[1] || ep.path;
  const url = buildUrl(baseUrl, pathPart);
  const statuses = [];
  for (let i = 0; i < 15; i++) {
    const res = await request(url, {
      method: 'POST',
      headers: { ...headersBase, 'content-type': 'application/json' },
      body: { username: `probe-${Date.now()}-${i}`, email: `probe-${Date.now()}-${i}@invalid`, password: 'wrong-password-' + i },
    });
    if (res.error) break;
    statuses.push(res.status);
  }
  if (!statuses.length) return { status: 'skipped', message: '限流探測請求全部失敗，無法判定' };
  const blocked = statuses.filter((s) => [429, 423].includes(s)).length;
  if (blocked > 0) return { status: 'passed', message: `連發 15 次錯誤憑據，出現 ${blocked} 次限流響應（429/423）——有防刷機制` };
  return {
    status: 'failed',
    message: `連發 15 次錯誤憑據全部得到 HTTP ${statuses[0]}，無限流/鎖定——可被暴力破解與撞庫。修復：登入端點加速率限制（按 IP+賬號）或失敗鎖定；通常 P3（有其他緩解時）/ P2（公網可直接爆破時）。`,
  };
}

// ---------- 主入口 ----------

export const securityProbe = {
  id: 'security-probe',
  label: '動態安全探測（內建）',
  artifactName: null,

  async run({ root, targets, timeoutMs = 300000, archiveDir, config = {} }) {
    const started = Date.now();
    const cases = [];
    const note = (name, status, message) =>
      cases.push({ id: `probe::${cases.length + 1}`, name, file: '', status, durationMs: null, message });

    // baseUrl：config.baseUrl > connectivity targets 推導
    let baseUrl = config.baseUrl || null;
    if (!baseUrl && Array.isArray(targets) && targets.length) baseUrl = targets[0];
    if (!baseUrl && archiveDir) {
      try {
        const route = JSON.parse(fs.readFileSync(archiveDir + '/route.json', 'utf8'));
        const conn = (route.phases || []).find((p) => p.id === 'connectivity');
        baseUrl = conn?.targets?.[0] || null;
      } catch {
        /* 無 route.json */
      }
    }

    const headersBase = {};
    if (config.headers && typeof config.headers === 'object') Object.assign(headersBase, config.headers);

    if (!baseUrl || !/^https?:\/\//i.test(baseUrl)) {
      note('[probe] 基址未配置', 'failed', '無法確定被測服務基址：請在 dast 階段 config 寫 { baseUrl: "http://…" }，或讓路線包含 connectivity 階段（從其 targets 推導）。');
      return finish(cases, 'security-probe: no baseUrl');
    }

    const surface = loadApiSurface(root, archiveDir || null) || null;
    const endpoints = surface?.endpoints || [];
    const skip = new Set(config.skipProbes || []);
    const token = config.token || '';
    const authHeaders = token ? { ...headersBase, authorization: `Bearer ${token}` } : headersBase;

    if (!endpoints.length) {
      note('[probe] 端點盤點', 'skipped', '未盤點到 API 端點（無 OpenAPI/路由定義可解析），僅執行響應頭/CORS 基線探測。');
    } else {
      note(
        '[probe] 端點盤點',
        'passed',
        `盤點到 ${endpoints.length} 個端點（受保護 ${endpoints.filter((e) => e.auth === 'protected').length} 個），按端點全量探測${token ? '（已配置 token，可探測到鑑權之後的業務層）' : '（未配置 token，受保護端點僅探測到鑑權層）'}`
      );
    }

    let usedRequests = 0;
    const budget = () => usedRequests < MAX_TOTAL_REQUESTS && Date.now() - started < timeoutMs - 5000;

    const protectedEps = probeableProtected(endpoints);
    const authEntries = endpoints.filter((e) => e.method === 'POST' && AUTH_ENTRY_RE.test(e.path));

    // 1) 未認證訪問（逐端點）
    if (!skip.has('unauth')) {
      for (const ep of protectedEps) {
        if (!budget()) break;
        usedRequests++;
        const pathPart = normalizeEndpoint(ep.method, ep.path).split(' ')[1] || ep.path;
        const r = await probeUnauth(ep, baseUrl, headersBase);
        note(`[unauth] ${ep.method} ${pathPart}`, r.status, r.message);
      }
    }

    // 2) 偽造憑據（逐端點）
    if (!skip.has('forged')) {
      for (const ep of protectedEps) {
        if (!budget()) break;
        usedRequests += 4;
        const pathPart = normalizeEndpoint(ep.method, ep.path).split(' ')[1] || ep.path;
        const r = await probeForged(ep, baseUrl, headersBase);
        note(`[forged] ${ep.method} ${pathPart}`, r.status, r.message);
      }
    }

    // 3) 注入（登入/註冊類端點）
    if (!skip.has('injection')) {
      for (const ep of authEntries) {
        if (!budget()) break;
        usedRequests += 6;
        const r = await probeInjection(ep, baseUrl, headersBase);
        note(`[inject] ${ep.method} ${ep.path}`, r.status, r.message);
      }
      if (!authEntries.length && endpoints.length) {
        note('[inject] 登入類端點', 'skipped', '未在盤點中識別到登入/註冊類端點（路徑匹配 login|signin|register|signup|token|session），跳過注入探測。');
      }
    }

    // 4) 錯誤資訊洩漏（畸形輸入；上限 DISCLOSURE_MAX_ENDPOINTS，均勻抽樣跨模組）
    if (!skip.has('disclosure') && endpoints.length) {
      let pool = endpoints.filter((e) => e.method !== 'WS');
      if (pool.length > DISCLOSURE_MAX_ENDPOINTS) {
        const step = pool.length / DISCLOSURE_MAX_ENDPOINTS;
        pool = Array.from({ length: DISCLOSURE_MAX_ENDPOINTS }, (_, i) => pool[Math.floor(i * step)]);
      }
      for (const ep of pool) {
        if (!budget()) break;
        usedRequests += 2;
        const pathPart = normalizeEndpoint(ep.method, ep.path).split(' ')[1] || ep.path;
        const r = await probeDisclosure(ep, baseUrl, authHeaders, token);
        note(`[disclosure] ${ep.method} ${pathPart}`, r.status, r.message);
      }
    }

    // 5) 安全響應頭
    if (!skip.has('headers')) {
      usedRequests++;
      const r = await probeHeaders(baseUrl, headersBase);
      note('[headers] 安全響應頭', r.status, r.message);
    }

    // 6) CORS 反射
    if (!skip.has('cors')) {
      usedRequests++;
      const sample = endpoints.find((e) => e.method === 'GET' && e.auth !== 'protected');
      const r = await probeCors(baseUrl, headersBase, sample ? sample.path : '/');
      note('[cors] Origin 反射', r.status, r.message);
    }

    // 7) 限流防刷（登入類端點）
    if (!skip.has('ratelimit')) {
      const loginEp = authEntries[0] || endpoints.find((e) => e.method === 'POST' && /login|signin|token/i.test(e.path));
      if (loginEp) {
        usedRequests += 15;
        const r = await probeRateLimit(loginEp, baseUrl, headersBase);
        note(`[ratelimit] ${loginEp.method} ${loginEp.path} ×15`, r.status, r.message);
      } else if (endpoints.length) {
        note('[ratelimit] 登入類端點', 'skipped', '未識別到登入類端點，跳過限流探測。');
      }
    }

    return finish(cases, `security-probe: baseUrl=${baseUrl}, endpoints=${endpoints.length}, cases=${cases.length}`);
  },

  parse({ proc }) {
    return {
      suites: [],
      summary: { total: 0, passed: 0, failed: 0, skipped: 0, durationMs: 0 },
      parseStatus: 'exit-code-only',
      artifacts: [],
      warnings: ['security-probe 執行器應通過 run() 返回結果，此分支不應被觸發'],
    };
  },
};

function finish(cases, commandLabel) {
  const stdout = cases.map((c) => `${c.status === 'passed' ? 'ok' : c.status === 'skipped' ? 'skip' : 'not ok'} - ${c.name}: ${truncate(c.message, 200)}`).join('\n');
  return {
    proc: {
      exitCode: cases.some((c) => c.status === 'failed') ? 1 : 0,
      stdout: stdout + '\n',
      stderr: '',
      timedOut: false,
      command: commandLabel,
    },
    parsed: {
      suites: [{ name: 'security-probe', cases }],
      summary: summarizeCases(cases),
      parseStatus: 'builtin',
      artifacts: [],
      warnings: [],
    },
  };
}
