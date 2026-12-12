import { tr } from '../lib/language';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { api, isSelfHosted } from '../api/client';
import type { AiConfigInfo, AiModelList, AiTestResult, Page, ProjectSummary, RuntimeInfo } from '../api/types';
import { modelIdForRoute, modeLabel, reasoningLabels, useRuntime, type ApprovalMode } from '../state/runtime';
import { Button, Dialog, Field, FormError, FormFoot, useToast } from './ui';
import { NeralLoader } from './NeralLoader';
import { accordion, morph } from '../lib/fx';

function IconGear() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="3.2" />
      <path d="M19 12a7 7 0 0 0-.1-1.2l1.6-1.2-1.8-3.1-1.9.8a7 7 0 0 0-2-1.2L14.5 4h-3.6l-.3 2.1a7 7 0 0 0-2 1.2l-1.9-.8-1.8 3.1 1.6 1.2a7 7 0 0 0 0 2.4l-1.6 1.2 1.8 3.1 1.9-.8a7 7 0 0 0 2 1.2l.3 2.1h3.6l.3-2.1a7 7 0 0 0 2-1.2l1.9.8 1.8-3.1-1.6-1.2c.1-.4.1-.8.1-1.2Z" />
    </svg>
  );
}

function IconBrowser() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
      <circle cx="12" cy="12" r="8" />
      <path d="M4 12h16M12 4c2.2 2.3 3.3 5 3.3 8s-1.1 5.7-3.3 8c-2.2-2.3-3.3-5-3.3-8S9.8 6.3 12 4Z" />
    </svg>
  );
}

function IconTerminal() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="4" y="5" width="16" height="14" rx="2" />
      <path d="m8 10 2.6 2.2L8 14.5M12.5 14.5H16" />
    </svg>
  );
}

function IconBolt({ solid = false }: { solid?: boolean }) {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill={solid ? '#000' : 'none'} stroke={solid ? '#000' : 'currentColor'} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m13 2-8 12h6l-1 8 9-12h-6l0-8Z" />
    </svg>
  );
}

const PROVIDER_LABEL: Record<string, string> = { openai: tr("OpenAI 兼容", "OpenAI compatible"), anthropic: 'Anthropic', gemini: 'Google Gemini' };

type AiProvider = 'openai' | 'anthropic' | 'gemini';
interface AiPreset {
  id: string;
  label: string;
  provider: AiProvider;
  baseUrl: string;
  model: string;
}

// 一键预设：点一下就把接口地址、提供方和默认模型填好，用户只需要填 Key。
const PRESETS: AiPreset[] = [
  { id: 'openai', label: 'OpenAI', provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4.1' },
  { id: 'anthropic', label: 'Anthropic', provider: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-sonnet-5-5' },
  { id: 'gemini', label: 'Gemini', provider: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com', model: 'gemini-2.5-pro' },
  { id: 'deepseek', label: 'DeepSeek', provider: 'openai', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-flash' },
  { id: 'zhipu', label: '智谱 GLM', provider: 'openai', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4.5' },
  { id: 'moonshot', label: 'Kimi', provider: 'openai', baseUrl: 'https://api.moonshot.cn/v1', model: 'kimi-k2-0905-preview' },
  { id: 'siliconflow', label: '硅基流动', provider: 'openai', baseUrl: 'https://api.siliconflow.cn/v1', model: 'Qwen/Qwen3-235B-A22B-Instruct-2507' },
  { id: 'openrouter', label: 'OpenRouter', provider: 'openai', baseUrl: 'https://openrouter.ai/api/v1', model: 'openai/gpt-4.1' },
];

const presetForConfig = (provider: string | null, baseUrl: string): AiPreset =>
  PRESETS.find((item) => item.provider === provider && item.baseUrl === baseUrl)
  ?? { id: 'custom', label: '', provider: 'openai', baseUrl, model: '' };

export function RuntimeBar({ projectId, anchor }: { projectId: string; anchor: HTMLElement | null }) {
  const { settings, models, activeModel, ai, setAi, modelLabel, setModel, setMode, setTool, adopt,
    reasoningLevels, reasoningEffort, setReasoningEffort, boostEnabled, toggleBoost } = useRuntime();
  const toast = useToast();
  const [popup, setPopup] = useState<'runtime' | 'reasoning' | null>(null);
  const [aiDialog, setAiDialog] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [testing, setTesting] = useState(false);
  const [tested, setTested] = useState<AiTestResult | null>(null);
  const [aiKey, setAiKey] = useState('');
  const [aiName, setAiName] = useState('');
  const [presetId, setPresetId] = useState('openai');
  const [provider, setProvider] = useState<AiProvider>('openai');
  const [baseUrl, setBaseUrl] = useState(PRESETS[0].baseUrl);
  const [aiModel, setAiModel] = useState('');
  const [modelList, setModelList] = useState<string[]>([]);
  const [modelsBusy, setModelsBusy] = useState(false);
  const [modelsError, setModelsError] = useState('');
  const modelRequest = useRef<AbortController | null>(null);
  const [syncNote, setSyncNote] = useState('');
  const [role, setRole] = useState<string | null>(null);
  const [keyOpen, setKeyOpen] = useState(false);
  const keyNote = useRef<HTMLParagraphElement>(null);
  const keyFirst = useRef(true);
  const root = useRef<HTMLDivElement>(null);
  const effortButton = useRef<HTMLButtonElement>(null);
  const putTimer = useRef<number | undefined>(undefined);
  const id = encodeURIComponent(projectId);
  const visible = Boolean(anchor);
  const open = popup === 'runtime';
  const reasoningOpen = popup === 'reasoning';
  const chosenIndex = reasoningLevels.findIndex(level => level === reasoningEffort);
  const sliderIndex = chosenIndex >= 0 ? chosenIndex : Math.max(0, reasoningLevels.indexOf('low'));
  const sliderProgress = sliderIndex / Math.max(1, reasoningLevels.length - 1) * 100;

  useEffect(() => {
    if (!visible) {
      setPopup(null);
      setAiDialog(false);
      setAiKey('');
      modelRequest.current?.abort();
      return;
    }
    const request = new AbortController();
    api<AiConfigInfo>('GET', '/ai/config', { signal: request.signal })
      .then((info) => { if (!request.signal.aborted) setAi(info); })
      .catch(() => { if (!request.signal.aborted) setAi(null); });
    return () => request.abort();
  }, [visible, setAi]);

  // 进入项目时读取项目运行设置；同时确认当前成员是否是管理员。
  useEffect(() => {
    if (!projectId) return;
    setSyncNote('');
    setRole(null);
    let alive = true;
    api<Page<ProjectSummary>>('GET', '/projects')
      .then((result) => alive && setRole(result.items.find((item) => item.id === projectId)?.role ?? null))
      .catch(() => undefined);
    api<RuntimeInfo>('GET', `/projects/${id}/runtime`)
      .then((runtime) => {
        if (!alive) return;
        adopt({
          modelId: modelIdForRoute(models, runtime.model_route, settings.modelId),
          mode: runtime.approval,
          browser: runtime.tools.browser,
          terminal: runtime.tools.terminal,
        });
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      window.clearTimeout(putTimer.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  const put = (next: { route: string; mode: ApprovalMode; browser: boolean; terminal: boolean }) => {
    if (role !== 'manager') {
      setSyncNote(role ? '仅保存在本机：项目设置需要管理员修改' : '仅保存在本机');
      return;
    }
    window.clearTimeout(putTimer.current);
    putTimer.current = window.setTimeout(() => {
      api<RuntimeInfo>('PUT', `/projects/${id}/runtime`, { body: { model_route: next.route, approval: next.mode, tools: { browser: next.browser, terminal: next.terminal } } })
        .then(() => setSyncNote('已应用到本项目'))
        .catch(() => setSyncNote('保存失败，已保留本机设置'));
    }, 350);
  };

  useEffect(() => {
    if (!popup) return;
    if (reasoningOpen) root.current?.querySelector<HTMLInputElement>('.rb-effort-range')?.focus();
    const onDown = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node) && !(event.target as Element).closest('dialog')) setPopup(null);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !document.querySelector('dialog[open]')) {
        setPopup(null);
        if (reasoningOpen) effortButton.current?.focus();
      }
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [popup, reasoningOpen]);

  const pickModel = (modelId: string) => {
    const model = models.find((item) => item.id === modelId);
    setModel(modelId);
    if (model) put({ route: model.route, mode: settings.mode, browser: settings.browser, terminal: settings.terminal });
  };
  const pickMode = (mode: ApprovalMode) => {
    setMode(mode);
    put({ route: activeModel.route, mode, browser: settings.browser, terminal: settings.terminal });
  };
  const pickTool = (tool: 'browser' | 'terminal', on: boolean) => {
    setTool(tool, on);
    put({ route: activeModel.route, mode: settings.mode, browser: tool === 'browser' ? on : settings.browser, terminal: tool === 'terminal' ? on : settings.terminal });
  };

  const openAiDialog = () => {
    const preset = ai?.provider ? presetForConfig(ai.provider, ai.baseUrl) : PRESETS[0];
    setSaveError('');
    setTested(null);
    setAiKey('');
    setAiName(ai?.label || preset.label);
    setPresetId(preset.id);
    setProvider((ai?.provider as AiProvider) ?? preset.provider);
    setBaseUrl(ai?.baseUrl || preset.baseUrl);
    setAiModel(ai?.model || preset.model);
    setModelList([]);
    setModelsError('');
    setModelsBusy(false);
    modelRequest.current?.abort();
    setAiDialog(true);
  };

  const resetDraft = () => {
    modelRequest.current?.abort();
    setModelsBusy(false);
    setModelList([]);
    setModelsError('');
    setSaveError('');
    setTested(null);
  };

  const applyPreset = (preset: AiPreset) => {
    if (presetId === preset.id) return;
    resetDraft();
    setAiKey('');
    setPresetId(preset.id);
    setProvider(preset.provider);
    setBaseUrl(preset.baseUrl);
    setAiName(preset.label);
    setAiModel(preset.model);
  };

  const sameTarget = ai?.configured && ai.provider === provider && ai.baseUrl === baseUrl.trim().replace(/\/+$/, '');
  const keyReady = Boolean(aiKey.trim() || sameTarget);
  const canSave = Boolean(baseUrl.trim() && aiName.trim() && aiModel.trim() && keyReady);
  const closeDialog = () => {
    if (testing) return;
    modelRequest.current?.abort();
    setAiKey('');
    setAiDialog(false);
  };

  const loadModels = async () => {
    if (!keyReady) {
      setModelsError('请先填写 API Key');
      return;
    }
    modelRequest.current?.abort();
    const request = modelRequest.current = new AbortController();
    setModelsBusy(true);
    setModelsError('');
    try {
      const data = await api<AiModelList>('POST', '/ai/models', { signal: request.signal, body: { provider, baseUrl, key: aiKey } });
      if (request.signal.aborted) return;
      setModelList(data.models);
      if (data.models.length) {
        setAiModel((current) => current || data.models[0]);
      } else {
        setModelsError('接口没有返回模型，可手动填写');
      }
    } catch (cause) {
      if (request.signal.aborted) return;
      setModelsError(cause instanceof Error ? cause.message : '获取模型列表失败');
    } finally {
      if (!request.signal.aborted) setModelsBusy(false);
    }
  };

  const saveAi = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSave || testing) return;
    modelRequest.current?.abort();
    setModelsBusy(false);
    setSaveError('');
    setTested(null);
    setTesting(true);
    try {
      const body = { provider, baseUrl, model: aiModel, key: aiKey, label: aiName };
      const check = isSelfHosted ? await api<AiTestResult>('POST', '/ai/test', { body }) : null;
      const saved = await api<AiConfigInfo>('PUT', '/ai/config', { body });
      setAi(saved);
      setAiKey('');
      setBaseUrl(saved.baseUrl);
      const result = check ?? await api<AiTestResult>('POST', '/ai/test');
      setTested(result);
      toast('API 已连接：' + (result.sample || '可用'));
    } catch (cause) {
      setSaveError(cause instanceof Error ? cause.message : '保存或测试失败');
    } finally {
      setTesting(false);
    }
  };

  const clearAi = async () => {
    try {
      await api('DELETE', '/ai/config');
      setAi({ configured: false, provider: null, baseUrl: '', model: '', label: '', keyHint: '', updated_at: null });
      toast('已清除 API 配置');
    } catch (cause) {
      toast(cause instanceof Error ? cause.message : '清除失败');
    }
  };

  useEffect(() => {
    if (keyFirst.current) {
      keyFirst.current = false;
      return;
    }
    void accordion(keyNote.current, keyOpen);
  }, [keyOpen]);

  const copyBaseUrl = async (button: HTMLButtonElement) => {
    try {
      await navigator.clipboard.writeText(ai?.baseUrl || '');
      await morph(button, '<i class="fx-check" aria-hidden="true"></i>已复制', 'is-done');
      window.setTimeout(() => { void morph(button, '复制接口地址'); }, 1600);
    } catch {
      toast('复制失败，请手动选择接口地址');
    }
  };

  if (!anchor) return null;

  return createPortal(
    <div className={`runtime-bar${open ? ' open' : ''}`} ref={root}>
      {open ? (
        <div className="runtime-panel" role="dialog" aria-label={tr("运行设置", "Runtime settings")}>
          <section>
            <h3>{tr("AI 连接", "AI connection")}</h3>
            <div className="rb-ai">
              <span className={`rb-dot ${ai?.configured ? 'ok' : ''}`} aria-hidden="true" />
              {ai?.configured ? (
                <span className="rb-ai-text">
                  <b>{ai.label || PROVIDER_LABEL[ai.provider ?? ''] || ai.provider} · {ai.model}</b>
                  <small>{ai.baseUrl} · 密钥 {ai.keyHint}</small>
                </span>
              ) : (
                <span className="rb-ai-text"><b>{tr("未配置", "Not configured")}</b><small>{tr("配置个人 API 后，可对话和编辑主机文件。", "Connect your API to chat and edit files.")}</small></span>
              )}
            </div>
            {ai?.configured ? (
              <div className="rb-keyrow">
                <button type="button" className="rb-key-toggle" aria-expanded={keyOpen} onClick={() => setKeyOpen((value) => !value)}>
                  密钥 {ai.keyHint}
                </button>
                <button type="button" className="rb-copy" onClick={(event) => void copyBaseUrl(event.currentTarget)}>{tr("复制接口地址", "Copy endpoint")}</button>
              </div>
            ) : null}
            <p className="rb-keynote" ref={keyNote} hidden={!keyOpen} role="note">同一协议与地址可以沿用已保存的密钥。更换接口需重新输入。</p>
            <div className="rb-actions">
              {ai?.configured ? <button type="button" className="rb-link" onClick={clearAi}>{tr("清除", "Clear")}</button> : null}
              <Button variant="outline" onClick={openAiDialog}>{ai?.configured ? tr("更换 API", "Change API") : tr("配置 API", "Configure API")}</Button>
            </div>
          </section>

          {!isSelfHosted && <>
          <section>
            <h3>运行路由</h3>
            <select aria-label="选择运行路由" value={settings.modelId} onChange={(event) => pickModel(event.target.value)}>
              {models.map((model) => (
                <option key={model.id} value={model.id}>{model.label} · {model.provider}</option>
              ))}
            </select>
            <p className="rb-hint">选择项目执行节点使用的模型路由。</p>
          </section>

          <section>
            <h3>执行模式</h3>
            <div className="rb-seg" role="group" aria-label="执行模式">
              <button type="button" aria-pressed={settings.mode === 'auto'} onClick={() => pickMode('auto')}>自动</button>
              <button type="button" aria-pressed={settings.mode === 'approve'} onClick={() => pickMode('approve')}>需批准</button>
            </div>
            <p className="rb-hint">{settings.mode === 'auto' ? '运行按既定步骤执行，生成交付后直接提交验收。' : '运行生成交付后暂停，等你确认后再提交。'}</p>
          </section>

          <section>
            <h3>工具</h3>
            <div className="rb-toggle">
              <span><IconBrowser />内置浏览器</span>
              <button type="button" role="switch" aria-checked={settings.browser} className={`rb-switch${settings.browser ? ' on' : ''}`} onClick={() => pickTool('browser', !settings.browser)} aria-label="内置浏览器" />
            </div>
            <div className="rb-toggle">
              <span><IconTerminal />终端</span>
              <button type="button" role="switch" aria-checked={settings.terminal} className={`rb-switch${settings.terminal ? ' on' : ''}`} onClick={() => pickTool('terminal', !settings.terminal)} aria-label="终端" />
            </div>
            <p className="rb-hint">开启浏览器后，可在工作台搜索 GitHub 公开仓库并读取公开网页。工具开关也会随任务派发。</p>
          </section>

          </>}
          {syncNote ? <p className="rb-note">{syncNote}</p> : null}
        </div>
      ) : null}
      <button type="button" className="rb-chip rb-model" onClick={() => projectId ? setPopup(open ? null : 'runtime') : openAiDialog()} aria-expanded={open} title={tr("模型与运行设置", "Model settings")}>
        <IconGear />
        <span>{projectId ? modelLabel : ai?.configured ? ai.model : tr('配置 API','Configure API')}</span>
      </button>
      {projectId && <button ref={effortButton} type="button" className="rb-chip rb-effort" onClick={() => setPopup(reasoningOpen ? null : 'reasoning')}
        aria-expanded={reasoningOpen} aria-haspopup="dialog" aria-label={`思考强度 ${reasoningLabels[reasoningEffort]}`} title="调整思考强度">
        {reasoningLabels[reasoningEffort]}
        {boostEnabled ? <IconBolt solid /> : null}
      </button>}
      {projectId && !isSelfHosted && <>
      <button type="button" className="rb-chip" onClick={() => setPopup('runtime')} aria-haspopup="dialog" title="执行模式">
        <span className={`rb-dot ${settings.mode}`} aria-hidden="true" />
        {modeLabel(settings.mode)}
      </button>
      <button type="button" className={`rb-icon${settings.browser ? ' on' : ''}`} aria-pressed={settings.browser} onClick={() => pickTool('browser', !settings.browser)} title={`内置浏览器：${settings.browser ? '开' : '关'}`}>
        <IconBrowser />
      </button>
      <button type="button" className={`rb-icon${settings.terminal ? ' on' : ''}`} aria-pressed={settings.terminal} onClick={() => pickTool('terminal', !settings.terminal)} title={`终端：${settings.terminal ? '开' : '关'}`}>
        <IconTerminal />
      </button>

      </>}
      {reasoningOpen ? (
        <div className="runtime-panel rb-effort-panel" role="dialog" aria-label="思考强度">
          <div className="rb-effort-head">
            <button type="button" className="rb-boost" aria-label="1.5 倍输出额度" aria-pressed={boostEnabled}
              title="开启后，本次请求的输出 token 上限 ×1.5" onClick={toggleBoost} disabled={!ai?.output_budget_boost}>
              <IconBolt solid={boostEnabled} /> 1.5×
            </button>
            <div className="rb-effort-current"><strong>{reasoningLabels[reasoningEffort]}</strong><span>{modelLabel}</span></div>
            <button type="button" className="rb-effort-reset" aria-label="恢复自动思考强度" title="恢复自动思考强度"
              onClick={() => setReasoningEffort('auto')} disabled={reasoningEffort === 'auto'}>↺</button>
          </div>
          {reasoningLevels.length ? (
            <>
              <input type="range" className="rb-effort-range" aria-label="调整思考强度" aria-valuetext={reasoningLabels[reasoningEffort]}
                min={0} max={reasoningLevels.length - 1} step={1} value={sliderIndex}
                style={{ background: `linear-gradient(to right, #676c60 ${sliderProgress}%, var(--faint) ${sliderProgress}%)` }}
                onChange={event => setReasoningEffort(reasoningLevels[Number(event.currentTarget.value)])} />
              <div className="rb-effort-options" role="group" aria-label="思考强度档位">
                {reasoningLevels.map(effort => (
                  <button type="button" key={effort} aria-pressed={reasoningEffort === effort} onClick={() => setReasoningEffort(effort)}>
                    {reasoningLabels[effort]}
                  </button>
                ))}
              </div>
            </>
          ) : <p className="rb-hint">{ai?.configured ? '当前模型未提供可调强度。' : '配置支持思考强度的模型后可调整。'}</p>}
        </div>
      ) : null}

      <Dialog open={aiDialog} title={ai?.configured ? tr("更换 API", "Change API") : tr("配置 API", "Configure API")} className="ai-dialog" onClose={closeDialog}>
        <form onSubmit={saveAi}>
          <fieldset disabled={testing} className="ai-fields">
            <legend>{tr("选择供应商或接入自己的服务", "Choose a provider or connect your own service")}</legend>
            <div className="ai-presets" role="group" aria-label={tr("供应商", "Provider")}>
              {[...PRESETS, { id: 'custom', label: '', provider: 'openai' as const, baseUrl: '', model: '' }].map((preset) => (
                <button key={preset.id} type="button" aria-pressed={presetId === preset.id} className={presetId === preset.id ? 'on' : undefined}
                  onClick={() => applyPreset(preset)}>{preset.label || tr("自定义供应商", "Custom provider")}</button>
              ))}
            </div>
            <div className="two">
              <Field label={tr("供应商名称", "Provider name")}><input name="label" required maxLength={60} value={aiName} onChange={e => { setAiName(e.target.value); setTested(null); }} placeholder="例如 团队模型网关" /></Field>
              <Field label={tr("接口协议", "Protocol")}>
                <select name="provider" value={provider} onChange={e => { resetDraft(); setProvider(e.target.value as AiProvider); setPresetId('custom'); setAiKey(''); }}>
                  <option value="openai">{tr("OpenAI 兼容", "OpenAI compatible")}</option>
                  <option value="anthropic">Anthropic Messages</option>
                  <option value="gemini">Google Gemini</option>
                </select>
              </Field>
            </div>
            <Field label={tr("接口地址（Base URL）", "Base URL")} hint={provider === 'openai' ? '输入基础地址，可含 /v1，无需填写 /chat/completions。' : '填写服务的基础地址，无需填写模型路径。'}>
              <input name="baseUrl" type="url" required maxLength={512} value={baseUrl} onChange={e => { resetDraft(); setBaseUrl(e.target.value); setPresetId('custom'); setAiKey(''); }} placeholder="https://api.example.com/v1" />
            </Field>
            <Field label="API Key" hint={isSelfHosted ? tr("密钥在服务主机按账号加密保存。更换地址或协议需重新输入。", "Keys are encrypted on the host per account. Re-enter the key if you change endpoints.") : '更换接口地址或协议需重新输入密钥。'}>
              <input name="key" type="password" autoComplete="off" maxLength={400} value={aiKey} onChange={e => { resetDraft(); setAiKey(e.target.value); }} placeholder={sameTarget ? '已保存 ' + ai?.keyHint + '，留空沿用' : tr("输入该服务的密钥", "Enter your API key")} />
            </Field>
            <div className="ai-model-field">
              <span>{tr("模型 ID", "Model ID")}</span>
              <div className="ai-model-row">
                <input aria-label="模型" required list="model-options" maxLength={120} value={aiModel} onChange={e => { setTested(null); setAiModel(e.target.value); }} placeholder={tr("手动输入或从列表选择", "Enter or select a model")} />
                <datalist id="model-options">{modelList.map(item => <option key={item} value={item} />)}</datalist>
                <button type="button" onClick={loadModels} disabled={modelsBusy || !baseUrl.trim() || !keyReady}>{modelsBusy ? tr("获取中…", "Loading\u2026") : tr("获取模型", "List models")}</button>
              </div>
              <small className={`ai-model-note${modelsError ? ' bad' : ''}`}>{modelsError || (modelList.length ? '可选模型 ' + modelList.length + ' 个' : '无需获取列表即可填写模型。保存时将发送一次简短的连接测试。')}</small>
            </div>
          </fieldset>
          {tested ? <p className="rb-ok">连接成功 · 用时 {tested.latency_ms} ms · 模型回复：{tested.sample}</p> : null}
          <FormError>{saveError}</FormError>
          <FormFoot>
            <Button onClick={closeDialog}>{tested ? "完成" : "取消"}</Button>
            {!tested && <button type="submit" className={`ai-save${canSave ? ' ready' : ''}`} disabled={!canSave || testing}>{testing ? <><NeralLoader label="正在测试连接" />正在测试…</> : tr("保存", "Save")}</button>}
          </FormFoot>
        </form>
      </Dialog>
    </div>,
    anchor,
  );
}
