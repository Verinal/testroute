/**
 * @testroute 案例
 * 目的: node:test 自定義 reporter——框架級收集逐用例結果寫入 TESTROUTE_RESULTS_FILE，
 *       滿足 TestRoute generic 執行器的用例級結果硬義務（出路①）
 * 前置: Node ≥20（--test-reporter 支援自定義模組）；TESTROUTE_RESULTS_FILE 由 run_tests 注入
 * 步驟: 1) 消費測試事件流 2) test:pass/test:fail 提取用例名與狀態 3) 流結束後寫結果檔案
 * 資料: 無外部資料；結果檔案路徑來自環境變數
 * 預期: TESTROUTE_RESULTS_FILE 生成合法 JSON 陣列，每元素含 name/status
 * 清理: 無副作用（僅寫引擎指定的結果檔案）
 *
 * 用法（命令裡用 <skillDir> 絕對路徑引用本檔案，相對路徑必須帶 ./ 字首）:
 *   node --test --test-reporter="<skillDir>/scripts/reporters/node-test-results-reporter.mjs" <沙箱用例檔案>
 */
const results = [];

export default async function* (source) {
  for await (const ev of source) {
    const d = ev?.data ?? {};
    if ((ev.type === 'test:pass' || ev.type === 'test:fail') && typeof d.name === 'string' && d.name.trim()) {
      const entry = { name: d.name.trim(), status: ev.type === 'test:pass' ? 'passed' : 'failed' };
      const msg = d.details?.error?.message;
      if (entry.status === 'failed' && typeof msg === 'string' && msg.trim()) entry.message = msg.trim();
      if (Number.isFinite(d.details?.duration_ms)) entry.durationMs = Math.round(d.details.duration_ms);
      results.push(entry);
    }
    yield d.raw ?? '';
  }
  const target = process.env.TESTROUTE_RESULTS_FILE;
  if (target) {
    const fs = await import('node:fs');
    fs.writeFileSync(target, JSON.stringify(results, null, 2));
  }
}
