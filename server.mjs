/**
 * server.mjs —— gcheck 跨平台本地 Web 服务（Windows / macOS / Linux）
 * 启动后浏览器打开 http://127.0.0.1:7888
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import * as plat from './lib/platform/index.mjs';
import * as P from './lib/probe.mjs';
import * as ctrl from './lib/controller.mjs';
import { discoverAll } from './lib/discover.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(__dirname, 'public');
const BASE_PORT = parseInt(process.env.GCHECK_PORT || '7888', 10);
let actualPort = BASE_PORT;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
};

function sendJson(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
      if (raw.length > 2 * 1024 * 1024) reject(new Error('请求体过大'));
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res) {
  let rel = decodeURIComponent(req.url.split('?')[0]);
  if (rel === '/') rel = '/index.html';
  const file = path.join(PUBLIC, path.normalize(rel).replace(/^([/\\])+/, ''));
  if (!file.startsWith(PUBLIC)) {
    res.writeHead(403).end('forbidden');
    return;
  }
  fs.readFile(file, (err, buf) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    res.end(buf);
  });
}

function streamHead(res) {
  res.writeHead(200, {
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Accel-Buffering': 'no',
  });
}

const ALLOWED_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/** 代理地址白名单校验（兼容 http/https/socks5/socks5h 与 IPv4/域名） */
function saneProxy(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!s || s.length > 200) return null;
  if (!/^(https?|socks5h?):\/\/[A-Za-z0-9._\-:[\]]+(:\d{1,5})?$/.test(s)) return null;
  return s;
}

/** 控制器地址白名单校验 */
function saneControllerUrl(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim().replace(/\/+$/, '');
  if (!s || s.length > 200) return null;
  if (!/^https?:\/\/[A-Za-z0-9._\-:[\]]+(:\d{1,5})?$/.test(s)) return null;
  return s;
}

/** 解析当前请求对应的最终代理与默认标签 */
async function resolveProxyTarget(bodyProxy, customLabel) {
  if (bodyProxy !== undefined && bodyProxy !== '') {
    const explicit = saneProxy(bodyProxy);
    if (!explicit) {
      return { error: '代理地址格式不对，示例：http://127.0.0.1:7890 或 socks5://127.0.0.1:1080' };
    }
    return { proxy: explicit, label: customLabel || explicit };
  }
  const sysProxy = await plat.detectSystemProxy();
  if (sysProxy) {
    return { proxy: sysProxy, label: customLabel || `系统代理 (${sysProxy})` };
  }
  const tun = await plat.detectTun();
  if (tun?.active) {
    return {
      proxy: '',
      label: customLabel || `当前链路（${tun.brand || 'TUN 全局'}）`,
    };
  }
  return { proxy: '', label: customLabel || '当前直连链路' };
}

async function handle(req, res) {
  const host = String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '');
  if (!ALLOWED_HOSTS.has(host)) {
    return sendJson(res, 403, { ok: false, error: '只接受本机访问（Host 校验失败）' });
  }

  const url = new URL(req.url, 'http://127.0.0.1');
  const p = url.pathname;

  if (p.startsWith('/api/') && req.method !== 'GET') {
    const ct = String(req.headers['content-type'] || '');
    if (!ct.includes('application/json')) {
      return sendJson(res, 415, { ok: false, error: '只接受 application/json' });
    }
  }

  /* ---------------------------------------------- 运行环境 */
  if (p === '/api/env' && req.method === 'GET') {
    const [proxy, tun] = await Promise.all([plat.detectSystemProxy(), plat.detectTun()]);
    return sendJson(res, 200, {
      systemProxy: proxy,
      tun,
      clashDefault: 'http://127.0.0.1:9090',
      surgeDefault: 'http://127.0.0.1:6171',
      node: process.version,
      platform: plat.platform,
      platformLabel: plat.platformLabel,
    });
  }

  /* ---------------------------------------------- 本地端口发现 */
  if (p === '/api/discover' && req.method === 'GET') {
    const [proxy, rawPorts] = await Promise.all([plat.detectSystemProxy(), plat.listeningPorts()]);
    const ports = rawPorts
      .filter((r) => r.port !== actualPort)
      .map((r) => ({ ...r, noise: plat.isSystemNoiseProcess(r.process) }));
    const candidates = ports
      .filter((r) => r.known)
      .map((r) => ({ ...r, url: `http://127.0.0.1:${r.port}` }));
    return sendJson(res, 200, { ok: true, systemProxy: proxy, ports, candidates });
  }

  /* ---------------------------------------------- 客户端与控制接口发现（只读） */
  if (p === '/api/discover-client' && req.method === 'GET') {
    try {
      const r = await discoverAll();
      return sendJson(res, 200, r);
    } catch (e) {
      return sendJson(res, 200, { ok: false, error: e.message });
    }
  }

  /* ---------------------------------------------- 通用环境与隐形泄漏体检 */
  if (p === '/api/env-check' && req.method === 'POST') {
    const body = await readBody(req);
    const target = await resolveProxyTarget(body.proxy);
    if (target.error) return sendJson(res, 400, { ok: false, error: target.error });
    const result = await P.checkEnvLeaks(target.proxy);
    result.label = target.label;
    return sendJson(res, 200, { ok: true, result });
  }

  /* ---------------------------------------------- 极轻出口 IP 窥探（Watch Mode 监听切换用） */
  if (p === '/api/ip-peek' && req.method === 'POST') {
    const body = await readBody(req);
    const target = await resolveProxyTarget(body.proxy);
    if (target.error) return sendJson(res, 400, { ok: false, error: target.error });
    const px = target.proxy ? ['-x', target.proxy] : [];
    const r = await P.curl(['-s', ...px, '-m', '6', 'https://www.cloudflare.com/cdn-cgi/trace'], 8000);
    const tr = r.ok ? P.parseCfTrace(r.out) : null;
    if (tr?.ip) {
      return sendJson(res, 200, { ok: true, ip: tr.ip, loc: tr.loc || '', label: target.label });
    }
    const ipInfo = await P.probeIp(target.proxy);
    return sendJson(res, 200, {
      ok: !!ipInfo.ip,
      ip: ipInfo.ip || null,
      loc: ipInfo.country || '',
      label: target.label,
    });
  }

  /* ---------------------------------------------- 控制接口自动探测（Clash + Surge） */
  if (p === '/api/find-controller' && req.method === 'POST') {
    const body = await readBody(req);
    const hit = await ctrl.findController([], body.secret || '');
    return sendJson(res, 200, { ok: !!hit, controller: hit });
  }

  /* ---------------------------------------------- 单个代理综合体检 */
  if (p === '/api/check' && req.method === 'POST') {
    const body = await readBody(req);
    const target = await resolveProxyTarget(body.proxy, body.label);
    if (target.error) return sendJson(res, 400, { ok: false, error: target.error });

    const result = await P.checkOne(target.proxy, {
      samples: Math.max(1, Math.min(5, Number(body.samples) || 3)),
      gemini: body.gemini !== false,
      youtube: body.youtube !== false,
      claude: body.claude !== false,
      chatgpt: body.chatgpt !== false,
      deepPage: body.deepPage !== false,
      ipQuality: body.ipQuality !== false,
      ipv6: body.ipv6 === true,
      dns: body.dns === true,
      label: target.label,
    });

    // 未指定独立端口（走系统代理或 TUN）时，顺手查一下控制接口中各 AI 平台的分流路径
    if (!body.proxy) {
      try {
        const ctrlBase = saneControllerUrl(body.controller || '') || 'http://127.0.0.1:9090';
        const paths = await ctrl.detectPlatformPaths(ctrlBase, body.secret || '', body.controllerType || 'auto');
        result.platformPaths = paths;
        result.googlePath = paths?.google || null;
      } catch {
        result.platformPaths = null;
        result.googlePath = null;
      }
    }
    return sendJson(res, 200, { ok: true, result });
  }

  /* ---------------------------------------------- 批量检测任意代理（不需要控制接口） */
  if (p === '/api/batch' && req.method === 'POST') {
    const body = await readBody(req);
    const raw = (body.proxies || []).map((s) => String(s).trim()).filter(Boolean).slice(0, 100);
    const list = raw.map(saneProxy).filter(Boolean);
    const bad = raw.length - list.length;
    if (!list.length) {
      return sendJson(res, 400, { ok: false, error: '没有可用的代理地址（格式应为 http://127.0.0.1:7890）' });
    }

    streamHead(res);
    const line = (o) => res.write(JSON.stringify(o) + '\n');
    let closed = false;
    req.on('close', () => (closed = true));

    line({ type: 'start', total: list.length, original: '' });
    if (bad > 0) line({ type: 'note', message: `有 ${bad} 行格式不对，已跳过` });
    for (let i = 0; i < list.length; i++) {
      if (closed) break;
      line({ type: 'progress', index: i, node: list[i] });
      const result = await P.checkOne(list[i], {
        samples: Math.max(1, Math.min(5, Number(body.samples) || 1)),
        gemini: body.gemini === true,
        youtube: body.youtube === true,
        claude: body.claude !== false,
        chatgpt: body.chatgpt !== false,
        deepPage: false, // 批量模式默认只走极轻 trace，防触发 CF 频控
        ipQuality: false,
        label: list[i],
      });
      line({ type: 'node', index: i, node: list[i], result });
    }
    line({ type: 'done' });
    res.end();
    return;
  }

  /* ---------------------------------------------- 读取分组（Clash / Surge 统一） */
  if (p === '/api/groups' && req.method === 'POST') {
    const body = await readBody(req);
    const base = saneControllerUrl(body.base);
    if (!base) return sendJson(res, 200, { ok: false, error: '控制接口地址格式不正确' });
    try {
      const { type, groups, configs } = await ctrl.listGroups(base, body.secret || '', body.type || 'auto');
      const leak = groups.find((g) => /漏网|兜底|final|其他流量|默认|default|match/i.test(g.name));
      return sendJson(res, 200, {
        ok: true,
        type,
        groups: groups.map(({ name, now, count }) => ({ name, now, count })),
        leakGuess: leak ? leak.name : null,
        mixedPort: (configs && configs.mixedPort) || null,
        mode: configs ? configs.mode : null,
      });
    } catch (e) {
      return sendJson(res, 200, { ok: false, error: e.message });
    }
  }

  /* ---------------------------------------------- 遍历分组（Clash / Surge 统一） */
  if (p === '/api/sweep' && req.method === 'POST') {
    const body = await readBody(req);
    const base = saneControllerUrl(body.base);
    if (!base) return sendJson(res, 400, { ok: false, error: '控制接口地址格式不正确' });
    const { group, secret = '', delay = 1200 } = body;
    const alsoLeak = body.alsoLeak === true;
    const samples = Math.max(1, Math.min(5, Number(body.samples) || 1));
    const wantClaude = body.claude !== false;
    const wantChatgpt = body.chatgpt !== false;
    const wantYoutube = body.youtube === true;
    const wantGemini = body.gemini === true;

    streamHead(res);
    const line = (o) => res.write(JSON.stringify(o) + '\n');

    let closed = false;
    req.on('close', () => (closed = true));
    req.on('aborted', () => (closed = true));
    res.on('close', () => (closed = true));

    let ctrlType = body.type || 'auto';
    let target = null;
    let leakGroup = body.leakGroup || null;
    let leakOrig = null;

    try {
      const info = await ctrl.listGroups(base, secret, ctrlType);
      ctrlType = info.type;
      const groups = info.groups;
      target = groups.find((g) => g.name === group);
      if (!target) {
        line({ type: 'error', message: `找不到分组 ${group}` });
        return res.end();
      }

      let mixedPort = Number(body.mixedPort) || 0;
      if (!mixedPort) {
        mixedPort = (info.configs && info.configs.mixedPort) || 0;
        line({
          type: 'note',
          message: mixedPort
            ? `已识别为 ${ctrlType === 'surge' ? 'Surge' : 'Clash'} 控制器，混合端口 ${mixedPort}`
            : '没读到混合端口（可能只开了 TUN），改用当前系统链路实测',
        });
      }

      if (!leakGroup) {
        const guess = groups.find((g) => /漏网|兜底|final|其他流量|默认|default|match/i.test(g.name));
        leakGroup = guess ? guess.name : null;
      }
      const leakObj = leakGroup ? groups.find((g) => g.name === leakGroup) : null;
      let list = (target.all || []).filter((n) => !/^(DIRECT|REJECT|REJECT-DROP|PASS)$/i.test(n));
      const limit = Math.max(0, Math.min(200, Number(body.limit) || 0));
      if (limit > 0) list = list.slice(0, limit);

      if (alsoLeak) {
        if (!leakObj) {
          line({
            type: 'note',
            message: leakGroup
              ? `客户端里没有「${leakGroup}」分组，本次不联动兜底组`
              : '没找到兜底分组（名字里没有「漏网/兜底/final」），本次不联动兜底组',
          });
        } else if (leakObj.name === target.name) {
          leakObj.now && (leakOrig = null);
        } else {
          leakOrig = leakObj.now || null;
          if (leakOrig) {
            line({ type: 'note', message: `将同时切换「${leakGroup}」以测量真实出口（原值：${leakOrig}）` });
          }
        }
      }

      line({ type: 'start', total: list.length, original: target.now, ctrlType });

      const proxyUrl = mixedPort ? `http://127.0.0.1:${mixedPort}` : '';
      for (let i = 0; i < list.length; i++) {
        if (closed) break;
        const node = list[i];
        line({ type: 'progress', index: i, node });
        try {
          await ctrl.switchNode(base, group, node, secret, ctrlType);
        } catch (e) {
          line({ type: 'node', index: i, node, error: '切换失败：' + e.message });
          continue;
        }
        let leakOK = leakGroup === target.name;
        if (alsoLeak && leakOrig && leakGroup !== target.name) {
          try {
            await ctrl.switchNode(base, leakGroup, node, secret, ctrlType);
            leakOK = true;
          } catch {
            leakOK = false;
          }
        }
        await new Promise((r) => setTimeout(r, delay));
        const result = await P.checkOne(proxyUrl, {
          samples,
          gemini: wantGemini,
          youtube: wantYoutube,
          claude: wantClaude,
          chatgpt: wantChatgpt,
          deepPage: false, // 遍历模式走轻量 trace，快且不触发风控
          ipQuality: false,
          label: node,
        });
        result.exitMeasured = alsoLeak ? leakOK : null;
        line({ type: 'node', index: i, node, result });
      }
    } catch (e) {
      try { line({ type: 'error', message: e.message }); } catch { /* ignore */ }
    } finally {
      if (target && target.now) {
        try { await ctrl.switchNode(base, group, target.now, secret, ctrlType); } catch { /* ignore */ }
      }
      if (leakOrig && leakGroup && leakGroup !== group) {
        try { await ctrl.switchNode(base, leakGroup, leakOrig, secret, ctrlType); } catch { /* ignore */ }
      }
      if (!closed) { try { line({ type: 'done' }); } catch { /* ignore */ } }
      try { if (!res.writableEnded) res.end(); } catch { /* ignore */ }
    }
    return;
  }

  if (p.startsWith('/api/')) return sendJson(res, 404, { ok: false, error: 'no such api' });

  return serveStatic(req, res);
}

function openBrowser(url) {
  if (process.env.GCHECK_NO_OPEN === '1') return;
  try {
    const p =
      process.platform === 'win32'
        ? spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' })
        : process.platform === 'darwin'
          ? spawn('open', [url], { detached: true, stdio: 'ignore' })
          : spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
    p.on('error', () => {});
    p.unref();
  } catch {
    /* 打不开浏览器就自己点链接 */
  }
}

async function start() {
  let port = BASE_PORT;
  for (let i = 0; i < 20; i++) {
    const ok = await new Promise((resolve) => {
      const srv = http.createServer((req, res) => {
        handle(req, res).catch((e) => {
          if (!res.headersSent) sendJson(res, 500, { ok: false, error: e.message });
          else res.end();
        });
      });
      srv.once('error', () => resolve(null));
      srv.listen(port, '127.0.0.1', () => resolve(srv));
    });
    if (ok) {
      actualPort = port;
      console.log(`\n  gcheck (${plat.platformLabel}) 已在运行：http://127.0.0.1:${port}\n  按 Ctrl+C 停止\n`);
      openBrowser(`http://127.0.0.1:${port}`);
      return;
    }
    port++;
  }
  console.error('没有可用端口');
  process.exit(1);
}

start();
