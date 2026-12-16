/**
 * public/js/main.js —— 前端主入口、Tab 切换、Watch Mode 与流程编排
 */
import { $, esc, toast, api, runStream } from './api.js';
import { probeWebRtcLeak } from './browser-env.js';
import { initLocalTzPreview, renderEnvLoading, renderEnvError, renderEnvReport } from './render-env.js';
import { renderAllResults } from './render-results.js';
import { renderDiscoverClient } from './render-discover.js';
import { state, addResult, clearAllResults, exportCsv } from './store.js';

let systemProxy = null;
let watchTimer = null;
let watchBusy = false;
let watchLastIp = null;

/* ------------------------------------------------ StyleKit 动效：分段滑块 & 卡片聚光灯 */

function syncSegThumb(container) {
  if (!container) return;
  const thumb = container.querySelector('.seg-thumb');
  const active = container.querySelector('.active');
  if (!thumb || !active) return;
  const pad = parseFloat(getComputedStyle(container).paddingLeft) || 0;
  const x = active.offsetLeft - pad;
  const w = active.offsetWidth;
  if (w <= 0) return;
  container.classList.add('has-thumb');
  thumb.style.width = `${w}px`;
  thumb.style.transform = `translateX(${x}px)`;
  thumb.style.opacity = '1';
}

function initSpotlights() {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  document.querySelectorAll('.spotlight-card').forEach((card) => {
    card.addEventListener('pointermove', (e) => {
      const r = card.getBoundingClientRect();
      card.style.setProperty('--mx', `${e.clientX - r.left}px`);
      card.style.setProperty('--my', `${e.clientY - r.top}px`);
    });
  });
}

/* ------------------------------------------------ Tab 与视图切换 */

function switchTab(name) {
  document.querySelectorAll('.tab').forEach((t) => {
    const on = t.dataset.tab === name;
    t.classList.toggle('active', on);
    t.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  document.querySelectorAll('.tab-panel').forEach((p) => {
    p.classList.toggle('active', p.id === `panel-${name}`);
  });
  syncSegThumb($('mainTabs'));
}

function setView(view) {
  state.view = view;
  document.querySelectorAll('.vbtn').forEach((b) => {
    b.classList.toggle('active', b.dataset.view === view);
  });
  syncSegThumb($('viewSwitch'));
  renderAllResults();
}

function setFilter(filter) {
  state.filter = filter;
  document.querySelectorAll('.fpill').forEach((b) => {
    b.classList.toggle('active', b.dataset.filter === filter);
  });
  renderAllResults();
}

/* ------------------------------------------------ 初始化 */

async function init() {
  initLocalTzPreview();
  try {
    const env = await api('/api/env');
    systemProxy = env.systemProxy;
    if (env.platformLabel) {
      $('platBadge').textContent = env.platformLabel;
    }
    const pill = $('envPill');
    if (systemProxy) {
      pill.textContent = `代理 · ${systemProxy}`;
      pill.className = 'pill ok';
      $('proxyInput').placeholder = `留空走系统代理 ${systemProxy}`;
    } else if (env.tun?.active) {
      const label = env.tun.brand || 'TUN';
      pill.textContent = `TUN · ${label}`;
      pill.className = 'pill ok';
      $('proxyInput').placeholder = `留空走 ${label} 虚拟网卡`;
    } else {
      pill.textContent = '未检测到系统代理';
      pill.className = 'pill warn';
    }
  } catch {
    const pill = $('envPill');
    pill.textContent = '无法连接本地服务';
    pill.className = 'pill fail';
  }
}

/* ------------------------------------------------ 通用检测：环境与隐形泄漏 */

async function doEnvCheck() {
  const btn = $('btnEnvCheck');
  btn.disabled = true;
  btn.textContent = '体检中…';
  renderEnvLoading();
  try {
    const proxy = $('proxyInput').value.trim();
    const serverRes = await api('/api/env-check', {
      proxy: proxy === '' ? undefined : proxy,
    });
    if (!serverRes.ok) throw new Error(serverRes.error || '环境体检失败');
    const webrtcRes = await probeWebRtcLeak(serverRes.result?.ip?.ip || null);
    renderEnvReport(serverRes.result, webrtcRes);
  } catch (e) {
    renderEnvError(e.message);
    toast('环境体检失败：' + e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '体检环境';
  }
}

/* ------------------------------------------------ 平台专门检测：单节点综合体检 */

async function doCheck(extraLabel) {
  const btn = $('btnCheck');
  btn.disabled = true;
  btn.textContent = '体检中…';
  try {
    const proxy = $('proxyInput').value.trim();
    const r = await api('/api/check', {
      proxy: proxy === '' ? undefined : proxy,
      label: extraLabel || undefined,
      samples: parseInt($('optSamples').value, 10) || 3,
      youtube: $('optYoutube').checked,
      gemini: $('optGemini').checked,
      claude: $('optClaude').checked,
      chatgpt: $('optChatgpt').checked,
      ipQuality: $('optIpQuality').checked,
      deepPage: $('optDeepPage').checked,
      controller: $('clashBase').value.trim() || undefined,
      secret: $('clashSecret').value.trim() || undefined,
      controllerType: $('ctrlType').value || 'auto',
    });
    if (!r.ok) throw new Error(r.error || '检测失败');
    addResult(r.result);
    renderAllResults();
    syncSegThumb($('viewSwitch'));
    return r.result;
  } catch (e) {
    toast('检测失败：' + e.message);
    return null;
  } finally {
    btn.disabled = false;
    btn.textContent = '开始体检';
  }
}

/* ------------------------------------------------ 监听切换自动测（Watch Mode） */

function stopWatch() {
  if (watchTimer) clearInterval(watchTimer);
  watchTimer = null;
  watchBusy = false;
  watchLastIp = null;
  $('btnWatch').classList.remove('on');
  $('watchText').textContent = '监听切换';
  $('watchBanner').hidden = true;
}

async function watchTick() {
  if (watchBusy) return;
  watchBusy = true;
  try {
    const proxy = $('proxyInput').value.trim();
    const r = await api('/api/ip-peek', { proxy: proxy === '' ? undefined : proxy });
    if (!r.ok || !r.ip) {
      $('watchStatus').textContent = '当前出口暂不可达，等待节点恢复或切换…';
      return;
    }
    if (watchLastIp === null) {
      watchLastIp = r.ip;
      $('watchStatus').textContent = `已锁定基准出口 ${r.ip} (${r.loc || '?'})，正在首次体检…`;
      await doCheck(`自动监听 · ${r.ip}`);
      $('watchStatus').textContent = `当前基准 ${r.ip} (${r.loc || '?'}) · 在任意 VPN / 客户端切节点后将自动体检`;
      return;
    }
    if (r.ip !== watchLastIp) {
      const prev = watchLastIp;
      watchLastIp = r.ip;
      $('watchStatus').textContent = `检测到出口变化：${prev} → ${r.ip} (${r.loc || '?'})，自动开始体检…`;
      toast(`出口已切换至 ${r.ip} (${r.loc || '?'})，自动体检中…`);
      await doCheck(`自动监听 · ${r.ip}`);
      $('watchStatus').textContent = `已记录 ${r.ip} (${r.loc || '?'}) · 继续监听下一次切换…`;
    }
  } catch {
    /* 切节点瞬间网络抖动正常，忽略 */
  } finally {
    watchBusy = false;
  }
}

function toggleWatch() {
  if (watchTimer) {
    stopWatch();
    toast('已停止出口变化监听');
    return;
  }
  watchLastIp = null;
  $('btnWatch').classList.add('on');
  $('watchText').textContent = '停止监听';
  $('watchBanner').hidden = false;
  $('watchStatus').textContent = '正在获取当前基准出口 IP…';
  watchTick();
  watchTimer = setInterval(watchTick, 3000);
}

/* ------------------------------------------------ 自动发现本机代理端口 */

async function discoverPorts() {
  const btn = $('btnDiscover');
  btn.disabled = true;
  btn.textContent = '扫描中…';
  try {
    const r = await api('/api/discover');
    const box = $('chips');
    box.innerHTML = '';
    const sys = r.systemProxy;
    const known = (r.candidates || []).filter((c) => c.url !== sys);
    const list = sys ? [{ url: sys, label: '系统代理', process: '' }, ...known] : known;
    if (!list.length) {
      box.innerHTML = '<span class="hint" style="margin:0">没发现常见代理监听端口；如果你在用 TUN / 商业 VPN，直接留空点击「开始平台体检」即可。</span>';
    }
    const seen = new Set();
    for (const c of list) {
      if (seen.has(c.url)) continue;
      seen.add(c.url);
      const chip = document.createElement('button');
      chip.className = 'chip';
      chip.innerHTML = `${esc(c.url)}<span class="chip-sub">${esc(c.process || c.label || '')}</span>`;
      chip.onclick = () => {
        document.querySelectorAll('.chip').forEach((x) => x.classList.remove('on'));
        chip.classList.add('on');
        $('proxyInput').value = c.url;
        doCheck();
      };
      box.appendChild(chip);
    }
    const others = (r.ports || []).filter((p) => !p.known && !p.noise && p.port > 1024).slice(0, 6);
    if (others.length) {
      const more = document.createElement('span');
      more.className = 'hint';
      more.style.margin = '4px 0 0';
      more.textContent = '其他监听端口：' + others.map((p) => `${p.port}(${p.process || '?'})`).join('、');
      box.appendChild(more);
    }
  } catch (e) {
    toast('发现失败：' + e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '发现端口';
  }
}

/* ------------------------------------------------ L0 客户端发现 */

async function findClient() {
  const btn = $('btnFindClient');
  const out = $('findOut');
  btn.disabled = true;
  btn.textContent = '扫描中…';
  if (out) {
    out.innerHTML = '<div class="empty-inline">正在只读扫描本机代理进程、TUN/VPN 网卡与控制接口…</div>';
  }
  try {
    const r = await api('/api/discover-client');
    if (!r.ok) throw new Error(r.error || '扫描失败');
    renderDiscoverClient(r, (ctrl) => {
      $('clashBase').value = ctrl.base;
      $('ctrlType').value = ctrl.type || 'auto';
      switchTab('sweep');
      loadGroups();
    });
  } catch (e) {
    if (out) {
      out.innerHTML = `<div class="error-inline">扫描失败：${esc(e.message)}</div>`;
    }
    toast('扫描失败：' + e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '开始扫描';
  }
}

/* ------------------------------------------------ 批量检测 */

async function doBatch() {
  const btn = $('btnBatch');
  const lines = $('batchList')
    .value.split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith('#'));
  if (!lines.length) return toast('请先填写代理列表，每行一个');

  btn.disabled = true;
  $('progressBatch').style.width = '0%';
  setView('matrix');
  let total = lines.length;

  try {
    await runStream(
      '/api/batch',
      {
        proxies: lines,
        samples: 1,
        claude: $('btClaude').checked,
        chatgpt: $('btChatgpt').checked,
        youtube: $('btYoutube').checked,
        gemini: $('btGemini').checked,
      },
      (ev) => {
        if (ev.type === 'start') {
          total = ev.total;
          btn.textContent = `批量中 0/${total}`;
        } else if (ev.type === 'note') {
          toast(ev.message);
        } else if (ev.type === 'progress') {
          $('progressBatch').style.width = Math.round((ev.index / Math.max(1, total)) * 100) + '%';
          btn.textContent = `批量中 ${ev.index + 1}/${total}`;
        } else if (ev.type === 'node') {
          if (ev.result) {
            addResult(ev.result);
            renderAllResults();
          } else {
            toast(`${ev.node}：${ev.error || '失败'}`);
          }
          $('progressBatch').style.width = Math.round(((ev.index + 1) / Math.max(1, total)) * 100) + '%';
        } else if (ev.type === 'error') {
          toast(ev.message);
        }
      },
    );
  } catch (e) {
    toast('批量失败：' + e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '开始批量';
  }
}

/* ------------------------------------------------ 分组遍历（Clash + Surge） */

async function autoCtrl() {
  const btn = $('btnAutoCtrl');
  btn.disabled = true;
  btn.textContent = '探测中…';
  try {
    const r = await api('/api/find-controller', { secret: $('clashSecret').value.trim() });
    if (r.ok && r.controller) {
      $('clashBase').value = r.controller.base;
      $('ctrlType').value = r.controller.type || 'auto';
      toast(`发现 ${r.controller.type === 'surge' ? 'Surge' : 'Clash'} 接口：${r.controller.base}`);
      await loadGroups();
    } else {
      toast('未发现控制接口（Clash 常见 9090，Surge 常见 6171）');
    }
  } catch (e) {
    toast('探测失败：' + e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '探测接口';
  }
}

async function loadGroups() {
  const btn = $('btnGroups');
  btn.disabled = true;
  btn.textContent = '读取中…';
  try {
    const r = await api('/api/groups', {
      base: $('clashBase').value.trim(),
      secret: $('clashSecret').value.trim(),
      type: $('ctrlType').value,
    });
    if (!r.ok) throw new Error(r.error || '读取失败');

    if (r.type) $('ctrlType').value = r.type;
    const sel = $('clashGroup');
    sel.innerHTML = r.groups
      .map((g) => `<option value="${esc(g.name)}">${esc(g.name)}（${g.count} 个节点${g.now ? ` · 当前 ${esc(g.now)}` : ''}）</option>`)
      .join('');
    const pref = r.groups.find((g) => /google|ai|openai|claude/i.test(g.name));
    if (pref) sel.value = pref.name;

    const leakSel = $('leakGroup');
    leakSel.innerHTML =
      '<option value="">（不联动兜底分组）</option>' +
      r.groups.map((g) => `<option value="${esc(g.name)}">${esc(g.name)}</option>`).join('');
    if (r.leakGuess) leakSel.value = r.leakGuess;
    if (r.mixedPort) $('mixedPort').value = r.mixedPort;

    $('hintClash').textContent =
      `已读取 ${r.groups.length} 个分组（${r.type === 'surge' ? 'Surge HTTP API' : 'Clash API'}）` +
      (r.leakGuess ? ` · 兜底分组识别为「${r.leakGuess}」` : '') +
      (r.mixedPort ? ` · 混合端口 ${r.mixedPort}` : '');
  } catch (e) {
    toast('读取分组失败：' + e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '读取';
  }
}

async function doSweep() {
  const btn = $('btnSweep');
  const group = $('clashGroup').value;
  if (!group) return toast('请先读取分组并选择一个目标分组');

  btn.disabled = true;
  btn.textContent = '遍历中…';
  $('progressSweep').style.width = '0%';
  setView('matrix');
  let total = 1;

  try {
    await runStream(
      '/api/sweep',
      {
        type: $('ctrlType').value,
        base: $('clashBase').value.trim(),
        secret: $('clashSecret').value.trim(),
        group,
        mixedPort: parseInt($('mixedPort').value, 10) || 0,
        leakGroup: $('leakGroup').value || undefined,
        alsoLeak: $('alsoLeak').checked,
        samples: parseInt($('sweepSamples').value, 10) || 1,
        claude: $('swClaude').checked,
        chatgpt: $('swChatgpt').checked,
        youtube: $('swYoutube').checked,
        gemini: $('swGemini').checked,
      },
      (ev) => {
        if (ev.type === 'start') {
          total = ev.total;
          $('hintClash').textContent = `共 ${ev.total} 个节点（原节点：${ev.original || '未知'}），开始遍历…`;
        } else if (ev.type === 'note') {
          $('hintClash').textContent = ev.message;
        } else if (ev.type === 'progress') {
          $('progressSweep').style.width = Math.round((ev.index / Math.max(1, total)) * 100) + '%';
          btn.textContent = `遍历中 ${ev.index + 1}/${total}`;
        } else if (ev.type === 'node') {
          if (ev.error) {
            toast(`${ev.node}：${ev.error}`);
          } else if (ev.result) {
            addResult(ev.result);
            renderAllResults();
          }
          $('progressSweep').style.width = Math.round(((ev.index + 1) / Math.max(1, total)) * 100) + '%';
        } else if (ev.type === 'error') {
          toast(ev.message);
        } else if (ev.type === 'done') {
          $('hintClash').textContent = '遍历完成，已自动还原原节点选择。';
        }
      },
    );
  } catch (e) {
    toast('遍历失败：' + e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '开始遍历';
  }
}

/* ------------------------------------------------ 事件绑定 */

const tabEls = Array.from(document.querySelectorAll('.tab'));
tabEls.forEach((t, idx) => {
  t.addEventListener('click', () => switchTab(t.dataset.tab));
  t.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft' && e.key !== 'Home' && e.key !== 'End') return;
    e.preventDefault();
    let next = idx;
    if (e.key === 'ArrowRight') next = (idx + 1) % tabEls.length;
    else if (e.key === 'ArrowLeft') next = (idx - 1 + tabEls.length) % tabEls.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = tabEls.length - 1;
    tabEls[next].focus();
    switchTab(tabEls[next].dataset.tab);
  });
});

document.querySelectorAll('.vbtn').forEach((b) => {
  b.addEventListener('click', () => setView(b.dataset.view));
});

document.querySelectorAll('.fpill').forEach((b) => {
  b.addEventListener('click', () => setFilter(b.dataset.filter));
});

$('ctrlType').addEventListener('change', (e) => {
  const cur = $('clashBase').value.trim();
  if (e.target.value === 'surge' && cur === 'http://127.0.0.1:9090') {
    $('clashBase').value = 'http://127.0.0.1:6171';
  } else if (e.target.value === 'clash' && cur === 'http://127.0.0.1:6171') {
    $('clashBase').value = 'http://127.0.0.1:9090';
  }
});

$('btnEnvCheck').addEventListener('click', doEnvCheck);
$('btnCheck').addEventListener('click', () => doCheck());
$('btnWatch').addEventListener('click', toggleWatch);
$('btnDiscover').addEventListener('click', discoverPorts);
$('btnFindClient').addEventListener('click', findClient);
$('btnBatch').addEventListener('click', doBatch);
$('btnAutoCtrl').addEventListener('click', autoCtrl);
$('btnGroups').addEventListener('click', loadGroups);
$('btnSweep').addEventListener('click', doSweep);
$('btnCsv').addEventListener('click', exportCsv);
$('btnClear').addEventListener('click', () => {
  const n = clearAllResults();
  if (!n) return toast('还没有记录');
  $('progressSweep').style.width = '0%';
  $('progressBatch').style.width = '0%';
  renderAllResults();
  toast(`已清空 ${n} 条记录`);
});
$('proxyInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') doCheck();
});

window.addEventListener('resize', () => {
  syncSegThumb($('mainTabs'));
  syncSegThumb($('viewSwitch'));
});

initSpotlights();
requestAnimationFrame(() => {
  syncSegThumb($('mainTabs'));
  syncSegThumb($('viewSwitch'));
});
init();
