/**
 * public/js/render-env.js —— 通用检测（环境一致性与隐形泄漏 5 格 KPI）渲染
 */
import { $, esc } from './api.js';
import { compareTimezoneAndLocale, getBrowserLocaleInfo } from './browser-env.js';

export function initLocalTzPreview() {
  const el = $('localTzPreview');
  if (!el) return;
  const info = getBrowserLocaleInfo();
  el.textContent = `${info.tz}`;
  el.title = `${info.tz} (${info.utcStr}) · ${info.langs.join(', ')}`;
}

function tile(status, name, val, sub) {
  return `
    <div class="env-tile ${esc(status)}">
      <div class="tile-top"><span class="dot"></span><span class="tile-name">${esc(name)}</span></div>
      <div class="tile-val" title="${esc(val)}">${esc(val)}</div>
      <div class="tile-sub">${esc(sub)}</div>
    </div>`;
}

export function renderEnvLoading() {
  const grid = $('envGrid');
  if (!grid) return;
  const info = getBrowserLocaleInfo();
  grid.innerHTML = [
    tile('loading', '出口 IP', '探测中…', '查询归属与类型'),
    tile('loading', '时区语言', info.tz, '比对出口时区…'),
    tile('loading', 'IPv6 双栈', '探测中…', '排查双栈泄漏'),
    tile('loading', 'DNS 出口', '探测中…', '检测递归 DNS'),
    tile('loading', 'WebRTC', '探测中…', '探测 STUN 地址'),
  ].join('');
}

export function renderEnvError(msg) {
  const grid = $('envGrid');
  if (!grid) return;
  const info = getBrowserLocaleInfo();
  const detail = msg || '请检查代理或本地服务';
  grid.innerHTML = [
    tile('fail', '出口 IP', '体检失败', detail),
    tile('idle', '时区语言', info.tz, '未完成比对'),
    tile('fail', 'IPv6 双栈', '未完成', detail),
    tile('fail', 'DNS 出口', '未完成', detail),
    tile('idle', 'WebRTC', '未执行', '请重试'),
  ].join('');
}

export function renderEnvReport(serverRes, webrtcRes) {
  const grid = $('envGrid');
  if (!grid) return;

  // 1. 出口与 IP 类型
  const ip = serverRes.ip || {};
  const q = serverRes.ipQuality || {};
  let ipStatus = ip.ip ? 'pass' : 'fail';
  let ipVal = ip.ip ? `${ip.ip} (${ip.country || '?'})` : '未获取到出口 IP';
  let ipSub = ip.ip
    ? `${ip.city ? ip.city + ' · ' : ''}${q.ok ? q.label : (ip.org || '未查 IP 类型')}`
    : (ip.err || '请检查代理连通性');
  if (q.ok && q.risk === 'high') ipStatus = 'warn';
  else if (q.ok && q.risk === 'medium') ipStatus = 'warn';

  // 2. 时区与语言
  const tzCmp = compareTimezoneAndLocale(ip.timezone || '', ip.country || '');

  // 3. IPv6 双栈泄漏
  const v6 = serverRes.ipv6 || {};
  const v6Status = v6.status || 'idle';
  const v6Val = v6.v6
    ? (v6.leak ? `泄漏 (${v6.v6.loc || '?'})` : `安全 (${v6.v6.loc || '一致'})`)
    : '无 IPv6 通道';
  const v6Sub = v6.verdict || '未探测';

  // 4. DNS 解析出口
  const dns = serverRes.dns || {};
  const dnsStatus = dns.ok ? dns.status : 'idle';
  const dnsVal = dns.ok
    ? (dns.leak ? '疑似泄漏至国内' : (dns.geo ? dns.geo.split('-')[0].trim() : '正常'))
    : '未获取到';
  const dnsSub = dns.ok ? (dns.verdict || dns.ip) : (dns.err || '接口暂不可达');

  // 5. WebRTC 泄漏
  const rtc = webrtcRes || { status: 'idle', title: '未检测', detail: '' };

  grid.innerHTML = [
    tile(ipStatus, '出口 IP', ipVal, ipSub),
    tile(tzCmp.status, '时区语言', tzCmp.title, tzCmp.detail),
    tile(v6Status, 'IPv6 双栈', v6Val, v6Sub),
    tile(dnsStatus, 'DNS 出口', dnsVal, dnsSub),
    tile(rtc.status, 'WebRTC', rtc.title, rtc.detail),
  ].join('');
}
