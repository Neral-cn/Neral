import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { deletableProjects, deleteHostProject, type HostStatus } from '../lib/host';
import { errorMessage } from '../state/session';
import { useSettings } from '../state/settings';
import { Button, Dialog, useToast } from './ui';
import { NetworkCheck } from './NetworkCheck';

type View = 'main' | 'network' | 'manage' | 'delete' | 'about';
const titles = { main: '设置', network: '网络与连接', manage: '管理项目', delete: '删除项目', about: '关于 Neral' };

export function SettingsButton({ host, onDelete }: { host?: HostStatus | null; onDelete: (projectId: string) => void }) {
  const { lang, setLang, autoOpenDownloads, setAutoOpenDownloads, reduceMotion, setReduceMotion, t } = useSettings();
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<View>('main');
  const deleteBusy = useRef(false);
  const toast = useToast();
  const close = () => {
    if (deleteBusy.current) return;
    setOpen(false);
    setView('main');
  };
  function back() {
    setView('main');
    requestAnimationFrame(() => document.querySelector<HTMLButtonElement>('.settings-dialog [data-view="' + view + '"]')?.focus());
  }
  const link = (id: 'network'|'manage'|'about') => (
    <Button variant="plain" data-view={id} className={'pref-link ' + (id === 'network' ? 'net-open' : '')} onClick={() => setView(id)}>
      {t(titles[id])}<span aria-hidden="true">›</span>
    </Button>
  );
  return <>
    <Button variant="outline" onClick={() => setOpen(true)}>{t('设置')}</Button>
    <Dialog open={open} title={t(titles[view])} className="settings-dialog" onClose={close}>
      {view === 'main' && <>
        <section className="pref-list">
          <label>{t('语言')}
            <select value={lang} onChange={e => setLang(e.target.value === 'en' ? 'en' : 'zh')}>
              <option value="zh">简体中文</option><option value="en">English</option>
            </select>
          </label>
          <label>{t('减少动画效果')}
            <input type="checkbox" role="switch" checked={reduceMotion} onChange={e => setReduceMotion(e.target.checked)}/>
          </label>
          <label>{t('自动打开下载面板')}
            <input type="checkbox" role="switch" checked={autoOpenDownloads} onChange={e => setAutoOpenDownloads(e.target.checked)}/>
          </label>
        </section>
        <div className="pref-menu">
          {document.querySelector('meta[name="neral-network-check"]') && link('network')}
          {link('manage')}
        </div>
        {link('about')}
      </>}
      {view === 'network' && <NetworkCheck back={back}/>}
      {(view === 'manage' || view === 'about') && <Button variant="plain" className="net-back" autoFocus onClick={back}>‹ {t('返回设置')}</Button>}
      {view === 'manage' && <section className="pref-manage">
        <p>{t('仅项目所有者可在本机删除项目。')}</p>
        <Button variant="outline" className="project-delete-button" disabled={!host?.ready || !host.project_deletion} onClick={() => setView('delete')}>{t('删除项目')}</Button>
        {host && !host.ready && <p className="muted">{t(host.transport?.state === 'offline' ? '没有可删除的项目。' : '正在探测本机项目主机…')}</p>}
        {host?.ready && !host.project_deletion && <p className="muted">{t('项目主机需要更新后才能删除项目。')}</p>}
      </section>}
      {view === 'about' && <section className="pref-about">
        <img src="/neral-horizontal-ink.svg" alt="Neral" width="142"/>
        <p>v0.1.2 · NetworkUI</p><small>{t('项目协作与文件共享')}</small>
      </section>}
      {view === 'delete' && host && <DeleteProjectFlow host={host} busy={deleteBusy} onCancel={() => setView('manage')} onDelete={id => {
        onDelete(id);
        close();
        toast(t('项目已删除。'));
      }}/>}
    </Dialog>
  </>;
}

function DeleteProjectFlow({ host, busy, onCancel, onDelete }: { host: HostStatus; busy: RefObject<boolean>; onCancel: () => void; onDelete: (id: string) => void }) {
  const { t } = useSettings();
  const [items, setItems] = useState<Awaited<ReturnType<typeof deletableProjects>>['items']>();
  const [selected, setSelected] = useState('');
  const [step, setStep] = useState(1);
  const [acknowledged, setAcknowledged] = useState(false);
  const [confirmation, setConfirmation] = useState('');
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const title = useRef<HTMLHeadingElement>(null);
  const project = items?.find(({ id }) => id === selected);
  const projectLabel = ({ id, name }: NonNullable<typeof project>) =>
    items?.some((item) => item.name === name && item.id !== id) ? `${name} · ${id.slice(0, 8)}` : name;

  useEffect(() => {
    let active = true;
    deletableProjects(host).then(({ items: projects }) => { if (active) setItems(projects); })
      .catch((cause) => { if (active) setError(errorMessage(cause)); });
    return () => { active = false; };
  }, [host]);

  useLayoutEffect(() => { title.current?.focus(); }, [step]);

  async function commit() {
    if (busy.current || step !== 3 || !acknowledged || !project || confirmation !== project.name) return;
    busy.current = true;
    setPending(true);
    setError('');
    try {
      await deleteHostProject(host, project.id, confirmation);
    } catch (cause) {
      setError(errorMessage(cause));
      setPending(false);
      busy.current = false;
      return;
    }
    busy.current = false;
    onDelete(project.id);
  }

  return <div className="delete-project-flow">
    <h3 tabIndex={-1} ref={title}>{t(step === 1 ? '第 1 步：确认项目' : step === 2 ? '第 2 步：确认影响' : '第 3 步：输入项目名称')}</h3>
    {step === 1 ? (
      items?.length ? <label>{t('选择要删除的项目')}
        <select value={selected} onChange={(event) => setSelected(event.target.value)}>
          <option value="">{t('请选择项目')}</option>
          {items.map((item) => <option key={item.id} value={item.id}>{projectLabel(item)}</option>)}
        </select>
      </label> : !error && <p>{t(items ? '没有可删除的项目。' : '正在获取项目…')}</p>
    ) : <>
      <p><strong>{project?.name}</strong>{project && projectLabel(project) !== project.name && <small> · {project.id.slice(0, 8)}</small>}</p>
      {step === 2 ? <>
        <p>{t('删除后，所有成员将失去访问权限，项目邀请也将失效。项目记录会保留在主机上。')}</p>
        <label className="delete-project-check"><input type="checkbox" checked={acknowledged} onChange={(event) => setAcknowledged(event.target.checked)} />{t('我了解删除项目的影响')}</label>
      </> : <label>{t('请输入上方完整的项目名称')}
        <input value={confirmation} autoComplete="off" onChange={(event) => setConfirmation(event.target.value)} disabled={pending} />
      </label>}
    </>}
    {error && <p className="err" role="alert">{error}</p>}
    <div className="settings-choices delete-project-actions">
      <Button variant="outline" disabled={pending} onClick={onCancel}>{t('取消')}</Button>
      {step === 1 && <Button variant="outline" disabled={!project} onClick={() => setStep(2)}>{t('确认所选项目')}</Button>}
      {step === 2 && <Button variant="outline" disabled={!acknowledged} onClick={() => setStep(3)}>{t('继续最终确认')}</Button>}
      {step === 3 && <Button variant="outline" className="project-delete-button" disabled={pending || confirmation !== project?.name} onClick={() => void commit()}>{t(pending ? '正在删除…' : '确认删除项目')}</Button>}
    </div>
  </div>;
}
