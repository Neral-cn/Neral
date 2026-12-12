import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { clock, fileSize } from '../lib/format';
import { canPreviewDownload, useDownloads, type DownloadItem } from '../state/downloads';
import { useT } from '../state/settings';
import { useToast } from './ui';

/** 折叠时最多显示的条数，超出部分由「查看更多」展开。 */
const VISIBLE = 6;
const PANEL_ID = 'neral-download-panel';
const TRIGGER = '[data-neral-download-trigger]';
const VIEWPORT_MARGIN = 12;

export function DownloadsButton() {
  const { active, panelOpen, setPanelOpen } = useDownloads();
  const t = useT();
  return (
    <button
      type="button"
      className="dl-trigger"
      data-neral-download-trigger
      aria-label={active ? t('下载，{count} 项进行中', { count: active }) : t('下载')}
      title={active ? t('{count} 项正在下载', { count: active }) : t('下载')}
      aria-haspopup="dialog"
      aria-expanded={panelOpen}
      aria-controls={panelOpen ? PANEL_ID : undefined}
      onClick={() => setPanelOpen(!panelOpen)}
    >
      <DownloadIcon />
      {active ? <span className="dl-badge">{active}</span> : null}
    </button>
  );
}

export function DownloadsMenu() {
  const { panelOpen } = useDownloads();
  return panelOpen ? <DownloadPanel /> : null;
}

function DownloadPanel() {
  const { items, clearAll, clearFinished, setPanelOpen } = useDownloads();
  const t = useT();
  const [anchor, setAnchor] = useState({ top: 12, right: 12, maxHeight: 580 });
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const filterId = useId();
  const actionsId = useId();

  // 侧栏或任务页发起下载时，也能在右上角操作下载面板。
  useLayoutEffect(() => {
    const place = () => {
      const rect = document.querySelector(TRIGGER)?.getBoundingClientRect();
      const height = window.innerHeight;
      const width = document.documentElement.clientWidth;
      const panelWidth = panel.current?.offsetWidth ?? 0;
      const anchored = rect && rect.width > 0 && rect.top >= 0 && rect.bottom + 160 < height;
      const top = anchored ? rect.bottom + 8 : VIEWPORT_MARGIN;
      const maxRight = width - panelWidth - VIEWPORT_MARGIN;
      const right = anchored ? Math.max(VIEWPORT_MARGIN, Math.min(width - rect.right, maxRight)) : VIEWPORT_MARGIN;
      const maxHeight = Math.max(0, Math.min(580, Math.floor(height * 0.72), height - top - VIEWPORT_MARGIN));
      setAnchor({ top, right, maxHeight });
    };
    let frame = 0;
    const schedule = () => {
      window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(place);
    };
    place();
    window.addEventListener('resize', schedule);
    window.addEventListener('scroll', schedule, true);
    window.addEventListener('hashchange', schedule);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener('resize', schedule);
      window.removeEventListener('scroll', schedule, true);
      window.removeEventListener('hashchange', schedule);
    };
  }, []);

  useEffect(() => {
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== document.body && !panel.current?.contains(active)) {
      returnFocus.current = active;
    }
    panel.current?.focus({ preventScroll: true });
    const closeOnOutsideClick = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return;
      if (document.querySelector(TRIGGER)?.contains(event.target) || panel.current?.contains(event.target)) return;
      setPanelOpen(false);
    };
    document.addEventListener('pointerdown', closeOnOutsideClick);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutsideClick);
    };
  }, [setPanelOpen]);

  const closeAndRestoreFocus = () => {
    setPanelOpen(false);
    const previous = returnFocus.current;
    const target = previous?.isConnected ? previous : document.querySelector<HTMLElement>(TRIGGER);
    target?.focus({ preventScroll: true });
  };

  const keyword = query.trim().toLowerCase();
  const filtered = keyword ? items.filter((item) => item.name.toLowerCase().includes(keyword)) : items;
  const visible = expanded || keyword ? filtered : filtered.slice(0, VISIBLE);
  const hidden = filtered.length - visible.length;

  return createPortal(
    <div
      className="dl-panel"
      id={PANEL_ID}
      role="dialog"
      aria-label={t('下载')}
      tabIndex={-1}
      ref={panel}
      style={anchor}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          closeAndRestoreFocus();
        }
      }}
    >
      <header className="dl-head">
        <h2>{t('下载')}</h2>
        <div className="dl-head-tools">
          <button
            type="button"
            className="dl-icon"
            aria-label={t('搜索下载记录')}
            aria-pressed={searching}
            aria-controls={searching ? filterId : undefined}
            onClick={() => {
              setSearching((value) => !value);
              setQuery('');
            }}
          >
            <SearchIcon />
          </button>
          <button
            type="button"
            className="dl-icon"
            aria-label={t('更多操作')}
            aria-expanded={menuOpen}
            aria-controls={menuOpen ? actionsId : undefined}
            onClick={() => setMenuOpen((value) => !value)}
          >
            <MoreIcon />
          </button>
          <button type="button" className="dl-icon" aria-label={t('关闭下载面板')} onClick={closeAndRestoreFocus}><CloseIcon /></button>
          {menuOpen ? (
            <div className="dl-menu" id={actionsId} role="group" aria-label={t('下载记录操作')}>
              <button type="button" onClick={() => { clearFinished(); setMenuOpen(false); }}>{t('清除已结束的记录')}</button>
              <button type="button" onClick={() => { clearAll(); setMenuOpen(false); }}>{t('清空全部并取消下载')}</button>
            </div>
          ) : null}
        </div>
      </header>
      {searching ? (
        <input
          className="dl-search"
          id={filterId}
          type="search"
          value={query}
          placeholder={t('搜索下载的文件')}
          aria-label={t('搜索下载的文件')}
          autoFocus
          onChange={(event) => setQuery(event.target.value)}
        />
      ) : null}
      <ul className="dl-list">
        {visible.map((item) => <DownloadRow key={item.id} item={item} />)}
      </ul>
      {visible.length ? null : <p className="dl-empty">{keyword ? t('没有匹配的下载记录。') : t('还没有下载记录。在文件页点击文件名即可下载。')}</p>}
      {items.length > 0 && <p className="dl-note">{t('下载数据暂存在浏览器内存中，关闭页面或清理记录后释放。')}</p>}
      {hidden > 0 || (expanded && filtered.length > VISIBLE) ? (
        <footer className="dl-foot">
          {hidden > 0 ? <button type="button" className="dl-more" onClick={() => setExpanded(true)}>{t('查看更多（{count}）', { count: hidden })}</button> : null}
          {expanded && filtered.length > VISIBLE ? <button type="button" className="dl-more" onClick={() => setExpanded(false)}>{t('收起')}</button> : null}
        </footer>
      ) : null}
    </div>,
    document.body,
  );
}

function DownloadRow({ item }: { item: DownloadItem }) {
  const { cancel, retry, remove, open, save, saveAs } = useDownloads();
  const t = useT();
  const toast = useToast();
  const percent = item.total ? Math.min(100, Math.round((item.received / item.total) * 100)) : null;

  const handleOpen = () => {
    if (!open(item.id)) toast(t('此文件无法打开预览。'));
  };
  const handleSave = () => {
    if (save(item.id)) toast(t('已交给浏览器保存：{name}', { name: item.name }));
    else toast(t('没有可保存的文件。'));
  };
  const handleSaveAs = () => {
    void saveAs(item.id).then((result) => {
      if (result === 'saved') toast(t('已保存 {name}', { name: item.name }));
      else if (result === 'default') toast(t('已交给浏览器保存：{name}', { name: item.name }));
      else if (result === 'failed') toast(t('另存为失败，请重试。'));
      else if (result === 'missing') toast(t('没有可保存的文件。'));
    });
  };

  return (
    <li className={`dl-item ${item.status}`}>
      <FileIcon />
      <div className="dl-body">
        <p className="dl-name" title={item.name}>{item.name}</p>
        {item.status === 'downloading' ? (
          <>
            <p className="dl-status">
              {fileSize(item.received)}{item.total ? ` / ${fileSize(item.total)}` : ''} · {fileSize(Math.max(0, Math.round(item.speed)))}/s
            </p>
            <div className="dl-bar" role="progressbar" aria-label={t('{name} 下载进度', { name: item.name })} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent ?? undefined}>
              <i style={{ width: `${percent ?? 30}%` }} />
            </div>
          </>
        ) : item.status === 'done' ? (
          <p className="dl-status">{t('已完成')} · {fileSize(item.received)} · {clock(new Date(item.finishedAt ?? item.startedAt).toISOString())}</p>
        ) : item.status === 'cancelled' ? (
          <p className="dl-status">{t('已取消')}</p>
        ) : item.status === 'waiting' ? (
          <p className="dl-status">{t('等待做种')} - {item.message || t('种源当前未连接，等待做种')}</p>
        ) : item.status === 'unavailable' ? (
          <p className="dl-status">{t('传输不可用')} - {item.message || t('未连接私网')}</p>
        ) : (
          <p className="dl-status">{t('无法下载')} - {item.message || t('未知错误')}</p>
        )}
        <div className="dl-actions">
          {item.status === 'downloading' ? <button type="button" onClick={() => cancel(item.id)}>{t('取消')}</button> : null}
          {item.status === 'done' ? (
            <>
              {canPreviewDownload(item.name) && <button type="button" onClick={handleOpen}>{t('打开')}</button>}
              <button type="button" onClick={handleSaveAs}>{t('另存为')}</button>
              <button type="button" onClick={handleSave}>{t('保存')}</button>
            </>
          ) : null}
          {item.status === 'failed' || item.status === 'cancelled' || item.status === 'waiting' || item.status === 'unavailable' ? (
            <>
              <button type="button" onClick={() => retry(item.id)}>{t('重试')}</button>
              <button type="button" onClick={() => remove(item.id)}>{t('移除')}</button>
            </>
          ) : null}
        </div>
      </div>
    </li>
  );
}

function DownloadIcon() {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 3v12" />
      <path d="M7 10.5 12 15.5l5-5" />
      <path d="M5 20.5h14" />
    </svg>
  );
}

function FileIcon() {
  return (
    <svg className="dl-file" viewBox="0 0 20 24" width="19" height="23" aria-hidden="true">
      <path d="M1 0h11l7 7v17H1z" fill="#ffffff80" stroke="#cbc7be" strokeWidth="1" />
      <path d="M12 0v7h7z" fill="#e4e0d8" />
      <path d="M9.5 9.5v8m-3.4-3.2 3.4 3.4 3.4-3.4" fill="none" stroke="#23221f" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function SearchIcon() {
  return (
    <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
      <circle cx="10.5" cy="10.5" r="6" />
      <path d="m15 15 4.5 4.5" />
    </svg>
  );
}

function MoreIcon() {
  return (
    <svg viewBox="0 0 24 24" width="17" height="17" fill="currentColor" aria-hidden="true">
      <circle cx="5" cy="12" r="1.6" />
      <circle cx="12" cy="12" r="1.6" />
      <circle cx="19" cy="12" r="1.6" />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
      <path d="m6 6 12 12M18 6 6 18" />
    </svg>
  );
}
