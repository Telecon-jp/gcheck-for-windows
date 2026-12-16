/**
 * public/js/render-discover.js —— L0 客户端、VPN 与控制接口只读扫描渲染
 */
import { $, esc, toast } from './api.js';

const VERDICTS = {
  'already-on': ['pass', '控制接口已在运行'],
  'no-controller': ['info', '专用客户端（无外部控制接口）'],
  'configured-but-off': ['warn', '配置里有地址，但端口没监听'],
  off: ['warn', '客户端未开启控制接口'],
  unknown: ['info', '未找到 Clash / Surge 配置文件'],
};

function row(html) {
  return `<div class="find-line">${html}</div>`;
}

export function renderDiscoverClient(r, onFillController) {
  const [cls, text] = VERDICTS[r.verdict] || ['warn', r.verdict];
  const out = [];

  out.push(
    row(
      `<span class="badge ${cls}">${esc(text)}</span>` +
        `<span class="badge info">${esc(r.platform || '')}</span>` +
        `<span class="dim">${(r.elapsed || 0).toFixed(1)}s</span>`,
    ),
  );

  if (r.tun?.active) {
    out.push('<div class="find-block"><div class="find-title">活跃虚拟网卡（TUN / VPN）</div>');
    out.push(
      row(
        `<span class="badge pass">${esc(r.tun.brand || 'TUN')}</span>` +
          `<span class="dim">${esc(r.tun.adapter || '')}</span>`,
      ),
    );
    out.push('</div>');
  }

  out.push('<div class="find-block"><div class="find-title">运行中的代理客户端进程</div>');
  if (r.clients?.length) {
    for (const c of r.clients) {
      out.push(
        row(
          `<code>${esc(c.name)}</code> <span class="dim">PID ${c.pid}${c.isCore ? ' · 内核' : ''}</span>` +
            `<div class="mono dim">${esc(c.path)}</div>`,
        ),
      );
    }
  } else {
    out.push('<div class="dim">没有发现匹配关键词的代理客户端进程。</div>');
  }
  out.push('</div>');

  out.push('<div class="find-block"><div class="find-title">控制接口配置文件</div>');
  if (r.controllerFiles?.length) {
    for (const f of r.controllerFiles) {
      const stateBadge = f.enabled
        ? `<span class="badge pass">${f.kind === 'surge' ? 'Surge' : 'Clash'} · ${esc(f.value)}</span>`
        : '<span class="badge warn">未填写</span>';
      out.push(row(`${stateBadge}<div class="mono dim">${esc(f.file)}</div>`));
    }
  } else {
    out.push('<div class="dim">没有找到包含 <code>external-controller</code> 或 <code>http-api</code> 的配置。</div>');
  }
  out.push('</div>');

  if (r.controller) {
    const kindLabel = r.controller.type === 'surge' ? 'Surge HTTP API' : 'Clash API';
    out.push(
      row(
        `<span class="badge pass">已连通 ${kindLabel} · ${esc(r.controller.base)}</span>` +
          `<span class="dim">${esc(r.controller.version || '')}</span>` +
          `<button class="btn ghost small" id="btnFillCtrl">填入遍历设置并跳转</button>`,
      ),
    );
  }

  if (r.otherConfigs?.length) {
    out.push('<div class="find-block"><div class="find-title">其他发现的配置文件</div>');
    for (const f of r.otherConfigs.slice(0, 6)) {
      out.push(row(`<div class="mono dim">${esc(f.file)}</div>`));
    }
    out.push('</div>');
  }

  if (r.hints?.length) {
    out.push('<div class="find-block"><div class="find-title">诊断建议</div>');
    for (const h of r.hints) out.push(row(`<span class="dim">${esc(h)}</span>`));
    out.push('</div>');
  }

  $('findOut').innerHTML = out.join('');
  const fill = $('btnFillCtrl');
  if (fill && r.controller) {
    fill.addEventListener('click', () => {
      onFillController(r.controller);
      toast(`已填入控制地址：${r.controller.base}`);
    });
  }
}
