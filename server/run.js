import { spawn } from 'node:child_process';
import { normalizeWinCommand } from './paths.js';

// 有界捕獲：保留頭部 + 尾部，防止超長日誌撐爆記憶體/上下文
class StreamCap {
  constructor(cap = 512 * 1024) {
    this.cap = cap;
    this.head = '';
    this.tail = '';
    this.total = 0;
    this.truncated = false;
  }
  push(s) {
    this.total += s.length;
    if (this.head.length < this.cap * 0.7) {
      const take = s.slice(0, this.cap * 0.7 - this.head.length);
      this.head += take;
      s = s.slice(take.length);
    }
    if (s.length > 0) {
      const tailCap = this.cap * 0.3;
      this.tail = (this.tail + s).slice(-tailCap);
      if (this.total > this.cap) this.truncated = true;
    }
  }
  text() {
    if (!this.truncated) return this.head + this.tail;
    return this.head + `\n…[輸出過長已摺疊，共 ${this.total} 字元，省略中間部分]…\n` + this.tail;
  }
}

function killTree(child) {
  try {
    if (process.platform === 'win32') {
      if (child.pid) {
        spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
          shell: false,
          windowsHide: true,
        });
      }
    } else {
      child.kill('SIGTERM');
      const t = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {}
      }, 3000);
      if (typeof t.unref === 'function') t.unref();
    }
  } catch {
    /* 盡力而為 */
  }
}

export function runCommand({ cwd, command, timeoutMs = 300000, env }) {
  return new Promise((resolve) => {
    const useShell = process.platform === 'win32';
    // win32 宿主 shell 是 cmd.exe：命令位置的正斜線路徑會被當開關解析（0 用例直接失敗），
    // 執行前歸一為反斜線（僅命令位置 token；引數裡的開關/URL 不動）。已批准的舊路線因此無需重新批准。
    const finalCommand = useShell ? normalizeWinCommand(command) : command;
    let child;
    try {
      child = spawn(finalCommand, {
        cwd,
        shell: useShell,
        windowsHide: true,
        env: {
          ...process.env,
          NO_COLOR: '1',
          FORCE_COLOR: '0',
          CI: '1',
          PYTHONUNBUFFERED: '1',
          PYTHONDONTWRITEBYTECODE: '1', // 不在專案原始碼樹裡寫 __pycache__（沙箱用例 import 專案模組時）
          ...env,
        },
      });
    } catch (e) {
      resolve({
        exitCode: -1,
        stdout: '',
        stderr: `spawn 失敗: ${e?.message || e}`,
        timedOut: false,
        spawnError: String(e?.message || e),
      });
      return;
    }

    const outCap = new StreamCap();
    const errCap = new StreamCap();
    let timedOut = false;

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (d) => outCap.push(d));
    child.stderr?.on('data', (d) => errCap.push(d));

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);

    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({
        exitCode: -1,
        stdout: outCap.text(),
        stderr: (errCap.text() + `\n${e?.message || e}`).trim(),
        timedOut,
        spawnError: String(e?.message || e),
      });
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        exitCode: code === null ? (timedOut ? -1 : 1) : code,
        stdout: outCap.text(),
        stderr: errCap.text(),
        timedOut,
      });
    });
  });
}
