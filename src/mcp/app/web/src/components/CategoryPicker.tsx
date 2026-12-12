import { useEffect, useState } from 'react';
import { CATEGORY_MAX, PRESET_CATEGORIES, isPresetCategory, normalizeCategory } from '../lib/category';
import { categoryLabel } from '../lib/format';
import { useT } from '../state/settings';
import { Field, FormError } from './ui';

const CUSTOM = '__custom__';

/** 预设类别下拉 + 自定义类别入口；自定义名称原样保存，英文界面不做翻译。 */
export function CategoryPicker({ value, onChange, disabled }: {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  const t = useT();
  const [custom, setCustom] = useState(() => !isPresetCategory(value));
  const [text, setText] = useState(() => (isPresetCategory(value) ? '' : value));
  const [error, setError] = useState('');

  useEffect(() => {
    if (isPresetCategory(value)) {
      setCustom(false);
      setText('');
      setError('');
    } else if (value !== '' && value !== text) {
      setCustom(true);
      setText(value);
    }
  }, [value]);

  const setCustomText = (next: string) => {
    setText(next);
    onChange(next);
    if (!next.trim()) setError('');
    else setError(normalizeCategory(next).error);
  };

  return (
    <>
      <Field label={t('类别')} hint={t('业务类别与文件格式无关；自定义名称会按原样保存。')}>
        <select
          value={custom ? CUSTOM : value}
          disabled={disabled}
          onChange={(event) => {
            const next = event.target.value;
            setError('');
            if (next === CUSTOM) {
              setCustom(true);
              setText('');
              onChange('');
            } else {
              setCustom(false);
              setText('');
              onChange(next);
            }
          }}
        >
          {PRESET_CATEGORIES.map((item) => <option key={item} value={item}>{categoryLabel(item)}</option>)}
          <option value={CUSTOM}>{t('自定义类别…')}</option>
        </select>
      </Field>
      {custom ? (
        <Field label={t('自定义类别名称')} hint={t('1–{max} 个字，中英文均可；保存前会去掉首尾空格。', { max: CATEGORY_MAX })}>
          <input
            value={text}
            maxLength={CATEGORY_MAX}
            disabled={disabled}
            placeholder={t('例如：客户访谈 / Legal')}
            aria-label={t('自定义类别名称')}
            aria-invalid={Boolean(error)}
            onChange={(event) => setCustomText(event.target.value)}
            onBlur={() => setText((current) => current.trim())}
          />
        </Field>
      ) : null}
      {error ? <FormError>{error}</FormError> : null}
    </>
  );
}
