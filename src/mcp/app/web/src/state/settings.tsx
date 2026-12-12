import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { applyDocumentLang, currentLang, initialAutoOpen, setAutoOpenPreference, setLanguage, subscribeLanguage, t, type Lang } from '../i18n';
import { motionReduced, setMotionOverride, subscribeMotion } from './motion';

interface SettingsValue {
  lang: Lang;
  setLang: (lang: Lang) => void;
  /** 下载开始时是否自动打开下载面板；关闭后仍能从文件页面打开。 */
  autoOpenDownloads: boolean;
  setAutoOpenDownloads: (value: boolean) => void;
  /** 有效动效设置：手动选择优先，否则跟随系统。CSS 与 JS 共用这一份值。 */
  reduceMotion: boolean;
  setReduceMotion: (value: boolean) => void;
  t: typeof t;
}

const SettingsContext = createContext<SettingsValue | null>(null);

export function SettingsProvider({ children }: { children: ReactNode }) {
  const [lang, setLangState] = useState<Lang>(() => currentLang());
  const [autoOpenDownloads, setAutoOpenState] = useState<boolean>(() => initialAutoOpen());
  const [reduceMotion, setReduceMotionState] = useState<boolean>(() => motionReduced());

  useEffect(() => applyDocumentLang(currentLang()), []);
  useEffect(() => subscribeLanguage(() => setLangState(currentLang())), []);
  useEffect(() => {
    const sync = () => setReduceMotionState(motionReduced());
    // 挂载与订阅之间若系统偏好已经变化，这里补一次同步。
    sync();
    return subscribeMotion(sync);
  }, []);

  const setLang = useCallback((next: Lang) => setLanguage(next), []);
  const setAutoOpenDownloads = useCallback((value: boolean) => {
    setAutoOpenPreference(value);
    setAutoOpenState(value);
  }, []);
  const setReduceMotion = useCallback((value: boolean) => {
    setMotionOverride(value);
    setReduceMotionState(motionReduced());
  }, []);

  const value = useMemo<SettingsValue>(
    () => ({ lang, setLang, autoOpenDownloads, setAutoOpenDownloads, reduceMotion, setReduceMotion, t }),
    [lang, setLang, autoOpenDownloads, setAutoOpenDownloads, reduceMotion, setReduceMotion],
  );
  return <SettingsContext.Provider value={value}>{children}</SettingsContext.Provider>;
}

export function useSettings(): SettingsValue {
  const value = useContext(SettingsContext);
  if (!value) throw new Error('缺少 SettingsProvider');
  return value;
}

/** 只需要翻译函数时使用，避免组件依赖语言对象。 */
export function useT() {
  return useSettings().t;
}
