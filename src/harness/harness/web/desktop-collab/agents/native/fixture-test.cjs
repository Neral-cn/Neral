const assert = require('node:assert/strict');
const {spawn,execFileSync}=require('node:child_process');
const {once}=require('node:events');
const fs=require('node:fs'), path=require('node:path');
const wait=ms=>new Promise(r=>setTimeout(r,ms));
async function run(){
  const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'neral-writer-'));
  const {createEmbedded,invoke,runtime}=require('../embedded.cjs');
  const exe=path.join(dir,'NeralFixture.exe');
  let fixture;
  try{
    fs.cpSync(runtime,dir,{recursive:true});
    if(process.argv[2]) fs.copyFileSync(process.argv[2],path.join(dir,'Target.exe'));
    execFileSync(path.join(process.env.SystemRoot,'Microsoft.NET/Framework64/v4.0.30319/csc.exe'),
      ['/nologo','/codepage:65001','/target:exe','/out:'+exe,'/r:System.Windows.Forms.dll','/r:System.Drawing.dll',path.join(__dirname,'NeralFixture.cs')],{windowsHide:true});
    fixture=spawn(exe,[],{cwd:dir,windowsHide:true});
    let output='';
    fixture.stdout.on('data',chunk=>output+=chunk);
    let allow=false,clock=0;
    const host=createEmbedded({dir,confirm:async()=>allow,now:()=>clock});
    let target;
    for(let i=0;i<15&&!target;i++){
      await wait(130);
      const data=await host.handle({op:'list'});
      assert.equal(data.ok,true,data.error);
      target=data.targets.find(t=>t.title==='NeralFixture '+fixture.pid);
    }
    assert.ok(target,'expected a visible empty editor');
    const preview=text=>host.handle({op:'preview',id:target.id,text});
    const apply=ticket=>host.handle({op:'apply',ticket});
    const text='Neral 中文 42';
    for(const unsafe of ['rm -rf /','密码 123','bearer abc','test\nsecond','x\u202eabc','x'.repeat(501)]) {
      assert.equal((await preview(unsafe)).ok,false);
    }
    const first=await preview(text);
    assert.equal(first.ok,true,first.error);
    assert.equal((await apply(first.ticket)).ok,false);
    allow=true;
    assert.equal((await apply(first.ticket)).ok,false);
    const second=await preview(text);
    clock=61000;
    assert.equal((await apply(second.ticket)).ok,false);
    assert.equal(output,'');
    const final=await preview(text);
    const result=await apply(final.ticket);
    assert.equal(result.verified,true,result.error);
    for(let i=0;i<30&&!output;i++) await wait(50);
    assert.equal(output.trim(),'MATCH');
    assert.equal((await apply(final.ticket)).ok,false);
    const writeAgain=()=>invoke(dir,'Target.exe',[],{op:'apply',id:target.id,text:'other'});
    assert.equal((await writeAgain()).ok,false);
    assert.equal(output.trim(),'MATCH');
    const ended=once(fixture,'exit');
    fixture.kill(); await ended;
    assert.equal((await writeAgain()).ok,false);
    console.log('PASS guard, cancel, expiry, verified write, replay, nonempty and closed target');
  }finally{
    if(fixture&&fixture.exitCode===null&&!fixture.killed) fixture.kill();
    assert.equal(path.dirname(dir),require('node:os').tmpdir());
    fs.rmSync(dir,{recursive:true,force:true,maxRetries:3});
  }
}
run().catch(error=>{console.error(error);process.exitCode=1});
