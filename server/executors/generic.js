import fs from 'node:fs';
import path from 'node:path';
import { emptySummary } from '../result.js';

// 通用執行器：跑任意命令列（自定義冒煙指令碼、npm run xxx、node --test 等）。
// 判定依據 exit code；並盡力從輸出解析**用例級結果**，讓歸檔的 summary/checkpoint/報告
// 拿到逐用例明細而不是隻有彙總數字（"passed 但無用例級結果"會讓報告失信——update_phase
// 的用例級結果門禁會攔下這種 passed）。
//
// 識別的結果來源（按優先順序）：
// 1) 結果檔案: 環境變數 TESTROUTE_RESULTS_FILE 指向的 JSON 陣列，元素為
//    { name, status: "passed"|"failed"|"skipped", message?, durationMs? } 或 "PASS | 名稱" 字串
// 2) 逐行結果: 以 "PASS |" / "FAIL |" / "SKIP |"（或 "ok - " / "not ok - "，TAP 的 "ok N - " / "not ok N - "，
//    或 go test 的 "--- PASS: Name (0.00s)" / "--- FAIL: Name" / "--- SKIP: Name"）開頭的行，
//    豎線/破折號後是用例名 → 解析成具名用例；TAP 的 not ok 行還會提取其後縮排 YAML 診斷塊裡的
//    error/message 作為失敗原因（tapYamlMessage），尾部彙總註釋（# duration_ms 等）永不充當失敗訊息
// 3) 彙總行:  Total: 25, Passed: 23, Failed: 2   （skipped = total-passed-failed）
//    ——只有彙總行解析不出用例名，cases 仍為空；這種 run 不許以 passed 收口（門禁在 updatePhase）
// 4) exit code 兜底
const LINE_RE = /^(PASS\s*\||FAIL\s*\||SKIP\s*\||ok(?:\s+\d+)?\s+-\s|not\s+ok(?:\s+\d+)?\s+-\s|---\s+(?:PASS|FAIL|SKIP):\s)/;
const SUMMARY_RE = /Total:\s*(\d+),\s*Passed:\s*(\d+),\s*Failed:\s*(\d+)/i;

// TAP YAML 診斷塊：not ok 行之後縮排的 `--- … ...` 塊裡藏著真實失敗原因
//（node --test --test-reporter=tap 的 error: |- 多行塊）。只對 TAP 式 not ok 行生效——
// 沒有它，失敗用例的 message 只能兜底到 TAP 尾註釋（如 "# duration_ms 12.3"），對歸因毫無價值。
function tapYamlMessage(lines, startIdx) {
  const chunk = [];
  for (let i = startIdx + 1; i < lines.length; i++) {
    const l = lines[i];
    if (!l.trim()) {
      chunk.push('');
      continue;
    }
    if (/^\s/.test(l)) chunk.push(l);
    else break; // 非縮排非空行 = 下一條測試點 / 彙總註釋 / YAML 塊結束
  }
  const text = chunk.join('\n');
  // error: |- / error: | 多行塊 → 取縮排更深的內容行，首條非空行即斷言錯誤本體
  let m = /^[ \t]+error:[ \t]*\|[+-]?[ \t]*\n((?:[ \t]{4,}.*\n?)+)/m.exec(text);
  if (m) {
    const first = m[1]
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (first.length) return first[0] + (first.length > 1 ? ` …（完整錯誤見 raw/ 日誌，共 ${first.length} 行）` : '');
  }
  // error: 'xxx' 內聯（第二個 error 鍵常是被測程式碼丟擲的原始異常）
  m = /^[ \t]+error:[ \t]*['"](.+?)['"][ \t]*$/m.exec(text);
  if (m) return m[1].trim();
  // message: 兜底（部分 TAP 生產者的失敗說明鍵）
  m = /^[ \t]+message:[ \t]*['"]?(.+?)['"]?[ \t]*$/m.exec(text);
  return m ? m[1].trim() : null;
}

// TAP 尾部彙總註釋（# tests/pass/fail/duration_ms …）不是任何用例的失敗原因，
// 兜底取"最後一行"時必須跳過它們，否則報告裡的失敗訊息會是 duration_ms 這類噪音
const TAP_FOOTER_RE = /^#\s*(tests|pass|fail|cancelled|skipped|todo|duration_ms|plan)\b/;

function caseFromLine(line) {
  const t = line.trim();
  const m = LINE_RE.exec(t);
  if (!m) return null;
  const head = m[1];
  let name = t.slice(head.length).trim();
  if (/^---/.test(head)) name = name.replace(/\s*\(\d+(?:\.\d+)?s\)\s*$/, '').trim(); // go test 的時長字尾
  if (!name) return null;
  let status = 'passed';
  if (/^FAIL/.test(head) || /^not ok/.test(head) || /FAIL:/.test(head)) status = 'failed';
  else if (/^SKIP/.test(head) || /SKIP:/.test(head)) status = 'skipped';
  return { name, status };
}

function caseFromEntry(e) {
  if (typeof e === 'string') return caseFromLine(e) || { name: e.trim(), status: 'passed' };
  if (!e || typeof e !== 'object' || typeof e.name !== 'string' || !e.name.trim()) return null;
  const status = ['passed', 'failed', 'skipped'].includes(e.status) ? e.status : 'passed';
  const c = { name: e.name.trim(), status };
  if (typeof e.message === 'string' && e.message.trim()) c.message = e.message.trim();
  if (Number.isFinite(e.durationMs)) c.durationMs = e.durationMs;
  if (typeof e.file === 'string' && e.file.trim()) c.file = e.file.trim(); // 用例檔案（案例卡/殘留申報通道，v0.8.3）
  return c;
}

export const generic = {
  id: 'generic',
  label: '通用命令',
  artifactName: null,
  buildCommand({ command }) {
    return command;
  },
  parse({ proc, outDir }) {
    const stdout = String(proc.stdout || '');
    const stderr = String(proc.stderr || '');
    const summary = emptySummary();
    const warnings = [];
    let parseStatus = 'exit-code-only';

    // ① 結果檔案（最結構化）：逐用例 name/status/message
    let cases = [];
    if (outDir) {
      try {
        const rf = path.join(outDir, 'case-results.json');
        if (fs.statSync(rf).isFile()) {
          const arr = JSON.parse(fs.readFileSync(rf, 'utf8'));
          if (Array.isArray(arr)) {
            cases = arr.map(caseFromEntry).filter(Boolean);
            if (cases.length) parseStatus = 'results-file';
          }
        }
      } catch {
        /* 結果檔案缺失/損壞 → 落到逐行解析 */
      }
    }

    // ② 逐行結果（PASS | 名稱 / ok - 名稱 / not ok - 名稱）。stdout 為主，stderr 併入掃描
    //（不少 runner 把失敗行打到 stderr，如 tape/自研 assert 指令碼），按 內容+狀態 去重
    if (!cases.length) {
      const seen = new Set();
      const allLines = `${stdout}\n${stderr}`.split(/\r?\n/);
      for (let i = 0; i < allLines.length; i++) {
        const c = caseFromLine(allLines[i]);
        if (!c) continue;
        const key = `${c.status}|${c.name}`;
        if (seen.has(key)) continue;
        // TAP not ok 行：診斷塊裡的 error 才是失敗原因（斷言錯誤本體）
        if (c.status === 'failed' && /^not\s+ok/.test(allLines[i].trim())) {
          c.message = tapYamlMessage(allLines, i) || undefined;
        }
        seen.add(key);
        cases.push(c);
      }
      if (cases.length) parseStatus = 'stdout-cases';
    }

    // ③ 彙總行：只有數字，沒有用例名（cases 仍為空——彙總行不算用例級結果）
    const totalLine = SUMMARY_RE.exec(stdout);
    if (cases.length) {
      // 用例級結果優先：summary 從逐用例推導（彙總行數字若與逐用例矛盾，以用例為準並警告）
      summary.total = cases.length;
      summary.passed = cases.filter((c) => c.status === 'passed').length;
      summary.failed = cases.filter((c) => c.status === 'failed').length;
      summary.skipped = cases.filter((c) => c.status === 'skipped').length;
      if (totalLine) {
        const lt = Number(totalLine[1]);
        const lp = Number(totalLine[2]);
        if (lt !== summary.total || lp !== summary.passed) {
          warnings.push(
            `stdout 彙總行（Total: ${lt}, Passed: ${lp}）與逐用例結果（${summary.total} 條 / ${summary.passed} 過）不一致，以逐用例為準——彙總行只是列印數字，用例級結果才是賬本。`
          );
        }
      }
    } else if (totalLine) {
      summary.total = Number(totalLine[1]);
      summary.passed = Number(totalLine[2]);
      summary.failed = Number(totalLine[3]);
      summary.skipped = Math.max(0, summary.total - summary.passed - summary.failed);
      parseStatus = 'stdout-summary';
      warnings.push(
        'generic run 只解析到彙總行、沒有任何用例級結果——update_phase 標 passed 會被用例級結果門禁攔下。' +
          '讓指令碼逐用例寫 TESTROUTE_RESULTS_FILE 指向的檔案（JSON 陣列，元素 {name, status, message?}），或逐行輸出 "PASS | 用例名" / "FAIL | 用例名"。'
      );
    } else if (proc.exitCode === 0) {
      warnings.push(
        'generic run 未解析到任何用例級結果（僅 exit code）——update_phase 標 passed 會被用例級結果門禁攔下。' +
          '讓指令碼逐用例寫 TESTROUTE_RESULTS_FILE 指向的檔案，或逐行輸出 "PASS | 用例名" / "FAIL | 用例名"，或輸出 "Total: N, Passed: X, Failed: Y" 彙總行。'
      );
    }

    // 失敗時若無任何用例級結果，合成一條偽用例（id='run'，與 record_triage 的約定 caseId 一致）：
    // 讓 failures 列表與失敗指紋能錨定這條失敗，而不是隻靠 summary 數字
    const commandFailed = proc.exitCode !== 0 || summary.failed > 0;
    const tailLine = (s, skipTapFooter) => {
      const ls = String(s || '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      if (skipTapFooter) {
        for (let i = ls.length - 1; i >= 0; i--) if (!TAP_FOOTER_RE.test(ls[i])) return ls[i];
        return '';
      }
      return ls.pop() || '';
    };
    const pseudoCase = commandFailed && !cases.length
      ? [
          {
            name: 'generic',
            cases: [
              {
                id: 'run',
                name: '命令執行（generic 偽用例）',
                status: 'failed',
                message: tailLine(stderr) || tailLine(stdout, true) || `命令退出碼 ${proc.exitCode}`,
              },
            ],
          },
        ]
      : [];

    const suites = cases.length
      ? [
          {
            name: 'generic',
            cases: cases.map((c) => {
              const out = { id: c.name, ...c };
              if (out.status === 'failed' && !out.message) {
                out.message = tailLine(stderr) || tailLine(stdout, true) || '用例失敗';
              }
              return out;
            }),
          },
        ]
      : pseudoCase;

    return {
      suites,
      summary,
      parseStatus,
      artifacts: [],
      warnings,
    };
  },
};
