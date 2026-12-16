/**
 * lib/platform/index.mjs —— 跨平台系统适配层（Windows / macOS / Linux）
 */
import * as win32 from './win32.mjs';
import * as darwin from './darwin.mjs';
import * as linux from './linux.mjs';

export const platform = process.platform;

export const platformLabel =
  platform === 'win32' ? 'Windows' : platform === 'darwin' ? 'macOS' : 'Linux';

export const curlBin = platform === 'win32' ? 'curl.exe' : 'curl';
export const nullDev = platform === 'win32' ? 'NUL' : '/dev/null';

/** 常见代理与商业 VPN 虚拟网卡品牌匹配表（精简止损线） */
export const TUN_BRAND_RULES = [
  [/mihomo|clash|metacube|flclash|verge|nyanpasu|sparkle/i, 'Clash / Mihomo'],
  [/sing-?box|hiddify|karing/i, 'sing-box'],
  [/surge/i, 'Surge'],
  [/tailscale/i, 'Tailscale'],
  [/cloudflare|warp/i, 'Cloudflare WARP'],
  [/nordlynx|nordvpn/i, 'NordVPN'],
  [/proton/i, 'Proton VPN'],
  [/mullvad/i, 'Mullvad VPN'],
  [/expressvpn|lightway/i, 'ExpressVPN'],
  [/surfshark/i, 'Surfshark'],
  [/wireguard|\bwg\d*\b/i, 'WireGuard'],
  [/openvpn|tap-windows/i, 'OpenVPN'],
  [/wintun|tunnel|meta|\butun\d+\b|\btun\d+\b|\btap\d+\b/i, 'TUN 虚拟网卡'],
];

export function matchTunBrand(text) {
  const s = String(text || '');
  for (const [re, brand] of TUN_BRAND_RULES) {
    if (re.test(s)) return brand;
  }
  return null;
}

/** 常见代理监听端口 */
export const KNOWN_PROXY_PORTS = new Set([
  7890, 7891, 7892, 7893, 7894, 7897, 7877, 7878,
  1080, 1081, 1082, 1086, 1087, 10808, 10809,
  20170, 20171, 20172, 2080, 2081, 12334,
  8888, 8889, 8080, 8081, 6152, 6153, 6170, 6171,
  9090, 9091, 9092, 9095, 9097, 9099,
]);

const impl = platform === 'win32' ? win32 : platform === 'darwin' ? darwin : linux;

export function detectSystemProxy() {
  return impl.detectSystemProxy();
}

export function detectTun() {
  return impl.detectTun(matchTunBrand);
}

export function listeningPorts() {
  return impl.listeningPorts(KNOWN_PROXY_PORTS);
}

export function listProcesses() {
  return impl.listProcesses();
}

export function appConfigRoots() {
  return impl.appConfigRoots();
}

export function isSystemNoiseProcess(name) {
  return impl.isSystemNoiseProcess(name);
}
