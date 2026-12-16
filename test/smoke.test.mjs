/**
 * test/smoke.test.mjs —— 跨平台解析与核心引擎单元测试（零第三方依赖，node --test 运行）
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { matchTunBrand, KNOWN_PROXY_PORTS } from '../lib/platform/index.mjs';
import { parseWinProxyServer } from '../lib/platform/win32.mjs';
import { parseScutilProxy, parseDarwinIfconfig, parseLsofPorts } from '../lib/platform/darwin.mjs';
import { parseLinuxIpLink, parseSsPorts } from '../lib/platform/linux.mjs';
import {
  parseHead,
  parseCfTrace,
  parseYoutubePremiumHtml,
  analyzeRouteSplit,
  googleRegionFromLocation,
} from '../lib/probe.mjs';
import { parseSurgePolicyGroups } from '../lib/controller.mjs';

test('Windows ProxyServer 解析（简单格式与分协议格式）', () => {
  assert.equal(parseWinProxyServer('127.0.0.1:7890'), 'http://127.0.0.1:7890');
  assert.equal(parseWinProxyServer('http=127.0.0.1:7897;https=127.0.0.1:7897'), 'http://127.0.0.1:7897');
  assert.equal(parseWinProxyServer('socks=127.0.0.1:10808'), 'socks5://127.0.0.1:10808');
  assert.equal(parseWinProxyServer(''), null);
});

test('macOS scutil --proxy 解析', () => {
  const sampleHttp = `
<dictionary> {
  HTTPEnable : 1
  HTTPPort : 7890
  HTTPProxy : 127.0.0.1
  SOCKSEnable : 1
  SOCKSPort : 7891
  SOCKSProxy : 127.0.0.1
}`;
  assert.equal(parseScutilProxy(sampleHttp), 'http://127.0.0.1:7890');

  const sampleSocksOnly = `
<dictionary> {
  HTTPEnable : 0
  SOCKSEnable : 1
  SOCKSPort : 6153
  SOCKSProxy : 127.0.0.1
}`;
  assert.equal(parseScutilProxy(sampleSocksOnly), 'socks5://127.0.0.1:6153');
});

test('macOS ifconfig TUN/VPN 网卡识别（忽略无 IPv4 的系统自带 utun）', () => {
  const sample = `
utun0: flags=8051<UP,POINTOPOINT,RUNNING,MULTICAST> mtu 1380
\tinet6 fe80::1%utun0 prefixlen 64 scopeid 0x10
utun4: flags=8051<UP,POINTOPOINT,RUNNING,MULTICAST> mtu 1500
\tinet 198.18.0.1 --> 198.18.0.1 netmask 0xffff0000
`;
  const r = parseDarwinIfconfig(sample, matchTunBrand);
  assert.equal(r.active, true);
  assert.equal(r.brand, '代理 TUN (Fake-IP)');
  assert.match(r.adapter, /^utun4/);
});

test('macOS lsof 端口解析', () => {
  const sample = `
COMMAND   PID USER   FD   TYPE             DEVICE SIZE/OFF NODE NAME
mihomo   2345 user   15u  IPv4 0x1234567890abcdef      0t0  TCP 127.0.0.1:7890 (LISTEN)
Surge    3456 user   22u  IPv4 0x1234567890abcde1      0t0  TCP *:6171 (LISTEN)
`;
  const rows = parseLsofPorts(sample, KNOWN_PROXY_PORTS);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].port, 6171);
  assert.equal(rows[0].known, true);
  assert.equal(rows[1].port, 7890);
  assert.equal(rows[1].process, 'mihomo');
});

test('Linux ip link 与 ss 端口解析', () => {
  const linkOut = `
1: lo: <LOOPBACK,UP,LOWER_UP> mtu 65536
2: eth0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500
5: tailscale0: <POINTOPOINT,MULTICAST,NOARP,UP,LOWER_UP> mtu 1280
`;
  const tun = parseLinuxIpLink(linkOut, matchTunBrand);
  assert.equal(tun.active, true);
  assert.equal(tun.brand, 'Tailscale');

  const ssOut = `
State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process
LISTEN 0      4096   127.0.0.1:7890     0.0.0.0:*         users:(("mihomo",pid=999,fd=10))
LISTEN 0      128    *:9090             *:*               users:(("mihomo",pid=999,fd=11))
`;
  const ports = parseSsPorts(ssOut, KNOWN_PROXY_PORTS);
  assert.equal(ports.length, 2);
  assert.equal(ports[0].port, 7890);
  assert.equal(ports[0].process, 'mihomo');
  assert.equal(ports[1].port, 9090);
});

test('VPN / TUN 品牌识别词典', () => {
  assert.equal(matchTunBrand('NordLynx Tunnel'), 'NordVPN');
  assert.equal(matchTunBrand('Tailscale Tunnel'), 'Tailscale');
  assert.equal(matchTunBrand('CloudflareWARP'), 'Cloudflare WARP');
  assert.equal(matchTunBrand('Meta'), 'TUN 虚拟网卡');
});

test('Cloudflare /cdn-cgi/trace 与 HTTP 头解析', () => {
  const trace = parseCfTrace('fl=123f\nh=claude.ai\nip=203.0.113.5\nloc=US\ncolo=SJC\nwarp=off\ntls=TLSv1.3\n');
  assert.deepEqual(trace, {
    ip: '203.0.113.5',
    loc: 'US',
    colo: 'SJC',
    warp: 'off',
    tls: 'TLSv1.3',
    http: null,
  });

  const head = parseHead('HTTP/2 403 \r\ncf-mitigated: challenge\r\nlocation: https://www.google.com.hk/?hl=zh-CN\r\n\r\n');
  assert.equal(head.code, '403');
  assert.equal(head.cfMitigated, 'challenge');
  assert.equal(googleRegionFromLocation(head.location).region, '香港');
});

test('YouTube Premium 送中解析', () => {
  const cn = parseYoutubePremiumHtml('{"INNERTUBE_CONTEXT_GL":"CN"}', '200');
  assert.equal(cn.status, 'warn');
  assert.equal(cn.gl, 'CN');

  const us = parseYoutubePremiumHtml('{"INNERTUBE_CONTEXT_GL":"US"}', '200');
  assert.equal(us.status, 'pass');
  assert.equal(us.gl, 'US');
});

test('多平台分流分叉与同区多出口分析', () => {
  const same = analyzeRouteSplit({
    ip: { ip: '1.1.1.1', country: 'US' },
    claude: { ip: '1.1.1.1', loc: 'US' },
    chatgpt: { ip: '1.1.1.1', loc: 'US' },
  });
  assert.equal(same.diverged, false);
  assert.equal(same.multiIp, false);
  assert.equal(same.status, 'pass');

  const split = analyzeRouteSplit({
    ip: { ip: '1.1.1.1', country: 'US' },
    claude: { ip: '2.2.2.2', loc: 'HK' },
    chatgpt: { ip: '3.3.3.3', loc: 'JP' },
  });
  assert.equal(split.diverged, true);
  assert.equal(split.status, 'warn');

  const lb = analyzeRouteSplit({
    ip: { ip: '1.1.1.1', country: 'US' },
    claude: { ip: '1.1.1.2', loc: 'US' },
    chatgpt: { ip: '1.1.1.1', loc: 'US' },
  });
  assert.equal(lb.diverged, false);
  assert.equal(lb.multiIp, true);
  assert.equal(lb.status, 'warn');
});

test('Surge HTTP API policy_groups 解析', () => {
  const groups = parseSurgePolicyGroups({
    'AI': [{ name: 'US-01' }, { name: 'JP-02' }],
    'Final': ['DIRECT', 'Proxy'],
  });
  assert.equal(groups.length, 2);
  assert.deepEqual(groups[0].all, ['US-01', 'JP-02']);
  assert.equal(groups[1].count, 2);
});
