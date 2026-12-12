import { tr } from '../lib/language';
import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from 'react';
import type { TaskState } from '../api/types';
import { OWN_TONE, initial } from '../lib/format';
import { reduce } from '../lib/fx';

// ---------- 按钮 ----------
type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'quiet' | 'solid' | 'outline' | 'plain' };

export function Button({ variant = 'quiet', className = '', type = 'button', ...rest }: ButtonProps) {
  return <button type={type} className={[variant === 'plain' ? '' : variant, className].filter(Boolean).join(' ')} {...rest} />;
}

// ---------- 弹窗 ----------
export function Dialog({ open, title, onClose, children, wide = false, className, motion = false }: { open: boolean; title: string; onClose: () => void; children: ReactNode; wide?: boolean; className?: string; motion?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const closing = useRef(false);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);
  useEffect(() => {
    if (!motion) return;
    document.body.classList.toggle('ov-open', open);
    return () => document.body.classList.remove('ov-open');
  }, [motion, open]);
  // 全览弹窗：关闭时先播放 0.16s 的缩小淡出，再真正关闭。
  const requestClose = () => {
    const dialog = ref.current;
    if (!motion || !dialog || reduce() || closing.current) {
      onClose();
      return;
    }
    closing.current = true;
    dialog.classList.add('is-closing');
    window.setTimeout(() => {
      closing.current = false;
      dialog.classList.remove('is-closing');
      onClose();
    }, 160);
  };
  return (
    <dialog ref={ref} aria-labelledby={titleId} className={[wide ? 'wide' : '', className].filter(Boolean).join(' ') || undefined} onCancel={(event) => { event.preventDefault(); requestClose(); }} onClick={(event) => { if (event.target === ref.current) requestClose(); }}>
      <div className="dlg-head">
        <h2 id={titleId}>{title}</h2>
        <button className="close" aria-label={tr("关闭", "Close")} onClick={requestClose}>×</button>
      </div>
      {open ? children : null}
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
