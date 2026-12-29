'use strict';
const path = require('node:path');
const {spawn} = require('node:child_process');
const {randomUUID} = require('node:crypto');
const base=path.dirname(__dirname);
const runtime=path.basename(base)==='app.asar'
  ? path.join(base+'.unpacked','agents','embedded-runtime')
  : path.join(__dirname,'embedded-runtime');

function invoke(dir, program, args, payload) {
  return new Promise((resolve,reject)=>{
    const child=spawn(path.join(dir,program),args,{
      cwd:dir,windowsHide:true,stdio:['pipe','pipe','ignore'],
      env:{SystemRoot:process.env.SystemRoot, WINDIR:process.env.SystemRoot}
    });
    const timer=setTimeout(()=>child.kill(),8000);
    const chunks=[];
    let size=0;
    child.on('error',reject);
    child.stdin.on('error',()=>{});
    child.stdout.on('data',chunk=>{
      size+=chunk.length;
      if(size>131072) child.kill();
      else chunks.push(chunk);
    });
    child.on('close',code=>{
      clearTimeout(timer);
      try {
        if(code!==0 || size>131072) throw Error();
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/,'')));
      } catch { reject(Error('runtime')); }
    });
    child.stdin.end(JSON.stringify(payload)+'\n');
  });
}
function createEmbedded({confirm,dir=runtime,now=Date.now,active=()=>true}) {
  let generation=0, pending=null, busy=false, timer;
  const fail=error=>({ok:false,error});
  const target=data=>invoke(dir,'Target.exe',[],data);
  const list=async()=>{
    const result=await target({op:'list'});
    if(!result.ok || !Array.isArray(result.targets)) throw Error();
    return result.targets;
  };
  function clear(){generation++;pending=null;clearTimeout(timer)}
  async function handle(req){
    if(req?.op==='cancel'){clear();return {ok:true}}
    if(busy || !active()) return fail('请先回到工作台，等待当前操作结束');
    busy=true;
    const gen=generation;
    try{
      const previous=pending;
      pending=null;
      clearTimeout(timer);
      if(req?.op==='list') return {ok:true,targets:await list()};
      if(req?.op==='preview'){
        const {text,id}=req;
        if(typeof id!=='string'||typeof text!=='string'||!text.trim()||text.length>500)
          return fail('请选择窗口并输入 1 到 500 个字符');
        const choice=(await list()).find(t=>t.id===id);
        if(!choice) return fail('目标窗口已变化，请重新选择');
        const verdict=await invoke(dir,'python.exe',['-I','-B','guard.py'],{text});
        if(verdict.ok!==true) return fail('本机检查未通过，请移除敏感信息、危险指令或特殊字符');
        if(gen!==generation||!active()) return fail('预览已取消');
        pending={ticket:randomUUID(),text,id,title:choice.title,expires:now()+60000};
        timer=setTimeout(clear,60000);
        timer.unref();
        return {ok:true,ticket:pending.ticket,title:choice.title,text};
      }
      if(req?.op!=='apply'||!previous||req.ticket!==previous.ticket||now()>=previous.expires)
        return fail('请重新预览');
      const {id,title,text,expires}=previous;
      if(!await confirm({title,text})) return fail('已取消');
      if(now()>=expires || gen!==generation || !active()) return fail('授权已失效，请重新预览');
      const found=(await list()).some(t=>t.id===id&&t.title===title);
      if(!found||now()>=expires||gen!==generation||!active()) return fail('目标已变化，请重新预览');
      const result=await target({op:'apply',id,text});
      return result.ok===true&&result.verified===true ? {ok:true,verified:true}
        : fail(result.error||'写入未核实，请查看目标内容');
    }catch{return fail('本机操作未核实，请检查目标窗口与内置组件，不会自动重试')}
    finally{busy=false}
  }
  return {handle,clear};
}
module.exports={createEmbedded,runtime,invoke};
