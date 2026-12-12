import { createContext, useCallback, useContext, useId, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from 'react';
import type { TaskState } from '../api/types';
import { OWN_TONE, initial } from '../lib/format';
import { t } from '../i18n';
import { useSettings } from '../state/settings';

// ---------- 按钮 ----------
type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'quiet' | 'solid' | 'outline' | 'plain' };

export function Button({ variant = 'quiet', className = '', type = 'button', ...rest }: ButtonProps) {
  return <button type={type} className={[variant === 'plain' ? '' : variant, className].filter(Boolean).join(' ')} {...rest} />;
}

// ---------- 弹窗 ----------
// exitDuration 仅用于需要收拢退场的弹窗（目前只有月历全览）；其余弹窗保持原生立即关闭。
export function Dialog({ open, title, onClose, children, wide = false, className, exitDuration = 0 }: {
  open: boolean; title: string; onClose: () => void; children: ReactNode; wide?: boolean; className?: string; exitDuration?: number;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const { reduceMotion } = useSettings();
  const [retainContent, setRetainContent] = useState(false);
  const closing = !open && retainContent;
  const titleId = useId();
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open) {
      setRetainContent(exitDuration > 0 && !reduceMotion);
      if (!dialog.open) dialog.showModal();
      return;
    }
    if (!dialog.open) return;
    const finish = () => {
      dialog.close();
      setRetainContent(false);
    };
    // 减少动效时直接关掉：没有退场等待，也不在开关变化后留下半透明快照。
    if (exitDuration === 0 || reduceMotion) {
      finish();
      return;
    }
    const timer = window.setTimeout(finish, exitDuration);
    return () => window.clearTimeout(timer);
  }, [open, exitDuration, reduceMotion]);
  const classes = [wide ? 'wide' : '', className, closing ? 'is-closing' : ''].filter(Boolean).join(' ');
  return (
    <dialog ref={ref} aria-labelledby={titleId} className={classes || undefined} onCancel={(event) => { event.preventDefault(); if (!closing) onClose(); }} onClick={(event) => { if (event.target === ref.current && !closing) onClose(); }}>
      <div className="dlg-head">
        <h2 id={titleId}>{title}</h2>
        <button className="close" aria-label={t('关闭')} onClick={() => { if (!closing) onClose(); }}>×</button>
      </div>
      {open || closing ? children : null}
    </dialog>
  );
}

// ---------- 轻提示 ----------
const ToastContext = createContext<(message: string) => void>(() => {});

export function ToastProvider({ children }: { children: ReactNode }) {
  const [message, setMessage] = useState('');
  const timer = useRef<number | undefined>(undefined);
  const show = useCallback((text: string) => {
    setMessage(text);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setMessage(''), 3200);
  }, []);
  return (
    <ToastContext.Provider value={show}>
      {children}
      <div id="toast" role="status" aria-live="polite" className={message ? 'show' : ''}>{message}</div>
    </ToastContext.Provider>
  );
}

export const useToast = () => useContext(ToastContext);

// ---------- 表单 ----------
export function Field({ label, hint, children, className }: { label: string; hint?: string; children: ReactNode; className?: string }) {
  return (
    <label className={className}>
      {label}
      {children}
      {hint ? <small className="hint">{hint}</small> : null}
    </label>
  );
}

export function FormError({ children }: { children: ReactNode }) {
  return <p className="err" role="alert">{children}</p>;
}

export function FormFoot({ children }: { children: ReactNode }) {
  return <div className="formfoot">{children}</div>;
}

// ---------- 展示 ----------
const MARK: Record<TaskState, { cls: string; glyph: string }> = {
  accepted: { cls: 'done', glyph: '✓' },
  in_review: { cls: 'review', glyph: '◐' },
  running: { cls: 'doing', glyph: '•' },
  ready: { cls: 'ready', glyph: '' },
  planned: { cls: 'waiting', glyph: '−' },
  blocked: { cls: 'blocked', glyph: '!' },
  cancelled: { cls: 'waiting', glyph: '×' },
};

export function Mark({ state }: { state: TaskState }) {
  const { cls, glyph } = MARK[state];
  return <span className={`mark ${cls}`} aria-hidden="true">{glyph}</span>;
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="empty">{children}</p>;
}

export function Notice({ tone = 'info', children }: { tone?: 'info' | 'error' | 'ok'; children: ReactNode }) {
  return <p className={`notice ${tone}`} role={tone === 'error' ? 'alert' : undefined}>{children}</p>;
}

export function Avatar({ name, tone, compact = false }: { name: string; tone: string; compact?: boolean }) {
  const contrast = tone === OWN_TONE || tone === '#414D64' ? '#fff' : undefined;
  return <span className={compact ? 'chip-dot' : 'avatar'} style={{ background: tone, color: contrast }} aria-hidden="true">{initial(name)}</span>;
}
