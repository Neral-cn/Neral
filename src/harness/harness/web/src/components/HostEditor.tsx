import { tr } from '../lib/language';
import { useEffect, useState } from 'react';
import { api, ApiError } from '../api/client';
import type { FileVersion } from '../api/types';
import { useRetryableWrite } from '../lib/idempotency';
import { useProject } from '../state/project';
import { errorMessage } from '../state/session';
import { Button, Dialog, Field, FormError, FormFoot, useToast } from './ui';

export function HostEditor({ file, head, onClose }: { file: FileVersion; head?: FileVersion; onClose: () => void }) {
  const { data, refresh } = useProject();
  const toast = useToast();
  const write = useRetryableWrite();
  const [base, setBase] = useState(file);
  const [original, setOriginal] = useState<string>();
  const [draft, setDraft] = useState('');
  const [instruction, setInstruction] = useState('');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [model, setModel] = useState('');
  const [compare, setCompare] = useState(false);
  const stale = !!head && head.version_id !== base.version_id;
  const changed = original !== undefined && draft !== original;
  const endpoint = '/projects/' + encodeURIComponent(data!.project.id) + '/workspace/' + encodeURIComponent(file.file_id);
  const read = (version: FileVersion, signal?: AbortSignal) =>
    api<{content:string}>('GET', endpoint + '/text', {query:{version_id:version.version_id}, signal});
  useEffect(() => {
    const controller = new AbortController();
    read(file, controller.signal).then(({content}) => {
      if (!controller.signal.aborted) { setOriginal(content); setDraft(content); }
    }).catch(e => { if (!controller.signal.aborted) setError(errorMessage(e)); });
    return () => controller.abort();
  }, [file.version_id, endpoint]);
  const run = async (action: 'draft' | 'save' | 'compare') => {
    if (busy) return;
    setError('');
    setBusy(action);
    try {
      if (action === 'compare' && head) {
        const result = await read(head);
        setOriginal(result.content);
        setBase(head);
        setCompare(true);
        return;
      }
      const body = { base_version_id:base.version_id, content:draft };
      if (action === 'draft') {
        const result = await api<{content:string;model:string}>('POST',endpoint + '/draft',{body:{...body,instruction}});
        setDraft(result.content);
        setModel(result.model);
        setCompare(true);
      } else {
        const saved = await write<FileVersion>('PUT',endpoint + '/text',body);
        toast('已写入服务主机 · ' + saved.name + ' v' + saved.version_no);
        onClose();
        await refresh();
      }
    } catch (e) {
      setError(errorMessage(e));
      if (e instanceof ApiError && e.status === 409) await refresh();
    } finally { setBusy(''); }
  };
  const close = () => {
    if (!busy && (!changed || window.confirm('放弃还没有保存的修改？'))) onClose();
  };
  return <Dialog open wide title={tr('主机工作区 · ', 'Host workspace · ') + file.name} onClose={close} className="host-editor">
    <p className="hint">基于 v{base.version_no} · {model || '手动编辑或使用个人 API'} · 保存后所有项目成员可见</p>
    {stale && <div role="alert" className="host-conflict">其他成员已保存 v{head.version_no}。请对照最新版合并，再保存草稿。
      <Button disabled={!!busy} onClick={() => run('compare')}>保留草稿并载入最新版</Button></div>}
    <div className={compare ? 'host-columns' : ''}>
      {compare && <Field label={'主机原文 v' + base.version_no}><textarea readOnly value={original ?? ''} /></Field>}
      <Field label={tr("编辑草稿", "Draft")}><textarea name="draft" value={draft} spellCheck={false} disabled={!!busy || original === undefined}
        onChange={e=>setDraft(e.target.value)} /></Field>
    </div>
    <Field label={tr("用我的 API 修改", "Edit with my API")} hint={tr("生成时会将当前草稿和要求发给你的模型，核对结果后再保存到主机。", "The draft and instructions will be sent to your model. Review the result before saving.")}>
      <input name="instruction" maxLength={2000} value={instruction} disabled={!!busy}
        onChange={e=>setInstruction(e.target.value)} placeholder="例如，更新交付日期，保留原有格式" />
    </Field>
    <FormError>{error}</FormError>
    <FormFoot>
      <Button disabled={!!busy} onClick={()=>setCompare(!compare)}>{compare ? tr("收起原文", "Hide original") : tr("对照原文", "Compare")}</Button>
      <Button disabled={!!busy || !instruction.trim() || stale || original === undefined} variant="outline" onClick={()=>run('draft')}>{busy==='draft'?'正在生成…':'生成修改'}</Button>
      <Button disabled={!!busy || !changed || stale} variant="solid" onClick={()=>run('save')}>{busy==='save'?'保存中…':'保存到主机'}</Button>
    </FormFoot>
  </Dialog>;
}
