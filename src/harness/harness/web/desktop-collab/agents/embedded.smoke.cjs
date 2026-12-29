// Run under Electron against a temporary copy of the built app.asar.
const {app,dialog,BrowserWindow}=require('electron');
const {spawn,execFileSync}=require('node:child_process');
const fs=require('node:fs'), path=require('node:path'), assert=require('node:assert/strict');
const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'neral-embed-'));
app.setPath('userData',dir);
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
let fixture, bench;
async function run(){
  const source=path.resolve(process.argv[2]);
  const archive=path.join(dir,'app.asar');
  const raw=require('original-fs');
  raw.copyFileSync(source,archive);
  raw.cpSync(source+'.unpacked',archive+'.unpacked',{recursive:true});
  const runtime=path.join(archive+'.unpacked','agents','embedded-runtime');
  const exe=path.join(runtime,'NeralFixture.exe');
  for(const file of ['LICENSE-Freefall.txt','LICENSE.txt','Target.exe','python.exe','guard.py'])
    assert.ok(fs.existsSync(path.join(runtime,file)),file);
  execFileSync(path.join(process.env.SystemRoot,'Microsoft.NET/Framework64/v4.0.30319/csc.exe'),
      ['/nologo','/codepage:65001','/target:exe','/out:'+exe,'/r:System.Windows.Forms.dll','/r:System.Drawing.dll',path.join(__dirname,'native/NeralFixture.cs')],{windowsHide:true});
  fixture=spawn(exe,[],{cwd:dir,windowsHide:true});
  let output='',prompts=0;
  fixture.stdout.on('data',d=>output+=d);
  await sleep(600);
  bench=require(path.join(archive,'agents','window.cjs')).createWorkbench(path.join(dir,'agents'));
  bench.show();
  const win=BrowserWindow.getAllWindows()[0], wc=win.webContents;
  await new Promise(resolve=>wc.once('did-finish-load',resolve));
  win.show();win.focus();
  const js=code=>wc.executeJavaScript(code,true);
  const poll=async code=>{
    for(let i=0;i<75;i++){if(await js(code)) return;await sleep(100)}
    throw Error(code+' '+await js('document.querySelector("#embedded-error").textContent'));
  };
  dialog.showMessageBox=async(_,opts)=>{
    assert.ok(opts.detail.includes('NeralFixture '+fixture.pid));
    assert.ok(opts.detail.includes('Neral 中文 42'));
    assert.equal(opts.defaultId,0);
    return {response:++prompts===1?0:1};
  };
  await js('document.querySelector("#team-toggle").click();document.querySelector("[data-tab=freefall]").click();document.querySelector("#embedded-list").click()');
  await poll('[...document.querySelectorAll("#target option")].some(n=>n.textContent==="NeralFixture '+fixture.pid+'")');
  await js('(()=>{const t=document.querySelector("#target");t.selectedIndex=[...t.options].findIndex(n=>n.textContent==="NeralFixture '+fixture.pid+'");t.dispatchEvent(new Event("change"));const field=document.querySelector("#text");field.value="Neral 中文 42";field.dispatchEvent(new Event("input"))})()');
  for(let i=0;i<2;i++){
    await js('document.querySelector("#preview").click()');
    await poll('!document.querySelector("#apply").disabled');
    await js('document.querySelector("#apply").click()');
    await poll('!document.querySelector("#embedded-list").disabled');
    if(i===0) assert.equal(output,'');
  }
  await poll('document.querySelector("#embedded-status").textContent.includes("已写入")');
  assert.equal(output.trim(),'MATCH');
  assert.equal(prompts,2);
  console.log('PASS packaged runtime, offline preview, cancelled and verified writes');
}
app.whenReady().then(run).then(()=>0,e=>{console.error(e);return 1}).then(async code=>{
  fixture?.kill();await bench?.dispose();app.exit(code);
});
