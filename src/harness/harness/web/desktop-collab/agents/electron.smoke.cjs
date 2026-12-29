// Explicit integration run under Electron. Only temporary folders are touched.
// 覆盖三种选目录结果：已提交仓库（独立 worktree）、普通文件夹、未提交仓库（共享目录）。
const {app, dialog, BrowserWindow} = require('electron');
const {execFileSync} = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(),'Neral-验证-'));
app.setPath('userData', root);
const repo = path.join(root,'中文 仓库');
fs.mkdirSync(repo);
const git = (...args) => execFileSync('git',args,{cwd:repo,windowsHide:true});
git('init','-q');
git('-c','user.name=Neral','-c','user.email=test@example.invalid','-c','commit.gpgsign=false','commit','-qm','baseline','--allow-empty');
const sharedDir = path.join(root,'普通 文件夹');
fs.mkdirSync(sharedDir);
fs.writeFileSync(path.join(sharedDir,'原有.txt'),'keep\n');
const unbornRepo = path.join(root,'未提交 仓库');
fs.mkdirSync(unbornRepo);
execFileSync('git',['init','-q'],{cwd:unbornRepo,windowsHide:true});
const wait = ms => new Promise(done=>setTimeout(done,ms));
let bench;
async function run() {
  dialog.showOpenDialog = async () => ({filePaths:[repo]});
  const packaged = process.argv.find(a=>a.endsWith('app.asar'));
  if (packaged) Object.defineProperty(process,'resourcesPath',{value:path.dirname(path.resolve(packaged))});
  const entry = packaged ? path.resolve(packaged,'agents','window.cjs') : './window.cjs';
  const cliModule = require(packaged ? path.resolve(packaged,'agents','cli.cjs') : './cli.cjs');
  const originalSpawn = cliModule.spawnCli;
  let firstEnv;
  cliModule.spawnCli = options=>{
    firstEnv ??= options.mailboxEnv;
    return originalSpawn(options);
  };
  bench = require(entry).createWorkbench(path.join(root,'agents'));
  bench.show();
  const window = BrowserWindow.getAllWindows()[0];
  const wc = window.webContents;
  const js = code=>wc.executeJavaScript(code);
  const capture = async name=>{
    // 隐藏窗口的合成器可能返回滞后帧，先强制重绘并等一拍。
    wc.invalidate();
    await wait(400);
    fs.writeFileSync(path.join(root,name+'.png'),(await wc.capturePage()).toPNG());
  };
  const poll = async (check,label,ms=20000)=>{
    const end=Date.now()+ms;
    for(;;){
      const value=await check();
      if(value) return value;
      if(Date.now()>end) throw Error('超时: '+label);
      await wait(300);
    }
  };
  console.log('QA',root);
  await new Promise(resolve=>wc.once('did-finish-load',resolve));
  const ap = 'window.neralAgents.';
  const agents = await js(ap+'detect()');
  console.log('detected',agents.map(a=>a.id+':'+a.available).join(', '));
  await js('document.fonts.ready.then(()=>true)');
  await wait(700);
  assert.equal(await js('document.fonts.check(\'250 16px "Source Han Serif SC"\') && document.querySelector("header img").naturalWidth>0 && getComputedStyle(document.body).backgroundImage.includes("paper.png")'),true);
  await capture('initial');
  assert.equal(agents.filter(a=>a.available).length,3);
  await assert.rejects(js(ap+'start({repo:"invalid",cli:"codex"})'));

  // 一、已提交仓库：选目录 → 启动面板 → 三个智能体并行 → 分屏。
  const openPanel = async (folder,label)=>{
    dialog.showOpenDialog = async () => ({filePaths:[folder]});
    await js('document.getElementById("pick-repo").click()');
    await poll(()=>js('!document.getElementById("launcher").hidden'),label);
  };
  await openPanel(repo,'启动面板出现');
  assert.equal(await js('document.body.classList.contains("choosing")'),true);
  assert.equal(await js('document.querySelectorAll("#choices input").length'),3);
  assert.equal(await js('[...document.querySelectorAll("#choices input")].every(b=>b.checked&&!b.disabled)'),true);
  assert.match(await js('document.getElementById("folder-info").textContent'),/独立分支/);
  assert.match(await js('document.getElementById("folder-mode").textContent'),/Git/);
  assert.equal(await js('document.getElementById("repo-label").title'),fs.realpathSync.native(repo));
  // 取消后应该回到空态，而不是留下空白舞台。
  await js('document.getElementById("back").click()');
  await wait(300);
  assert.equal(await js('document.body.classList.contains("is-empty")'),true);
  assert.equal(await js('document.getElementById("launcher").hidden'),true);
  assert.equal(await js('document.getElementById("repo-label").textContent'),'选择本地文件夹');
  await openPanel(repo,'重新选中面板');
  await capture('launcher');
  await js('document.getElementById("launch-group").click()');
  await poll(async()=>(await js(ap+'list()')).filter(s=>s.state==='running').length===3,'三个会话启动');
  await poll(()=>js('document.getElementById("launcher").hidden'),'面板收起');
  assert.equal(await js('document.body.classList.contains("choosing")'),false);
  assert.equal(await js('document.getElementById("stage").dataset.layout'),'split');
  await wait(1200);
  assert.equal(await js('document.querySelectorAll(".ag-pane:not([hidden]) .xterm").length'),2);
  await wait(3500);
  await capture('running');
  const running = (await js(ap+'list()')).filter(s=>s.state==='running');
  assert.equal(new Set(running.map(s=>s.cwd)).size,3);
  const exec = require('node:util').promisify(require('node:child_process').execFile);
  const mail = async (...args)=>{
    const {stdout}=await exec(process.execPath,[cliModule.mailToolPath(),...args],{
      windowsHide:true,timeout:6000,
      env:{SystemRoot:process.env.SystemRoot,ELECTRON_RUN_AS_NODE:'1',...firstEnv}
    });
    return JSON.parse(stdout).result;
  };
  const sent=await mail('send','--request-id',require('node:crypto').randomUUID(),'--to','operator','--text','进度核对');
  await js('document.querySelector("#team-toggle").click();document.querySelector("[data-tab=messages]").click()');
  await poll(()=>js('!!document.querySelector("[data-action=reply]")'),'收到会话消息');
  await js(`(()=>{
    document.querySelector('[data-action=reply]').click();
    const field=document.querySelector('#team-send-text');
    field.value='已收到';field.dispatchEvent(new Event('input',{bubbles:true}));
    document.querySelector('[data-action=send]').click();
  })()`);
  await poll(async()=>(await mail('list')).messages.some(m=>m.replyTo===sent.id && m.text==='已收到'),'命令行收到界面回复');
  await capture('messages');
  await js('document.querySelector("#team-close").click()');
  console.log('PASS CLI to UI and threaded reply');
  // mkdtemp 可能返回 8.3 短路径，工作树 cwd 是 realpath，统一按长路径比较。
  const worktreeRoot = fs.realpathSync.native(path.join(root,'agents','worktrees'));
  for(const s of running){
    assert.equal(s.mode,'worktree');
    assert.equal(s.branch,'neral/'+s.id);
    assert.ok(s.cwd.startsWith(worktreeRoot));
    const key = JSON.stringify(s.id);
    const r = await js(ap+'attach('+key+')');
    assert.equal(r.session.state,'running');
    assert.ok(r.output.length);
    await js(ap+'resize('+key+',100,30)');
    fs.writeFileSync(path.join(s.cwd,'样本.txt'),s.cli);
    const change = await js(ap+'status('+key+')');
    assert.deepEqual(Array.from(change.files),['样本.txt']);
  }
  assert.ok(!fs.existsSync(path.join(repo,'样本.txt')));
  assert.equal(execFileSync('git',['status','--porcelain'],{cwd:repo,encoding:'utf8'}).trim(),'');
  await js('document.querySelector(".ag-tab").focus()');
  wc.sendInputEvent({type:'keyDown',keyCode:'Down'});
  wc.sendInputEvent({type:'keyUp',keyCode:'Down'});
  await wait(120);
  assert.equal(await js('document.activeElement===document.querySelectorAll(".ag-tab")[1]'),true);
  await js('document.activeElement.blur()');
  await js(ap+'stop('+JSON.stringify(running[0].id)+')');
  assert.equal(await js(ap+'resize('+JSON.stringify(running[0].id)+',90,25)'),false);
  assert.equal(await js(ap+'write('+JSON.stringify(running[0].id)+',"")'),false);
  await wait(2000);
  const left = (await js(ap+'list()')).filter(s=>s.state==='running');
  assert.equal(left.length,2);
  const again = await js(ap+'attach('+JSON.stringify(left[0].id)+')');
  assert.equal(again.session.state,'running');
  for(const s of left) await js(ap+'stop('+JSON.stringify(s.id)+')');
  await wait(1200);

  // 二、普通文件夹：使用共享目录，直接把改动写进原文件夹。
  await openPanel(sharedDir,'共享面板出现');
  assert.equal(await js('document.getElementById("repo-label").title'),fs.realpathSync.native(sharedDir));
  assert.equal(await js('document.getElementById("folder-info").classList.contains("shared")'),true);
  assert.match(await js('document.getElementById("folder-info").textContent'),/所有智能体将直接使用同一目录/);
  assert.match(await js('document.getElementById("folder-mode").textContent'),/共享目录/);
  const onlyCodex = `(async()=>{
    for(const box of document.querySelectorAll('#choices input')) box.checked = box.value==='codex' && !box.disabled;
    document.getElementById('choices').dispatchEvent(new Event('change',{bubbles:true}));
    return document.getElementById('launch-group').textContent;
  })()`;
  assert.match(await js(onlyCodex),/启动/);
  await capture('shared');
  await js('document.getElementById("launch-group").click()');
  const sharedSession = await poll(async()=>
    (await js(ap+'list()')).find(s=>s.state==='running'&&s.mode==='folder'),'共享会话启动');
  assert.equal(sharedSession.cwd,fs.realpathSync.native(sharedDir));
  assert.equal(sharedSession.branch,null);
  fs.writeFileSync(path.join(sharedSession.cwd,'智能体产物.txt'),'shared');
  assert.equal(fs.readFileSync(path.join(sharedDir,'智能体产物.txt'),'utf8'),'shared');
  await wait(3500);
  await capture('shared-running');
  await js(ap+'stop('+JSON.stringify(sharedSession.id)+')');
  await wait(800);

  // 三、未提交仓库：也走共享目录，并明确提示还没有提交。
  await openPanel(unbornRepo,'未提交仓库面板');
  assert.match(await js('document.getElementById("folder-info").textContent'),/还没有提交/);
  await js(onlyCodex);
  await js('document.getElementById("launch-group").click()');
  const unbornSession = await poll(async()=>
    (await js(ap+'list()')).find(s=>s.state==='running'&&s.mode==='unborn'),'未提交仓库会话启动');
  assert.equal(unbornSession.cwd,fs.realpathSync.native(unbornRepo));
  await js(ap+'stop('+JSON.stringify(unbornSession.id)+')');
  await wait(800);
  console.log('PASS');
}
app.whenReady().then(run).then(()=>0,err=>{console.error(err);return 1}).then(async code=>{
  await bench?.dispose();
  await wait(750);
  app.exit(code);
});
