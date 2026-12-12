import { TeamNetwork } from './TeamNetwork';
import { createPortal } from 'react-dom';
import { useEffect, useState } from 'react';
import { api, isSelfHosted } from '../api/client';
import { setLanguage, tr, useLanguage } from '../lib/language';
import { Button, Dialog, FormError } from './ui';

type Row = {provider:string;model:string;calls:number;input:number;output:number;total:number;missing:number;partial:number};
export function Settings() {
  const language = useLanguage();
  const [open,setOpen] = useState(false);
  const [range,setRange] = useState('30');
  const [rows,setRows] = useState<Row[]>();
  const [revision,reload] = useState(0);
  const [error,setError] = useState('');
  const [full,setFull] = useState(Boolean(document.fullscreenElement));
  const [screenError,setScreenError] = useState(false);
  useEffect(() => {
    const onChange = () => setFull(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange',onChange);
    return () => document.removeEventListener('fullscreenchange',onChange);
  },[]);
  useEffect(() => {
    if (!open || !isSelfHosted) return;
    const controller = new AbortController();
    const {signal} = controller;
    setRows(undefined);
    setError('');
    api<{items:Row[]}>('GET','/ai/usage',{query:{range},signal})
      .then(value=>{if (!signal.aborted) setRows(value.items);})
      .catch(e=>{if (!signal.aborted) setError(e.message);});
    return () => controller.abort();
  },[open,range,revision]);
  const toggle = async () => {
    setScreenError(false);
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await document.documentElement.requestFullscreen();
    } catch { setScreenError(true); }
  };
  const sum = (key:'calls'|'input'|'output'|'total'|'missing'|'partial') => (rows ?? []).reduce((n,row)=>n+row[key],0);
  const fmt = (n:number) => n.toLocaleString(language);
  const unknown = sum('calls') > 0 && sum('calls') === sum('missing');
  return <>
    <button className="preferences" onClick={()=>setOpen(true)} aria-haspopup="dialog">
      <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round">
        <path d="M3 6h4m4 0h10M3 12h10m4 0h4M3 18h4m4 0h10"/><circle cx="9" cy="6" r="2"/><circle cx="15" cy="12" r="2"/><circle cx="9" cy="18" r="2"/>
      </svg>{tr('设置','Settings')}
    </button>
    {createPortal(<Dialog open={open} onClose={()=>setOpen(false)} title={tr('设置','Settings')} className="preferences-dialog">
      <label className="pref-line">{tr('界面语言','Language')}
        <select value={language} onChange={e=>setLanguage(e.target.value==='en'?'en':'zh-CN')}>
          <option value="zh-CN">简体中文</option><option value="en">English</option>
        </select>
      </label>
      <div className="pref-line">{tr('显示','Display')}
        <Button variant="outline" onClick={toggle} aria-pressed={full}>
          {full?tr('退出全屏','Exit full screen'):tr('进入全屏','Full screen')}
        </Button>
      </div>
      {screenError && <FormError>{tr('当前窗口不支持此操作，请使用 F11。','Try F11 in this window.')}</FormError>}
      {open && isSelfHosted && <TeamNetwork />}
      <div className="pref-line pref-title">
        <h3>{tr('我的 API 用量','My API usage')}</h3>
        <select aria-label={tr('统计时段','Time range')} value={range} onChange={e=>setRange(e.target.value)}>
          <option value="1">{tr('今天','Today')}</option><option value="7">{tr('近 7 天','Last 7 days')}</option>
          <option value="30">{tr('近 30 天','Last 30 days')}</option><option value="all">{tr('全部时间','All time')}</option>
        </select>
      </div>
      {!isSelfHosted ? <p>{tr('请连接协作主机查看用量。','Connect to the collaboration host to view usage.')}</p>
        : error ? <FormError>{error}</FormError>
        : !rows ? <p>{tr('读取中…','Loading…')}</p> : <>
          <div className="usage-total">
            <strong>{unknown ? '—' : fmt(sum('total'))}</strong> Tokens
            <span>{fmt(sum('calls'))} {tr('次响应','responses')}</span>
          </div>
          <div className="usage-pair">
            <span>{tr('输入','Input')} <b>{unknown || sum('partial')===sum('calls') && rows.length ? '—' : fmt(sum('input'))}</b></span>
            <span>{tr('输出','Output')} <b>{unknown || sum('partial')===sum('calls') && rows.length ? '—' : fmt(sum('output'))}</b></span>
          </div>
          <div className="usage-list">
            {rows.map(row=><div key={JSON.stringify([row.provider,row.model])}><span>{row.model} · {row.provider}</span><b>{row.missing===row.calls?'—':fmt(row.total)}</b></div>)}
            {!rows.length && <p>{tr('该时段暂无调用记录。','No activity in this period.')}</p>}
          </div>
          {!!sum('missing') && <p>{sum('missing')} {tr('次响应未提供用量，未计入总数。','responses without usage excluded from totals.')}</p>}
          {!!sum('partial') && <p>{tr('部分响应只提供了合计，输入与输出可能不完整。','Some responses only reported totals.')}</p>}
        </>}
      <p className="hint">{tr('按北京时间统计该账号在本主机的模型响应，包含连接测试和重试。仅统计启用后的数据，费用以供应商账单为准。','Recorded on this host since metering began, including tests and retries. Dates use UTC+8. Check provider billing for charges.')}</p>
      <div className="pref-end"><Button onClick={()=>reload(n=>n+1)}>{tr('刷新用量','Refresh usage')}</Button><Button variant="solid" onClick={()=>setOpen(false)}>{tr('完成','Done')}</Button></div>
    </Dialog>,document.body)}
  </>;
}
