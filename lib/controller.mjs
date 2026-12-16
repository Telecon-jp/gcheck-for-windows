/**
 * lib/controller.mjs —— 统一代理控制接口适配层
 * 支持：
 *   1. Clash 系（Clash / Mihomo / Clash Verge / FlClash / sing-box clash_api）
 *   2. Surge HTTP API（macOS / iOS Surge，GET /v1/policy_groups + POST /v1/policy_groups/select）
 */
import * as P from './probe.mjs';
import * as plat from './platform/index.mjs';

function cleanBase(base) {
  return String(base || '').trim().replace(/\/+$/, '');
}

function clashHeaders(secret) {
  const h = ['-H', 'Content-Type: application/json'];
  if (secret) h.push('-H', `Authorization: Bearer ${secret}`);
  return h;
}

function surgeHeaders(secret) {
  const h = ['-H', 'Content-Type: application/json'];
  if (secret) h.push('-H', `X-Key: ${secret}`);
  return h;
}

/* ------------------------------------------------ 探测控制接口 */

export async function probeClashController(base, secret = '') {
  const b = cleanBase(base);
  const r = await P.curl(['-s', '--connect-timeout', '1', '-m', '2', ...clashHeaders(secret), `${b}/version`], 3500);
  if (!r.ok || !r.out.trim()) return null;
  try {
    const j = JSON.parse(r.out);
    if (j.version || j.meta) {
      return { type: 'clash', base: b, version: j.version || 'unknown', meta: !!j.meta };
    }
  } catch { /* ignore */ }
  return null;
}

export async function probeSurgeController(base, secret = '') {
  const b = cleanBase(base);
  const r = await P.curl(['-s', '--connect-timeout', '1', '-m', '2', ...surgeHeaders(secret), `${b}/v1/environment`], 3500);
  if (!r.ok || !r.out.trim()) return null;
  try {
    const j = JSON.parse(r.out);
    if (j.system || j.deviceName || j.build || j.error?.includes?.('X-Key')) {
      return {
        type: 'surge',
        base: b,
        version: j.system ? `Surge (${j.system})` : 'Surge HTTP API',
        meta: false,
      };
    }
  } catch { /* ignore */ }
  return null;
}

export async function probeController(base, secret = '', type = 'auto') {
  if (type === 'surge') return probeSurgeController(base, secret);
  if (type === 'clash') return probeClashController(base, secret);
  return (await probeClashController(base, secret)) || (await probeSurgeController(base, secret));
}

export async function findController(extraPorts = [], secret = '') {
  const clashPorts = [...new Set([...extraPorts, 9090, 9091, 9097, 9095, 9000, 9092, 9099])];
  const clashHits = await Promise.all(
    clashPorts.map((p) => probeClashController(`http://127.0.0.1:${p}`, secret)),
  );
  const firstClash = clashHits.find(Boolean);
  if (firstClash) return firstClash;

  const surgePorts = [...new Set([...extraPorts, 6171, 6166, 6170])];
  const surgeHits = await Promise.all(
    surgePorts.map((p) => probeSurgeController(`http://127.0.0.1:${p}`, secret)),
  );
  return surgeHits.find(Boolean) || null;
}

/* ------------------------------------------------ Clash 具体实现 */

export async function clashConfigs(base = 'http://127.0.0.1:9090', secret = '') {
  const r = await P.curl(['-s', '-m', '5', ...clashHeaders(secret), `${cleanBase(base)}/configs`], 8000);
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

export async function clashGroupsRaw(base, secret = '') {
  const r = await P.curl(['-s', '-m', '8', ...clashHeaders(secret), `${cleanBase(base)}/proxies`], 10000);
  if (!r.ok) throw new Error('连不上 Clash 控制接口');
  let j;
  try {
    j = JSON.parse(r.out);
  } catch {
    throw new Error('控制接口返回非 JSON（请检查端口或密钥 secret）');
  }
  if (j.message && !j.proxies) throw new Error(`控制接口拒绝：${j.message}`);
  const groups = [];
  for (const [name, v] of Object.entries(j.proxies || {})) {
    if (Array.isArray(v.all) && v.all.length) {
      groups.push({ name, now: v.now || '', count: v.all.length, all: v.all });
    }
  }
  return groups;
}

export async function clashSwitch(base, group, node, secret = '') {
  const body = JSON.stringify({ name: node });
  const r = await P.curl([
    '-s', '-m', '8', '-o', plat.nullDev, '-w', '%{http_code}',
    '-X', 'PUT',
    ...clashHeaders(secret),
    '--data-binary', body,
    `${cleanBase(base)}/proxies/${encodeURIComponent(group)}`,
  ], 10000);
  const code = (r.out || '').trim();
  if (!/^2\d\d$/.test(code)) {
    throw new Error(`切换失败（HTTP ${code || '无响应'}，分组或节点名不存在？）`);
  }
}

/* ------------------------------------------------ Surge 具体实现 */

/** 解析 Surge `/v1/policy_groups` 响应 */
export function parseSurgePolicyGroups(json) {
  const groups = [];
  for (const [name, arr] of Object.entries(json || {})) {
    if (!Array.isArray(arr) || !arr.length) continue;
    const all = arr.map((item) => (typeof item === 'string' ? item : item?.name)).filter(Boolean);
    if (all.length) {
      groups.push({ name, now: '', count: all.length, all });
    }
  }
  return groups;
}

export async function surgeGroupNow(base, group, secret = '') {
  const url = `${cleanBase(base)}/v1/policy_groups/select?group_name=${encodeURIComponent(group)}`;
  const r = await P.curl(['-s', '-m', '6', ...surgeHeaders(secret), url], 8000);
  if (!r.ok) return '';
  try {
    const j = JSON.parse(r.out);
    return j.policy || '';
  } catch {
    return '';
  }
}

export async function surgeGroupsRaw(base, secret = '') {
  const r = await P.curl(['-s', '-m', '8', ...surgeHeaders(secret), `${cleanBase(base)}/v1/policy_groups`], 10000);
  if (!r.ok) throw new Error('连不上 Surge HTTP API');
  let j;
  try {
    j = JSON.parse(r.out);
  } catch {
    throw new Error('Surge HTTP API 返回非 JSON（请检查端口或 X-Key）');
  }
  if (j.error) throw new Error(`Surge HTTP API 错误：${j.error}`);
  const groups = parseSurgePolicyGroups(j);
  // 并发补齐前 25 个分组的当前选中项
  await Promise.all(
    groups.slice(0, 25).map(async (g) => {
      g.now = await surgeGroupNow(base, g.name, secret);
    }),
  );
  return groups;
}

export async function surgeSwitch(base, group, node, secret = '') {
  const body = JSON.stringify({ group_name: group, policy: node });
  const r = await P.curl([
    '-s', '-m', '8', '-o', plat.nullDev, '-w', '%{http_code}',
    '-X', 'POST',
    ...surgeHeaders(secret),
    '--data-binary', body,
    `${cleanBase(base)}/v1/policy_groups/select`,
  ], 10000);
  const code = (r.out || '').trim();
  if (!/^2\d\d$/.test(code)) {
    throw new Error(`Surge 切换失败（HTTP ${code || '无响应'}，请确认是 select 类型策略组）`);
  }
}

/* ------------------------------------------------ 统一对外接口 */

export async function listGroups(base, secret = '', type = 'auto') {
  let detected = type;
  if (detected === 'auto') {
    const hit = await probeController(base, secret, 'auto');
    detected = hit ? hit.type : 'clash';
  }
  if (detected === 'surge') {
    const groups = await surgeGroupsRaw(base, secret);
    return { type: 'surge', groups, configs: { mixedPort: 6152, mode: 'Surge' } };
  }
  const [groups, configs] = await Promise.all([
    clashGroupsRaw(base, secret),
    clashConfigs(base, secret),
  ]);
  return { type: 'clash', groups, configs };
}

export async function switchNode(base, group, node, secret = '', type = 'clash') {
  if (type === 'surge') return surgeSwitch(base, group, node, secret);
  return clashSwitch(base, group, node, secret);
}

/**
 * 识别各 AI 平台在代理规则里对应的策略组和当前节点（Google / Claude / ChatGPT）
 */
export async function detectPlatformPaths(base = 'http://127.0.0.1:9090', secret = '', type = 'auto') {
  try {
    const { groups } = await listGroups(base, secret, type);
    const pick = (re) => {
      const g = groups.find((x) => re.test(x.name) && x.now);
      return g ? { group: g.name, node: g.now } : null;
    };
    const google = pick(/google|谷歌|gemini/i);
    const claude = pick(/claude|anthropic|ai|人工智能|aigc/i);
    const chatgpt = pick(/openai|chatgpt|gpt|ai|人工智能|aigc/i);
    if (!google && !claude && !chatgpt) return null;
    return { google, claude, chatgpt };
  } catch {
    return null;
  }
}
