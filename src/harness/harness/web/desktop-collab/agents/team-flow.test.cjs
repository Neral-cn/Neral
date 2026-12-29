const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {randomUUID:id}=require('node:crypto');
const exec=require('node:util').promisify(require('node:child_process').execFile);
const {createTeam}=require('./team.cjs');
const {createLedger}=require('./ledger.cjs');
const {createMailbox}=require('./mailbox.cjs');

test('终端退出事件延迟时，停止和关窗合计仅释放一次原生句柄',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'neral-stop-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  let kills=0;
  const manager=require('./sessions.cjs').createManager({root,emit(){},inspectRepo(){assert.fail()},
    spawnCli:()=>({kill(){kills++}})});
  const session=await manager.start({mode:'folder',repo:root,cli:'codex'});
  await Promise.all([manager.stop(session.id),manager.stop(session.id)]);
  await manager.dispose();
  assert.equal(kills,1);
});

test('两个独立 CLI 子进程通过本机管道提问、回复、委派和交付', {timeout:20000},async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'neral-flow-'));
  const a=id(), b=id();
  const project={id:'demo',name:'项目',tasks:[{id:'task',title:'检查',rev:2,state:'ready',acceptance:'无错误'}]};
  const team=createTeam({ledger:createLedger(root),list:async()=>[a,b].map(id=>({id,state:'running'})),context:()=>project});
  const box=createMailbox(team);
  t.after(async()=>{await box.dispose(); await fs.rm(root,{recursive:true,force:true})});
  const env=new Map();
  for(const to of [a,b]){
    env.set(to,box.envFor(to));
    await team.handle('operator',{op:'bind',to,requestId:id()});
  }
  async function run(who,op,...options){
    const args=op==='list'?[]:['--request-id',id(),...options];
    const script = process.env.NERAL_QA_UNPACKED_MAIL || path.join(__dirname,'neral-mail.cjs');
    const {stdout}=await exec(process.execPath,[script,op,...args],{
      env:{SystemRoot:process.env.SystemRoot,...env.get(who)},windowsHide:true,timeout:4500
    });
    const response=JSON.parse(stdout);
    assert.equal(response.ok,true);
    return response.result;
  }
  const first=await run(a,'send','--to',b,'--text','进度如何？');
  assert.equal((await run(b,'list')).messages[0].from,a);
  await run(b,'send','--to',a,'--reply-to',first.id,'--text','正在核验');
  assert.equal((await run(a,'list')).messages.at(-1).replyTo,first.id);
  const job=await run(a,'delegate','--to',b,'--task-id','task','--rev','2','--text','请检查');
  await run(b,'accept','--job',job.id);
  await run(b,'deliver','--job',job.id,'--text','无错误');
  assert.equal((await run(a,'list')).jobs[0].status,'delivered');
  await run(b,'send','--to','operator','--text','请验收');
  await team.handle('operator',{op:'approve',requestId:id(),jobId:job.id});
  assert.equal((await team.readDelivery('demo','task',2)).result,'无错误');
});
