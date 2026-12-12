import { messages, type Lang } from './messages';

export type { Lang };

const LANGUAGE_KEY = 'neral.lang';
const AUTO_OPEN_KEY = 'neral.downloads.autoOpen';

function readLanguage(): Lang {
  try {
    const stored = localStorage.getItem(LANGUAGE_KEY);
    if (stored === 'en' || stored === 'zh') return stored;
  } catch {
    // 浏览器阻止存储时使用默认语言。
  }
  return 'zh';
}

function readAutoOpen(): boolean {
  try {
    return localStorage.getItem(AUTO_OPEN_KEY) !== 'false';
  } catch {
    return true;
  }
}

let current: Lang = typeof localStorage === 'undefined' ? 'zh' : readLanguage();
const listeners = new Set<() => void>();

export const documentLang = (lang: Lang) => (lang === 'en' ? 'en' : 'zh-CN');

export function applyDocumentLang(lang: Lang) {
  if (typeof document !== 'undefined') document.documentElement.lang = documentLang(lang);
}

export function currentLang(): Lang {
  return current;
}

/** 键是中文原文；英文缺失时回退到中文原文，不会出现空文案。 */
export function t(key: string, vars?: Record<string, string | number>): string {
  const template = current === 'en' ? messages[key] ?? key : key;
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (all, name: string) => (name in vars ? String(vars[name]) : all));
}

export function setLanguage(lang: Lang) {
  if (current === lang) return;
  current = lang;
  try {
    localStorage.setItem(LANGUAGE_KEY, lang);
  } catch {
    // 存储不可用时本次会话仍然切换。
  }
  applyDocumentLang(lang);
  for (const listener of listeners) listener();
}

export function subscribeLanguage(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export const initialAutoOpen = readAutoOpen;

export function setAutoOpenPreference(value: boolean) {
  try {
    localStorage.setItem(AUTO_OPEN_KEY, value ? 'true' : 'false');
  } catch {
    // 存储不可用时只在本次会话生效。
  }
}

export const languageStorageKey = LANGUAGE_KEY;
