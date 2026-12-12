import { useEffect, useRef, useState } from 'react';
import { api, ApiError, isSelfHosted } from '../api/client';
import { tr } from '../lib/language';
import { projectGoal } from '../lib/home-intent.mjs';
import { errorMessage } from '../state/session';
import { RuntimeBar } from './RuntimeBar';
import { Markdown } from './Markdown';
import { FormError } from './ui';

type Turn = {role:'user'|'assistant';content:string;model?:string};
type Chat = {revision:number;messages:Turn[]};
const empty: Chat = {revision:0,messages:[]};

export function PersonalWorkspace({busy,planning,onCreate}:{
  busy:boolean; planning:boolean; onCreate:(goal:string,policy:string)=>Promise<void>;
}) {
  const [chat,setChat] = useState(empty);
  const [loading,setLoading] = useState(isSelfHosted);
  const [reload,setReload] = useState(0);
  const [error,setError] = useState('');
  const [pending,setPending] = useState('');
  const [text,setText] = useState('');
  const [chatOnly,setChatOnly] = useState(false);
  const [policy,setPolicy] = useState('cloud_allowed');
  const [anchor,setAnchor] = useState<HTMLDivElement | null>(null);
  const log = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const lock = useRef(false);
  const goal = chatOnly ? null : projectGoal(text);
  const creating = goal !== null;
  const sending = Boolean(pending) || busy || loading;
  useEffect(() => {
    if (!isSelfHosted) return;
    const controller = new AbortController();
    setLoading(true);
    api<Chat>('GET','/ai/home',{signal:controller.signal})
      .then(data=>{ if (!controller.signal.aborted) setChat(data); })
      .catch(cause=>{ if (!controller.signal.aborted) setError(errorMessage(cause)); })
      .finally(()=>{ if (!controller.signal.aborted) setLoading(false); });
    return ()=>controller.abort();
  },[reload]);
  useEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight;
  },[chat,pending]);
  useEffect(() => {
    if (!input.current) return;
    input.current.style.height = 'auto';
    input.current.style.height = Math.min(160,input.current.scrollHeight)+'px';
  },[text]);
  const send = async () => {
    const message = text.trim();
    if (!message || lock.current || sending) return;
    setError('');
    if (goal !== null) {
      await onCreate(goal,policy);
      return;
    }
    lock.current = true;
    setPending(message);
    setText('');
    try {
      if (isSelfHosted) {
        setChat(await api<Chat>('POST','/ai/home',{body:{message,revision:chat.revision}}));
      } else {
        const {reply,model} = await api<{reply:string;model:string}>('POST','/ai/companion',{body:{message,history:chat.messages.slice(-12)}});
        const next:Turn[] = [...chat.messages,{role:'user',content:message},{role:'assistant',content:reply,model}];
        setChat({revision:chat.revision+1,messages:next.slice(-40)});
      }
      setChatOnly(false);
    } catch(cause) {
      setError(errorMessage(cause));
      setText(message);
      if (cause instanceof ApiError && cause.problem.code==='CHAT_CHANGED') setReload(x=>x+1);
    } finally {
      setPending('');
      lock.current = false;
      requestAnimationFrame(()=>input.current?.focus());
    }
  };
  const clear = async () => {
    if (sending || !window.confirm(tr('清空个人工作区的对话记录？','Clear your personal conversation?'))) return;
    setLoading(true);
    setError('');
    try {
      setChat(isSelfHosted ? await api<Chat>('DELETE','/ai/home',{query:{revision:chat.revision}}) : empty);
    } catch(cause) {
      setError(errorMessage(cause));
      setReload(x=>x+1);
    } finally { setLoading(false); }
  };
  return <>
    <div className="personal-heading">
      <div className="hero-star" aria-hidden="true">
        <svg className="hero-mark" viewBox="0 0 286 286">
          <g transform="translate(143 143)">
            <circle r="14" fill="currentColor"/>
            {[0,60,120,180,240,300].map(angle=><line key={angle} x1="0" y1="-33" x2="0" y2="-84" transform={'rotate('+angle+')'} stroke="currentColor" strokeWidth="18" strokeLinecap="round"/>)}
          </g>
        </svg>
      </div>
      <div>
        <h2>{tr('个人工作区','Personal workspace')}</h2>
        <p>{tr('对话独立于所有项目','Separate from your projects')}{isSelfHosted && tr(' · 主机保留最近 20 轮',' · Last 20 turns saved on the host')}</p>
      </div>
      {!!chat.messages.length && <button className="hero-link" disabled={sending} onClick={clear}>{tr('清空对话','Clear chat')}</button>}
    </div>
    {Boolean(chat.messages.length || pending) && <div className="personal-log" role="log" ref={log} aria-label={tr('个人对话','Personal chat')}>
      {chat.messages.map((turn,i)=><div className={'personal-turn '+turn.role} key={i}>
        {turn.role==='assistant' ? <><small>{turn.model || 'Neral'}</small><Markdown text={turn.content}/></> : turn.content}
      </div>)}
      {pending && <><div className="personal-turn user">{pending}</div><div role="status">{tr('正在回复…','Thinking…')}</div></>}
    </div>}
    <form className={'hero-command'+(creating?' is-project':'')} onSubmit={event=>{event.preventDefault();void send();}}>
      <textarea ref={input} rows={1} aria-label={tr('输入消息','Message')} value={text}
        onChange={event=>{setText(event.target.value); if (!event.target.value.trim()) setChatOnly(false);}}
        onKeyDown={event=>{
          if (event.key==='Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            void send();
          }
        }}
        placeholder={tr('在这里提问，或输入「新建项目 + 目标」','Ask anything or type “New project” followed by a goal')}
        maxLength={isSelfHosted?8000:2000} disabled={sending} />
      <button type="submit" className="home-send" disabled={!text.trim() || sending}
        aria-label={creating?tr('创建项目','Create project'):tr('发送','Send')}>
        {creating?tr('创建项目','Create project'):<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 20V4m-7 7 7-7 7 7"/></svg>}
      </button>
    </form>
    <div className="hero-foot">
      <div ref={setAnchor} className="home-api" />
      <RuntimeBar projectId="" anchor={anchor} />
      {busy ? <span role="status">{planning?tr('正在规划…','Planning…'):tr('正在创建项目…','Creating project…')}</span>
        : creating ? <>
          <label className="quick-policy">{tr('新项目数据策略','New project data policy')}
            <select value={policy} onChange={event=>setPolicy(event.target.value)}>
              <option value="internal_only">{tr('仅内网','Internal only')}</option>
              <option value="cloud_allowed">{tr('允许云端模型','Allow cloud models')}</option>
            </select>
          </label>
          <button className="hero-link" type="button" onClick={()=>setChatOnly(true)}>{tr('仅对话','Chat only')}</button>
        </> : <>
          <span className="personal-tip">{tr('Enter 发送 · Shift + Enter 换行','Enter to send · Shift + Enter for a new line')}</span>
          <button type="button" disabled={sending} className="hero-link" onClick={()=>{
            setChatOnly(false);
            if (projectGoal(text)===null) setText(tr('新建项目：','New project: ')+text);
            input.current?.focus();
          }}>{tr('快速建项目','Quick project')}</button>
        </>}
    </div>
    {error && <FormError>{error} {isSelfHosted && <button className="hero-link" type="button" onClick={()=>{ setError('');setReload(x=>x+1); }}>{tr('刷新对话','Reload chat')}</button>}</FormError>}
  </>;
}
