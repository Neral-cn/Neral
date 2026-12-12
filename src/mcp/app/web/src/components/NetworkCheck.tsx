import { useEffect, useRef, useState } from 'react';
import { useSettings } from '../state/settings';
import { useHostStatus } from '../lib/host';
import { Button } from './ui';
import '../styles/network.css';

type Mode = 'self' | 'host' | 'join';
type Result = {
  path: 'direct' | 'relay' | 'unknown';
  elapsedMs: number;
  bytes: number;
  relayRxBytes: number;
  directRxBytes: number;
};
type Update = {phase: 'connecting' | 'waiting' | 'transferring'; code?: string; expires: number}
  | {phase: 'failed'; error: string} | {phase: 'done'; result: Result};

const endpoint = '/api/v1/host/network-check';
const headers = {'Content-Type':'application/json', 'X-Neral-Probe':'1'};
let cancelling: Promise<unknown> | undefined;
const modeLabel = {self: '本机公网自检', host: '发起双机测试', join: '加入双机测试'};
const errors: Record<string,string> = {
  INVALID_CODE: '测试码无效，请粘贴完整的一次性测试码。',
  BUSY: '已有测试正在运行，请稍后重试。',
  RELAY_UNAVAILABLE: '暂时无法连接默认公网中继，请检查网络后重试。',
  TIMEOUT: '测试超时，请重新发起。',
  CHECKSUM_MISMATCH: '数据校验失败，请重试。',
  CONNECTION_FAILED: '连接失败，请检查双方网络和测试码有效期。',
};

// Only a completed summary survives navigation. Never persist pairing codes.
let recent: {result: Result; mode: Mode; time: number} | undefined;

function Remaining({ expires }: { expires: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);
  const s = Math.max(0, Math.ceil((expires - now)/1000));
  return <time>{Math.floor(s/60)}:{String(s%60).padStart(2,'0')}</time>;
}

function Summary({result, mode}: {result: Result; mode: Mode}) {
  const { t, lang } = useSettings();
  const number = (n: number) => n.toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US');
  return <div className="net-summary">
    <strong role="status">{t('数据校验通过')} · {result.bytes / 1024} KiB</strong>
    <dl>
      <dt>{t('最终路径')}</dt><dd>{t(({direct:'直连', relay:'中继', unknown:'路径未知'})[result.path])}</dd>
      <dt>{t('传输校验用时')}</dt><dd>{number(result.elapsedMs)} ms</dd>
      <dt>{t('中继接收')}</dt><dd>{number(result.relayRxBytes)} B</dd>
      <dt>{t('直连接收')}</dt><dd>{number(result.directRxBytes)} B</dd>
    </dl>
    <small>{t('接收量含协议开销。')}{mode === 'self' && t('本机自检不能确认异网设备可达。')}</small>
  </div>;
}

export function NetworkCheck({back}: {back: () => void}) {
  const {t, lang} = useSettings();
  const host = useHostStatus(true);
  const [mode, setMode] = useState<Mode>('self');
  const [input, setInput] = useState('');
  const [state, setState] = useState<Update | {phase:'input'}>();
  const [copy, setCopy] = useState('');
  const request = useRef<{controller:AbortController; id:string} | null>(null);
  const codeField = useRef<HTMLTextAreaElement>(null);
  const backButton = useRef<HTMLDivElement>(null);
  const busy = state && (state.phase === 'connecting' || state.phase === 'waiting' || state.phase === 'transferring');
  const cancel = () => {
    if (!request.current) return;
    const {id, controller} = request.current;
    controller.abort();
    // WebView2 can keep a streaming response alive after fetch is aborted.
    cancelling = fetch(endpoint, {method:'POST', credentials:'omit', keepalive:true, headers,
      body:JSON.stringify({mode:'cancel', id})}).catch(() => {});
    request.current = null;
  };
  useEffect(() => {
    backButton.current?.querySelector('button')?.focus();
    return cancel;
  }, []);

  async function start(next: Mode) {
    if (request.current) return;
    const controller = new AbortController();
    const id = crypto.randomUUID();
    request.current = {controller, id};
    setCopy('');
    setMode(next);
    setState({phase:'connecting', expires:Date.now()+180000});
    try {
      await cancelling;
      if (controller.signal.aborted) return;
      const response = await fetch(endpoint, {
        method:'POST', credentials:'omit', signal:controller.signal,
        headers,
        body:JSON.stringify({id, mode:next, code:next === 'join' ? input.trim() : undefined}),
      });
      if (!response.ok) {
        const {code} = await response.json();
        if (!controller.signal.aborted) setState({phase:'failed', error:code});
        return;
      }
      if (!response.body) throw new Error();
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let pending = '';
      for (;;) {
        const {done,value} = await reader.read();
        if (controller.signal.aborted) return;
        if (done) throw new Error();
        pending += value;
        const lines = pending.split('\n');
        pending = lines.pop()!;
        for (const line of lines) {
          const update: Update = JSON.parse(line);
          if (update.phase === 'done') {
            recent = {result:update.result, mode:next, time:Date.now()};
            setInput('');
          }
          setState(update);
          if (update.phase === 'done' || update.phase === 'failed') return;
        }
      }
    } catch {
      if (!controller.signal.aborted) setState({phase:'failed', error:'CONNECTION_FAILED'});
    } finally {
      if (request.current?.controller === controller) request.current = null;
    }
  }

  function reset() { cancel(); setState(undefined); setCopy(''); setInput(''); }
  const status = !host ? '状态未知' : host.ready ? '在线' : host.transport?.state === 'starting' ? '正在启动' : host.transport?.state === 'offline' ? '未启动' : '暂不可用';
  return <div className="net-panel">
    <div ref={backButton}><Button variant="plain" className="net-back" onClick={back}>‹ {t('返回设置')}</Button></div>
    {!busy && <div className="net-line"><span>{t(host?.service === 'private' ? '私有项目主机' : '本机项目主机')}</span>
      <span>{t(status)}{host?.ready && host.transport?.state === 'relay_configured' && ' · '+t('已获取中继地址')}</span></div>}
    {!state && <>
      <h3>{t('本机公网自检')}</h3>
      <p>{t('检查公网中继连接，校验 128 KiB 随机数据。')}</p>
      <Button variant="solid" onClick={() => start('self')}>{t('开始自检')}</Button>
      <h3>{t('双机连接测试')}</h3>
      <p>{t('在一台电脑发起，另一台电脑用测试码加入。')}</p>
      <div className="net-actions">
        <Button variant="outline" onClick={() => start('host')}>{t('发起双机测试')}</Button>
        <Button variant="outline" onClick={() => {setMode('join');setState({phase:'input'});}}>{t('加入双机测试')}</Button>
      </div>
      {recent && <details><summary>{t('最近成功')} · {t(modeLabel[recent.mode])} · {new Date(recent.time).toLocaleTimeString(lang==='en'?'en-US':'zh-CN')}</summary>
        <Summary {...recent} /></details>}
    </>}
    {state && <>
      <h3>{t(modeLabel[mode])}</h3>
      {busy && <p role="status">{t(state.phase === 'waiting' ? '等待另一台电脑加入' : state.phase === 'transferring' ? '正在传输并校验数据…' : '正在建立连接…')}</p>}
      {state.phase === 'waiting' && state.code && <>
        <label className="net-line" htmlFor="net-code">{t('一次性测试码')}<Remaining expires={state.expires}/></label>
        <textarea id="net-code" className="field" ref={codeField} readOnly value={state.code} onFocus={e=>e.currentTarget.select()}/>
        <p>{t('仅用于网络测试，不授予项目访问权限。')}</p>
        <Button variant="solid" onClick={async () => {
          try { await navigator.clipboard.writeText(state.code!);setCopy('测试码已复制'); }
          catch { codeField.current?.focus();codeField.current?.select();setCopy('请手动复制选中的测试码。'); }
        }}>{t('复制测试码')}</Button> <small role="status">{copy && t(copy)}</small>
      </>}
      {state.phase === 'done' && <Summary result={state.result} mode={mode}/>}
      {(state.phase === 'input' || state.phase === 'failed') && mode === 'join' && <label>{t('一次性测试码')}
        <textarea autoFocus className="field" value={input} maxLength={8192} spellCheck={false}
          placeholder={t('粘贴另一台电脑生成的测试码')} onChange={e=>{setInput(e.target.value);setState({phase:'input'});}}/></label>}
      {state.phase === 'failed' && state.error && <p className="err" role="alert">{t(errors[state.error] || errors.CONNECTION_FAILED)}</p>}
      <div className="net-actions net-bottom">
        <Button variant="outline" onClick={reset}>{t(busy ? '取消测试' : '返回')}</Button>
        {!busy && (mode !== 'join' || state.phase !== 'done') && <Button variant="solid" disabled={mode==='join' && !input.trim()} onClick={() => start(mode)}>
          {t(mode === 'join' ? '连接并测试' : state.phase === 'done' ? '再次测试' : '重试')}</Button>}
      </div>
    </>}
  </div>;
}
