import { useEffect, useRef, useState } from 'react';
import { api } from '../api/client';
import type { Invite, ProjectSummary } from '../api/types';
import { tr } from '../lib/language';
import { useRetryableWrite } from '../lib/idempotency';
import { allPages } from '../state/project';
import { errorMessage } from '../state/session';
import { Button } from './ui';

type Status = {state:string;url?:string;owned?:boolean};
type Operation = 'start'|'stop'|'status';
declare global {
  interface Window { neralNetwork?: Record<Operation,()=>Promise<Status>> }
}

function ShareLink({url,label}:{url:string;label:string}) {
  const input=useRef<HTMLInputElement>(null);
  const [copied,setCopied]=useState(false);
  const [manual,setManual]=useState(false);
  const copy=async()=>{
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setTimeout(()=>setCopied(false),2200);
    } catch {
      input.current?.focus();
      input.current?.select();
      setManual(true);
    }
  };
  return <>
    <div className="net-link">
      <input ref={input} readOnly value={url} aria-label={label} onFocus={e=>e.target.select()} />
      <Button variant="outline" onClick={copy}>{copied?tr('已复制','Copied'):tr('复制链接','Copy link')}</Button>
    </div>
    {manual && <small>{tr('已选中链接，请按 Ctrl+C 复制。','Press Ctrl+C to copy the selected link.')}</small>}
  </>;
}

function ProjectInvite({origin}:{origin:string}) {
  const [projects,setProjects]=useState<ProjectSummary[]>([]);
  const [selected,select]=useState('');
  const [invite,setInvite]=useState<Invite>();
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const write=useRetryableWrite();
  useEffect(()=>{
    const controller=new AbortController();
    allPages<ProjectSummary>(cursor=>api('GET','/projects',{query:{cursor},signal:controller.signal}))
      .then(items=>setProjects(items.filter(p=>p.role==='manager')))
      .catch(cause=>{if (!controller.signal.aborted) setError(errorMessage(cause));});
    return ()=>controller.abort();
  },[]);
  const generate=async()=>{
    if (!selected || busy) return;
    setBusy(true);
    setError('');
    setInvite(undefined);
    try {
      const value=await write<Invite>('POST','/projects/'+encodeURIComponent(selected)+'/invites',{project_role:'member',ttl_minutes:1440});
      if (new URL(value.invite_url).origin!==origin) throw new Error(tr('团队地址有变化，请刷新组网状态。','Refresh the network address first.'));
      setInvite(value);
    } catch(cause) {setError(errorMessage(cause));}
    finally {setBusy(false);}
  };
  return <>
    {projects.length>0 && <>
      <div className="net-link">
        <select aria-label={tr('邀请加入项目','Project to join')} value={selected} disabled={busy}
          onChange={e=>{select(e.target.value);setInvite(undefined);setError('');}}>
          <option value="">{tr('为新成员选择项目','Choose a project')}</option>
          {projects.map(p=><option value={p.id} key={p.id}>{p.name}</option>)}
        </select>
        <Button disabled={!selected || busy} variant="outline" onClick={generate}>
          {busy?'…':invite?tr('再生成一条','Another invite'):tr('生成邀请','Invite')}
        </Button>
      </div>
      {invite && <>
        <p>{tr('普通成员邀请 · 仅一次，24 小时有效。请单独发送。','Single-use member invite · 24 hours. Send privately.')}</p>
        <ShareLink key={invite.invite_url} url={invite.invite_url} label={tr('项目邀请链接','Project invite link')}/>
      </>}
    </>}
    {error && <p role="alert">{error}</p>}
  </>;
}

export function TeamNetwork() {
  const [result,update]=useState<Status>({state:'checking'});
  const [action,setAction]=useState<Operation>();
  const active=useRef(false);
  const network=window.neralNetwork;
  const [waiting,setWaiting]=useState(false);
  useEffect(()=>{
    if (!network || !waiting) return;
    let cancelled=false;
    let checking=false;
    const check=async()=>{
      if (checking || cancelled || active.current) return;
      checking=true;
      try {
        const state=await network.status();
        if (cancelled || ['dns','authorize'].includes(state.state)) return;
        if (state.state!=='available') {setWaiting(false);update(state);return;}
        active.current=true;
        setAction('start');
        try {
          const connected=await network.start();
          update(connected);
        } finally {
          active.current=false;
          setAction(undefined);
          setWaiting(false);
        }
      } catch {
        if (!cancelled) {setWaiting(false);update({state:'failed'});}
      } finally {checking=false;}
    };
    const interval=setInterval(()=>void check(),3500);
    const expire=setTimeout(()=>setWaiting(false),180000);
    return ()=>{ cancelled=true;clearInterval(interval);clearTimeout(expire); };
  },[waiting,network]);
  useEffect(()=>{
    if (!network) return;
    let mounted=true;
    network.status().then(status=>{if(mounted)update(status);})
      .catch(()=>{if(mounted)update({state:'failed'});});
    return ()=>{mounted=false;};
  },[network]);
  if (!network || result.state==='denied') return null;
  const run=async(next:Operation)=>{
    if (active.current) return;
    active.current=true;
    setAction(next);
    try {
      const status=await network[next]();
      update(status);
      if (next==='start' && status.state==='missing') {
        window.open('https://tailscale.com/download/windows','_blank','noopener,noreferrer');
      }
      if (next==='start' && ['dns','authorize'].includes(status.state)) {
        setWaiting(true);
        window.open('https://login.tailscale.com/admin/dns','_blank','noopener,noreferrer');
      }
    }
    catch {update({state:'failed'});}
    finally {setAction(undefined);active.current=false;}
  };
  const {state,url,owned}=result;
  const ready=state==='ready' && !!url;
  const busy=!!action || state==='checking';
  const messages:Record<string,string>={
    checking:tr('检查本机 Tailscale…','Checking Tailscale…'),
    available:tr('开启后，同一 Tailscale 网络内获准的成员可通过 HTTPS 访问登录页。转发规则会保留，主机须保持在线。','Allow authorized Tailscale members to reach the login page over HTTPS. The rule persists. Keep the host online.'),
    missing:tr('请先安装 Windows 版 Tailscale 并登录，再点击一键配置组网。','Install Tailscale for Windows, sign in, then connect.'),
    offline:tr('打开任务栏中的 Tailscale，登录并连接团队网络后重试。','Sign in and connect to your team in Tailscale, then retry.'),
    dns:tr('请在 Tailscale 管理后台启用 MagicDNS 和 HTTPS 后重试。','Enable MagicDNS and HTTPS in the Tailscale console.'),
    authorize:tr('首次配置需要启用 HTTPS Certificates。点击下方按钮打开 Tailscale 设置，证书中的设备域名会被公开记录。','Enable HTTPS Certificates in Tailscale. The device hostname will appear in public certificate logs.'),
    conflict:tr('该主机的 443 端口已有其他转发规则，已保留原配置。','Another rule uses port 443. Existing settings were preserved.'),
    public:tr('发现公网 Funnel 配置，请先在 Tailscale 中关闭公网访问。','Disable public Funnel access before continuing.'),
    external:tr('此入口由外部配置管理。请在 Tailscale 中调整。','This endpoint is managed externally.'),
    pending:tr('已发现转发规则，HTTPS 尚未通过验证。首次签发证书可能需要一点时间，请稍后刷新。','Route found. Waiting for HTTPS verification. Refresh in a moment.'),
    busy:tr('组网操作进行中，请稍后刷新。','Setup is in progress. Refresh shortly.'),
    failed:tr('无法确认组网状态，请检查 Tailscale 是否运行及当前账号权限。','Check Tailscale and your account permissions.'),
  };
  return <section className="net-box" aria-label={tr('团队组网','Team network')}>
    <div className="net-row"><h3>{tr('团队组网','Team network')}</h3>
      <small className={ready?'connected':''}>{ready?tr('私网已连接','Private network active'):'Tailscale'}</small>
    </div>
    <p role="status">{waiting && !action?tr('请在 Tailscale 页面启用 HTTPS Certificates。保留此窗口，3 分钟内授权成功后会自动继续。','Enable HTTPS Certificates in Tailscale. Keep this dialog open to resume automatically within 3 minutes.'):action?tr('正在检查转发和 HTTPS 连接…','Checking the route and HTTPS…'):ready?
      tr('团队入口 · 成员需连接同一个 Tailscale 网络，使用自己的 Neral 账号登录。','Team link · Connect to the same tailnet and sign in with your own Neral account.'):messages[state]}</p>
    {ready && <>
      <ShareLink key={url} url={url} label={tr('团队分享链接','Team link')}/>
      <ProjectInvite key={'invite'+url} origin={url}/>
    </>}
    <div className="net-row net-actions">
      {state==='missing' ? <a href="https://tailscale.com/download/windows" target="_blank" rel="noreferrer">{tr('下载 Tailscale','Download Tailscale')}</a>
        : ['dns','authorize','pending'].includes(state)?<a href="https://login.tailscale.com/admin/dns" target="_blank" rel="noreferrer">{tr('打开 DNS 设置','DNS settings')}</a>
        : ready?<a href="https://login.tailscale.com/admin/users" target="_blank" rel="noreferrer">{tr('邀请加入 Tailscale','Invite to Tailscale')}</a>:null}
      {waiting && !action && <Button onClick={()=>setWaiting(false)}>{tr('取消等待','Cancel')}</Button>}
      {!waiting && !ready && !['pending','public','conflict'].includes(state) &&
        <Button variant="solid" disabled={busy} onClick={()=>run('start')}>{action==='start'?tr('配置中…','Connecting…'):tr('一键配置组网','Connect team')}</Button>}
      {(ready || ['pending','public','conflict'].includes(state)) && <Button disabled={busy} onClick={()=>run('status')}>{tr('刷新','Refresh')}</Button>}
      {owned && <Button disabled={busy} onClick={()=>{if (window.confirm(tr('停止共享会断开成员的访问。继续吗？','Disconnect team access?'))) void run('stop');}}>{tr('停止共享','Stop sharing')}</Button>}
    </div>
    {ready && !owned && <p>{tr('此入口沿用已有配置，请在 Tailscale 中管理。','Manage this existing route in Tailscale.')}</p>}
  </section>;
}
