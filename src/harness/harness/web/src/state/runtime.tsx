import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { isSelfHosted } from '../api/client';
import { useSession } from './session';
import type { AiConfigInfo, ReasoningEffort } from '../api/types';

export const reasoningLabels = { auto: '自动', none: '关闭', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最高' } as const;
export type ReasoningChoice = ReasoningEffort | 'auto';
export const effortChoices: ReasoningEffort[] = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];

// 运行设置：模型、执行模式、工具。项目内由项目的运行设置覆盖；项目外是本机默认值。
export type ApprovalMode = 'auto' | 'approve';

export interface ModelOption {
  id: string;
  label: string;
  provider: string;
  route: string;
  custom?: boolean;
}

export interface RuntimeSettings {
  modelId: string;
  mode: ApprovalMode;
  browser: boolean;
  terminal: boolean;
}

export const MODEL_PRESETS: ModelOption[] = [
  { id: 'preset:intranet', label: '内网模型', provider: '内网', route: 'intranet-openai-chat' },
  { id: 'preset:claude', label: 'Claude', provider: 'Anthropic', route: 'anthropic-messages' },
  { id: 'preset:gpt', label: 'GPT', provider: 'OpenAI', route: 'openai-responses' },
  { id: 'preset:gemini', label: 'Gemini', provider: 'Google', route: 'google-gemini' },
  { id: 'preset:template', label: '模板回放', provider: '本地', route: 'template' },
];

const DEFAULT_SETTINGS: RuntimeSettings = { modelId: 'preset:intranet', mode: 'auto', browser: true, terminal: true };

interface RuntimeValue {
  settings: RuntimeSettings;
  models: ModelOption[];
  activeModel: ModelOption;
  ai: AiConfigInfo | null;
  modelLabel: string;
  reasoningEffort: ReasoningChoice;
  reasoningLevels: ReasoningEffort[];
  setReasoningEffort: (value: ReasoningChoice) => void;
  boostEnabled: boolean;
  toggleBoost: () => void;
  setAi: (info: AiConfigInfo | null) => void;
  reportModel: (name: string) => void;
  setModel: (id: string) => void;
  setMode: (mode: ApprovalMode) => void;
  setTool: (tool: 'browser' | 'terminal', on: boolean) => void;
  /** 项目的运行设置覆盖本机默认值。 */
  adopt: (settings: RuntimeSettings) => void;
}

const RuntimeContext = createContext<RuntimeValue | null>(null);

const storageKey = (userId: string) => `neral.runtime.${userId}`;

export function RuntimeProvider({ children }: { children: ReactNode }) {
  const { profile } = useSession();
  const userId = profile?.user_id ?? 'guest';
  const [settings, setSettings] = useState<RuntimeSettings>(DEFAULT_SETTINGS);
  const [ai, setAiState] = useState<AiConfigInfo | null>(null);
  const [reportedModel, reportModel] = useState('');
  const [effortOverride, setEffortOverride] = useState<{ key: string; value: ReasoningChoice }>();
  const [boostOverride, setBoostOverride] = useState<{ key: string; value: boolean }>();
  const effortKey = ai?.configured ? `neral.reasoning.${JSON.stringify([userId, ai.provider, ai.baseUrl, ai.model])}` : '';
  const reasoningLevels = useMemo(() => effortChoices.filter(effort => ai?.configured && ai.reasoning_levels?.includes(effort)), [ai]);
  const saved = useMemo(() => {
    if (!effortKey) return {};
    try {
      return { effort: localStorage.getItem(effortKey), boost: localStorage.getItem(effortKey + '.boost') === 'true' };
    } catch {
      return {};
    }
  }, [effortKey]);
  const effort = effortOverride?.key === effortKey ? effortOverride.value : saved.effort;
  const reasoningEffort = reasoningLevels.find(level => level === effort) ?? 'auto';
  const boostEnabled = Boolean(ai?.configured && ai.output_budget_boost &&
    (boostOverride?.key === effortKey ? boostOverride.value : saved.boost));
  const setAi = useCallback((value: AiConfigInfo | null) => {
    setAiState(value);
    reportModel('');
  }, []);

  useEffect(() => {
    setAiState(null);
    reportModel('');
    try {
      const stored = JSON.parse(localStorage.getItem(storageKey(userId)) || 'null') as { settings?: RuntimeSettings } | null;
      setSettings({ ...DEFAULT_SETTINGS, ...(stored?.settings ?? {}) });
    } catch {
      setSettings(DEFAULT_SETTINGS);
    }
  }, [userId]);

  useEffect(() => {
    try {
      localStorage.setItem(storageKey(userId), JSON.stringify({ settings }));
    } catch {
      // 存储不可用时只保留在内存里。
    }
  }, [settings, userId]);

  const models = MODEL_PRESETS;
  const activeModel = models.find((model) => model.id === settings.modelId) ?? models[0];

  const value = useMemo<RuntimeValue>(
    () => ({
      settings,
      models,
      activeModel,
      ai,
      modelLabel: reportedModel || (ai?.configured ? ai.model : isSelfHosted ? "配置 API" : activeModel.label),
      reasoningEffort,
      reasoningLevels,
      boostEnabled,
      toggleBoost: () => {
        if (!effortKey || !ai?.output_budget_boost) return;
        const value = !boostEnabled;
        setBoostOverride({ key: effortKey, value });
        try {
          localStorage.setItem(effortKey + '.boost', String(value));
        } catch {
          // Keep the choice available for the current session.
        }
      },
      setReasoningEffort: (value) => {
        if (!effortKey || (value !== 'auto' && !reasoningLevels.includes(value))) return;
        setEffortOverride({ key: effortKey, value });
        try {
          localStorage.setItem(effortKey, value);
        } catch {
          // Keep the choice available for the current session.
        }
      },
      setAi,
      reportModel,
      setModel: (modelId) => setSettings((current) => ({ ...current, modelId })),
      setMode: (mode) => setSettings((current) => ({ ...current, mode })),
      setTool: (tool, on) => setSettings((current) => ({ ...current, [tool]: on })),
      adopt: (next) => setSettings(next),
    }),
    [settings, models, activeModel, ai, reportedModel, setAi, reasoningEffort, reasoningLevels, boostEnabled, effortKey],
  );

  return <RuntimeContext.Provider value={value}>{children}</RuntimeContext.Provider>;
}

export function useRuntime() {
  const value = useContext(RuntimeContext);
  if (!value) throw new Error('缺少 RuntimeProvider');
  return value;
}

/** 把设置和模型路由对应起来：优先按路由匹配已有的模型，找不到就保留原选择。 */
export function modelIdForRoute(models: ModelOption[], route: string | null | undefined, fallback: string) {
  if (!route) return fallback;
  return models.find((model) => model.route === route)?.id ?? fallback;
}

export const modeLabel = (mode: ApprovalMode) => (mode === 'approve' ? '需批准' : '自动');
