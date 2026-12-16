/**
 * lib/probe.mjs —— 跨平台探测引擎
 * 包含：
 *   1. 通用检测（出口 IP、IP 类型/机房识别、IPv6 双栈泄漏、DNS 泄漏、时区基准）
 *   2. 平台专门检测（Google 视角、YouTube 送中、Gemini、Claude、ChatGPT、分流分叉/IP漂移）
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import * as plat from './platform/index.mjs';

const execFileP = promisify(execFile);

export const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

/** 明确的 AI 服务受限地区（ISO 3166-1 alpha-2） */
export const RESTRICTED_AI_REGIONS = new Set([
  'CN', 'HK', 'MO', 'RU', 'BY', 'KP', 'IR', 'SY', 'CU',
]);

export async function curl(args, timeoutMs = 60000) {
  try {
    const { stdout } = await execFileP(plat.curlBin, args, {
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
  const blocks = String(raw || '').split(/\r?\n\r?\n/).filter((b) => /^HTTP\//i.test(b.trim()));
  const last = blocks.length ? blocks[blocks.length - 1] : String(raw || '');
  const code = (last.match(/^HTTP\/[\d.]+\s+(\d{3})/m) || [])[1] || '';
  const loc = (last.match(/^location:\s*(.+)$/im) || [])[1] || '';
  const cfMitigated = (last.match(/^cf-mitigated:\s*(.+)$/im) || [])[1] || '';
  return { code, location: loc.trim(), cfMitigated: cfMitigated.trim() };
}

/** 解析 Cloudflare `/cdn-cgi/trace` 纯文本 key=value */
export function parseCfTrace(raw) {
  const kv = {};
  for (const line of String(raw || '').split(/\r?\n/)) {
    const idx = line.indexOf('=');
    if (idx > 0) {
      kv[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
    }
  }
  if (!kv.ip && !kv.loc) return null;
  return {
    ip: kv.ip || null,
    loc: kv.loc || null,
    colo: kv.colo || null,
    warp: kv.warp || null,
    tls: kv.tls || null,
    http: kv.http || null,
  };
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

/* ------------------------------------------------ 通用检测（IP / IP类型 / IPv6 / DNS） */

export async function probeIp(proxy) {
  const px = proxy ? ['-x', proxy] : [];
  const r = await curl(['-s', ...px, '-m', '20', 'https://ipinfo.io/json'], 25000);
  if (!r.ok) return { ip: null, err: r.err || '请求失败' };
  try {
    const j = JSON.parse(r.out);
    return {
      ip: j.ip || null,
      city: j.city || '',
      region: j.region || '',
      country: j.country || '',
      org: j.org || '',
      loc: j.loc || '',
      timezone: j.timezone || '',
    };
  } catch {
    return { ip: null, err: '返回不是 JSON（可能被拦截）' };
  }
}

/**
 * IP 类型与纯净度（机房 vs 住宅 / 代理池）
 * 使用免 Key 的 ip-api.com（免费版限 45次/分，因此仅单次体检默认开启，批量遍历默认跳过）
 */
export async function probeIpQuality(proxy) {
  const px = proxy ? ['-x', proxy] : [];
  const url = 'http://ip-api.com/json/?fields=status,message,countryCode,isp,org,as,mobile,proxy,hosting,query';
  const r = await curl(['-s', ...px, '-m', '12', url], 15000);
  if (!r.ok) return { ok: false, err: r.err || '请求失败' };
  try {
    const j = JSON.parse(r.out);
    if (j.status !== 'success') return { ok: false, err: j.message || '接口限流或失败' };
    let kind = 'residential';
    let label = '住宅 / 商宽 ISP';
    let risk = 'low';
    if (j.proxy) {
      kind = 'proxy';
      label = '已知代理 / VPN 出口';
      risk = 'high';
    } else if (j.hosting) {
      kind = 'datacenter';
      label = '机房 / 数据中心 IP';
      risk = 'medium';
    } else if (j.mobile) {
      kind = 'mobile';
      label = '移动蜂窝网络';
      risk = 'low';
    }
    return {
      ok: true,
      ip: j.query || null,
      country: j.countryCode || '',
      isp: j.isp || '',
      org: j.org || '',
      asn: j.as || '',
      hosting: !!j.hosting,
      proxy: !!j.proxy,
      mobile: !!j.mobile,
      kind,
      label,
      risk,
    };
  } catch {
    return { ok: false, err: '返回解析失败' };
  }
}

/**
 * IPv6 双栈泄漏检测：分别用 curl -4 和 curl -6 探测 Cloudflare trace
 * 专门抓「IPv4 走海外代理，但 IPv6 走国内宽带直连（双栈送中）」
 */
export async function probeIpv6Leak(proxy) {
  const px = proxy ? ['-x', proxy] : [];
  const traceUrl = 'https://www.cloudflare.com/cdn-cgi/trace';
  const [r4, r6] = await Promise.all([
    curl(['-4', '-s', ...px, '-m', '8', traceUrl], 12000),
    curl(['-6', '-s', ...px, '-m', '6', traceUrl], 10000),
  ]);
  const v4 = r4.ok ? parseCfTrace(r4.out) : null;
  const v6 = r6.ok ? parseCfTrace(r6.out) : null;

  if (!v6) {
    return {
      ok: true,
      v4,
      v6: null,
      leak: false,
      status: 'pass',
      verdict: '无 IPv6 通道（不会发生 IPv6 泄漏）',
    };
  }

  const v4Loc = v4?.loc || '';
  const v6Loc = v6.loc || '';
  if (v6Loc === 'CN') {
    return {
      ok: true,
      v4,
      v6,
      leak: true,
      status: 'fail',
      verdict: `严重泄漏：IPv6 暴露为中国大陆 (${v6.ip})，访问 Google/AI 会被双栈送中`,
    };
  }
  if (v4Loc && v6Loc && v4Loc !== v6Loc) {
    return {
      ok: true,
      v4,
      v6,
      leak: true,
      status: 'warn',
      verdict: `双栈地区不一致：IPv4 在 ${v4Loc}，IPv6 在 ${v6Loc} (${v6.ip})`,
    };
  }
  return {
    ok: true,
    v4,
    v6,
    leak: false,
    status: 'pass',
    verdict: `双栈一致（IPv6 位于 ${v6Loc || '未知'}，未见泄漏）`,
  };
}

/**
 * DNS 泄漏检测：通过 edns.ip-api.com 检查递归 DNS 出口位置
 * 注意：该接口要求 32 位小写字母/数字随机子域名，否则返回 404
 */
export async function probeDnsLeak(proxy, exitCountry = '') {
  const px = proxy ? ['-x', proxy] : [];
  const rand = randomBytes(16).toString('hex');
  const r = await curl(['-s', ...px, '-m', '10', `http://${rand}.edns.ip-api.com/json`], 13000);
  if (!r.ok) return { ok: false, status: 'skip', err: r.err || 'DNS 探测超时' };
  try {
    const j = JSON.parse(r.out);
    const dns = j.dns || {};
    const dnsIp = dns.ip || '';
    const dnsGeo = dns.geo || '';
    if (!dnsIp && !dnsGeo) {
      return { ok: false, status: 'skip', err: 'DNS 接口未返回解析节点信息' };
    }
    const isCn = /\bChina\b|中国/i.test(dnsGeo) && !/Hong Kong|Macau|Taiwan/i.test(dnsGeo);
    const isHk = /\bHong Kong\b|香港/i.test(dnsGeo);
    if (isCn && exitCountry && exitCountry !== 'CN') {
      return {
        ok: true,
        ip: dnsIp,
        geo: dnsGeo,
        leak: true,
        status: 'fail',
        verdict: `疑似 DNS 泄漏：出口在 ${exitCountry}，但 DNS 解析落在中国大陆 (${dnsGeo})`,
      };
    }
    if (isHk && exitCountry && !['HK', 'CN', 'MO'].includes(exitCountry)) {
      return {
        ok: true,
        ip: dnsIp,
        geo: dnsGeo,
        leak: false,
        status: 'warn',
        verdict: `DNS 出口在香港 (${dnsGeo})，与代理出口 (${exitCountry}) 跨区`,
      };
    }
    return {
      ok: true,
      ip: dnsIp,
      geo: dnsGeo,
      leak: false,
      status: 'pass',
      verdict: dnsGeo ? `DNS 出口：${dnsGeo} (${dnsIp})` : `DNS IP：${dnsIp}`,
    };
  } catch {
    return { ok: false, status: 'skip', err: 'DNS 接口返回格式异常' };
  }
}

/* ------------------------------------------------ 平台专门检测 */

export async function probeGoogle(proxy, samples = 3) {
  const px = proxy ? ['-x', proxy] : [];
  const out = [];
  for (let i = 0; i < samples; i++) {
    const r = await curl([
      '-s', ...px, '-m', '20',
      '-o', plat.nullDev, '-D', '-',
      '-A', UA,
      'https://www.google.com/',
    ], 25000);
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
  let status = 'fail';
  if (hk + cn > 0 && hk + cn >= us) {
    guess = hk >= cn ? '香港/中国' : '中国';
    status = 'warn';
  } else if (hk + cn > 0) {
    guess = '抖动（偶发跳香港）';
    status = 'warn';
  } else if (us > 0) {
    guess = '全球（未被重定向）';
    status = 'pass';
  }

  return { hk: hk + cn, us, failed, total: samples, guess, status, samples: out };
}

/**
 * YouTube Premium 送中专项检测
 * YouTube 页面内嵌的 INNERTUBE_CONTEXT_GL 字段能精确暴露 Google 对该 IP 判定的真实国家码（比 google.com 302 更灵敏）
 */
export function parseYoutubePremiumHtml(body, code) {
  const glMatch = String(body || '').match(/"INNERTUBE_CONTEXT_GL"\s*:\s*"([A-Z]{2})"/);
  const gl = glMatch ? glMatch[1] : null;
  const unavailable = /YouTube Premium is not available in your country|not available in your country|尚未推出|未在您所在的国家/i.test(body || '');
  let status = 'pass';
  let verdict = gl ? `正常（识别地区 ${gl}）` : '可访问';
  if (gl === 'CN' || unavailable) {
    status = 'warn';
    verdict = gl === 'CN' ? '已被 Google 送中（识别为 CN）' : '所在地区不支持 YouTube Premium（疑似送中）';
  } else if (!code || !/^2\d\d|3\d\d$/.test(String(code))) {
    status = 'fail';
    verdict = `异常（HTTP ${code || '无响应'}）`;
  }
  return { gl, unavailable, status, verdict };
}

export async function probeYoutube(proxy) {
  const px = proxy ? ['-x', proxy] : [];
  const r = await curl([
    '-s', '-L', '--max-redirs', '3', ...px, '-m', '20',
    '-A', UA,
    '-H', 'Accept-Language: en-US,en;q=0.9',
    '-w', '\n__META__%{http_code} %{time_total}',
    'https://www.youtube.com/premium',
  ], 25000);
  if (!r.ok) return { ok: false, status: 'fail', err: r.err || '请求失败' };
  const idx = r.out.lastIndexOf('__META__');
  const body = idx >= 0 ? r.out.slice(0, idx) : r.out;
  const meta = idx >= 0 ? r.out.slice(idx + 8).trim().split(' ') : ['', ''];
  const code = meta[0] || '';
  const parsed = parseYoutubePremiumHtml(body, code);
  return {
    ok: true,
    code,
    time: parseFloat(meta[1] || '0'),
    ...parsed,
  };
}

export async function probeGemini(proxy) {
  const px = proxy ? ['-x', proxy] : [];
  const r = await curl([
    '-s', ...px, '-m', '35',
    '-A', UA,
    '-w', '\n__META__%{http_code} %{time_total}',
    'https://gemini.google.com/app',
  ], 40000);
  if (!r.ok) return { ok: false, status: 'fail', err: r.err || '请求失败' };
  const idx = r.out.lastIndexOf('__META__');
  const body = idx >= 0 ? r.out.slice(0, idx) : r.out;
  const meta = idx >= 0 ? r.out.slice(idx + 8).trim().split(' ') : ['', ''];
  const code = meta[0] || '';
  const blocked = /not available in your country|isn't available|not supported in your|Gemini isn't available/i.test(body);
  const status = blocked ? 'warn' : code === '200' ? 'pass' : 'fail';
  return { ok: true, code, time: parseFloat(meta[1] || '0'), bytes: body.length, blocked, status };
}

/**
 * 通用 Cloudflare 平台视角检测（Claude / ChatGPT 共用）
 * 1. 先走极轻量 `/cdn-cgi/trace`（零风控，拿真实出口 IP、loc 地区码、WARP 状态）
 * 2. 若 checkPage=true，再探测入口页状态码与 CF Challenge / 地区拦截特征
 */
export async function probeCfAiPlatform(proxy, cfg) {
  const { name, traceUrl, pageUrl, checkPage = true } = cfg;
  const px = proxy ? ['-x', proxy] : [];

  const traceR = await curl(['-s', ...px, '-m', '15', '-A', UA, traceUrl], 18000);
  const trace = traceR.ok ? parseCfTrace(traceR.out) : null;

  let page = null;
  if (checkPage && pageUrl) {
    const pr = await curl([
      '-s', ...px, '-m', '18',
      '-D', '-',
      '-A', UA,
      '-w', '\n__META__%{http_code} %{time_total}',
      pageUrl,
    ], 22000);
    if (pr.ok) {
      const idx = pr.out.lastIndexOf('__META__');
      const full = idx >= 0 ? pr.out.slice(0, idx) : pr.out;
      const meta = idx >= 0 ? pr.out.slice(idx + 8).trim().split(' ') : ['', ''];
      const splitIdx = full.search(/\r?\n\r?\n/);
      const headersRaw = splitIdx >= 0 ? full.slice(0, splitIdx) : full;
      const body = splitIdx >= 0 ? full.slice(splitIdx + 4) : '';
      const head = parseHead(headersRaw);
      const code = meta[0] || head.code || '';
      const cfChallenge =
        /challenge/i.test(head.cfMitigated) ||
        /Just a moment|cf-browser-verification|Enable JavaScript and cookies to continue/i.test(body);
      const regionBlocked =
        /App unavailable|not available in your country|unsupported_country|access denied|region is not supported/i.test(body);
      page = {
        ok: true,
        code,
        time: parseFloat(meta[1] || '0'),
        cfChallenge,
        regionBlocked,
        location: head.location || '',
      };
    } else {
      page = { ok: false, err: pr.err || '页面探测失败' };
    }
  }

  if (!trace && (!page || !page.ok)) {
    return {
      ok: false,
      name,
      status: 'fail',
      verdict: '无法连接或超时',
      trace: null,
      page,
    };
  }

  const loc = trace?.loc || null;
  let status = 'pass';
  let verdict = loc ? `支持地区 (${loc})` : '可访问';

  if (loc && RESTRICTED_AI_REGIONS.has(loc)) {
    status = 'fail';
    verdict = `受限地区 (${loc}) · 登录封号/拦截高危`;
  } else if (page?.regionBlocked) {
    status = 'fail';
    verdict = `页面提示地区不可用${loc ? ` (${loc})` : ''}`;
  } else if (page?.cfChallenge) {
    // curl 缺乏浏览器 TLS 指纹/JS 极易触发 CF 常规人机验证盾，只要地区正常就不应误判为节点故障
    status = 'pass';
    verdict = `地区正常 (${loc || '?'}) · 入口有 CF 验证盾（浏览器过盾即可）`;
  } else if (page?.code === '403') {
    status = 'warn';
    verdict = `硬拦截 HTTP 403${loc ? ` (${loc})` : ''}（可能 IP 被拉黑）`;
  } else if (page && page.ok && !/^(2\d\d|3\d\d)$/.test(page.code)) {
    status = 'warn';
    verdict = `入口异常 HTTP ${page.code}${loc ? ` (${loc})` : ''}`;
  } else if (loc) {
    verdict = `地区正常 (${loc})${page?.ok ? ` · HTTP ${page.code}` : ''}`;
  }

  return {
    ok: true,
    name,
    loc,
    ip: trace?.ip || null,
    colo: trace?.colo || null,
    warp: trace?.warp || null,
    status,
    verdict,
    trace,
    page,
  };
}

export function probeClaude(proxy, checkPage = true) {
  return probeCfAiPlatform(proxy, {
    name: 'Claude',
    traceUrl: 'https://claude.ai/cdn-cgi/trace',
    pageUrl: 'https://claude.ai/login',
    checkPage,
  });
}

export function probeChatgpt(proxy, checkPage = true) {
  return probeCfAiPlatform(proxy, {
    name: 'ChatGPT',
    traceUrl: 'https://chatgpt.com/cdn-cgi/trace',
    pageUrl: 'https://chatgpt.com/',
    checkPage,
  });
}

/**
 * 分流分叉 & 多出口漂移分析
 * 比对 ipinfo / Claude / ChatGPT 看到的实际出口 IP 与国家代码
 */
export function analyzeRouteSplit({ ip, claude, chatgpt }) {
  const points = [];
  if (ip?.ip) points.push({ name: 'IP库', ip: ip.ip, loc: ip.country || '' });
  if (claude?.ip) points.push({ name: 'Claude', ip: claude.ip, loc: claude.loc || '' });
  if (chatgpt?.ip) points.push({ name: 'ChatGPT', ip: chatgpt.ip, loc: chatgpt.loc || '' });

  if (points.length < 2) {
    return { checked: false, diverged: false, multiIp: false, points, verdict: '' };
  }

  const locs = [...new Set(points.map((p) => p.loc).filter(Boolean))];
  const ips = [...new Set(points.map((p) => p.ip).filter(Boolean))];

  if (locs.length > 1) {
    return {
      checked: true,
      diverged: true,
      multiIp: ips.length > 1,
      points,
      status: 'warn',
      verdict: `跨区分流分叉：${points.map((p) => `${p.name}=${p.loc || '?'}`).join(' / ')}（易触发 AI 风控或降智）`,
    };
  }
  if (ips.length > 1) {
    return {
      checked: true,
      diverged: false,
      multiIp: true,
      points,
      status: 'warn',
      verdict: `同区多出口 IP（${ips.length} 个不同出口 IP，可能走不同策略组或动态负载均衡池）`,
    };
  }
  return {
    checked: true,
    diverged: false,
    multiIp: false,
    points,
    status: 'pass',
    verdict: `出口一致（${locs[0] || '?'} · ${ips[0]}）`,
  };
}

/* ------------------------------------------------ 综合体检 */

/**
 * 综合体检（通用检测 + 平台专门检测）
 * @param {string} proxy  代理地址，空串=直连/TUN
 * @param {{
 *   samples?: number,
 *   gemini?: boolean,
 *   youtube?: boolean,
 *   claude?: boolean,
 *   chatgpt?: boolean,
 *   deepPage?: boolean,
 *   ipQuality?: boolean,
 *   ipv6?: boolean,
 *   dns?: boolean,
 *   label?: string,
 * }} opts
 */
export async function checkOne(proxy, opts = {}) {
  const samples = opts.samples ?? 3;
  const wantGemini = opts.gemini ?? true;
  const wantYoutube = opts.youtube ?? true;
  const wantClaude = opts.claude ?? true;
  const wantChatgpt = opts.chatgpt ?? true;
  const deepPage = opts.deepPage ?? true;
  const wantIpQuality = opts.ipQuality ?? false;
  const wantIpv6 = opts.ipv6 ?? false;
  const wantDns = opts.dns ?? false;
  const t0 = Date.now();

  const [ip, ipQuality, google, youtube, gemini, claude, chatgpt, ipv6] = await Promise.all([
    probeIp(proxy),
    wantIpQuality ? probeIpQuality(proxy) : Promise.resolve({ skipped: true }),
    probeGoogle(proxy, samples),
    wantYoutube ? probeYoutube(proxy) : Promise.resolve({ skipped: true, status: 'skip' }),
    wantGemini ? probeGemini(proxy) : Promise.resolve({ ok: false, skipped: true, status: 'skip' }),
    wantClaude ? probeClaude(proxy, deepPage) : Promise.resolve({ skipped: true, status: 'skip' }),
    wantChatgpt ? probeChatgpt(proxy, deepPage) : Promise.resolve({ skipped: true, status: 'skip' }),
    wantIpv6 ? probeIpv6Leak(proxy) : Promise.resolve({ skipped: true, status: 'skip' }),
  ]);

  const dns = wantDns ? await probeDnsLeak(proxy, ip.country || '') : { skipped: true, status: 'skip' };

  const split = analyzeRouteSplit({
    ip,
    claude: claude.skipped ? null : claude,
    chatgpt: chatgpt.skipped ? null : chatgpt,
  });

  const elapsed = (Date.now() - t0) / 1000;
  const ipCountry = ip.country || '未知';
  const googleSay = google.guess || '未能判定';

  // 汇总综合等级与一句清晰结论
  const issues = [];
  let level = 'pass';

  if (google.hk > 0) {
    level = 'warn';
    issues.push(ipCountry === 'US' ? `Google 判为${googleSay}（IP库为美国）` : `Google 判为${googleSay}`);
  } else if (google.us === 0) {
    level = 'fail';
    issues.push('Google 探测失败');
  }

  if (!youtube.skipped && youtube.status === 'warn') {
    if (level === 'pass') level = 'warn';
    issues.push('YouTube 疑似送中');
  }
  if (!claude.skipped && (claude.status === 'fail' || claude.status === 'warn')) {
    if (level === 'pass') level = claude.status === 'fail' ? 'warn' : 'warn';
    issues.push(`Claude ${claude.status === 'fail' ? '受限' : '拦截'}`);
  }
  if (!chatgpt.skipped && (chatgpt.status === 'fail' || chatgpt.status === 'warn')) {
    if (level === 'pass') level = 'warn';
    issues.push(`ChatGPT ${chatgpt.status === 'fail' ? '受限' : '拦截'}`);
  }
  if (split.diverged) {
    if (level === 'pass') level = 'warn';
    issues.push('多平台分流跨区分叉');
  }
  if (!ipv6.skipped && ipv6.leak) {
    if (level === 'pass') level = 'warn';
    issues.push('IPv6 泄漏');
  }
  if (!dns.skipped && dns.leak) {
    if (level === 'pass') level = 'warn';
    issues.push('DNS 泄漏');
  }

  let verdict;
  if (level === 'fail') {
    verdict = '探测失败（节点不通或超时）';
  } else if (issues.length) {
    verdict = issues.join(' · ');
  } else {
    verdict = '所测平台视角均正常';
    if (gemini.ok && gemini.code === '200' && !gemini.blocked) {
      verdict += ' · Gemini 匿名页可访问';
    }
  }

  return {
    label: opts.label || proxy || '直连',
    proxy,
    ip: ip.ip ? ip : { ...ip, ip: null },
    ipQuality,
    ipv6,
    dns,
    google,
    youtube,
    gemini,
    claude,
    chatgpt,
    split,
    ipCountry,
    googleSay,
    level,
    verdict,
    elapsed,
    ts: Date.now(),
  };
}

/** 轻量独立通用环境与隐形泄漏体检（IP/类型/时区基准/IPv6/DNS） */
export async function checkEnvLeaks(proxy) {
  const t0 = Date.now();
  const [ip, ipQuality, ipv6] = await Promise.all([
    probeIp(proxy),
    probeIpQuality(proxy),
    probeIpv6Leak(proxy),
  ]);
  const dns = await probeDnsLeak(proxy, ip.country || '');
  return {
    proxy,
    ip: ip.ip ? ip : { ...ip, ip: null },
    ipQuality,
    ipv6,
    dns,
    elapsed: (Date.now() - t0) / 1000,
    ts: Date.now(),
  };
}

/* ------------------------------------------------ 平台能力透出（向后兼容） */

export function detectSystemProxy() {
  return plat.detectSystemProxy();
}

export function detectTun() {
  return plat.detectTun();
}

export function listeningPorts() {
  return plat.listeningPorts();
}
