/**
 * public/js/store.js —— 结果状态管理、多维筛选与 CSV 导出
 */
import { fmtTime, toast } from './api.js';

export const state = {
  results: [],
  view: 'card',      // 'card' | 'matrix'
  filter: 'all',     // 'all' | 'pass' | 'google' | 'claude' | 'chatgpt' | 'warn'
  expandedId: null,  // 矩阵表当前展开详情的记录 id
  nextId: 1,
};

export function addResult(r) {
  if (!r.ts) r.ts = Date.now();
  r._id = state.nextId++;
  state.results.unshift(r);
  return r;
}

export function removeResultById(id) {
  const idx = state.results.findIndex((r) => r._id === id);
  if (idx >= 0) state.results.splice(idx, 1);
  if (state.expandedId === id) state.expandedId = null;
}

export function clearAllResults() {
  const n = state.results.length;
  state.results.length = 0;
  state.expandedId = null;
  return n;
}

export function matchFilter(r, filter = state.filter) {
  if (filter === 'all') return true;
  if (filter === 'pass') return r.level === 'pass';
  if (filter === 'warn') return r.level !== 'pass';
  if (filter === 'google') return r.google?.status === 'pass';
  if (filter === 'claude') return r.claude && !r.claude.skipped && r.claude.status === 'pass';
  if (filter === 'chatgpt') return r.chatgpt && !r.chatgpt.skipped && r.chatgpt.status === 'pass';
  return true;
}

export function filteredResults() {
  return state.results.filter((r) => matchFilter(r, state.filter));
}

export function stats() {
  const total = state.results.length;
  const pass = state.results.filter((r) => r.level === 'pass').length;
  const warn = state.results.filter((r) => r.level === 'warn').length;
  const fail = state.results.filter((r) => r.level === 'fail').length;
  return { total, pass, warn, fail };
}

export function exportCsv() {
  if (!state.results.length) return toast('还没有检测结果可导出');
  const head = [
    '测试时间', '节点/代理', '出口IP', 'IP库国家', 'IP库城市', 'IP类型',
    'Google判定', '跳hk次数', 'YouTube送中', 'Claude视角', 'ChatGPT视角',
    '分流一致性', '综合结论', '等级',
  ];
  const rows = state.results.map((r) => [
    fmtTime(r.ts),
    r.label,
    r.ip?.ip || '',
    r.ipCountry || '',
    r.ip?.city || '',
    r.ipQuality?.ok ? r.ipQuality.label : '',
    r.googleSay || '',
    `${r.google?.hk ?? 0}/${r.google?.total ?? 0}`,
    r.youtube && !r.youtube.skipped ? (r.youtube.gl ? `${r.youtube.gl} (${r.youtube.status})` : r.youtube.verdict || '') : '未测',
    r.claude && !r.claude.skipped ? (r.claude.verdict || r.claude.loc || '') : '未测',
    r.chatgpt && !r.chatgpt.skipped ? (r.chatgpt.verdict || r.chatgpt.loc || '') : '未测',
    r.split?.checked ? r.split.verdict : '未比对',
    r.verdict || '',
    r.level || '',
  ]);
  const csv = [head, ...rows]
    .map((cols) => cols.map((c) => `"${String(c ?? '').replace(/"/g, '""')}"`).join(','))
    .join('\r\n');
  const blob = new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'gcheck-' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-') + '.csv';
  a.click();
  URL.revokeObjectURL(a.href);
}
