// Use a fresh loopback server, profile and synthetic project. No CLI sessions are started.
const {app,BrowserWindow,dialog} = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const wait = ms=>new Promise(resolve=>setTimeout(resolve,ms));
const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(),'neral-nav-'));
const password = require('node:crypto').randomUUID();
for(const key of Object.keys(process.env)) if(key.startsWith('NERAL_')) delete process.env[key];
Object.assign(process.env,{NERAL_DATA_DIR:root,NERAL_HOST:'127.0.0.1',NERAL_PORT:'0',
  NERAL_ALLOW_INSECURE_HTTP:'1',NERAL_BOOTSTRAP_USERNAME:'admin',NERAL_BOOTSTRAP_PASSWORD:password});
const archive = process.argv.find(a=>a.endsWith('app.asar'));
process.argv = process.argv.slice(0,2);
BrowserWindow.prototype.show = function(){};
dialog.showErrorBox = (title,message)=>console.error(title,message);
console.log('QA',root);
async function test(win) {
  const wc=win.webContents;
  const js=(s,gesture=false)=>wc.executeJavaScript(s,gesture);
  await wait(500);
  assert.equal(new URL(wc.getURL()).hostname,'127.0.0.1');
  const id=await js(`(async()=>{
    const post=async(route,body)=>{
      const csrf=document.cookie.match(/neral_csrf=([^;]+)/)?.[1];
      const headers={'Content-Type':'application/json','Idempotency-Key':crypto.randomUUID()};
      if(csrf) headers['X-CSRF-Token']=decodeURIComponent(csrf);
      const res=await fetch('/api/v1/'+route,{method:'POST',headers,body:JSON.stringify(body)});
      if(!res.ok) throw Error(route+' '+res.status);
      return res.json();
    };
    await post('auth/login',{username:'admin',password:${JSON.stringify(password)}});
    return (await post('projects',{name:'Neral 开发项目',data_policy:'internal_only',default_executor:'mcp'})).id;
  })()`);
  assert.ok(id);
  await js('location.hash='+JSON.stringify('/p/'+id));
  wc.reload();
  await new Promise(resolve=>wc.once('did-finish-load',resolve));
  async function nav(){
    for(let i=0;i<60;i++){
      if(await js('!!document.querySelector(".wb-nav button")')) break;
      await wait(150);
    }
    await wait(1100);
    const labels=await js('Array.from(document.querySelectorAll(".wb-nav > *"),n=>n.textContent)');
    console.log(labels);
    assert.equal(labels[1],'多智能体工作台');
    const before=wc.getURL();
    await js('document.querySelector(".wb-nav button").click()',true);
    await wait(900);
    assert.equal(wc.getURL(),before);
    const other=BrowserWindow.getAllWindows().filter(w=>w!==win);
    assert.equal(other.length,1);
    assert.ok(other[0].webContents.getURL().endsWith('/agents/index.html'));
    return other[0].id;
  }
  const {createLedger} = require(archive ? path.resolve(archive,'agents/ledger.cjs') : './ledger.cjs');
  const jobId = require('node:crypto').randomUUID();
  await createLedger(path.join(root,'agents')).transact(db=>{
    db.jobs.push({id:jobId,projectId:id,taskId:'sample',rev:2,status:'approved',result:'完成检查'});
  });
  const first=await nav();
  fs.writeFileSync(path.join(root,'sidebar.png'),(await wc.capturePage()).toPNG());
  await js('document.querySelector(".wb-nav a[href$=\\\"/plan\\\"]").click()');
  await wait(600);
  assert.ok(wc.getURL().endsWith('/plan'));
  assert.equal(await nav(),first);
  assert.equal(await js('typeof window.neralAgents'),'undefined');
  const team = BrowserWindow.fromId(first).webContents;
  const view = () => team.executeJavaScript("window.neralAgents.team({op:'list'})");
  assert.equal((await view()).project?.id,id);
  const context = {id,name:'QA',tasks:[{id:'sample',title:'测试',rev:2,state:'running',acceptance:'通过'}]};
  assert.ok(await js('window.neralDesktop.setAgentsContext('+JSON.stringify(context)+')'));
  await team.executeJavaScript('document.querySelector("#team-toggle").click()');
  await team.executeJavaScript('document.querySelector("#team-panel [data-tab=delegate]").click()');
  for (let i=0;i<40;i++) {
    if(await team.executeJavaScript('document.querySelector("#team-panel").innerText.includes("完成检查")')) break;
    await wait(100);
  }
  assert.ok(await team.executeJavaScript('document.querySelector("#team-panel").open && document.querySelector("#team-panel").innerText.includes("完成检查")'));
  await team.executeJavaScript('document.querySelector("#team-close").click()');
  const read = rev => js('window.neralDesktop.readDelivery('+JSON.stringify(id)+',"sample",'+rev+')',true);
  let prompts = 0;
  dialog.showMessageBox = async () => ({response:++prompts===1?1:0});
  assert.equal(await read(1),null);
  assert.equal(prompts,0);
  assert.equal(await read(2),null);
  assert.equal((await read(2))?.result,'完成检查');
  assert.equal(prompts,2);
  await js('window.neralDesktop.setAgentsContext(null)');
  assert.equal((await view()).project,null);
  assert.equal(await read(2),null);
  console.log('PASS project context, stale rejection, consent, report read and clear');
  console.log('PASS project navigation and reuse');
}
app.once('browser-window-created',(_,win)=>win.webContents.once('did-finish-load',()=>{
  test(win).then(()=>app.quit(),err=>{console.error(err);app.exit(1)});
}));
setTimeout(()=>app.exit(2),35000).unref();
require(archive ? path.resolve(archive,'main.cjs') : '../main.cjs');
