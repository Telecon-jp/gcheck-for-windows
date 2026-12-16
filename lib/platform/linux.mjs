/**
 * lib/platform/linux.mjs —— Linux / Android(Termux) 平台适配
 */
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { parseLsofPorts } from './darwin.mjs';

const execFileP = promisify(execFile);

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
  const fromEnv = envProxy();
  if (fromEnv) return fromEnv;

  // GNOME 桌面代理回退
  try {
    const mode = await execFileP('gsettings', ['get', 'org.gnome.system.proxy', 'mode'], {
      timeout: 3000,
      encoding: 'utf8',
    });
    if (!/manual/.test(mode.stdout || '')) return null;
    const [hostR, portR] = await Promise.all([
      execFileP('gsettings', ['get', 'org.gnome.system.proxy.http', 'host'], { timeout: 3000, encoding: 'utf8' }),
      execFileP('gsettings', ['get', 'org.gnome.system.proxy.http', 'port'], { timeout: 3000, encoding: 'utf8' }),
    ]);
    const host = (hostR.stdout || '').trim().replace(/^'|'$/g, '');
    const port = parseInt((portR.stdout || '').trim(), 10);
    if (host && port > 0) return `http://${host}:${port}`;
  } catch {
    /* 无桌面或无 gsettings */
  }
  return null;
}

/** 解析 `ip -o link show up` 输出 */
export function parseLinuxIpLink(stdout, matchTunBrand) {
  let fallback = null;
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const m = line.match(/^\d+:\s+([^:@]+)[@:].*<([^>]+)>/);
    if (!m) continue;
    const iface = m[1].trim();
    const flags = m[2];
    if (!/\bUP\b/.test(flags)) continue;
    if (/^(lo|eth|enp|ens|wlan|wlp|docker|br-|veth|virbr)/i.test(iface)) continue;
    const brand = matchTunBrand(iface);
    if (!brand) continue;
    const item = { active: true, brand, adapter: iface };
    if (brand !== 'TUN 虚拟网卡') return item;
    if (!fallback) fallback = item;
  }
  return fallback || { active: false, brand: null, adapter: null };
}

export async function detectTun(matchTunBrand) {
  try {
    const { stdout } = await execFileP('ip', ['-o', 'link', 'show', 'up'], {
      timeout: 5000,
      encoding: 'utf8',
    });
    return parseLinuxIpLink(stdout, matchTunBrand);
  } catch {
    return { active: false, brand: null, adapter: null };
  }
}

/** 解析 `ss -tlnp` 输出 */
export function parseSsPorts(stdout, KNOWN_PROXY_PORTS) {
  const rows = [];
  const seen = new Set();
  for (const line of String(stdout || '').split(/\r?\n/).slice(1)) {
    // 示例: LISTEN 0 4096 127.0.0.1:7890 0.0.0.0:* users:(("mihomo",pid=1234,fd=12))
    const m = line.match(/^LISTEN\s+\d+\s+\d+\s+(\S+):(\d+)\s+\S+(.*)$/i);
    if (!m) continue;
    let addr = m[1];
    const port = parseInt(m[2], 10);
    const rest = m[3] || '';
    if (addr === '*') addr = '0.0.0.0';
    if (addr === '127.0.0.1' || addr === '0.0.0.0' || addr === '[::]' || addr === '[::1]') {
      const key = `${addr}:${port}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const pm = rest.match(/\("([^"]+)",pid=(\d+)/);
      rows.push({
        addr,
        port,
        pid: pm ? pm[2] : '',
        process: pm ? pm[1] : '',
        known: KNOWN_PROXY_PORTS.has(port),
      });
    }
  }
  rows.sort((a, b) => (b.known - a.known) || a.port - b.port);
  return rows;
}

export async function listeningPorts(KNOWN_PROXY_PORTS) {
  try {
    const { stdout } = await execFileP('ss', ['-tlnp'], {
      timeout: 6000,
      maxBuffer: 16 * 1024 * 1024,
      encoding: 'utf8',
    });
    const rows = parseSsPorts(stdout, KNOWN_PROXY_PORTS);
    if (rows.length) return rows;
  } catch {
    /* fallback to lsof */
  }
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
    const { stdout } = await execFileP('ps', ['-eo', 'pid=,comm=,args='], {
      timeout: 8000,
      maxBuffer: 16 * 1024 * 1024,
      encoding: 'utf8',
    });
    const out = [];
    for (const line of (stdout || '').split(/\r?\n/)) {
      const m = line.trim().match(/^(\d+)\s+(\S+)\s+(.*)$/);
      if (!m) continue;
      const pid = parseInt(m[1], 10);
      const comm = m[2];
      const args = m[3].trim();
      const firstToken = (args.split(/\s+/)[0] || comm).replace(/^["']|["']$/g, '');
      out.push({
        Id: pid,
        ProcessName: comm,
        Path: firstToken,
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
    process.env.XDG_CONFIG_HOME || path.join(home, '.config'),
    path.join(home, '.local', 'share'),
  ].filter(Boolean);
}

export function isSystemNoiseProcess(name) {
  return /^(systemd|dbus-daemon|avahi-daemon|cupsd|sshd|dnsmasq)$/i.test(name || '');
}
