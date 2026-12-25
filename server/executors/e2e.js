// 宣告式 HTTP E2E 執行器（內建）：按 phase.steps 順序發請求、校驗期望、跨步驟傳變數。
// steps 是路線的一部分 → 批准時人工可評審"將要發出哪些請求"，且無需在專案裡安裝任何測試框架。
// step 格式: { name, method?, url, headers?, body?, expect?: { status?, bodyContains?, json? }, save?: { 變數名: 'json:點路徑' } }
import { summarizeCases } from '../result.js';
import { truncate } from '../validate.js';

const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

function getByPath(obj, dotPath) {
  let cur = obj;
  for (const key of String(dotPath).split('.')) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[key];
  }
  return cur;
}

function eq(a, b) {
  if (a === b) return true;
  return JSON.stringify(a) === JSON.stringify(b);
}

function interpolate(tpl, vars) {
  return String(tpl).replace(/\{\{([a-zA-Z0-9_-]+)\}\}/g, (raw, name) => {
    if (name in vars) return String(vars[name]);
    throw new Error(`插值變數 {{${name}}} 不存在（前置步驟失敗或未 save？）`);
  });
}

// 深度插值：物件 body 裡的字串值（如 { msg: "hello {{token}}" }）也要替換
function deepInterpolate(v, vars) {
  if (typeof v === 'string') return interpolate(v, vars);
  if (Array.isArray(v)) return v.map((x) => deepInterpolate(x, vars));
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, val] of Object.entries(v)) out[k] = deepInterpolate(val, vars);
    return out;
  }
  return v;
}

async function runStep(step, vars, timeoutMs) {
  const started = Date.now();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const headers = {};
    for (const [k, v] of Object.entries(step.headers || {})) {
      headers[k] = interpolate(v, vars);
    }
    let body;
    if (step.body !== undefined && step.body !== null) {
      const interpolated = deepInterpolate(step.body, vars);
      body = typeof step.body === 'string' ? interpolated : JSON.stringify(interpolated);
      if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
        headers['content-type'] = 'application/json';
      }
    }
    const res = await fetch(step.url, {
      method: step.method || 'GET',
      headers,
      body: body === undefined ? undefined : body,
      signal: ac.signal,
      redirect: 'follow',
    });
    const text = await res.text().catch(() => '');
    const ms = Date.now() - started;
    return { res, text, ms };
  } finally {
    clearTimeout(timer);
  }
}

function checkExpectations(step, res, text) {
  const problems = [];
  const expect = step.expect || {};
  if (expect.status !== undefined) {
    if (res.status !== expect.status) {
      problems.push(`期望狀態碼 ${expect.status}，實際 ${res.status}`);
    }
  } else if (res.status >= 400) {
    problems.push(`未指定期望狀態碼，預設要求 <400，實際 ${res.status}`);
  }
  if (expect.bodyContains !== undefined && !text.includes(expect.bodyContains)) {
    problems.push(`響應體不包含 ${JSON.stringify(truncate(expect.bodyContains, 80))}（響應體: ${JSON.stringify(truncate(text, 120))}）`);
  }
  if (expect.json && typeof expect.json === 'object') {
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      problems.push(`期望校驗 json 但響應體不是合法 JSON: ${JSON.stringify(truncate(text, 120))}`);
    }
    if (parsed !== null) {
      for (const [path, want] of Object.entries(expect.json)) {
        const actual = getByPath(parsed, path);
        if (!eq(actual, want)) {
          problems.push(`json["${path}"] 期望 ${JSON.stringify(want)}，實際 ${JSON.stringify(actual)}`);
        }
      }
    }
  }
  return problems;
}

function applySave(step, res, text, vars) {
  if (!step.save) return;
  let parsed = null;
  const canParse = Object.values(step.save).some((v) => String(v).startsWith('json:'));
  if (canParse) {
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(`save 需要解析 JSON，但響應體不是合法 JSON: ${JSON.stringify(truncate(text, 120))}`);
    }
  }
  for (const [name, spec] of Object.entries(step.save)) {
    const s = String(spec);
    if (s === 'status') {
      vars[name] = res.status;
    } else if (s === 'body') {
      vars[name] = text;
    } else if (s.startsWith('json:')) {
      vars[name] = getByPath(parsed, s.slice(5));
    } else {
      throw new Error(`save.${name} 的取值描述 "${s}" 不認識（支援 status / body / json:點路徑）`);
    }
  }
}

export const e2e = {
  id: 'e2e',
  label: '宣告式 HTTP E2E',
  artifactName: null,

  // 內建執行器：無需外部命令，按步驟序列請求
  async run({ steps, timeoutMs = 300000 }) {
    const list = Array.isArray(steps) ? steps : [];
    if (list.length === 0) {
      const cases = [
        {
          id: 'e2e::no-steps',
          name: 'steps 未配置',
          file: '',
          status: 'failed',
          durationMs: null,
          message: 'executor="e2e" 需要在階段裡配置 steps（宣告式 HTTP 步驟陣列）',
        },
      ];
      return {
        proc: { exitCode: 1, stdout: '', stderr: 'e2e: 未配置 steps', timedOut: false, command: '(e2e http)' },
        parsed: {
          suites: [{ name: 'e2e', cases }],
          summary: summarizeCases(cases),
          parseStatus: 'builtin',
          artifacts: [],
          warnings: [],
        },
      };
    }

    const perStep = Math.min(30000, Math.max(3000, Math.floor(timeoutMs / list.length)));
    // 內建變數：讓宣告式步驟可重入（每次 run 生成唯一測試資料，避免唯一索引衝突導致復跑必掛）
    // {{__TIMESTAMP__}} → 毫秒時間戳；{{__UNIQUE__}} → 本次執行唯一字尾
    const vars = {
      __TIMESTAMP__: String(Date.now()),
      __UNIQUE__: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
    };
    const cases = [];
    for (const step of list) {
      const name = String(step?.name || '未命名步驟');
      const label = `${step?.method || 'GET'} ${step?.url || '(無 url)'}`;
      if (!step || !METHODS.has(String(step.method || 'GET').toUpperCase()) || !/^https?:\/\//i.test(String(step.url || ''))) {
        cases.push({
          id: `e2e::step::${name}`,
          name: label,
          file: '',
          status: 'failed',
          durationMs: null,
          message: '步驟定義非法：method 須是標準 HTTP 方法、url 須是 http(s) 絕對地址',
        });
        continue;
      }
      // started 必須宣告在 try 之外：catch 是 try 的兄弟作用域，塊內 const 在 catch 不可見——
      // 任何一步 fetch 拋錯會讓整輪 e2e 崩成 ReferenceError（真實事故：E_INTERNAL ×2，見 20261223-103056 自檢 §1）
      const started = Date.now();
      try {
        const url = interpolate(step.url, vars);
        const { res, text, ms } = await runStep({ ...step, url }, vars, perStep);
        const problems = checkExpectations(step, res, text);
        if (problems.length === 0) {
          applySave(step, res, text, vars);
          cases.push({ id: `e2e::step::${name}`, name: `${label} → HTTP ${res.status}`, file: '', status: 'passed', durationMs: ms, message: `HTTP ${res.status}（${ms}ms）` });
        } else {
          cases.push({ id: `e2e::step::${name}`, name: label, file: '', status: 'failed', durationMs: ms, message: problems.join('；') });
        }
      } catch (e) {
        const code = e?.cause?.code || '';
        const msg = e?.name === 'AbortError' ? `超時（>${perStep}ms）` : String(e?.message || e) + (code ? ` (${code})` : '');
        cases.push({ id: `e2e::step::${name}`, name: label, file: '', status: 'failed', durationMs: Date.now() - started, message: msg });
      }
    }

    const stdout = cases.map((c) => `${c.status === 'passed' ? 'ok' : 'not ok'} - ${c.name}: ${c.message}`).join('\n');
    return {
      proc: {
        exitCode: cases.some((c) => c.status === 'failed') ? 1 : 0,
        stdout: stdout + '\n',
        stderr: '',
        timedOut: false,
        command: `e2e http: ${list.length} steps`,
      },
      parsed: {
        suites: [{ name: 'e2e', cases }],
        summary: summarizeCases(cases),
        parseStatus: 'builtin',
        artifacts: [],
        warnings: [],
      },
    };
  },

  parse({ proc }) {
    return {
      suites: [],
      summary: { total: 0, passed: 0, failed: 0, skipped: 0, durationMs: 0 },
      parseStatus: 'exit-code-only',
      artifacts: [],
      warnings: ['e2e 執行器應通過 run() 返回結果，此分支不應被觸發'],
    };
  },
};
