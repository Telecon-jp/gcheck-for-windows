/**
 * lib/platform/win32.mjs —— Windows 平台适配
 */
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);

/** 解析 Windows ProxyServer 注册表值（兼容 "127.0.0.1:7890" 与 "http=127.0.0.1:7890;https=..."） */
export function parseWinProxyServer(raw) {
  if (!raw) return null;
  let server = String(raw).trim();
  if (!server) return null;
  if (server.includes('=')) {
    const parts = server.split(';').map((s) => s.trim()).filter(Boolean);
    const pick =
      parts.find((p) => /^https?=/i.test(p)) ||
      parts.find((p) => /^socks=/i.test(p)) ||
      parts[0];
    if (!pick) return null;
    const [scheme, val] = pick.split('=');
    if (!val) return null;
    const proto = /^socks/i.test(scheme) ? 'socks5' : 'http';
    return val.includes('://') ? val : `${proto}://${val}`;
  }
  if (!server.includes('://')) server = 'http://' + server;
  return server;
}

export async function detectSystemProxy() {
  try {
    const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
    const en = await execFileP('reg', ['query', key, '/v', 'ProxyEnable'], { windowsHide: true });
    if (!/0x1\b/.test(en.stdout)) return null;
    const sv = await execFileP('reg', ['query', key, '/v', 'ProxyServer'], { windowsHide: true });
    const m = sv.stdout.match(/ProxyServer\s+REG_SZ\s+(.+)/);
    if (!m) return null;
    return parseWinProxyServer(m[1]);
  } catch {
    return null;
  }
}

export async function detectTun(matchTunBrand) {
  try {
    const cmd = [
      '$OutputEncoding=[Console]::OutputEncoding=[Text.Encoding]::UTF8',
      "Get-NetAdapter | Where-Object { $_.Status -eq 'Up' } | Select-Object Name,InterfaceDescription | ConvertTo-Json -Compress",
    ].join('; ');
    const { stdout } = await execFileP(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', cmd],
      { timeout: 8000, windowsHide: true, encoding: 'utf8' },
    );
    const raw = (stdout || '').trim();
    if (!raw) return { active: false, brand: null, adapter: null };
    const list = JSON.parse(raw);
    const adapters = Array.isArray(list) ? list : [list];
    // 优先匹配明确品牌，再退回通用 TUN
    let generic = null;
    for (const a of adapters) {
      const combined = `${a.Name || ''} ${a.InterfaceDescription || ''}`;
      const brand = matchTunBrand(combined);
      if (!brand) continue;
      if (brand !== 'TUN 虚拟网卡') {
        return { active: true, brand, adapter: a.Name || a.InterfaceDescription || '' };
      }
      if (!generic) {
        generic = { active: true, brand, adapter: a.Name || a.InterfaceDescription || '' };
      }
    }
    return generic || { active: false, brand: null, adapter: null };
  } catch {
    return { active: false, brand: null, adapter: null };
  }
}

export async function listeningPorts(KNOWN_PROXY_PORTS) {
  const [net, proc] = await Promise.all([
    execFileP('netstat.exe', ['-ano', '-p', 'tcp'], {
      timeout: 8000,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
      encoding: 'utf8',
    }).catch(() => ({ stdout: '' })),
    execFileP('tasklist.exe', ['/FO', 'CSV', '/NH'], {
      timeout: 8000,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
      encoding: 'utf8',
    }).catch(() => ({ stdout: '' })),
  ]);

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

export async function listProcesses() {
  const script = [
    '$OutputEncoding=[Console]::OutputEncoding=[Text.Encoding]::UTF8',
    'Get-Process | Where-Object { $_.Path } | Select-Object Id,ProcessName,Path | ConvertTo-Json -Compress',
  ].join('; ');

  try {
    const { stdout } = await execFileP(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8', timeout: 25000 },
    );
    const raw = (stdout || '').trim();
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [];
  }
}

export function appConfigRoots() {
  return [
    process.env.APPDATA,
    process.env.LOCALAPPDATA,
    path.join(os.homedir(), '.config'),
  ].filter(Boolean);
}

export function isSystemNoiseProcess(name) {
  return /svchost|^System$|lsass|wininit|services\.exe|spoolsv/i.test(name || '');
}
