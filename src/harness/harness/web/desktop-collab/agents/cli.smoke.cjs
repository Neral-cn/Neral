// Explicit smoke run: node agents/cli.smoke.cjs <cwd>
// Starts all three CLIs in parallel PTY sessions inside a scratch repo,
// collects output, then exits them without typing anything or touching login.
// Never executed by the test suite or the app; run it by hand only.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { detectClis, spawnCli } = require('./cli.cjs');

const cwd = process.argv[2];
if (!cwd || !path.isAbsolute(cwd) || !fs.existsSync(cwd)) {
  console.error('usage: node agents/cli.smoke.cjs <absolute-cwd>');
  process.exit(2);
}

const stripAnsi = s => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');
const outputOf = pty => {
  const chunks = [];
  pty.onData(d => { if (chunks.length < 200) chunks.push(d); });
  return () => stripAnsi(chunks.join(''));
};
const settle = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const detected = await detectClis();
  console.log('detect:', JSON.stringify(detected));
  const usable = detected.filter(item => item.available);
  assert.ok(usable.length >= 1, 'no CLI available');
  const exited = new Map();
  const sessions = usable.map(item => {
    const pty = spawnCli({ cli: item.id, cwd, cols: 100, rows: 30 });
    exited.set(item.id, false);
    pty.onExit(({ exitCode }) => { exited.set(item.id, true); console.log(`exit ${item.id}: code=${exitCode}`); });
    return { id: item.id, pty, text: outputOf(pty) };
  });
  await settle(15000); // Let each CLI paint its banner without any input.
  const report = [];
  for (const session of sessions) {
    const text = session.text();
    console.log(`--- ${session.id} output (${text.length} chars) ---`);
    console.log(text.slice(0, 400).trimEnd() || '(no output)');
    report.push({ id: session.id, chars: text.length, alive: !exited.get(session.id) });
  }
  for (const session of sessions) session.pty.kill();
  await settle(3000);
  for (const session of sessions) {
    if (!exited.get(session.id)) { session.pty.kill(); await settle(2000); }
  }
  const leftover = report.filter(item => !exited.get(item.id));
  console.log('summary:', JSON.stringify(report), 'pending_exit:', leftover.map(item => item.id));
  process.exit(leftover.length ? 1 : 0);
})().catch(error => { console.error(error); process.exit(1); });
