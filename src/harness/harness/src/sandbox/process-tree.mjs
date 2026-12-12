import { spawn } from 'node:child_process';

const stopping = new WeakSet();
const graceMs = 500;

export function stopProcessTree(child, { exited = false } = {}) {
  if (!child?.pid || stopping.has(child)) return;
  stopping.add(child);

  const signalGroup = signal => {
    try { return process.kill(-child.pid, signal); }
    catch { return false; } // The group may have already exited.
  };
  const killChild = () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try { child.kill(); }
    catch { /* The child may have exited during shutdown. */ }
  };
  let groupSignalled = false;
  if (process.platform !== 'win32') {
    groupSignalled = signalGroup('SIGTERM');
    if (!groupSignalled) killChild();
  } else if (!exited) {
    try {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore', windowsHide: true, env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH },
      });
      killer.once('error', killChild);
      killer.once('exit', code => { if (code !== 0) killChild(); });
      killer.unref();
    } catch {
      killChild();
    }
  }

  // An exited parent can leave pipes open in descendants.
  setTimeout(() => {
    if (groupSignalled) signalGroup('SIGKILL');
    else killChild();
    child.stdout?.destroy();
    child.stderr?.destroy();
    child.stdin?.destroy();
  }, graceMs).unref();
}
