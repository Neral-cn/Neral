import { useState } from 'react';
import { isIntegrated } from '../api/client';
import type { FileVersion, Task } from '../api/types';
import { CategoryPicker } from '../components/CategoryPicker';
import { DeliveryFileInput, type DeliveryMode, type DeliverySelection } from '../components/DeliveryFileInput';
import { DownloadsButton } from '../components/DownloadsMenu';
import { Button, Dialog, Empty, Field, FormError, FormFoot, useToast } from '../components/ui';
import { PRESET_CATEGORIES, normalizeCategory } from '../lib/category';
import { supports, useCapabilities } from '../lib/capabilities';
import { categoryLabel, clock, nameOf, taskBelongsTo } from '../lib/format';
import { FILE_DATES, fileHeads, inFileDateRange, matchesFileName } from '../lib/files';
import { uploadedFileTask, uploadSelection, uploadTaskFile } from '../lib/upload';
import { useDownloads } from '../state/downloads';
import { useProject } from '../state/project';
import { errorMessage, useSession } from '../state/session';
import { useT } from '../state/settings';

function categoriesOf(files: FileVersion[]) {
  const seen = new Set<string>();
  return [...PRESET_CATEGORIES, ...files.map((file) => file.category)].filter((category) => {
    if (!category || seen.has(category)) return false;
    seen.add(category);
    return true;
  });
}

function fileFormat(file: FileVersion) {
  if (file.mime && file.mime !== 'application/octet-stream') return file.mime;
  return /\.[\p{L}\p{N}]{1,12}$/u.exec(file.name)?.[0].toLowerCase() ?? file.mime;
}

function TransferTag({ file }: { file: FileVersion }) {
  const t = useT();
  if (!file.transfer) return /\.torrent$/i.test(file.name) ? <span className="tag">{t('种子')}</span> : null;
  return (
    <>
      <span className="tag">{t(file.transfer.kind === 'magnet' ? '磁力' : '种子')}</span>
      <span className={'pill ' + (file.transfer.availability === 'seeding' ? 'ok' : 'warn')}>
        {t(file.transfer.server_copy ? '服务器副本' : file.transfer.availability === 'seeding' ? '可下载' : '等待做种')}
      </span>
    </>
  );
}

export function FilesPage({ projectId }: { projectId: string }) {
  return <FilesBody projectId={projectId} />;
}

function FilesBody({ projectId }: { projectId: string }) {
  const { data, refresh } = useProject();
  const { profile } = useSession();
  const t = useT();
  const { start } = useDownloads();
  const toast = useToast();
  const [uploader, setUploader] = useState('');
  const [category, setCategory] = useState('');
  const [mime, setMime] = useState('');
  const [date, setDate] = useState('');
  const [query, setQuery] = useState('');
  const [versionNo, setVersionNo] = useState('');
  const [history, setHistory] = useState<string | null>(null);
  const [target, setTarget] = useState<{ file: FileVersion } | null>(null);
  const [uploadOpen, setUploadOpen] = useState(false);
  const files = data!.files;
  const tasks = data!.tasks.filter((task) => taskBelongsTo(task, profile?.user_id, data!.events));
  const uploaders = [...new Set(files.map((file) => file.uploader_id))];
  const heads = fileHeads(files);
  const filtering = Boolean(uploader || category || mime || date || query.trim() || versionNo);
  const matching = files.filter((file) => (!uploader || file.uploader_id === uploader) && (!category || file.category === category)
    && (!mime || fileFormat(file) === mime) && inFileDateRange(file.created_at, date) && matchesFileName(file.name, query)
    && (!versionNo || String(file.version_no) === versionNo));
  const byFile = new Map<string, FileVersion[]>();
  for (const version of files) {
    const versions = byFile.get(version.file_id) ?? [];
    versions.push(version);
    byFile.set(version.file_id, versions);
  }
  for (const versions of byFile.values()) versions.sort((a, b) => b.version_no - a.version_no);
  const visible = filtering ? [...matching].sort((a, b) => b.created_at.localeCompare(a.created_at)) : heads;
  const categoryOptions = categoriesOf(files);

  const download = (file: FileVersion) => start({ projectId, versionId: file.version_id, name: file.name, transfer: file.transfer ?? null });
  const copyReference = async (file: FileVersion) => {
    if (!file.transfer?.magnet) return;
    try {
      await navigator.clipboard.writeText(file.transfer.magnet);
      toast(t('私有磁力链接已复制'));
    } catch {
      toast(t('无法复制私有磁力链接'));
    }
  };

  return (
    <main className="pane">
      <div className="pane-head">
        <div>
          <h1>{t('文件')}</h1>
            <p>{byFile.size}{t('个文件')} · {files.length}{t('个版本')}</p>
          </div>
        <div className="pane-tools">
          <DownloadsButton />
          <Button variant="solid" onClick={() => { setTarget(null); setUploadOpen(true); }}>{t('上传文件')}</Button>
        </div>
        </div>
        <div className="filters file-filters">
          <input type="search" aria-label={t('搜索文件名')} placeholder={t('搜索文件名')} value={query} onChange={(event) => setQuery(event.target.value)} />
          <select aria-label={t('按上传人筛选')} value={uploader} onChange={(event) => setUploader(event.target.value)}>
            <option value="">{t('全部成员')}</option>
            {uploaders.map((id) => (
              <option key={id} value={id}>{nameOf(data!.members, id)}</option>
            ))}
          </select>
          <select aria-label={t('按类别筛选')} value={category} onChange={(event) => setCategory(event.target.value)}>
            <option value="">{t('全部类别')}</option>
            {categoryOptions.map((item) => (
              <option key={item} value={item}>{categoryLabel(item)}</option>
            ))}
          </select>
          <select aria-label={t('按日期筛选')} value={date} onChange={(event) => setDate(event.target.value)}>
            {FILE_DATES.map(([value, label]) => <option key={value} value={value}>{value ? t(label) : t('全部日期')}</option>)}
          </select>
          <select aria-label={t('按格式筛选')} value={mime} onChange={(event) => setMime(event.target.value)}>
            <option value="">{t('全部格式')}</option>
            {[...new Set(files.map(fileFormat))].filter(Boolean).sort().map((value) => <option key={value}>{value}</option>)}
          </select>
          <input type="number" min={1} step={1} aria-label={t('按版本号筛选')} placeholder={t('版本号')} value={versionNo} onChange={(event) => setVersionNo(event.target.value)} />
          {filtering && <button type="button" className="link" onClick={() => { setUploader(''); setCategory(''); setMime(''); setDate(''); setQuery(''); setVersionNo(''); }}>{t('重置')}</button>}
        </div>
        <section>
          {visible.map((file) => {
            const versions = byFile.get(file.file_id) ?? [];
            const head = versions.find((item) => !item.is_conflict);
            const task = (data!.scheduleTasks ?? data!.tasks).find((item) => item.id === uploadedFileTask(projectId, file));
            const baseTaskId = head && uploadedFileTask(projectId, head);
            const canUpload = !isIntegrated || (versions.at(-1)?.uploader_id === profile?.user_id
              && (!baseTaskId || tasks.some((item) => item.id === baseTaskId)));
            return (
            <div className="file-block" key={file.version_id}>
              <div className="file-line">
                <div className="linewrap">
                  <strong>
                    <button type="button" className="link strong" onClick={() => download(file)}>{file.name}</button>{' '}
                    <span className="tag">v{file.version_no}</span>
                    <TransferTag file={file} />
                    {file.is_conflict ? <span className="pill warn">{t('冲突分支')}</span> : null}
                  </strong>
                  <span className="file-meta">
                    {categoryLabel(file.category)} · {nameOf(data!.members, file.uploader_id)} · {clock(file.created_at)} · {fileFormat(file)} · {file.sha256 ? `SHA-256 ${file.sha256.slice(0, 12)}` : t('SHA-256 待种源确认')}
                    {task ? ' · ' + t('任务 {title}', { title: task.title }) : null}
                  </span>
                </div>
                <div className="actions">
                  {file.transfer?.magnet && <button type="button" className="link" onClick={() => void copyReference(file)}>{t('复制私有磁力链接')}</button>}
                  <button type="button" className="link" onClick={() => setHistory(history === file.version_id ? null : file.version_id)} aria-expanded={history === file.version_id}>{t('历史（{count}）', { count: versions.length })}</button>
                  {head && canUpload && <button type="button" className="link" onClick={() => { setTarget({ file: head }); setUploadOpen(true); }}>{t('上传新版')}</button>}
                </div>
              </div>
              {history === file.version_id ? (
                <ul className="versions">
                  {versions.map((version) => (
                    <li key={version.version_id}>
                      <button type="button" className="link" onClick={() => download(version)}>v{version.version_no}</button>
                      <span className="meta">{clock(version.created_at)} · {nameOf(data!.members, version.uploader_id)}{version.is_conflict ? ' · ' + t('冲突分支') : ''}</span>
                      {version.transfer?.magnet && <button type="button" className="link" onClick={() => void copyReference(version)}>{t('复制私有磁力链接')}</button>}
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          );})}
          {visible.length ? null : <Empty>{t('没有符合条件的文件。')}</Empty>}
        </section>

        {uploadOpen ? (
          <UploadDialog
            projectId={projectId}
            tasks={tasks}
            target={target?.file ?? null}
            onClose={() => setUploadOpen(false)}
            onDone={async (version) => {
              await refresh();
              setUploadOpen(false);
              toast(version.is_conflict ? t('已上传 {name} v{version}，基线已过期，保留为冲突分支', { name: version.name, version: version.version_no }) : t('已上传 {name} v{version}', { name: version.name, version: version.version_no }));
            }}
          />
        ) : null}
      </main>
  );
}

function UploadDialog({ projectId, tasks, target, onClose, onDone }: {
  projectId: string;
  tasks: Task[];
  target: FileVersion | null;
  onClose: () => void;
  onDone: (version: FileVersion) => Promise<void>;
}) {
  const t = useT();
  const capabilities = useCapabilities();
  const modes: DeliveryMode[] | undefined = capabilities.status === 'ready' && !supports(capabilities, 'file.transfer.magnet') ? ['file'] : undefined;
  const boundTaskId = target ? uploadedFileTask(projectId, target) : undefined;
  const [taskId, setTaskId] = useState(boundTaskId ?? '');
  const [selection, setSelection] = useState<DeliverySelection | null>(null);
  const [category, setCategory] = useState(target?.category ?? 'report');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const task = tasks.find((item) => item.id === taskId);
  const canSelectFile = Boolean(task || (target && !boundTaskId));
  const categoryResult = normalizeCategory(category);
  const canSubmit = Boolean(selection && canSelectFile && !categoryResult.error && (selection.mode !== 'magnet' || selection.name.trim()));

  const submit = async () => {
    if (busy || !selection || !canSelectFile || !canSubmit) return;
    setBusy(true);
    setError('');
    const base = target ? { fileId: target.file_id, baseVersionId: target.version_id } : undefined;
    try {
      const version = task
        ? await uploadTaskFile(projectId, task.id, selection, category, base)
        : await uploadSelection(projectId, null, selection, category, base);
      await onDone(version);
    } catch (cause) {
      setError(errorMessage(cause));
      setBusy(false);
    }
  };

  return (
    <Dialog open title={target ? t('上传新版') : t('上传文件')} onClose={() => { if (!busy) onClose(); }}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        {target ? <p className="prose">{target.name} · {t('基于 v{version}', { version: target.version_no })}。{t('如果期间已有更新的版本，这次上传会保留为冲突分支。')}</p> : null}
        {!target ? (
          <Field label={t('我的任务')} hint={tasks.length ? undefined : t('领取任务或由管理员分配任务后，即可上传附件。')}>
            <select value={taskId} required disabled={!tasks.length || busy} onChange={(event) => {
              setTaskId(event.target.value);
              setSelection(null);
              setError('');
            }}>
              <option value="">{t('选择要交付的任务')}</option>
              {tasks.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
            </select>
          </Field>
        ) : boundTaskId && (
          <p className="hint">{task ? t('任务 {title}', { title: task.title }) : t('该版本关联的任务需要由其负责人或领取人上传新版。')}</p>
        )}
        {canSelectFile ? <DeliveryFileInput key={taskId} selection={selection} onChange={setSelection} disabled={busy} modes={modes} /> : null}
        {canSelectFile ? (
          target ? (
            <p className="hint">{t('类别：{category}', { category: categoryLabel(target.category) })}</p>
          ) : (
            <CategoryPicker value={category} onChange={setCategory} disabled={busy} />
          )
        ) : null}
        <FormError>{error || categoryResult.error}</FormError>
        <FormFoot>
          <Button disabled={busy} onClick={onClose}>{t('取消')}</Button>
          <Button type="submit" variant="solid" disabled={busy || !canSubmit}>{busy ? t('上传中…') : t('上传')}</Button>
        </FormFoot>
      </form>
    </Dialog>
  );
}
