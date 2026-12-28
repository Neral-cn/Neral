const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {createManager,REPLAY_LIMIT,STATE_FILE}=require('./sessions.cjs');

function tempRoot(){return fs.mkdtempSync(path.join(os.tmpdir(),'neral-agent-'));}

// 假 PTY：记录写入与尺寸，可手动触发数据和退出。
function fakePty(){
  const handlers={data:[],exit:[]};
  return{
    written:[],sizes:[],killed:0,
    onData(fn){handlers.data.push(fn)},
    onExit(fn){handlers.exit.push(fn)},
    write(text){this.written.push(text)},
    resize(cols,rows){this.sizes.push([cols,rows])},
    kill(){this.killed++;this.emitExit(0)},
    removeListener(){},
    emitData(text){for(const fn of handlers.data)fn(text)},
    emitExit(code){for(const fn of handlers.exit)fn(code,undefined)},
  };
}

function fixture(overrides={}){
  const root=tempRoot();
  const events=[];
  const ptys=[];
  const calls={worktree:[],spawn:[]};
  const api={
    root,
    emit:event=>events.push(event),
    inspectRepo:async repo=>({repo,base:'base-sha'}),
    createWorktree:async args=>{
      calls.worktree.push(args);
      fs.mkdirSync(path.join(args.root,args.id),{recursive:true});
      return{cwd:path.join(args.root,args.id),branch:'agent/'+args.id,base:args.base};
    },
    spawnCli:args=>{
      calls.spawn.push(args);
      const pty=fakePty();
      ptys.push(pty);
      return pty;
    },
    ...overrides,
  };
  return{root,events,ptys,calls,api,manager:createManager(api)};
}

test('start 建独立子目录并返回完整 Session，事件含 session 与 data',async()=>{
  const{root,events,ptys,calls,api,manager}=fixture();
  const session=await manager.start({repo:'/repo/a',cli:'codex',cols:120,rows:40});
  assert.equal(session.state,'running');
  assert.equal(session.cli,'codex');
  assert.equal(session.base,'base-sha');
  assert.ok(session.branch.startsWith('agent/'));
  assert.ok(session.cwd.startsWith(path.join(root,'worktrees')));
  assert.equal(calls.spawn[0].cli,'codex');
  assert.equal(calls.spawn[0].cwd,session.cwd);
  assert.equal(calls.spawn[0].cols,120);
  assert.equal(calls.spawn[0].rows,40);
  ptys[0].emitData('hello');
  assert.deepEqual(events.filter(e=>e.type==='data'),[{type:'data',id:session.id,data:'hello'}]);
  assert.ok(events.some(e=>e.type==='session'&&e.session.id===session.id));
  assert.deepEqual(await manager.list(),[session]);
  await manager.dispose();
  assert.notEqual(api,undefined);
});

test('同一仓库两个会话各占独立子目录，互不覆盖',async()=>{
  const{calls,manager}=fixture();
  const a=await manager.start({repo:'/repo/same',cli:'codex'});
  const b=await manager.start({repo:'/repo/same',cli:'claude'});
  assert.notEqual(a.cwd,b.cwd);
  assert.notEqual(a.id,b.id);
  assert.equal(calls.worktree[0].root,calls.worktree[1].root);
  assert.match(a.id,/^[0-9a-f-]{36}$/);
  assert.equal((await manager.list()).length,2);
  await manager.dispose();
});

test('attach 返回内存回放，输出超过限长时保留最近的字节',async()=>{
  const{ptys,manager}=fixture();
  const session=await manager.start({repo:'/r',cli:'x'});
  ptys[0].emitData('abc');
  let attached=await manager.attach(session.id);
  assert.equal(attached.output,'abc');
  assert.equal(attached.session.id,session.id);
  ptys[0].emitData('x'.repeat(REPLAY_LIMIT+1000));
  attached=await manager.attach(session.id);
  assert.ok(Buffer.byteLength(attached.output)<=REPLAY_LIMIT+1000);
  assert.ok(attached.output.startsWith('x'));
  await manager.dispose();
});

test('write 与 resize 转发到 PTY，非运行态抛错',async()=>{
  const{ptys,manager}=fixture();
  const session=await manager.start({repo:'/r',cli:'x',cols:80,rows:24});
  await manager.write(session.id,'ls\n');
  await manager.resize(session.id,100,30);
  assert.deepEqual(ptys[0].written,['ls\n']);
  assert.deepEqual(ptys[0].sizes,[[100,30]]);
  await manager.stop(session.id);
  await assert.rejects(()=>manager.write(session.id,'x'));
  await assert.rejects(()=>manager.resize(session.id,1,1));
  await manager.dispose();
});

test('stop 结束进程并记录 exited 与退出码',async()=>{
  const{events,ptys,manager}=fixture();
  const session=await manager.start({repo:'/r',cli:'x'});
  ptys[0].emitExit(7);
  const[listed]=await manager.list();
  assert.equal(listed.state,'exited');
  assert.equal(listed.exitCode,7);
  assert.ok(events.some(e=>e.type==='session'&&e.session.state==='exited'));
  await manager.dispose();
});

test('并发 start 不丢会话，元数据原子落盘',async()=>{
  const{root,manager}=fixture();
  const sessions=await Promise.all([1,2,3].map(i=>manager.start({repo:'/r'+i,cli:'c'+i})));
  assert.equal(new Set(sessions.map(s=>s.id)).size,3);
  const stored=JSON.parse(fs.readFileSync(path.join(root,STATE_FILE),'utf8'));
  assert.equal(stored.sessions.length,3);
  assert.ok(stored.sessions.every(s=>s.state==='running'));
  await manager.dispose();
});

test('重启后从元数据恢复，并将上次 running 标记为 interrupted，目录不删除',async()=>{
  const{root,api,manager}=fixture();
  const session=await manager.start({repo:'/r',cli:'x'});
  fs.writeFileSync(path.join(session.cwd,'keep.txt'),'data');
  // 不调用 dispose：模拟进程被直接杀掉，元数据停在 running。
  const reopened=createManager(api);
  const[restored]=await reopened.list();
  assert.equal(restored.id,session.id);
  assert.equal(restored.state,'interrupted');
  assert.equal(restored.exitCode,null);
  assert.ok(fs.existsSync(path.join(session.cwd,'keep.txt')));
  assert.ok(fs.existsSync(path.join(root,STATE_FILE)));
  await reopened.dispose();
  assert.notEqual(manager,undefined);
});

test('dispose 结束后运行中的进程但保留工作区目录',async()=>{
  const{ptys,api}=fixture();
  const manager=createManager(api);
  const session=await manager.start({repo:'/r',cli:'x'});
  fs.writeFileSync(path.join(session.cwd,'keep.txt'),'data');
  await manager.dispose();
  assert.equal(ptys[0].killed,1);
  const again=await createManager(api).list();
  assert.ok(again.every(item=>item.state!=='running'));
  assert.ok(fs.existsSync(path.join(session.cwd,'keep.txt')));
});

test('参数缺失或依赖失败时不留下 running 会话',async()=>{
  const{manager}=fixture();
  await assert.rejects(()=>manager.start({repo:'/r'}),/cli/);
  await assert.rejects(()=>manager.start({cli:'x'}),/repo/);
  const broken=fixture({spawnCli:()=>{throw new Error('spawn failed')}});
  await assert.rejects(()=>broken.manager.start({repo:'/r',cli:'x'}),/spawn failed/);
  const[record]=await broken.manager.list();
  assert.equal(record.state,'exited');
  await broken.manager.dispose();
  await manager.dispose();
});

test('createWorktree 收到 UUID id 与不含 id 的共用 root，且 root 已建好',async()=>{
  const{calls,manager}=fixture();
  const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const a=await manager.start({repo:'/r',cli:'x'});
  const b=await manager.start({repo:'/r',cli:'x'});
  for(const call of calls.worktree){
    assert.match(call.id,uuid);
    assert.ok(path.isAbsolute(call.root));
    assert.ok(!call.root.includes(call.id),'root 不能含 id');
    assert.equal(fs.existsSync(call.root),true,'root 必须已存在');
  }
  // 两个会话共用同一个托管根，子目录由 worktrees 模块拼接。
  assert.equal(calls.worktree[0].root,calls.worktree[1].root);
  assert.notEqual(a.id,b.id);
  await manager.dispose();
});

test('attach 未知会话返回 null，list 在空闲时为数组',async()=>{
  const{manager}=fixture();
  assert.deepEqual(await manager.list(),[]);
  assert.equal(await manager.attach('nope'),null);
  await manager.dispose();
});

test('mode 为 folder 或 unborn 时直接共用原目录，完全不触 Git',async()=>{
  const {manager,ptys}=fixture({
    inspectRepo:async()=>{throw new Error('共享模式不应调用 inspectRepo')},
    createWorktree:async()=>{throw new Error('共享模式不应调用 createWorktree')},
  });
  const shared=await manager.start({repo:'/share/folder',cli:'codex',cols:90,rows:30,mode:'folder'});
  const unborn=await manager.start({repo:'/share/unborn',cli:'claude',mode:'unborn',cols:90,rows:30});
  assert.equal(shared.mode,'folder');
  assert.equal(shared.cwd,'/share/folder');
  assert.equal(shared.branch,null);
  assert.equal(shared.base,null);
  assert.equal(unborn.mode,'unborn');
  assert.equal(unborn.cwd,'/share/unborn');
  assert.equal(ptys.length,2);
  assert.deepEqual((await manager.list()).map(s=>s.mode),['folder','unborn']);
  await manager.dispose();
});

test('共享目录会话重启后仍保留 mode 与原 cwd',async()=>{
  const {root,manager}=fixture();
  const started=await manager.start({repo:'/share/keep',cli:'codex',mode:'unborn'});
  await manager.dispose();
  const again=createManager({root,emit(){},spawnCli(){throw new Error('不应再启动进程')}});
  const [restored]=await again.list();
  assert.equal(restored.id,started.id);
  assert.equal(restored.mode,'unborn');
  assert.equal(restored.cwd,'/share/keep');
  assert.equal(restored.state,'exited');
  await again.dispose();
});
