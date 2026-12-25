// 歸檔併發防寫：advisory 鎖（歸檔目錄下 .lock 檔案）。
// 場景：多個編輯器各拉起一個 MCP server 程式，同時寫同一個歸檔。程式無共享記憶體，只能靠檔案鎖。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fail } from './validate.js';

const STALE_MS = 30 * 60 * 1000; // 鎖超過 30 分鐘視為殘留（run_tests 自身超時預設 5 分鐘，長 run 也遠小於此）
const DEAD_PID_GRACE_MS = 5000; // 持鎖程式已死：留緩衝防誤判（剛建立就檢查 / pid 複用視窗）
const WAIT_MS = 2000; // 短暫等待吸收毫秒級併發；對方在跑長任務時等待無意義，快速報錯更誠實

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function withArchiveLock(archiveDir, fn) {
  const lockPath = path.join(archiveDir, '.lock');
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    let info = null;
    try {
      const fd = fs.openSync(lockPath, 'wx'); // 獨佔建立：併發搶鎖只有一個成功
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, host: os.hostname(), at: new Date().toISOString() }));
      fs.closeSync(fd);
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') fail('E_INTERNAL', `歸檔鎖建立失敗: ${e.message}`);
      try {
        info = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      } catch {}
      let age = 0;
      try {
        age = Date.now() - fs.statSync(lockPath).mtimeMs;
      } catch {
        continue; // 鎖剛好被釋放，重試搶鎖
      }
      const stale =
        age > STALE_MS ||
        (age > DEAD_PID_GRACE_MS && info?.pid && info.pid !== process.pid && !pidAlive(info.pid));
      if (stale) {
        try {
          fs.rmSync(lockPath, { force: true });
        } catch {}
        continue;
      }
      if (Date.now() >= deadline) {
        fail(
          'E_BUSY',
          `歸檔正被其他程式使用（${info?.pid ? `pid=${info.pid}` : '未知持鎖方'}，已持有 ${Math.round(age / 1000)}s）。` +
            `多編輯器場景請等對方操作完成；若確認無併發使用，刪除歸檔目錄下的 .lock 檔案後重試。`
        );
      }
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  try {
    return await fn();
  } finally {
    try {
      fs.rmSync(lockPath, { force: true });
    } catch {}
  }
}
