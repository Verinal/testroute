import { truncate } from './validate.js';

// 統一用例狀態：passed | failed | skipped
export const CASE_STATUSES = ['passed', 'failed', 'skipped'];

export function summarizeCases(cases) {
  const s = { total: cases.length, passed: 0, failed: 0, skipped: 0, durationMs: 0 };
  for (const c of cases) {
    if (c.status === 'passed') s.passed++;
    else if (c.status === 'failed') s.failed++;
    else s.skipped++;
    if (typeof c.durationMs === 'number') s.durationMs += c.durationMs;
  }
  return s;
}

export function statusFromRun({ exitCode, summary }) {
  if (exitCode !== 0) return 'failed';
  if (summary.failed > 0) return 'failed';
  if (summary.total === 0) return 'passed-empty';
  return 'passed';
}

// 收集失敗用例（供 LLM 做 triage，不回傳全量日誌）
export function collectFailures(result, limit = 20) {
  const failures = [];
  for (const suite of result.suites || []) {
    for (const c of suite.cases || []) {
      if (c.status === 'failed') {
        failures.push({
          id: c.id,
          name: c.name,
          file: c.file || '',
          message: truncate(c.message, 400),
        });
        if (failures.length >= limit) return failures;
      }
    }
  }
  return failures;
}

// 失敗指紋：全部失敗用例的穩定簽名（suite+用例 id+報錯字首雜湊）。
// 用於識別"同一批失敗的復跑"——指紋一致時 triage 歸因可自動繼承（carriedFrom 留痕），
// 指紋不同（修復生效/新失敗）則照常要求重新歸因。無失敗用例（如崩潰 0 用例）返回 null。
export function failureFingerprint(result) {
  const parts = [];
  for (const suite of result?.suites || []) {
    for (const c of suite.cases || []) {
      if (c.status === 'failed') {
        // 訊息按空白歸一後再取字首：同樣的失敗在不同格式化輸出下指紋保持一致
        parts.push(`${suite.name || ''}|${c.id || c.name || ''}|${String(c.message || '').replace(/\s+/g, ' ').slice(0, 120)}`);
      }
    }
  }
  if (!parts.length) return null;
  parts.sort();
  const joined = parts.join('\n');
  let h = 5381;
  for (let i = 0; i < joined.length; i++) h = ((h << 5) + h + joined.charCodeAt(i)) | 0;
  return `fp${(h >>> 0).toString(16)}-${parts.length}`;
}

// flaky 識別：首次失敗 → 復跑。把第一次的失敗用例與第二次結果對賬：
// 復跑通過的用例標 flaky（不穩定，不按真實失敗處理），仍失敗的如實保留。返回 flaky 用例 id 列表。
export function mergeFlakyRetry(first, second) {
  const failedIds = new Set();
  for (const suite of first.suites || []) {
    for (const c of suite.cases || []) {
      if (c.status === 'failed') failedIds.add(c.id);
    }
  }
  const flakyCases = [];
  for (const suite of second.suites || []) {
    for (const c of suite.cases || []) {
      if (c.status === 'passed' && failedIds.delete(c.id)) {
        c.flaky = true;
        c.message = `flaky：首次執行失敗，復跑通過（不穩定用例）${c.message ? `\n${c.message}` : ''}`;
        flakyCases.push(c.id);
      }
    }
  }
  const notes = [];
  if (flakyCases.length) {
    notes.push(
      `flaky 識別：${flakyCases.length} 個用例首次失敗、復跑通過（不穩定用例，先修用例穩定性再依賴）: ${flakyCases.slice(0, 10).join(', ')}`
    );
  } else if (failedIds.size) {
    notes.push(`復跑仍有 ${failedIds.size} 個用例失敗（非 flaky，按真實失敗處理）`);
  } else if (first.exitCode !== 0 && second.exitCode === 0) {
    notes.push(`flaky 識別：首次執行失敗（exit=${first.exitCode}），復跑通過——疑似環境不穩定`);
  } else if (first.exitCode !== 0) {
    notes.push(`復跑仍失敗（exit=${second.exitCode}），按真實失敗處理`);
  }
  second.retryOf = first.runId || null;
  second.warnings = [...(second.warnings || []), ...notes];
  return flakyCases;
}

export function emptySummary() {
  return { total: 0, passed: 0, failed: 0, skipped: 0, durationMs: 0 };
}
