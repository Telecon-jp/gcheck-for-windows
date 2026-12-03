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

async function handle(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1');
  const p = url.pathname;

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
    const sysProxy = body.proxy === undefined ? await P.detectSystemProxy() : null;
    const proxy = body.proxy === undefined ? sysProxy || '' : body.proxy;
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
    const list = (body.proxies || []).map((s) => String(s).trim()).filter(Boolean).slice(0, 100);
    if (!list.length) return sendJson(res, 400, { ok: false, error: '没有代理地址' });

    streamHead(res);
    const line = (o) => res.write(JSON.stringify(o) + '\n');
    let closed = false;
    req.on('close', () => (closed = true));

    line({ type: 'start', total: list.length, original: '' });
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
      return sendJson(res, 200, { ok: true, groups });
    } catch (e) {
      return sendJson(res, 200, { ok: false, error: e.message });
    }
  }

  /* ---------------------------------------------- 遍历分组 */
  if (p === '/api/sweep' && req.method === 'POST') {
    const body = await readBody(req);
    const { base, group, secret = '', mixedPort = 7877, delay = 1200 } = body;
    const leakGroup = body.leakGroup || '🐟 漏网之鱼';
    const alsoLeak = body.alsoLeak === true;
    const samples = Math.max(1, Math.min(5, body.samples || 1));
    streamHead(res);
    const line = (o) => res.write(JSON.stringify(o) + '\n');

    let closed = false;
    req.on('close', () => (closed = true));

    try {
      const groups = await P.clashGroups(base, secret);
      const target = groups.find((g) => g.name === group);
      if (!target) {
        line({ type: 'error', message: `找不到分组 ${group}` });
        return res.end();
      }
      const nodes = await nodesOf(base, group, secret);
      let list = nodes.filter((n) => !/^(DIRECT|REJECT|REJECT-DROP|PASS)$/i.test(n));
      const limit = Math.max(0, Math.min(200, Number(body.limit) || 0));
      if (limit > 0) list = list.slice(0, limit);

      let leakOrig = null;
      if (alsoLeak) {
        try {
          leakOrig = await groupNow(base, leakGroup, secret);
          line({ type: 'note', message: `将同时切换「${leakGroup}」以测量节点的真实出口（原值：${leakOrig}）` });
        } catch {
          line({ type: 'note', message: `读不到「${leakGroup}」，只测 Google 视角` });
        }
      }

      line({ type: 'start', total: list.length, original: target.now });

      const proxyUrl = `http://127.0.0.1:${mixedPort}`;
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
        if (alsoLeak && leakOrig) {
          try {
            await P.clashSwitch(base, leakGroup, node, secret);
          } catch {}
        }
        await new Promise((r) => setTimeout(r, delay));
        const result = await P.checkOne(proxyUrl, { samples, gemini: false, label: node });
        result.exitMeasured = Boolean(alsoLeak && leakOrig);
        line({ type: 'node', index: i, node, result });
      }

      if (!closed && target.now) {
        try {
          await P.clashSwitch(base, group, target.now, secret);
        } catch {}
      }
      if (leakOrig) {
        try {
          await P.clashSwitch(base, leakGroup, leakOrig, secret);
        } catch {}
      }
      line({ type: 'done' });
      res.end();
    } catch (e) {
      line({ type: 'error', message: e.message });
      res.end();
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
