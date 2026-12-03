/**
 * lib/probe.mjs —— 探测引擎
 * 供 CLI(gcheck.mjs) 与 Web 服务(server.mjs) 共用
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);

export const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

export async function curl(args, timeoutMs = 60000) {
  try {
    const { stdout } = await execFileP('curl.exe', args, {
      timeout: timeoutMs,
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true,
      encoding: 'utf8',
    });
    return { ok: true, out: stdout || '' };
  } catch (e) {
    return { ok: false, out: e.stdout || '', err: e.message };
  }
}

export function parseHead(raw) {
  const blocks = raw.split(/\r?\n\r?\n/).filter((b) => /^HTTP\//i.test(b.trim()));
  const last = blocks.length ? blocks[blocks.length - 1] : raw;
  const code = (last.match(/^HTTP\/[\d.]+\s+(\d{3})/m) || [])[1] || '';
  const loc = (last.match(/^location:\s*(.+)$/im) || [])[1] || '';
  return { code, location: loc.trim() };
}

const REGION_MAP = [
  ['.com.hk', '香港'],
  ['.cn', '中国'],
  ['.co.jp', '日本'],
  ['.co.kr', '韩国'],
  ['.com.sg', '新加坡'],
  ['.com.tw', '台湾'],
  ['.co.uk', '英国'],
  ['.com.au', '澳大利亚'],
  ['.com.br', '巴西'],
  ['.com.mx', '墨西哥'],
  ['.ca', '加拿大'],
  ['.de', '德国'],
  ['.fr', '法国'],
  ['.in', '印度'],
  ['.vn', '越南'],
];

export function googleRegionFromLocation(loc) {
  if (!loc) return null;
  const m = loc.match(/^https?:\/\/([^/?#]+)/i);
  if (!m) return null;
  const host = m[1].toLowerCase();
  if (host === 'www.google.com' || host === 'google.com') return { region: '全球（未被重定向）', host };
  for (const [suffix, region] of REGION_MAP) {
    if (host.endsWith(suffix)) return { region, host };
  }
  return { region: host, host };
}

export async function probeIp(proxy) {
  const px = proxy ? ['-x', proxy] : [];
  const r = await curl(['-s', ...px, '-m', '25', 'https://ipinfo.io/json']);
  if (!r.ok) return { ip: null, err: r.err || '请求失败' };
  try {
    const j = JSON.parse(r.out);
    return { ip: j.ip, city: j.city, region: j.region, country: j.country, org: j.org, loc: j.loc };
  } catch {
    return { ip: null, err: '返回不是 JSON（可能被拦截）' };
  }
}

export async function probeGoogle(proxy, samples = 3) {
  const px = proxy ? ['-x', proxy] : [];
  const out = [];
  for (let i = 0; i < samples; i++) {
    const r = await curl([
      '-s', ...px, '-m', '25',
      '-o', 'NUL', '-D', '-',
      '-A', UA,
      'https://www.google.com/',
    ]);
    if (!r.ok) {
      out.push({ ok: false, note: r.err || '请求失败' });
      continue;
    }
    const { code, location } = parseHead(r.out);
    out.push({ ok: true, code, location, region: googleRegionFromLocation(location) });
  }
  const hk = out.filter((s) => s.region && s.region.region === '香港').length;
  const cn = out.filter((s) => s.region && s.region.region === '中国').length;
  const us = out.filter((s) => s.ok && (s.code === '200' || s.region?.region === '全球（未被重定向）')).length;
  const failed = out.filter((s) => !s.ok).length;

  let guess = null;
  if (hk + cn > 0 && hk + cn >= us) guess = hk >= cn ? '香港/中国' : '中国';
  else if (us > 0) guess = '全球（未被重定向）';

  return { hk: hk + cn, us, failed, total: samples, guess, samples: out };
}

export async function probeGemini(proxy) {
  const px = proxy ? ['-x', proxy] : [];
  const r = await curl([
    '-s', ...px, '-m', '60',
    '-A', UA,
    '-w', '\n__META__%{http_code} %{time_total}',
    'https://gemini.google.com/app',
  ]);
  if (!r.ok) return { ok: false, err: r.err || '请求失败' };
  const idx = r.out.lastIndexOf('__META__');
  const body = idx >= 0 ? r.out.slice(0, idx) : r.out;
  const meta = idx >= 0 ? r.out.slice(idx + 8).trim().split(' ') : ['', ''];
  const blocked = /not available in your country|isn't available|not supported in your|Gemini isn't available/i.test(body);
  return { ok: true, code: meta[0] || '', time: parseFloat(meta[1] || '0'), bytes: body.length, blocked };
}

/**
 * 综合体检
 * @param {string} proxy  代理地址，空串=直连
 * @param {{samples?:number, gemini?:boolean, label?:string}} opts
 */
export async function checkOne(proxy, opts = {}) {
  const samples = opts.samples ?? 3;
  const wantGemini = opts.gemini ?? true;
  const t0 = Date.now();

  const [ip, google, gemini] = await Promise.all([
    probeIp(proxy),
    probeGoogle(proxy, samples),
    wantGemini ? probeGemini(proxy) : Promise.resolve({ ok: false, skipped: true }),
  ]);

  const elapsed = (Date.now() - t0) / 1000;
  const ipCountry = ip.country || '未知';
  const googleSay = google.guess || '未能判定';

  let level, verdict;
  if (google.hk > 0) {
    level = 'warn';
    verdict =
      ipCountry === 'US'
        ? `被 Google 标记为${googleSay}（IP 库却是美国）`
        : `被 Google 标记为${googleSay}`;
  } else if (google.us > 0) {
    level = 'pass';
    verdict = 'Google 视角正常';
  } else {
    level = 'fail';
    verdict = '探测失败（节点不通或超时）';
  }
  if (gemini.ok && gemini.code === '200' && !gemini.blocked) {
    verdict += ' · Gemini 匿名页可访问';
  }

  return {
    label: opts.label || proxy || '直连',
    proxy,
    ip: ip.ip ? ip : { ...ip, ip: null },
    google,
    gemini,
    ipCountry,
    googleSay,
    level,
    verdict,
    elapsed,
    ts: Date.now(),
  };
}

export async function detectSystemProxy() {
  try {
    const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
    const en = await execFileP('reg', ['query', key, '/v', 'ProxyEnable'], { windowsHide: true });
    if (!/0x1\b/.test(en.stdout)) return null;
    const sv = await execFileP('reg', ['query', key, '/v', 'ProxyServer'], { windowsHide: true });
    const m = sv.stdout.match(/ProxyServer\s+REG_SZ\s+(\S+)/);
    if (!m) return null;
    let server = m[1];
    if (!server.includes('://')) server = 'http://' + server;
    return server;
  } catch {
    return null;
  }
}

/** TUN 虚拟网卡是否处于 Up（TUN 全局接管时，不设代理也能走节点） */
export async function detectTun() {
  try {
    const { stdout } = await execFileP(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "Get-NetAdapter | Where-Object { $_.InterfaceDescription -match 'Meta|Tunnel|wintun|tap-windows|wireguard' } | Select-Object -First 1 -ExpandProperty Status",
      ],
      { timeout: 8000, windowsHide: true, encoding: 'utf8' },
    );
    return /up/i.test(stdout || '');
  } catch {
    return false;
  }
}

/* ------------------------------------------------ Clash 控制接口 */

/**
 * 找出「Google 走的是哪个分组、哪个节点」
 * 很多订阅模板（ACL4SSR 系）会把 google 单独分流，因此它可能和你手选的节点不是同一个。
 * @returns {Promise<{group:string,node:string}|null>}
 */
export async function clashGoogleNode(base = 'http://127.0.0.1:9090', secret = '') {
  const r = await curl(['-s', '-m', '5', ...clashHeaders(secret), base.replace(/\/$/, '') + '/proxies'], 8000);
  if (!r.ok) return null;
  let json;
  try {
    json = JSON.parse(r.out);
  } catch {
    return null;
  }
  const proxies = json.proxies || {};
  for (const [name, p] of Object.entries(proxies)) {
    if (/google|谷歌/i.test(name) && p && p.now) {
      return { group: name, node: p.now };
    }
  }
  return null;
}

function clashHeaders(secret) {
  const h = ['-H', 'Content-Type: application/json'];
  if (secret) h.push('-H', `Authorization: Bearer ${secret}`);
  return h;
}

export async function clashGroups(base, secret = '') {
  const r = await curl(['-s', '-m', '8', ...clashHeaders(secret), base.replace(/\/$/, '') + '/proxies']);
  if (!r.ok) throw new Error('连不上 Clash 控制接口');
  const j = JSON.parse(r.out);
  const groups = [];
  for (const [name, v] of Object.entries(j.proxies || {})) {
    if (Array.isArray(v.all) && v.all.length) groups.push({ name, now: v.now, count: v.all.length });
  }
  return groups;
}

export async function clashConfigs(base = 'http://127.0.0.1:9090', secret = '') {
  const r = await curl(['-s', '-m', '5', ...clashHeaders(secret), base.replace(/\/$/, '') + '/configs'], 8000);
  if (!r.ok) return null;
  try {
    const j = JSON.parse(r.out);
    return {
      mixedPort: Number(j['mixed-port'] || j.mixedPort || 0) || null,
      port: Number(j.port || 0) || null,
      socksPort: Number(j['socks-port'] || 0) || null,
      tun: j.tun ? !!j.tun.enable : null,
      mode: j.mode || null,
    };
  } catch {
    return null;
  }
}

export async function clashSwitch(base, group, node, secret = '') {
  const body = JSON.stringify({ name: node });
  const r = await curl([
    '-s', '-m', '8', '-o', 'NUL', '-w', '%{http_code}',
    '-X', 'PUT',
    ...clashHeaders(secret),
    '--data-binary', body,
    `${base.replace(/\/$/, '')}/proxies/${encodeURIComponent(group)}`,
  ]);
  const code = (r.out || '').trim();
  if (!/^2\d\d$/.test(code)) throw new Error(`切换失败（HTTP ${code || '无响应'}，分组或节点名不存在？）`);
}

/* ------------------------------------------------ 本地代理发现（客户端无关） */

const KNOWN_PROXY_PORTS = new Set([
  7890, 7891, 7892, 7893, 7894, 7877, 7878, 1080, 1081, 1086, 1087,
  10808, 10809, 20170, 20171, 20172, 8889, 8080, 8081, 6152, 6153,
  9090, 9091, 9097, 9095, 6170,
]);

/**
 * 列出本机正在监听的 TCP 端口及对应进程
 * 这是「客户端无关」的关键：不管用户用 Clash / V2RayN / sing-box / Shadowrocket，
 * 只要本地有代理端口，就能被发现并测试。
 */
export async function listeningPorts() {
  const net = await execFileP('netstat.exe', ['-ano', '-p', 'tcp'], {
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
    encoding: 'utf8',
  }).catch(() => ({ stdout: '' }));

  const proc = await execFileP('tasklist.exe', ['/FO', 'CSV', '/NH'], {
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
    encoding: 'utf8',
  }).catch(() => ({ stdout: '' }));

  const nameByPid = new Map();
  for (const line of (proc.stdout || '').split(/\r?\n/)) {
    const m = line.match(/^"([^"]+)","(\d+)"/);
    if (m) nameByPid.set(m[2], m[1]);
  }

  const rows = [];
  const seen = new Set();
  for (const line of (net.stdout || '').split(/\r?\n/)) {
    const m = line.match(/^\s*TCP\s+(\S+):(\d+)\s+\S+\s+LISTENING\s+(\d+)/i);
    if (!m) continue;
    const addr = m[1];
    const port = parseInt(m[2], 10);
    const pid = m[3];
    if (addr === '127.0.0.1' || addr === '0.0.0.0' || addr === '[::]' || addr === '[::1]') {
      const key = `${addr}:${port}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const pname = nameByPid.get(pid) || '';
      rows.push({
        addr,
        port,
        pid,
        process: pname,
        known: KNOWN_PROXY_PORTS.has(port),
      });
    }
  }
  rows.sort((a, b) => (b.known - a.known) || a.port - b.port);
  return rows;
}

/** 探测某个地址是不是 Clash 系控制接口（Clash/Mihomo/Clash Verge/sing-box 均兼容） */
export async function probeController(base, secret = '') {
  const url = base.replace(/\/$/, '') + '/version';
  const r = await curl(['-s', '-m', '3', ...clashHeaders(secret), url]);
  if (!r.ok || !r.out.trim()) return null;
  try {
    const j = JSON.parse(r.out);
    if (j.version || j.meta) return { base: base.replace(/\/$/, ''), version: j.version || 'unknown', meta: !!j.meta };
  } catch {}
  return null;
}

/** 在常见端口上自动寻找控制接口 */
export async function findController(extraPorts = [], secret = '') {
  const ports = [...new Set([...extraPorts, 9090, 9091, 9097, 9095, 6170, 9000, 9092])];
  for (const p of ports) {
    const hit = await probeController(`http://127.0.0.1:${p}`, secret);
    if (hit) return hit;
  }
  return null;
}
