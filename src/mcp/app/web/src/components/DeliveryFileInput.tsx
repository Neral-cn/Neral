import { useEffect, useRef, useState } from 'react';
import { uploadLimitHint, useUploadLimit } from '../lib/upload';
import { magnetInfo, type MagnetInfo } from '../lib/transfer';
import { useT } from '../state/settings';
import { Field, FormError } from './ui';

export type DeliveryMode = 'file' | 'torrent' | 'magnet';

export type DeliverySelection =
  | { mode: 'file' | 'torrent'; file: File; name: string }
  | { mode: 'magnet'; magnet: string; name: string };

export function selectionName(selection: DeliverySelection | null) {
  return selection?.name ?? '';
}

type Translate = (text: string) => string;

/** 磁力草稿的即时校验说明。空文本不报错；有内容但未通过校验时给出对应原因。 */
export function magnetDraftError(info: MagnetInfo, value: string, t: Translate): string {
  if (!value.trim()) return '';
  if (info.error === 'public-tracker') return t('不能使用公共 tracker；请使用本项目私网的 neral:// 磁力链接。');
  if (info.error === 'hash') return t('磁力链接缺少合法的 btih info hash。');
  if (info.error) return t('磁力链接需要且只能包含一个 v1 info hash 和一个 neral:// tracker，不能带 DHT 等来源。');
  return '';
}

export function DeliveryFileInput({ selection, onChange, disabled, modes = ['file', 'torrent', 'magnet'] }: {
  selection: DeliverySelection | null;
  onChange: (selection: DeliverySelection | null) => void;
  disabled?: boolean;
  /** 当前项目可用的交付方式；正式后端只支持普通文件时传 ['file']。 */
  modes?: DeliveryMode[];
}) {
  const t = useT();
  const [mode, setMode] = useState<DeliveryMode>(selection && modes.includes(selection.mode) ? selection.mode : modes[0]);
  const [error, setError] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const torrent = mode === 'torrent';
  const magnet = mode === 'magnet';
  const limit = useUploadLimit();
  const selectedFile = selection && selection.mode !== 'magnet' ? selection.file : null;

  // 磁力输入草稿与可提交数据分开管理：逐字符输入或部分粘贴时文本不完整，
  // 若把草稿回写成父级的空选择，下一次渲染就会清掉刚输入的字符并丢失文件名。
  const [magnetDraft, setMagnetDraft] = useState(selection?.mode === 'magnet' ? selection.magnet : '');
  // null 表示尚未覆盖：原文件名跟随磁力 dn 默认值，用户编辑后固定为自定义值（清空即显式留空）。
  const [nameDraft, setNameDraft] = useState<string | null>(selection?.mode === 'magnet' ? selection.name : null);
  const lastEmit = useRef<'selection' | 'draft'>('selection');
  const draftInfo = magnetInfo(magnetDraft);
  const draftName = nameDraft ?? draftInfo.name ?? '';

  // 父级独立清空已提交数据（例如提交窗上传成功后的重置）时同步清掉草稿与错误；
  // 输入不完整导致的 onChange(null) 只标记为草稿，不清用户正在编辑的文本。
  useEffect(() => {
    if (selection === null && lastEmit.current === 'selection' && (magnetDraft || nameDraft !== null || error)) {
      setMagnetDraft('');
      setNameDraft(null);
      setError('');
    }
  }, [selection, magnetDraft, nameDraft, error]);

  useEffect(() => {
    if (!selectedFile && input.current) input.current.value = '';
  }, [selectedFile]);

  const emitMagnet = (text: string, name: string | null) => {
    const info = magnetInfo(text);
    setError(magnetDraftError(info, text, t));
    if (info.error) {
      lastEmit.current = 'draft';
      onChange(null);
      return;
    }
    lastEmit.current = 'selection';
    onChange({ mode: 'magnet', magnet: text.trim(), name: (name ?? info.name ?? '').trim() });
  };

  const switchMode = (next: DeliveryMode) => {
    setMode(next);
    setError('');
    setMagnetDraft('');
    setNameDraft(null);
    lastEmit.current = 'selection';
    onChange(null);
  };

  return (
    <>
      <Field label={t('交付方式')}>
        <select value={mode} disabled={disabled} onChange={(event) => switchMode(event.target.value as DeliveryMode)}>
          {modes.includes('file') && <option value="file">{t('普通文件')}</option>}
          {modes.includes('torrent') && <option value="torrent">{t('种子（.torrent）')}</option>}
          {modes.includes('magnet') && <option value="magnet">{t('磁力链接')}</option>}
        </select>
      </Field>
      {magnet ? (
        <>
          <Field
            label={t('项目私有磁力链接')}
            hint={t('粘贴本项目成员登记的 magnet。只接受带项目 neral:// tracker 的私有链接，拒绝公共 tracker 和 DHT。')}
          >
            <textarea
              className="field"
              rows={3}
              value={magnetDraft}
              disabled={disabled}
              aria-invalid={Boolean(error)}
              placeholder="magnet:?xt=urn:btih:…&tr=neral%3A%2F%2F…"
              onChange={(event) => {
                const value = event.target.value;
                setMagnetDraft(value);
                emitMagnet(value, nameDraft);
              }}
            />
          </Field>
          <Field label={t('原文件名')} hint={t('用于在文件页显示；磁力链接里的 dn 只作默认值。')}>
            <input
              value={draftName}
              maxLength={200}
              disabled={disabled}
              placeholder={draftInfo.name ?? t('例如：交付样例.bin')}
              onChange={(event) => {
                const name = event.target.value;
                setNameDraft(name);
                emitMagnet(magnetDraft, name);
              }}
            />
          </Field>
        </>
      ) : (
        <Field
          label={torrent ? t('选择种子文件') : t('选择文件')}
          hint={torrent ? t('选择该项目允许使用的私有 .torrent 文件。') : uploadLimitHint(limit)}
        >
          <input
            key={mode}
            ref={input}
            type="file"
            accept={torrent ? '.torrent,application/x-bittorrent' : undefined}
            aria-invalid={Boolean(error)}
            disabled={disabled}
            onChange={(event) => {
              const selected = event.currentTarget.files?.[0] ?? null;
              const isSeedFile = Boolean(selected && /\.torrent$/i.test(selected.name));
              let message = '';
              if (selected && torrent && (!isSeedFile || selected.size === 0)) {
                message = t('请选择非空的 .torrent 种子文件。');
              } else if (selected && !torrent && isSeedFile) {
                message = t('请切换到「种子（.torrent）」后再选择此文件。');
              }
              setError(message);
              if (message) event.currentTarget.value = '';
              onChange(message || !selected ? null : { mode: torrent ? 'torrent' : 'file', file: selected, name: selected.name });
            }}
          />
        </Field>
      )}
      {error && <FormError>{error}</FormError>}
    </>
  );
}
