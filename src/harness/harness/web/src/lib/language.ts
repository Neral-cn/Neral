import { useSyncExternalStore } from 'react';

type Language = 'zh-CN' | 'en';
const key = 'neral.ui.language';
let language: Language = 'zh-CN';
try { if (localStorage.getItem(key) === 'en') language = 'en'; } catch { /* private browsing */ }
if (typeof document !== 'undefined') document.documentElement.lang = language;
const listeners = new Set<() => void>();
function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
export function setLanguage(next: Language) {
  language = next;
  if (typeof document !== 'undefined') document.documentElement.lang = next;
  try { localStorage.setItem(key, next); } catch { /* keep in memory */ }
  for (const update of listeners) update();
}
export const useLanguage = () => useSyncExternalStore(subscribe, () => language);
export const tr = (zh: string, en: string) => language === 'en' ? en : zh;

