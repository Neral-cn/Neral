import { tr } from '../lib/language';
import { useRef, useState } from 'react';
import { HostEditor } from '../components/HostEditor';
import { download, isSelfHosted } from '../api/client';
import type { FileVersion } from '../api/types';
import { ProjectShell } from '../components/ProjectShell';
import { Button, Dialog, Empty, Field, FormError, FormFoot, useToast } from '../components/ui';
import { NeralLoader } from '../components/NeralLoader';
import { CATEGORY_LABEL, clock, nameOf } from '../lib/format';
import { FILE_DATES, fileHeads, inFileDateRange, matchesFileName } from '../lib/files';
import { uploadFile, type UploadResume } from '../lib/upload';
import { useProject } from '../state/project';
import { errorMessage } from '../state/session';

const CATEGORIES = ['plan', 'input', 'code', 'report', 'other'];

export function FilesPage({ projectId }: { projectId: string }) {
  return (
    <ProjectShell projectId={projectId} tab="files">
      <FilesBody projectId={projectId} />
    </ProjectShell>
  );
}

function FilesBody({ projectId }: { projectId: string }) {
  const { data, refresh } = useProject();
  const toast = useToast();
  const [uploader, setUploader] = useState('');
  const [category, setCategory] = useState('');
  const [mime, setMime] = useState('');
  const [date, setDate] = useState('');
  const [query, setQuery] = useState('');
  const [versionNo, setVersionNo] = useState('');
  const [editing, setEditing] = useState<FileVersion | null>(null);
  const [history, setHistory] = useState<string | null>(null);
  const [target, setTarget] = useState<{ file: FileVersion } | null>(null);
  const [uploadOpen, setUploadOpen] = useState(false);
  const files = data!.files;
  const uploaders = [...new Set(files.map((file) => file.uploader_id))];
  const heads = fileHeads(files);
  const filtering = Boolean(uploader || category || mime || date || query.trim() || versionNo);
  const matching = files.filter((file) => (!uploader || file.uploader_id === uploader) && (!category || file.category === category)
    && (!mime || file.mime === mime) && inFileDateRange(file.created_at, date) && matchesFileName(file.name, query)
    && (!versionNo || String(file.version_no) === versionNo));
  const byFile = new Map<string, FileVersion[]>();
  for (const version of files) {
    const versions = byFile.get(version.file_id) ?? [];
    versions.push(version);
    byFile.set(version.file_id, versions);
  }
  for (const versions of byFile.values()) versions.sort((a, b) => b.version_no - a.version_no);
  const visible = filtering ? [...matching].sort((a, b) => b.created_at.localeCompare(a.created_at)) : heads;

  const save = (file: File, category: string, resume: UploadResume) => {
    if (!target) return uploadFile(projectId, file, category, undefined, resume);
    return uploadFile(projectId, file, target.file.category, { fileId: target.file.file_id, baseVersionId: target.file.version_id }, resume);
  };

  return (
    <main className="pane">
      <div className="pane-head">
        <div>
          <h1>{isSelfHosted ? tr("主机工作区", "Host workspace") : tr("文件", "Files")}</h1>
          {isSelfHosted && <p>{tr("上传文本后可直接编辑，也可使用个人 API 生成修改。每次保存都会保留历史版本。", "Edit text manually or with your own API. Each save creates a version.")}</p>}
            <p>{byFile.size}{tr(' 个文件 · ', ' files · ')}{files.length}{tr(' 个版本',' versions')}</p>
          </div>
          <Button variant="solid" onClick={() => { setTarget(null); setUploadOpen(true); }}>{tr("上传文件", "Upload file")}</Button>
        </div>
        <div className="filters file-filters">
          <input type="search" aria-label={tr("搜索文件名", "Search files")} placeholder={tr("搜索文件名", "Search files")} value={query} onChange={(event) => setQuery(event.target.value)} />
          <select aria-label="按上传人筛选" value={uploader} onChange={(event) => setUploader(event.target.value)}>
            <option value="">{tr("全部成员", "All members")}</option>
            {uploaders.map((id) => (
              <option key={id} value={id}>{nameOf(data!.members, id)}</option>
            ))}
          </select>
          <select aria-label="按类别筛选" value={category} onChange={(event) => setCategory(event.target.value)}>
            <option value="">全部类别</option>
            {CATEGORIES.map((item) => (
              <option key={item} value={item}>{CATEGORY_LABEL[item]}</option>
            ))}
          </select>
          <select aria-label="按日期筛选" value={date} onChange={(event) => setDate(event.target.value)}>
            {FILE_DATES.map(([value, label]) => <option key={value} value={value}>{value ? label : '全部日期'}</option>)}
          </select>
          <select aria-label="按格式筛选" value={mime} onChange={(event) => setMime(event.target.value)}>
            <option value="">全部格式</option>
            {[...new Set(files.map((file) => file.mime))].filter(Boolean).sort().map((value) => <option key={value}>{value}</option>)}
          </select>
          <input type="number" min={1} step={1} aria-label="按版本号筛选" placeholder="版本号" value={versionNo} onChange={(event) => setVersionNo(event.target.value)} />
          {filtering && <button type="button" className="link" onClick={() => { setUploader(''); setCategory(''); setMime(''); setDate(''); setQuery(''); setVersionNo(''); }}>{tr("重置", "Reset")}</button>}
        </div>
        <section>
          {visible.map((file) => {
            const versions = byFile.get(file.file_id) ?? [];
            const head = versions.find((item) => !item.is_conflict);
            return (
            <div className="file-block" key={file.version_id}>
              <div className="file-line">
                <div className="linewrap">
                  <strong>
                    <button type="button" className="link strong" onClick={() => download(projectId, file.version_id, file.name).catch((cause) => toast(errorMessage(cause)))}>{file.name}</button>{' '}
                    <span className="tag">v{file.version_no}</span>
                    {file.is_conflict ? <span className="pill warn">{tr("冲突分支", "Conflict")}</span> : null}
                  </strong>
                  <span className="file-meta">
                    {CATEGORY_LABEL[file.category] ?? file.category} · {nameOf(data!.members, file.uploader_id)} · {clock(file.created_at)} · {file.mime} · SHA-256 {file.sha256.slice(0, 12)}
                  </span>
                </div>
                <div className="actions">
                  <button type="button" className="link" onClick={() => setHistory(history === file.version_id ? null : file.version_id)} aria-expanded={history === file.version_id}>历史（{versions.length}）</button>
                  {isSelfHosted && head && head.version_id === file.version_id && head.size_bytes <= 262144 && /\.(md|txt|csv|tsv|json|yaml|yml|xml|html|css|js|jsx|ts|tsx|mjs|py|sql|toml|rs|go|java|c|cpp|h)$/i.test(head.name) &&
                    <button type="button" className="link" onClick={() => setEditing(head)}>{tr("编辑主机文件", "Edit on host")}</button>}
                  {head && <button type="button" className="link" onClick={() => { setTarget({ file: head }); setUploadOpen(true); }}>{tr("上传新版", "Upload version")}</button>}
                </div>
              </div>
              {history === file.version_id ? (
                <ul className="versions">
                  {versions.map((version) => (
                    <li key={version.version_id}>
                      <button type="button" className="link" onClick={() => download(projectId, version.version_id, version.name).catch((cause) => toast(errorMessage(cause)))}>v{version.version_no}</button>
                      <span className="meta">{clock(version.created_at)} · {nameOf(data!.members, version.uploader_id)}{version.is_conflict ? ' · 冲突分支' : ''}</span>
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          );})}
          {visible.length ? null : <Empty>{tr("没有符合条件的文件。", "No matching files.")}</Empty>}
        </section>

        {editing && <HostEditor file={editing} head={heads.find(f => f.file_id === editing.file_id)} onClose={() => setEditing(null)} />}
        {uploadOpen ? (
          <UploadDialog
            target={target?.file ?? null}
            onClose={() => setUploadOpen(false)}
            onUpload={save}
            onDone={async (version) => {
              await refresh();
              setUploadOpen(false);
              toast(version.is_conflict ? `已归档 ${version.name} v${version.version_no}，基线已过期，保留为冲突分支` : `已归档 ${version.name} v${version.version_no}`);
            }}
          />
        ) : null}
      </main>
  );
}

function UploadDialog({ target, onClose, onUpload, onDone }: { target: FileVersion | null; onClose: () => void; onUpload: (file: File, category: string, resume: UploadResume) => Promise<FileVersion>; onDone: (version: FileVersion) => void }) {
  const resume = useRef<UploadResume>({});
  const [file, setFile] = useState<File | null>(null);
  const [category, setCategory] = useState(target?.category ?? 'input');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const submit = () => {
    if (!file || busy) return;
    setBusy(true);
    setError('');
    onUpload(file, category, resume.current)
      .then(onDone)
      .catch((cause) => setError(errorMessage(cause)))
      .finally(() => setBusy(false));
  };

  return (
    <Dialog open title={target ? tr("上传新版", "Upload version") : tr("上传文件", "Upload file")} onClose={onClose}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        {target ? <p className="prose">{target.name} · 基于 v{target.version_no}。如果期间已有更新的版本，这次上传会保留为冲突分支。</p> : null}
        <Field label="选择文件" hint="单个文件不超过 100 MiB。"><input type="file" required disabled={busy} onChange={(event) => setFile(event.target.files?.[0] ?? null)} /></Field>
        {target ? null : (
          <Field label="类别">
            <select value={category} disabled={busy} onChange={(event) => setCategory(event.target.value)}>
              {CATEGORIES.map((item) => (
                <option key={item} value={item}>{CATEGORY_LABEL[item]}</option>
              ))}
            </select>
          </Field>
        )}
        <FormError>{error}</FormError>
        <FormFoot>
          <Button onClick={onClose}>{tr("取消", "Cancel")}</Button>
          <Button type="submit" variant="solid" disabled={busy || !file}>{busy ? <><NeralLoader label="正在归档文件" />上传中…</> : '归档'}</Button>
        </FormFoot>
      </form>
    </Dialog>
  );
}
