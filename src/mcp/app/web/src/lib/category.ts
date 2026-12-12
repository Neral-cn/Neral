import { t } from '../i18n';

/** 预设业务类别。自定义类别是自由字符串，与文件 MIME/后缀无关。 */
export const PRESET_CATEGORIES = ['plan', 'input', 'code', 'report', 'other'];
export const CATEGORY_MAX = 32;

export function isPresetCategory(value: string) {
  return PRESET_CATEGORIES.includes(value);
}

/** 去首尾空格（并做兼容归一），校验空值与长度；返回规范化名称或用户可读错误。 */
export function normalizeCategory(value: string): { name: string; error: string } {
  const name = value.normalize('NFKC').trim();
  if (!name) return { name: '', error: t('请填写类别名称。') };
  if (name.length > CATEGORY_MAX) return { name, error: t('类别名称不能超过 {max} 个字。', { max: CATEGORY_MAX }) };
  if (/[\u0000-\u001f\u007f]/u.test(name)) return { name, error: t('类别名称不能包含控制字符。') };
  return { name, error: '' };
}
