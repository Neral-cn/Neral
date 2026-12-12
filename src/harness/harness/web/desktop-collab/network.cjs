// Local desktop controller only. No command, address or executable comes from the renderer.
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');

let cachedBin;
async function findTailscale() {
  if (cachedBin && fs.existsSync(cachedBin)) return cachedBin;
  // The Windows service records the chosen install directory, even when PATH lacks the CLI.
  const system=path.join(process.env.SystemRoot || 'C:\\Windows','System32');
  const script = "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-ItemPropertyValue -LiteralPath 'HKLM:\\SYSTEM\\CurrentControlSet\\Services\\Tailscale' -Name ImagePath -ErrorAction Stop";
  const service = await new Promise(resolve => execFile(path.join(system,'WindowsPowerShell','v1.0','powershell.exe'),
    ['-NoProfile','-NonInteractive','-Command',script],{windowsHide:true,timeout:5000,encoding:'utf8'},
    (error,text)=>resolve(error?'':text.trim())));
  const daemon = service.match(/^"?([A-Za-z]:\\[^"]*?\\?tailscaled\.exe)"?(?:\s|$)/i)?.[1];
  const directory=daemon && path.basename(daemon).toLowerCase()==='tailscaled.exe' ? path.dirname(daemon) : '';
  cachedBin=[directory,...[process.env.ProgramFiles,process.env['ProgramFiles(x86)'],'C:\\Program Files']
    .filter(Boolean).map(base=>path.join(base,'Tailscale'))]
    .filter(Boolean).map(base=>path.join(base,'tailscale.exe'))
    .find(p=>fs.existsSync(p));
  if (!cachedBin) throw new Error('missing');
  return cachedBin;
}

async function command(args) {
  const bin=await findTailscale();
  return new Promise((resolve,reject) => {
    execFile(bin, args, {windowsHide:true, timeout:12000, maxBuffer:4*1024*1024, encoding:'utf8'},
      (error,stdout,stderr) => {
        if (!error || (args[0]==='status' && stdout.trim().startsWith('{'))) return resolve(stdout);
        const output = stdout + '\n' + stderr;
        if (error.killed || /enable.*serve|enable.*https|login\.tailscale\.com|https.*disabled/i.test(output)) return reject(new Error('authorize'));
        reject(new Error('failed'));
      });
  });
}

function routeState(config, name, target) {
  const addr = name + ':443';
  const stack = [config, ...Object.values(config.Foreground || {})];
  if (stack.some(s => Object.entries(s.AllowFunnel || {}).some(([host,on])=> on && host.endsWith(':443')))) return 'public';
  const serving = stack.filter(s=>s.TCP?.['443'] || Object.keys(s.Web || {}).some(host=>host.endsWith(':443')));
  if (!serving.length) return 'available';
  if (serving.length!==1 || serving[0]!==config || config.TCP?.['443']?.HTTPS!==true) return 'conflict';
  const handlers = config.Web?.[addr]?.Handlers;
  if (!handlers || Object.keys(handlers).length!==1 || handlers['/']?.Proxy?.replace(/\/$/,'')!==target) return 'conflict';
  return 'match';
}

function createNetwork({port, db, instance, run=command, probe=async url=>{
  const response = await fetch(url+'/',{signal:AbortSignal.timeout(4500),redirect:'error',cache:'no-store'});
  await response.body?.cancel();
  return response.ok && response.headers.get('x-neral-instance')===instance;
}}) {
  const target = 'http://127.0.0.1:'+port;
  const args = ['serve','--bg','--https=443',target];
  const key = 'desktop_network_v1';
  let record = JSON.parse(db.get('SELECT value FROM meta WHERE key=?',[key])?.value || 'null');
  let busy = null;
  function remember(value) {
    if (JSON.stringify(record)===JSON.stringify(value)) return;
    db.run('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',[key,JSON.stringify(value)]);
    record=value;
  }
  async function inspect() {
    const status = JSON.parse(await run(['status','--json']));
    if (status.BackendState!=='Running' || !status.Self) return {state:'offline'};
    const name = String(status.Self.DNSName || '').toLowerCase().replace(/\.$/,'');
    if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+\.ts\.net$/.test(name)) return {state:'dns'};
    const config = JSON.parse(await run(['serve','status','--json'])) ?? {};
    if (typeof config!=='object' || Array.isArray(config) || Object.keys(config).some(k=>!['TCP','Web','AllowFunnel','Foreground','Services','ETag','Tun'].includes(k))) throw new Error('failed');
    const url='https://'+name;
    let state=routeState(config,name,target);
    if (state==='available' && Object.hasOwn(status,'CertDomains') && !status.CertDomains?.length) state='authorize';
    return {state,url,owned:record?.url===url && record?.target===target && record?.owned===true};
  }
  async function perform(action) {
    let info=await inspect();
    let created=false;
    if (action==='stop') {
      if (info.state==='match' && info.owned) {
        await run([...args,'off']);
        info=await inspect();
        if (info.state==='match') return {state:'failed'};
        remember(null);
      } else if (info.state==='match') return {state:'external'};
    }
    if (info.state==='available') {
      remember(null);
      if (action!=='start') return {state:'available'};
      const expected=info.url;
      await run(args);
      info=await inspect();
      if (info.state!=='match' || info.url!==expected) return {state:info.state==='public'?'public':'conflict'};
      created=true;
    }
    if (info.state!=='match') return {state:info.state};
    const owned=created || info.owned;
    remember({url:info.url,target,owned});
    // A valid TLS response must come from this exact Neral instance before sharing.
    for (let i=0;i<(created?3:1);i++) {
      if (i) await sleep(600);
      if (await probe(info.url).catch(()=>false)) return {state:'ready',url:info.url,owned};
    }
    return {state:'pending',owned};
  }
  function request(action) {
    if (busy) return action==='status'?busy:Promise.resolve({state:'busy'});
    busy=perform(action).catch(error=>({
      state:['missing','authorize','offline'].includes(error.message)?error.message:'failed'
    })).finally(()=>{busy=null;});
    return busy;
  }
  return {
    request,
    async inviteOrigin() {
      if (!record && !busy) return '';
      const result=await request('status');
      return result.state==='ready'?result.url:null;
    },
  };
}

module.exports = {createNetwork,routeState,findTailscale};
