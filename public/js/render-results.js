/**
 * public/js/render-results.js —— 结果渲染（高可读卡片视图 + 多节点矩阵对比表）
 */
import { $, esc, fmtTime } from './api.js';
import { state, filteredResults, stats, removeResultById } from './store.js';

function levelBadge(level) {
  if (level === 'pass') return '<span class="badge pass">正常</span>';
  if (level === 'warn') return '<span class="badge warn">注意</span>';
  return '<span class="badge fail">异常</span>';
}

function ipQualityBadge(q) {
  if (!q || !q.ok) return '';
  const cls = q.risk === 'low' ? 'pass' : q.risk === 'high' ? 'fail' : 'warn';
  return `<span class="badge ${cls}" title="${esc(q.asn || q.isp || '')}">${esc(q.label)}</span>`;
}

function statusShort(s) {
  if (s === 'pass') return '✓';
  if (s === 'warn') return '!';
  if (s === 'fail') return '✕';
  return '–';
}

/* ------------------------------------------------ 平台磁贴构建 */

function buildPlatformTiles(r) {
  const tiles = [];

  // 1. Google
  const g = r.google || {};
  const gStatus = g.status || (g.hk > 0 ? 'warn' : g.us > 0 ? 'pass' : 'fail');
  const gMain = r.googleSay || '未能判定';
  const gSub = `${g.total || 0} 次采样 · 跳HK ${g.hk || 0} / 全球 ${g.us || 0}` + (g.failed ? ` / 失败 ${g.failed}` : '');
  tiles.push({ name: 'Google 视角', status: gStatus, main: gMain, sub: gSub });

  // 2. YouTube 送中
  const yt = r.youtube;
  if (yt && !yt.skipped) {
    tiles.push({
      name: 'YouTube 送中',
      status: yt.status || 'fail',
      main: yt.ok ? (yt.gl ? `地区 ${yt.gl}` : (yt.status === 'pass' ? '未见送中' : '疑似送中')) : '探测失败',
      sub: yt.ok ? (yt.verdict || `HTTP ${yt.code}`) : (yt.err || '请求失败'),
    });
  }

  // 3. Gemini
  const gm = r.gemini;
  if (gm && !gm.skipped) {
    tiles.push({
      name: 'Gemini 页面',
      status: gm.status || (gm.ok && gm.code === '200' && !gm.blocked ? 'pass' : 'warn'),
      main: gm.ok ? (gm.blocked ? '地区受限' : `HTTP ${gm.code}`) : '探测失败',
      sub: gm.ok ? `${gm.time.toFixed(1)}s · ${Math.round(gm.bytes / 1024)}KB` : (gm.err || '请求失败'),
    });
  }

  // 4. Claude
  const cl = r.claude;
  if (cl && !cl.skipped) {
    tiles.push({
      name: 'Claude 视角',
      status: cl.status || 'fail',
      main: cl.loc ? `${cl.status === 'pass' ? '支持' : cl.status === 'fail' ? '受限' : '拦截'} (${cl.loc})` : (cl.ok ? '已响应' : '不通'),
      sub: cl.verdict || cl.err || '',
    });
  }

  // 5. ChatGPT
  const cg = r.chatgpt;
  if (cg && !cg.skipped) {
    tiles.push({
      name: 'ChatGPT 视角',
      status: cg.status || 'fail',
      main: cg.loc ? `${cg.status === 'pass' ? '支持' : cg.status === 'fail' ? '受限' : '拦截'} (${cg.loc})` : (cg.ok ? '已响应' : '不通'),
      sub: cg.verdict || cg.err || '',
    });
  }

  return tiles
    .map(
      (t) => `
      <div class="plat-tile ${esc(t.status)}">
        <div class="plat-tile-head">
          <span>${esc(t.name)}</span>
          <span>${statusShort(t.status)}</span>
        </div>
        <div class="plat-tile-main">${esc(t.main)}</div>
        <div class="plat-tile-sub">${esc(t.sub)}</div>
      </div>`,
    )
    .join('');
}

/* ------------------------------------------------ 卡片 HTML */

function renderCardHtml(r, includeDel = true) {
  const ip = r.ip?.ip || '-';
  const geoParts = [r.ipCountry, r.ip?.region, r.ip?.city].filter((x) => x && x !== '未知');
  const geo = geoParts.join(' / ');
  const loc = (r.google?.samples || []).find((s) => s && s.location)?.location || '';

  // 平台路由路径（由 Clash/Surge 控制接口顺带读取）
  const pathChips = [];
  if (r.platformPaths) {
    for (const [k, label] of [['google', 'Google组'], ['claude', 'Claude组'], ['chatgpt', 'ChatGPT组']]) {
      const p = r.platformPaths[k];
      if (p) pathChips.push(`${label}「${p.group}」→ ${p.node}`);
    }
  } else if (r.googlePath) {
    pathChips.push(`Google「${r.googlePath.group}」→ ${r.googlePath.node}`);
  }

  // 原始证据键值对
  const evRows = [];
  if (loc) evRows.push(['Google 302', loc]);
  if (r.ip?.timezone) evRows.push(['出口时区', r.ip.timezone]);
  if (r.ip?.org) evRows.push(['ASN / 组织', r.ip.org]);
  if (r.claude?.trace) {
    const t = r.claude.trace;
    evRows.push(['Claude trace', `ip=${t.ip || '-'} loc=${t.loc || '-'} colo=${t.colo || '-'} warp=${t.warp || '-'}`]);
  }
  if (r.chatgpt?.trace) {
    const t = r.chatgpt.trace;
    evRows.push(['ChatGPT trace', `ip=${t.ip || '-'} loc=${t.loc || '-'} colo=${t.colo || '-'} warp=${t.warp || '-'}`]);
  }
  if (r.youtube?.ok) {
    evRows.push(['YouTube GL', `HTTP ${r.youtube.code} · GL=${r.youtube.gl || '未知'}`]);
  }
  if (pathChips.length) {
    evRows.push(['规则分流路径', pathChips.join('  |  ')]);
  }

  return `
    <article class="res-card ${esc(r.level)}" data-id="${r._id}">
      <div class="res-head">
        <div class="res-head-left">
          ${levelBadge(r.level)}
          <span class="res-name">${esc(r.label)}</span>
          ${ipQualityBadge(r.ipQuality)}
        </div>
        <div class="res-head-right">
          <span class="res-meta" title="本机测试时间">${fmtTime(r.ts)} · ${(r.elapsed || 0).toFixed(1)}s</span>
          ${includeDel ? `<button class="del-btn" data-del="${r._id}" title="删除这条记录">✕</button>` : ''}
        </div>
      </div>

      <div class="ip-strip">
        <span class="ip-addr">${esc(ip)}</span>
        ${geo ? `<span class="ip-geo">${esc(geo)}</span>` : ''}
        ${r.ip?.timezone ? `<span class="badge info">${esc(r.ip.timezone)}</span>` : ''}
        ${r.ip?.org ? `<span class="ip-org">${esc(r.ip.org)}</span>` : ''}
        ${r.exitMeasured === false ? '<span class="badge warn">未切兜底组 · 出口 IP 仅供参考</span>' : ''}
      </div>

      <div class="plat-grid">${buildPlatformTiles(r)}</div>

      <div class="res-foot">
        ${
          r.split?.checked
            ? `<div class="split-line ${r.split.diverged || r.split.multiIp ? 'warn' : ''}">
                 <span class="badge ${r.split.status || 'pass'}">${r.split.diverged ? '分流分叉' : r.split.multiIp ? '多出口' : '出口一致'}</span>
                 <span>${esc(r.split.verdict)}</span>
               </div>`
            : ''
        }
        <div class="verdict-line"><b>综合结论：</b>${esc(r.verdict)}</div>
      </div>

      ${
        evRows.length
          ? `<details class="evidence">
               <summary>查看原始证据与分流详情 (${evRows.length} 项)</summary>
               <dl class="ev-kv">
                 ${evRows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}
               </dl>
             </details>`
          : ''
      }
    </article>`;
}

/* ------------------------------------------------ 矩阵表单元格 */

function cellPill(status, text) {
  if (!status || status === 'skip') return '<span class="badge skip">–</span>';
  return `<span class="badge ${esc(status)}">${statusShort(status)} ${esc(text)}</span>`;
}

function renderMatrixHtml(list) {
  const rows = list
    .map((r) => {
      const gStatus = r.google?.status || (r.google?.hk > 0 ? 'warn' : r.google?.us > 0 ? 'pass' : 'fail');
      const gText = gStatus === 'pass' ? '全球' : gStatus === 'warn' ? `跳HK(${r.google.hk}/${r.google.total})` : '不通';

      const ytCell = r.youtube && !r.youtube.skipped
        ? cellPill(r.youtube.status, r.youtube.gl || (r.youtube.status === 'pass' ? '正常' : '送中'))
        : '<span class="badge skip">–</span>';

      const clCell = r.claude && !r.claude.skipped
        ? cellPill(r.claude.status, r.claude.loc || (r.claude.status === 'pass' ? '正常' : '异常'))
        : '<span class="badge skip">–</span>';

      const cgCell = r.chatgpt && !r.chatgpt.skipped
        ? cellPill(r.chatgpt.status, r.chatgpt.loc || (r.chatgpt.status === 'pass' ? '正常' : '异常'))
        : '<span class="badge skip">–</span>';

      const spCell = r.split?.checked
        ? cellPill(r.split.status, r.split.diverged ? '跨区分叉' : r.split.multiIp ? '多IP' : '一致')
        : '<span class="badge skip">–</span>';

      const expanded = state.expandedId === r._id;
      return `
        <tr class="matrix-row" data-expand="${r._id}">
          <td class="m-node">${levelBadge(r.level)} ${esc(r.label)}</td>
          <td>
            <div class="m-ip">${esc(r.ip?.ip || '-')}</div>
            <div class="m-geo">${esc(r.ipCountry || '')}${r.ip?.city ? ' / ' + esc(r.ip.city) : ''}</div>
          </td>
          <td>${cellPill(gStatus, gText)}</td>
          <td>${ytCell}</td>
          <td>${clCell}</td>
          <td>${cgCell}</td>
          <td>${spCell}</td>
          <td>
            <button class="del-btn" data-del="${r._id}" title="删除">✕</button>
          </td>
        </tr>
        ${
          expanded
            ? `<tr class="matrix-detail"><td colspan="8">${renderCardHtml(r, false)}</td></tr>`
            : ''
        }`;
    })
    .join('');

  return `
    <div class="matrix-wrap">
      <table class="matrix-table">
        <thead>
          <tr>
            <th>节点 / 代理（点击行展开证据）</th>
            <th>出口 IP / 归属</th>
            <th>Google</th>
            <th>YouTube</th>
            <th>Claude</th>
            <th>ChatGPT</th>
            <th>分流</th>
            <th></th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

/* ------------------------------------------------ 主渲染入口 */

export function renderAllResults() {
  const toolbar = $('summary');
  const box = $('results');
  const s = stats();

  if (!s.total) {
    toolbar.hidden = true;
    box.innerHTML = '';
    return;
  }

  toolbar.hidden = false;
  $('sumText').innerHTML =
    `共 <b>${s.total}</b> 条 · 正常 <b>${s.pass}</b> · 注意 <b>${s.warn}</b> · 异常 <b>${s.fail}</b>`;

  const list = filteredResults();
  if (!list.length) {
    box.innerHTML = '<div class="panel-card"><div class="empty-inline">当前筛选条件下没有匹配记录。</div></div>';
    return;
  }

  if (state.view === 'matrix') {
    box.innerHTML = renderMatrixHtml(list);
  } else {
    box.innerHTML = list.map((r) => renderCardHtml(r, true)).join('');
  }

  // 事件委托：删除与展开
  box.querySelectorAll('[data-del]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      removeResultById(Number(btn.dataset.del));
      renderAllResults();
    });
  });

  if (state.view === 'matrix') {
    box.querySelectorAll('[data-expand]').forEach((row) => {
      row.addEventListener('click', () => {
        const id = Number(row.dataset.expand);
        state.expandedId = state.expandedId === id ? null : id;
        renderAllResults();
      });
    });
  }
}
