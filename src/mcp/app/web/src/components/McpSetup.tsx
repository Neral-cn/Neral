import { useId, useRef, useState } from 'react';
import { createMcpBinding, mcpBindings, revokeMcpBinding, useHostStatus, type McpBinding } from '../lib/host';
import { clock } from '../lib/format';
import { connectionPrompt } from '../lib/projectSetup';
import { useSettings, useT } from '../state/settings';
import { Button, Dialog, Field, FormError, useToast } from './ui';
import { useSubmit } from './Mast';

export function PromptOutput({ label, text }: { label: string; text: string }) {
  const t = useT();
  const titleId = useId();
  const preview = useRef<HTMLPreElement>(null);
  const toast = useToast();
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      toast(t('提示词已复制'));
    } catch {
      const selection = window.getSelection();
      if (!selection || !preview.current) {
        toast(t('请手动选中提示词并复制'));
        return;
      }
      preview.current.focus({ preventScroll: true });
      const range = document.createRange();
      range.selectNodeContents(preview.current);
      selection.removeAllRanges();
      selection.addRange(range);
      toast(t('已选中提示词，可以手动复制'));
    }
  }
  return (
    <div className="setup-prompt">
      <div className="setup-prompt-head">
        <h3 id={titleId}>{label}</h3>
        <Button variant="solid" onClick={copy}>{t('复制提示词')}</Button>
      </div>
      <pre className="setup-prompt-preview" ref={preview} role="region" aria-labelledby={titleId} tabIndex={0}>{text}</pre>
    </div>
  );
}

export function McpConnectButton() {
  const t = useT();
  const { lang } = useSettings();
  const [open, setOpen] = useState(false);
  const host = useHostStatus();
  const toast = useToast();
  const action = useSubmit();
  const [name, setName] = useState('Codex');
  const [bindings, setBindings] = useState<McpBinding[]>([]);
  const refresh = async () => {
    if (host) setBindings((await mcpBindings(host)).items);
  };
  const saveGrant = (profile: Record<string, string>) => {
    const objectUrl = URL.createObjectURL(new Blob([JSON.stringify(profile, null, 2)], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = 'neral-mcp-grant.json';
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
  };
  return (
    <>
      <Button variant="outline" onClick={() => { setOpen(true); void action.run(refresh); }}>{t('MCP 连接')}</Button>
      <Dialog open={open} title={t('MCP 连接')} className="mcp-setup-dialog" onClose={() => setOpen(false)}>
        <p className="hint">{t('复制提示词到 Harness。实际连接需要已部署的 Neral 服务和项目授权。')}</p>
        <PromptOutput label={t('发给 Harness 的提示词')} text={connectionPrompt(lang, Boolean(document.querySelector('meta[name="neral-distribution"][content="windows-portable"]')))} />
        {host && <details className="setup-guide mcp-bindings">
          <summary>{t('本机 MCP 授权')}</summary>
          <p className="hint">{t('授权文件仅供本机连接器导入，请勿发给 AI 或他人。')}</p>
          <form onSubmit={(event) => {
            event.preventDefault();
            if (action.busy || !name.trim()) return;
            void action.run(async () => {
              const { profile } = await createMcpBinding(host, name.trim());
              saveGrant(profile);
              await refresh();
            });
          }}>
            <Field label={t('宿主名称')}><input value={name} onChange={(event) => setName(event.target.value)} required maxLength={100} /></Field>
            <Button type="submit" variant="outline" disabled={action.busy || !name.trim()}>{t('生成并保存授权文件')}</Button>
          </form>
          {bindings.filter((binding) => !binding.revoked_at && Date.parse(binding.expires_at) > Date.now()).map((binding) => (
            <div className="mcp-binding" key={binding.binding_id}>
              <span>{binding.label} · {binding.last_used_at ? t('最近调用 {date}', { date: clock(binding.last_used_at) }) : t('等待首次调用')}</span>
              <Button variant="outline" disabled={action.busy} onClick={() => void action.run(async () => {
                await revokeMcpBinding(host, binding.binding_id);
                await refresh();
                toast(t('授权已撤销'));
              })}>{t('撤销授权')}</Button>
            </div>
          ))}
          {action.error && <FormError>{action.error}</FormError>}
        </details>}
      </Dialog>
    </>
  );
}
