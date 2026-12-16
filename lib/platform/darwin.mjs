/**
 * lib/platform/darwin.mjs —— macOS 平台适配
 */
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);

/** 解析 `scutil --proxy` 输出 */
export function parseScutilProxy(stdout) {
  const map = {};
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z0-9]+)\s*:\s*(.+?)\s*$/);
    if (m) map[m[1]] = m[2];
  }
  if (map.HTTPEnable === '1' && map.HTTPProxy && map.HTTPPort) {
    return `http://${map.HTTPProxy}:${map.HTTPPort}`;
  }
  if (map.HTTPSEnable === '1' && map.HTTPSProxy && map.HTTPSPort) {
    return `http://${map.HTTPSProxy}:${map.HTTPSPort}`;
  }
  if (map.SOCKSEnable === '1' && map.SOCKSProxy && map.SOCKSPort) {
    return `socks5://${map.SOCKSProxy}:${map.SOCKSPort}`;
  }
  return null;
}

function envProxy() {
  const raw =
    process.env.https_proxy ||
    process.env.HTTPS_PROXY ||
    process.env.http_proxy ||
    process.env.HTTP_PROXY ||
    process.env.all_proxy ||
    process.env.ALL_PROXY ||
    '';
  const s = raw.trim();
  if (!s) return null;
  return s.includes('://') ? s : 'http://' + s;
}

export async function detectSystemProxy() {
  try {
    const { stdout } = await execFileP('scutil', ['--proxy'], { timeout: 5000, encoding: 'utf8' });
    const p = parseScutilProxy(stdout);
    if (p) return p;
  } catch {
    /* ignore */
  }
  return envProxy();
}

/**
 * 解析 macOS `ifconfig` 活跃 TUN/VPN 网卡。
 * macOS 自带若干仅含 fe80:: 的 utun（用于 iCloud / Back to My Mac），
 * 仅当 utun/tun/wg 带有 IPv4（如 198.18.x.x FakeIP、100.64.x.x Tailscale、172.16.x.x WARP 等）时认定为活跃 VPN/TUN。
 */
export function parseDarwinIfconfig(stdout, matchTunBrand) {
  const blocks = String(stdout || '').split(/\r?\n(?=[a-zA-Z0-9]+:\s)/);
  let fallback = null;
  for (const b of blocks) {
    const head = b.match(/^([a-zA-Z0-9]+):\s+flags=\d+<([^>]+)>/);
    if (!head) continue;
    const iface = head[1];
    const flags = head[2];
    if (!/\bUP\b/.test(flags) || !/\bRUNNING\b/.test(flags)) continue;
    if (!/^(utun|tun|tap|wg|ppp|ipsec)/i.test(iface)) continue;
    const ipv4 = b.match(/\binet\s+(\d+\.\d+\.\d+\.\d+)/);
    if (!ipv4) continue;
    const ip = ipv4[1];
    let brand = matchTunBrand(iface);
    if (ip.startsWith('198.18.') || ip.startsWith('198.19.')) {
      brand = '代理 TUN (Fake-IP)';
    } else if (/^100\.(6[4-9]|[7-9]\d|1[0-1]\d|12[0-7])\./.test(ip)) {
      brand = 'Tailscale / CGNAT VPN';
    } else if (ip.startsWith('172.16.0.')) {
      brand = 'Cloudflare WARP / TUN';
    } else if (!brand) {
      brand = 'TUN 虚拟网卡';
    }
    const item = { active: true, brand, adapter: `${iface} (${ip})` };
    if (brand !== 'TUN 虚拟网卡') return item;
    if (!fallback) fallback = item;
  }
  return fallback || { active: false, brand: null, adapter: null };
}

export async function detectTun(matchTunBrand) {
  try {
    const { stdout } = await execFileP('ifconfig', [], { timeout: 6000, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
    return parseDarwinIfconfig(stdout, matchTunBrand);
  } catch {
    return { active: false, brand: null, adapter: null };
  }
}

/** 解析 `lsof -nP -iTCP -sTCP:LISTEN` */
export function parseLsofPorts(stdout, KNOWN_PROXY_PORTS) {
  const rows = [];
  const seen = new Set();
  for (const line of String(stdout || '').split(/\r?\n/).slice(1)) {
    // 示例: mihomo 1234 user 12u IPv4 0x... 0t0 TCP 127.0.0.1:7890 (LISTEN)
    const m = line.match(/^(\S+)\s+(\d+)\s+\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+TCP\s+(\S+):(\d+)\s+\(LISTEN\)/i);
    if (!m) continue;
    const pname = m[1];
    const pid = m[2];
    let addr = m[3];
    const port = parseInt(m[4], 10);
    if (addr === '*') addr = '0.0.0.0';
    if (addr === '127.0.0.1' || addr === '0.0.0.0' || addr === '[::]' || addr === '[::1]') {
      const key = `${addr}:${port}`;
      if (seen.has(key)) continue;
      seen.add(key);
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

export async function listeningPorts(KNOWN_PROXY_PORTS) {
  try {
    const { stdout } = await execFileP('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN'], {
      timeout: 8000,
      maxBuffer: 16 * 1024 * 1024,
      encoding: 'utf8',
    });
    return parseLsofPorts(stdout, KNOWN_PROXY_PORTS);
  } catch {
    return [];
  }
}

export async function listProcesses() {
  try {
    const { stdout } = await execFileP('ps', ['-axo', 'pid=,comm='], {
      timeout: 8000,
      maxBuffer: 16 * 1024 * 1024,
      encoding: 'utf8',
    });
    const out = [];
    for (const line of (stdout || '').split(/\r?\n/)) {
      const m = line.trim().match(/^(\d+)\s+(.+)$/);
      if (!m) continue;
      const fullPath = m[2].trim();
      out.push({
        Id: parseInt(m[1], 10),
        ProcessName: path.basename(fullPath),
        Path: fullPath,
      });
    }
    return out;
  } catch {
    return [];
  }
}

export function appConfigRoots() {
  const home = os.homedir();
  return [
    path.join(home, '.config'),
    path.join(home, 'Library', 'Application Support'),
    path.join(home, 'Library', 'Preferences'),
    path.join(home, 'Library', 'Mobile Documents'),
  ];
}

export function isSystemNoiseProcess(name) {
  return /^(ControlCe|rapportd|AirPlayXP|mDNSRespo|launchd|sharingd)$/i.test(name || '');
}
