/**
 * server.mjs —— gcheck for Windows（本地 Web 服务）
 * 启动后浏览器打开 http://127.0.0.1:7888
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import * as P from './lib/probe.mjs';
import { discoverAll } from './lib/discover.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(__dirname, 'public');
const BASE_PORT = parseInt(process.env.GCHECK_PORT || '7888', 10);
let actualPort = BASE_PORT;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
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

/** 代理地址白名单校验：挡掉奇怪字符串（不是防 SSRF 的完整方案，但能挡住参数注入与明显的坏输入） */
function saneProxy(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!s || s.length > 200) return null;
  if (!/^(https?|socks5h?):\/\/[A-Za-z0-9._\-]+(:\d{1,5})?$/.test(s)) return null;
  return s;
}

async function handle(req, res) {
  // 只接受本机 Host：挡住 DNS rebinding（rebinding 会让 Host 变成攻击者的域名）
  const host = String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '');
  if (!ALLOWED_HOSTS.has(host)) {
    return sendJson(res, 403, { ok: false, error: '只接受本机访问（Host 校验失败）' });
  }

  const url = new URL(req.url, 'http://127.0.0.1');
  const p = url.pathname;

  // 所有写接口只收 JSON：跨站表单/text/plain 这类「简单请求」会被挡在 415
  if (p.startsWith('/api/') && req.method !== 'GET') {
    const ct = String(req.headers['content-type'] || '');
    if (!ct.includes('application/json')) {
      return sendJson(res, 415, { ok: false, error: '只接受 application/json' });
    }
  }

  if (p === '/api/env' && req.method === 'GET') {
    const proxy = await P.detectSystemProxy();
    const tun = proxy ? false : await P.detectTun();
    return sendJson(res, 200, {
      systemProxy: proxy,
      tun,
      clashDefault: 'http://127.0.0.1:9090',
      node: process.version,
      platform: process.platform,
    });
  }

  /* ---------------------------------------------- 本地端口发现（客户端无关） */
  if (p === '/api/discover' && req.method === 'GET') {
    const [proxy, rawPorts] = await Promise.all([P.detectSystemProxy(), P.listeningPorts()]);
    const ports = rawPorts.filter((r) => r.port !== actualPort);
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

  /* ---------------------------------------------- 控制接口自动探测 */
  if (p === '/api/find-controller' && req.method === 'POST') {
    const body = await readBody(req);
    const hit = await P.findController([], body.secret || '');
    return sendJson(res, 200, { ok: !!hit, controller: hit });
  }

  /* ---------------------------------------------- 单个代理检测 */
  if (p === '/api/check' && req.method === 'POST') {
    const body = await readBody(req);
    let explicit = null;
    if (body.proxy !== undefined) {
      explicit = saneProxy(body.proxy);
      if (!explicit) return sendJson(res, 400, { ok: false, error: '代理地址格式不对，示例：http://127.0.0.1:7890 或 socks5://127.0.0.1:1080' });
    }
    const sysProxy = body.proxy === undefined ? await P.detectSystemProxy() : null;
    const proxy = body.proxy === undefined ? sysProxy || '' : explicit;
    // 没有显式代理时，标注清楚这一跳到底是「系统代理」「TUN 全局」还是「直连」
    let label = body.label;
    if (!label && !proxy) {
      const tun = await P.detectTun();
      label = tun ? '直连（TUN 全局接管）' : '直连';
    }
    const result = await P.checkOne(proxy, {
      samples: Math.max(1, Math.min(5, body.samples || 3)),
      gemini: body.gemini !== false,
      label,
    });
    // 走系统代理/TUN 时，顺手看下 Clash 把 google 分到了哪个节点（可能和用户手选的不是同一个）
    if (!proxy) {
      try {
        result.googlePath = await P.clashGoogleNode(body.controller || 'http://127.0.0.1:9090');
      } catch {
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
    if (!list.length) return sendJson(res, 400, { ok: false, error: '没有可用的代理地址（格式应为 http://127.0.0.1:7890）' });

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
        samples: Math.max(1, Math.min(5, body.samples || 1)),
        gemini: body.gemini === true,
        label: list[i],
      });
      line({ type: 'node', index: i, node: list[i], result });
    }
    line({ type: 'done' });
    res.end();
    return;
  }

  /* ---------------------------------------------- Clash 系分组 */
  if (p === '/api/groups' && req.method === 'POST') {
    const body = await readBody(req);
    try {
      const groups = await P.clashGroups(body.base, body.secret || '');
      const cfg = await P.clashConfigs(body.base, body.secret || '');
      const leak = groups.find((g) => /漏网|兜底|final|其他流量|默认|default|match/i.test(g.name));
      return sendJson(res, 200, {
        ok: true,
        groups,
        leakGuess: leak ? leak.name : null,
        mixedPort: (cfg && cfg.mixedPort) || null,
        mode: cfg ? cfg.mode : null,
      });
    } catch (e) {
      return sendJson(res, 200, { ok: false, error: e.message });
    }
  }

  /* ---------------------------------------------- 遍历分组 */
  if (p === '/api/sweep' && req.method === 'POST') {
    const body = await readBody(req);
    const { base, group, secret = '', delay = 1200 } = body;
    const alsoLeak = body.alsoLeak === true;
    const samples = Math.max(1, Math.min(5, body.samples || 1));
    streamHead(res);
    const line = (o) => res.write(JSON.stringify(o) + '\n');

    let closed = false;
    req.on('close', () => (closed = true));
    req.on('aborted', () => (closed = true));
    res.on('close', () => (closed = true));

    let target = null;
    try {
      const groups = await P.clashGroups(base, secret);
      target = groups.find((g) => g.name === group);
      if (!target) {
        line({ type: 'error', message: `找不到分组 ${group}` });
        return res.end();
      }
      // 混合端口：没显式传就问内核要，避免别人机器上默认 7877 猜错
      let mixedPort = Number(body.mixedPort) || 0;
      if (!mixedPort) {
        const cfg = await P.clashConfigs(base, secret);
        mixedPort = (cfg && cfg.mixedPort) || 0;
        line({
          type: 'note',
          message: mixedPort
            ? `混合端口自动识别为 ${mixedPort}`
            : '没读到混合端口（可能只开了 TUN），改用当前系统链路实测',
        });
      }
      // 兜底分组：没指定就按名字猜（漏网/兜底/final/其他/match）
      let leakGroup = body.leakGroup;
      if (!leakGroup) {
        const guess = groups.find((g) => /漏网|兜底|final|其他流量|默认|default|match/i.test(g.name));
        leakGroup = guess ? guess.name : null;
      }
      const leakExists = !!(leakGroup && groups.some((g) => g.name === leakGroup));
      const nodes = await nodesOf(base, group, secret);
      let list = nodes.filter((n) => !/^(DIRECT|REJECT|REJECT-DROP|PASS)$/i.test(n));
      const limit = Math.max(0, Math.min(200, Number(body.limit) || 0));
      if (limit > 0) list = list.slice(0, limit);

      let leakOrig = null;
      if (alsoLeak) {
        if (!leakExists) {
          line({
            type: 'note',
            message: leakGroup
              ? `你的客户端里没有「${leakGroup}」分组，本次只测 Google 视角（出口 IP 会重复）`
              : '没找到兜底分组（名字里没有「漏网/兜底/final」），本次只测 Google 视角（出口 IP 会重复）',
          });
        } else {
          try {
            leakOrig = await groupNow(base, leakGroup, secret);
            line({ type: 'note', message: `将同时切换「${leakGroup}」以测量节点的真实出口（原值：${leakOrig}）` });
          } catch {
            line({ type: 'note', message: `读不到「${leakGroup}」，只测 Google 视角` });
          }
        }
      }

      line({ type: 'start', total: list.length, original: target.now });

      const proxyUrl = mixedPort ? `http://127.0.0.1:${mixedPort}` : '';
      for (let i = 0; i < list.length; i++) {
        if (closed) break;
        const node = list[i];
        line({ type: 'progress', index: i, node });
        try {
          await P.clashSwitch(base, group, node, secret);
        } catch (e) {
          line({ type: 'node', index: i, node, error: '切换失败：' + e.message });
          continue;
        }
        let leakOK = false;
        if (alsoLeak && leakOrig) {
          try {
            await P.clashSwitch(base, leakGroup, node, secret);
            leakOK = true;
          } catch {
            leakOK = false;
          }
        }
        await new Promise((r) => setTimeout(r, delay));
        const result = await P.checkOne(proxyUrl, { samples, gemini: false, label: node });
        result.exitMeasured = leakOK;
        line({ type: 'node', index: i, node, result });
      }

    } catch (e) {
      try { line({ type: 'error', message: e.message }); } catch {}
    } finally {
      // 关键：页面被关掉（closed）或中途抛错，也必须还原，否则用户的代理会卡在最后一个被测节点上
      if (target && target.now) {
        try { await P.clashSwitch(base, group, target.now, secret); } catch {}
      }
      if (leakOrig && leakGroup) {
        try { await P.clashSwitch(base, leakGroup, leakOrig, secret); } catch {}
      }
      if (!closed) { try { line({ type: 'done' }); } catch {} }
      try { if (!res.writableEnded) res.end(); } catch {}
    }
    return;
  }

  if (p.startsWith('/api/')) return sendJson(res, 404, { ok: false, error: 'no such api' });

  return serveStatic(req, res);
}

async function nodesOf(base, group, secret) {
  const r = await P.curl([
    '-s', '-m', '8',
    ...(secret ? ['-H', `Authorization: Bearer ${secret}`] : []),
    base.replace(/\/$/, '') + '/proxies',
  ]);
  const j = JSON.parse(r.out);
  return j.proxies[group].all;
}

async function groupNow(base, group, secret) {
  const r = await P.curl([
    '-s', '-m', '8',
    ...(secret ? ['-H', `Authorization: Bearer ${secret}`] : []),
    base.replace(/\/$/, '') + '/proxies',
  ]);
  const j = JSON.parse(r.out);
  const g = j.proxies[group];
  if (!g) throw new Error('no group ' + group);
  return g.now;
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
      console.log(`\n  gcheck for Windows 已在运行：http://127.0.0.1:${port}\n  按 Ctrl+C 停止\n`);
      openBrowser(`http://127.0.0.1:${port}`);
      return;
    }
    port++;
  }
  console.error('没有可用端口');
  process.exit(1);
}

start();
