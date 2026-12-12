import type { FileVersion } from '../api/types';
import { addDays, monthFirst, toDay } from './format';

export const FILE_DATES: [string, string][] = [
  ['', '全部'], ['today', '今天'], ['week', '最近 7 天'], ['month', '最近 30 天'], ['thisMonth', '本月'],
];

export function inFileDateRange(createdAt: string, range: string) {
  if (!range) return true;
  const today = toDay(new Date());
  const start = range === 'today' ? today : range === 'week' ? addDays(today, -6)
    : range === 'month' ? addDays(today, -29) : monthFirst(today);
  return new Date(createdAt) >= start && new Date(createdAt) < addDays(today, 1);
}

export function matchesFileName(name: string, query: string) {
  return name.toLowerCase().includes(query.trim().toLowerCase());
}

export function fileHeads(versions: FileVersion[]) {
  const heads = new Map<string, FileVersion>();
  for (const version of versions) {
    if (version.is_conflict) continue;
    const current = heads.get(version.file_id);
    if (!current || current.version_no < version.version_no) heads.set(version.file_id, version);
  }
  return [...heads.values()].sort((a, b) => b.created_at.localeCompare(a.created_at));
}
