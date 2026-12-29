const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(),'neral-isolated-'));
app.setPath('userData',root);
const archive = process.argv.find(a=>a.endsWith('app.asar'));
const dir = archive ? path.join(archive,'agents') : __dirname;
const { createFreefall } = require(path.join(dir,'freefall.cjs'));
app.on('window-all-closed',()=>{});
app.whenReady().then(async()=>{
  const adapter = createFreefall();
  const result = await adapter.test();
  console.log(result);
  assert.match(result.detail,/失焦后注入被拒绝/);
  assert.equal((await adapter.stop()).running,false);
  assert.equal(BrowserWindow.getAllWindows().length,0);
  app.exit(0);
}).catch(e=>{console.error(e);app.exit(1)});

