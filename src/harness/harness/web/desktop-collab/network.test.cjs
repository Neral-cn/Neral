const test=require('node:test');
const assert=require('node:assert/strict');
const {createNetwork}=require('./network.cjs');
const name='lab.testeam.ts.net';
const url='https://'+name;
const target='http://127.0.0.1:8787';
const rule=()=>({TCP:{443:{HTTPS:true}},Web:{[name+':443']:{Handlers:{'/':{Proxy:target}}}}});
function fixture(){
  const state={config:{},running:true,verified:true,changes:[],name};
  const db={get:()=>state.row,run:(_sql,params)=>{state.row={value:params[1]}}};
  const run=async args=>{
    if (state.error) throw new Error(state.error);
    if (args[0]==='status') return JSON.stringify({BackendState:state.running?'Running':'NeedsLogin',Self:{DNSName:state.name+'.'}});
    if (args[1]==='status') return JSON.stringify(state.config);
    state.changes.push(args);
    state.config=args.at(-1)==='off'?{}:rule();
    return '';
  };
  const boot=()=>createNetwork({db,port:8787,run,probe:async hostname=>state.verified && hostname===url});
  return {state,boot,...boot()};
}
test('新建、复用、重启后恢复并精确关闭自己的 HTTPS 规则',async()=>{
  const {state,request,inviteOrigin,boot}=fixture();
  assert.equal(await inviteOrigin(),'');
  assert.equal((await request('status')).state,'available');
  assert.deepEqual(await request('start'),{state:'ready',url,owned:true});
  await request('start');
  assert.equal(await boot().inviteOrigin(),url);
  assert.deepEqual(state.changes,[['serve','--bg','--https=443',target]]);
  state.running=false;
  assert.equal(await inviteOrigin(),null);
  state.running=true;
  assert.equal((await boot().request('stop')).state,'available');
  assert.deepEqual(state.changes[1],['serve','--bg','--https=443',target,'off']);
  assert.equal(await boot().inviteOrigin(),'');
});
test('已有同目标入口可以复用，其他配置和公网 Funnel 不会被覆盖',async()=>{
  const {state,request}=fixture();
  state.config=rule();
  assert.deepEqual(await request('start'),{state:'ready',url,owned:false});
  assert.equal((await request('stop')).state,'external');
  state.config.AllowFunnel={[name+':443']:true};
  assert.equal((await request('start')).state,'public');
  state.config={Foreground:{one:rule()}};
  assert.equal((await request('start')).state,'conflict');
  state.config=rule();
  state.config.Web[name+':443'].Handlers['/'].Proxy='http://127.0.0.1:3000';
  assert.equal((await request('start')).state,'conflict');
  assert.deepEqual(state.changes,[]);
});
test('未安装、未登录、非团队域名、证书或回环校验失败时不返回分享地址',async()=>{
  const {state,request}=fixture();
  for(const error of ['missing','authorize','other']){
    state.error=error;
    assert.deepEqual(await request('start'),{state:error==='other'?'failed':error});
  }
  state.error='';
  state.running=false;
  assert.equal((await request('start')).state,'offline');
  state.running=true;
  state.name='not-a-tailnet.invalid';
  assert.equal((await request('start')).state,'dns');
  state.name=name;
  state.config=rule();
  state.verified=false;
  assert.deepEqual(await request('status'),{state:'pending',owned:false});
  assert.deepEqual(state.changes,[]);
});
test('并发点击不会重复设置，外部变更后不会删除不匹配的规则',async()=>{
  const {request,state}=fixture();
  const [first,second]=await Promise.all([request('start'),request('start')]);
  assert.equal(first.state,'ready');
  assert.equal(second.state,'busy');
  state.config.Web[name+':443'].Handlers['/another']={Proxy:'http://127.0.0.1:3000'};
  assert.equal((await request('stop')).state,'conflict');
  assert.equal(state.changes.length,1);
});

test('尚未启用证书时仅提示授权，不写入规则', async()=>{
  let commands=0;
  const api=createNetwork({port:8787,db:{get:()=>null},run:async args=>{
    commands++;
    if (args[0]==='status') return JSON.stringify({BackendState:'Running',Self:{DNSName:name+'.'},CertDomains:null});
    assert.deepEqual(args,['serve','status','--json']);
    return '{}';
  }});
  assert.equal((await api.request('start')).state,'authorize');
  assert.equal(commands,2);
});
