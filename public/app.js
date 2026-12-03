const $ = (id) => document.getElementById(id);
const results = [];
let systemProxy = null;

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => (t.hidden = true), 4500);
}

function levelLabel(level) {
  return level === 'pass' ? '✅ 正常' : level === 'warn' ? '⚠️ 被标记' : '❌ 不通';
}

function fmtTime(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function renderResult(r) {
  results.push(r);
  if (!r.ts) r.ts = Date.now();
  const el = document.createElement('div');
  el.className = 'result ' + r.level;

  const ip = r.ip && r.ip.ip ? r.ip.ip : '-';
  const geo = r.ipCountry + (r.ip && r.ip.city ? ' / ' + r.ip.city : '');
  const mism = r.level === 'warn' && r.ipCountry === 'US';

  const hkLine = `（${r.google.total} 次请求：跳香港 ${r.google.hk} / 停留全球 ${r.google.us} / 失败 ${r.google.failed}）`;
  const loc = (r.google.samples || []).find((s) => s && s.location)?.location || '';

  let geminiLine = '未检测';
  if (r.gemini && r.gemini.ok) {
    geminiLine =
      `HTTP ${r.gemini.code} · ${r.gemini.time.toFixed(1)}s · ${Math.round(r.gemini.bytes / 1024)}KB` +
      (r.gemini.blocked ? ' · 含地区拦截字样' : '');
  } else if (r.gemini && r.gemini.skipped) {
    geminiLine = '已跳过';
  } else if (r.gemini && r.gemini.err) {
    geminiLine = '探测失败：' + r.gemini.err;
  }

  el.innerHTML = `
    <div class="res-head">
      <span class="badge ${r.level}">${levelLabel(r.level)}</span>
      <span class="name">${esc(r.label)}</span>
      <span class="ts" title="本机时间（${fmtTime(r.ts)}）">🕒 ${fmtTime(r.ts)}</span>
      <span class="hint" style="margin:0">${r.elapsed.toFixed(1)}s</span>
      <button class="del" title="删除这条测试记录">✕</button>
    </div>
    <dl class="kv">
      <dt>出口 IP</dt><dd>${esc(ip)} ${geo !== '未知' ? '· ' + esc(geo) : ''}</dd>
      ${r.exitMeasured === false ? '<dt>说明</dt><dd class="dim">本次没切到兜底分组，这一行「出口 IP」是原链路的，不代表该节点的真实出口</dd>' : ''}
      <dt>IP 库归属</dt><dd>${esc(r.ipCountry)}${r.ip && r.ip.region ? ' / ' + esc(r.ip.region) : ''}</dd>
      <dt>Google 视角</dt><dd class="${mism ? 'mismatch' : r.level === 'pass' ? 'ok' : 'bad'}">${esc(r.googleSay)} ${esc(hkLine)}</dd>
      ${r.googlePath ? `<dt>Google 出口</dt><dd>${esc(r.googlePath.node)} <span class="dim">（分组「${esc(r.googlePath.group)}」，可能和你手选的节点不是同一个）</span></dd>` : ''}
      ${loc ? `<dt>跳转证据</dt><dd><code>${esc(loc.slice(0, 160))}</code></dd>` : ''}
      <dt>Gemini 页面</dt><dd>${esc(geminiLine)}</dd>
      <dt>结论</dt><dd>${esc(r.verdict)}</dd>
    </dl>`;
  el.querySelector('.del').addEventListener('click', () => removeResult(r, el));
  $('results').prepend(el);
  updateSummary();
}

function removeResult(r, el) {
  const i = results.indexOf(r);
  if (i >= 0) results.splice(i, 1);
  if (el) el.remove();
  if (!results.length) {
    $('summary').hidden = true;
    $('sumText').innerHTML = '';
  } else {
    updateSummary();
  }
}

function clearResults() {
  if (!results.length) return toast('还没有记录');
  const n = results.length;
  results.length = 0;
  $('results').innerHTML = '';
  $('summary').hidden = true;
  $('sumText').innerHTML = '';
  const bar = $('progress');
  if (bar) bar.style.width = '0%';
  toast(`已删除 ${n} 条测试记录`);
}

function updateSummary() {
  if (!results.length) {
    $('summary').hidden = true;
    return;
  }
  const pass = results.filter((r) => r.level === 'pass').length;
  const warn = results.filter((r) => r.level === 'warn').length;
  const fail = results.filter((r) => r.level === 'fail').length;
  $('summary').hidden = false;
  $('sumText').innerHTML =
    `共 <b>${results.length}</b> 个 · ✅ 正常 <b>${pass}</b> · ⚠️ 被标记 <b>${warn}</b> · ❌ 不通 <b>${fail}</b>`;
}

async function api(path, body) {
  const res = await fetch(path, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return res.json();
}

/** 读取 NDJSON 流 */
async function runStream(url, body, onEvent) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      onEvent(ev);
    }
  }
}

async function init() {
  try {
    const env = await api('/api/env');
    systemProxy = env.systemProxy;
    const pill = $('envPill');
    if (systemProxy) {
      pill.textContent = '系统代理：' + systemProxy;
      pill.className = 'pill ok';
      $('proxyInput').placeholder = '留空 = 使用系统代理 ' + systemProxy;
    } else if (env.tun) {
      pill.textContent = 'TUN 模式：全局接管（未设系统代理）';
      pill.className = 'pill ok';
      $('proxyInput').placeholder = '留空 = 走 TUN 全局代理，不填代理地址也能测';
    } else {
      pill.textContent = '未检测到系统代理（可手动填写或自动发现）';
      pill.className = 'pill warn';
    }
  } catch {
    $('envPill').textContent = '无法连接本地服务';
  }
}

/* ---------------------------------------------- 单个检测 */

async function doCheck() {
  const btn = $('btnCheck');
  btn.disabled = true;
  btn.textContent = '检测中…';
  try {
    const proxy = $('proxyInput').value.trim();
    const r = await api('/api/check', {
      proxy: proxy === '' ? undefined : proxy,
      samples: parseInt($('optSamples').value, 10) || 3,
      gemini: $('optGemini').checked,
    });
    if (!r.ok) throw new Error(r.error || '检测失败');
    renderResult(r.result);
  } catch (e) {
    toast('检测失败：' + e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '检测当前代理';
  }
}

/* ---------------------------------------------- 自动发现本机代理端口 */

async function discover() {
  const btn = $('btnDiscover');
  btn.disabled = true;
  btn.textContent = '扫描中…';
  try {
    const r = await api('/api/discover');
    const box = $('chips');
    box.innerHTML = '';
    const sys = r.systemProxy;
    const known = (r.candidates || []).filter((c) => c.url !== sys);
    const list = sys ? [{ url: sys, label: '系统代理', known: true, process: '' }, ...known] : known;
    if (!list.length) {
      box.innerHTML = '<span class="hint">没发现明显像代理的端口。可以手动填，或确认客户端是否在运行。</span>';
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
    const others = (r.ports || [])
      .filter(
        (p) =>
          !p.known &&
          p.port > 1024 &&
          !/svchost|^System$|lsass|wininit|services\.exe|spoolsv/i.test(p.process || ''),
      )
      .slice(0, 6);
    if (others.length) {
      const more = document.createElement('span');
      more.className = 'hint';
      more.textContent = '其他监听端口：' + others.map((p) => `${p.port}(${p.process})`).join('、');
      box.appendChild(more);
    }
  } catch (e) {
    toast('发现失败：' + e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '自动发现本机代理';
  }
}

/* ---------------------------------------------- 客户端与控制接口发现（只读） */

const VERDICTS = {
  'already-on': ['ok', '控制接口已在运行'],
  'configured-but-off': ['warn', '配置里有地址，但端口没监听'],
  off: ['warn', '客户端没开控制接口'],
  unknown: ['bad', '没找到 Clash 系配置文件'],
};

function line(html) {
  return `<div class="find-line">${html}</div>`;
}

async function findClient() {
  const btn = $('btnFindClient');
  btn.disabled = true;
  btn.textContent = '扫描中…';
  try {
    const r = await api('/api/discover-client');
    if (!r.ok) throw new Error(r.error || '扫描失败');

    const [cls, text] = VERDICTS[r.verdict] || ['warn', r.verdict];
    const out = [];
    out.push(line(`<span class="badge ${cls}">${esc(text)}</span><span class="dim">${r.elapsed.toFixed(1)}s</span>`));

    out.push('<div class="find-block"><div class="find-title">客户端进程</div>');
    if (r.clients.length) {
      for (const c of r.clients) {
        out.push(
          line(
            `<code>${esc(c.name)}</code> <span class="dim">PID ${c.pid}${c.isCore ? ' · 内核' : ''}</span>` +
              `<div class="mono dim">${esc(c.path)}</div>`,
          ),
        );
      }
    } else {
      out.push('<div class="hint" style="margin:0">没有发现正在运行的代理客户端。</div>');
    }
    out.push('</div>');

    out.push('<div class="find-block"><div class="find-title">控制接口配置</div>');
    if (r.controllerFiles.length) {
      for (const f of r.controllerFiles) {
        const state = f.enabled
          ? `<span class="badge ok">已填写 ${esc(f.value)}</span>`
          : '<span class="badge warn">空</span>';
        out.push(line(`${state}<div class="mono dim">${esc(f.file)}</div>`));
      }
    } else {
      out.push('<div class="hint" style="margin:0">没有找到写了 <code>external-controller</code> 的配置文件。</div>');
    }
    out.push('</div>');

    if (r.controller) {
      out.push(
        line(
          `<span class="badge ok">已连通 ${esc(r.controller.base)}</span>` +
            `<span class="dim">版本 ${esc(r.controller.version)}</span>` +
            `<button class="ghost small" id="btnFillCtrl">填入控制地址</button>`,
        ),
      );
    }

    if (r.otherConfigs.length) {
      out.push('<div class="find-block"><div class="find-title">其他配置（无控制接口字段）</div>');
      for (const f of r.otherConfigs.slice(0, 6)) {
        out.push(line(`<div class="mono dim">${esc(f.file)}</div>`));
      }
      out.push('</div>');
    }

    if (r.hints.length) {
      out.push('<div class="find-block"><div class="find-title">分析</div>');
      for (const h of r.hints) out.push(line(`<span class="dim">${esc(h)}</span>`));
      out.push('</div>');
    }

    $('findOut').innerHTML = out.join('');
    const fill = $('btnFillCtrl');
    if (fill) {
      fill.onclick = () => {
        $('clashBase').value = r.controller.base;
        toast('已填入控制地址：' + r.controller.base);
      };
    }
  } catch (e) {
    toast('扫描失败：' + e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '扫描本机';
  }
}

/* ---------------------------------------------- 批量检测 */

async function batch() {
  const btn = $('btnBatch');
  const lines = $('batchList').value.split(/\r?\n/).map((s) => s.trim()).filter((s) => s && !s.startsWith('#'));
  if (!lines.length) return toast('先填代理列表，每行一个');

  btn.disabled = true;
  $('progress').style.width = '0%';
  let total = lines.length;

  try {
    await runStream('/api/batch', { proxies: lines, samples: 1, gemini: false }, (ev) => {
      if (ev.type === 'start') {
        total = ev.total;
        btn.textContent = `批量中 0/${total}`;
      } else if (ev.type === 'progress') {
        $('progress').style.width = Math.round((ev.index / Math.max(1, total)) * 100) + '%';
        btn.textContent = `批量中 ${ev.index + 1}/${total}`;
      } else if (ev.type === 'node') {
        if (ev.result) renderResult(ev.result);
        else toast(ev.node + '：' + (ev.error || '失败'));
        $('progress').style.width = Math.round(((ev.index + 1) / Math.max(1, total)) * 100) + '%';
      } else if (ev.type === 'error') {
        toast(ev.message);
      }
    });
  } catch (e) {
    toast('批量失败：' + e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '开始批量';
  }
}

/* ---------------------------------------------- 控制接口 */

async function autoCtrl() {
  const btn = $('btnAutoCtrl');
  btn.disabled = true;
  btn.textContent = '探测中…';
  try {
    const r = await api('/api/find-controller', {});
    if (r.ok && r.controller) {
      $('clashBase').value = r.controller.base;
      toast(`发现控制接口：${r.controller.base}（${r.controller.version}）`);
      await loadGroups();
    } else {
      toast('没发现控制接口。Clash 系客户端需在设置里开启外部控制。');
    }
  } catch (e) {
    toast('探测失败：' + e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '自动探测控制接口';
  }
}

async function loadGroups() {
  const btn = $('btnGroups');
  btn.disabled = true;
  btn.textContent = '读取中…';
  try {
    const base = $('clashBase').value.trim();
    const secret = $('clashSecret').value.trim();
    const r = await api('/api/groups', { base, secret });
    if (!r.ok) throw new Error(r.error || '读取失败');
    const sel = $('clashGroup');
    sel.innerHTML = r.groups
      .map((g) => `<option value="${esc(g.name)}">${esc(g.name)}（${g.count} 个节点，当前 ${esc(g.now)}）</option>`)
      .join('');
    const google = r.groups.find((g) => /google/i.test(g.name));
    if (google) sel.value = google.name;

    // 兜底分组：自动识别并预选，识别不到就留空（服务端会再猜一次）
    const leakSel = $('leakGroup');
    leakSel.innerHTML =
      '<option value="">（不联动，只测 Google 视角）</option>' +
      r.groups.map((g) => `<option value="${esc(g.name)}">${esc(g.name)}</option>`).join('');
    if (r.leakGuess) leakSel.value = r.leakGuess;

    // 混合端口：直接用内核报的值，避免别的机器上默认值猜错
    if (r.mixedPort) $('mixedPort').value = r.mixedPort;

    $('hintClash').textContent =
      `已读取 ${r.groups.length} 个分组` +
      (r.leakGuess ? `，兜底分组识别为「${r.leakGuess}」` : '，没找到兜底分组（出口 IP 会重复）') +
      (r.mixedPort ? `，混合端口 ${r.mixedPort}` : '') +
      (r.mode ? `，当前模式 ${r.mode}` : '') +
      '。';
  } catch (e) {
    toast('读取分组失败：' + e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '读取分组';
  }
}

async function sweep() {
  const btn = $('btnSweep');
  const group = $('clashGroup').value;
  if (!group) return toast('先读取分组并选择一个');
  btn.disabled = true;
  btn.textContent = '遍历中…';
  $('progress').style.width = '0%';
  let total = 1;

  try {
    await runStream(
      '/api/sweep',
      {
        base: $('clashBase').value.trim(),
        secret: $('clashSecret').value.trim(),
        group,
        mixedPort: parseInt($('mixedPort').value, 10) || 0,
        leakGroup: $('leakGroup').value || undefined,
        alsoLeak: $('alsoLeak').checked,
        samples: parseInt($('sweepSamples').value, 10) || 1,
      },
      (ev) => {
        if (ev.type === 'start') {
          total = ev.total;
          $('hintClash').textContent = `共 ${ev.total} 个节点，当前 ${ev.original}，开始遍历…`;
        } else if (ev.type === 'note') {
          $('hintClash').textContent = ev.message;
        } else if (ev.type === 'progress') {
          $('progress').style.width = Math.round((ev.index / Math.max(1, total)) * 100) + '%';
          btn.textContent = `遍历中 ${ev.index + 1}/${total}`;
        } else if (ev.type === 'node') {
          if (ev.error) toast(ev.node + '：' + ev.error);
          else renderResult(ev.result);
          $('progress').style.width = Math.round(((ev.index + 1) / Math.max(1, total)) * 100) + '%';
        } else if (ev.type === 'error') {
          toast(ev.message);
        } else if (ev.type === 'done') {
          $('hintClash').textContent = '遍历完成，已还原原节点。';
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

/* ---------------------------------------------- 导出 */

function exportCsv() {
  if (!results.length) return toast('还没有结果');
  const head = ['测试时间', '节点', '出口IP', 'IP库国家', 'IP库城市', 'Google判定', '跳hk次数', '采样数', '结论', '等级'];
  const rows = results.map((r) => [
    fmtTime(r.ts || Date.now()),
    r.label,
    r.ip?.ip || '',
    r.ipCountry,
    r.ip?.city || '',
    r.googleSay,
    r.google.hk,
    r.google.total,
    r.verdict,
    r.level,
  ]);
  const csv = [head, ...rows]
    .map((cols) => cols.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(','))
    .join('\r\n');
  const blob = new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'gcheck-' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-') + '.csv';
  a.click();
  URL.revokeObjectURL(a.href);
}

$('btnCheck').addEventListener('click', doCheck);
$('btnFindClient').addEventListener('click', findClient);
$('btnDiscover').addEventListener('click', discover);
$('btnBatch').addEventListener('click', batch);
$('btnAutoCtrl').addEventListener('click', autoCtrl);
$('btnGroups').addEventListener('click', loadGroups);
$('btnSweep').addEventListener('click', sweep);
$('btnCsv').addEventListener('click', exportCsv);
$('btnClear').addEventListener('click', clearResults);
$('proxyInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') doCheck(); });

init();
