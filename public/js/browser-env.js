/**
 * public/js/browser-env.js —— 主力浏览器端真实环境检测
 * 负责：时区/语言读取、与代理出口时区一致性比对、原生 WebRTC 泄漏检测
 */

export function getBrowserLocaleInfo() {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Unknown';
  const offsetMin = -new Date().getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const hh = String(Math.floor(Math.abs(offsetMin) / 60)).padStart(2, '0');
  const mm = String(Math.abs(offsetMin) % 60).padStart(2, '0');
  const utcStr = `UTC${sign}${hh}:${mm}`;
  const langs = Array.isArray(navigator.languages) && navigator.languages.length
    ? [...navigator.languages]
    : [navigator.language || 'unknown'];
  return { tz, offsetMin, utcStr, langs };
}

/** 计算指定 IANA 时区当前相对于 UTC 的偏移（分钟） */
function tzOffsetMinutes(ianaTz) {
  try {
    const now = new Date();
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: ianaTz,
      timeZoneName: 'shortOffset',
    }).formatToParts(now);
    const raw = parts.find((p) => p.type === 'timeZoneName')?.value || '';
    // 例: "GMT-7", "GMT+8", "GMT+5:30", "GMT"
    if (raw === 'GMT' || raw === 'UTC') return 0;
    const m = raw.match(/^GMT([+-])(\d{1,2})(?::(\d{2}))?$/);
    if (!m) return null;
    const sign = m[1] === '+' ? 1 : -1;
    return sign * (parseInt(m[2], 10) * 60 + parseInt(m[3] || '0', 10));
  } catch {
    return null;
  }
}

/** 比对浏览器时区/语言与代理出口时区/国家 */
export function compareTimezoneAndLocale(exitTz, exitCountry) {
  const local = getBrowserLocaleInfo();
  if (!exitTz) {
    return {
      status: 'idle',
      title: `${local.tz} (${local.utcStr})`,
      detail: `语言 ${local.langs[0]} · 尚未拿到出口时区`,
      local,
    };
  }

  const exitOffset = tzOffsetMinutes(exitTz);
  const sameTz = local.tz === exitTz;
  const sameOffset = exitOffset !== null && exitOffset === local.offsetMin;
  const isZhBrowser = /^zh/i.test(local.langs[0] || '');
  const isNonZhCountry = exitCountry && !['CN', 'HK', 'MO', 'TW', 'SG'].includes(exitCountry);

  if (sameTz || sameOffset) {
    if (isZhBrowser && isNonZhCountry) {
      return {
        status: 'pass',
        title: `时区一致 (${local.utcStr})`,
        detail: `出口 ${exitTz}；语言为 ${local.langs[0]}（日常使用无影响）`,
        local,
      };
    }
    return {
      status: 'pass',
      title: `完全一致 (${exitTz})`,
      detail: `浏览器 ${local.tz} 与出口时区一致`,
      local,
    };
  }

  const diffHours = exitOffset !== null ? Math.abs(exitOffset - local.offsetMin) / 60 : null;
  return {
    status: 'warn',
    title: `跨时区差异${diffHours !== null ? ` (${diffHours}h)` : ''}`,
    detail: `本机 ${local.tz} ≠ 出口 ${exitTz}（日常用 AI 影响小；Google 改区/注册/支付高危）`,
    local,
  };
}

function isPrivateIp(ip) {
  return (
    /^10\./.test(ip) ||
    /^192\.168\./.test(ip) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ||
    /^127\./.test(ip) ||
    /^169\.254\./.test(ip) ||
    /^fc|^fd|^fe80:/i.test(ip)
  );
}

/**
 * 原生 WebRTC 泄漏检测（通过公共 STUN 收集 ICE 候选地址）
 * @param {string|null} exitIp 当前代理出口 IP（用于比对）
 */
export function probeWebRtcLeak(exitIp = null, timeoutMs = 3500) {
  return new Promise((resolve) => {
    const RTC = window.RTCPeerConnection || window.webkitRTCPeerConnection;
    if (!RTC) {
      resolve({
        status: 'pass',
        title: '浏览器已禁用 WebRTC',
        detail: '无 WebRTC 泄漏面',
        publicIps: [],
        localIps: [],
      });
      return;
    }

    const publicIps = new Set();
    const localIps = new Set();
    let mdnsSeen = false;
    let done = false;
    let pc;

    const finish = () => {
      if (done) return;
      done = true;
      try { pc?.close(); } catch { /* ignore */ }
      const pub = [...publicIps];
      const loc = [...localIps];
      const leakedOther = exitIp ? pub.filter((ip) => ip !== exitIp) : [];

      if (leakedOther.length) {
        resolve({
          status: 'fail',
          title: `公网 IP 泄漏 (${leakedOther[0]})`,
          detail: `WebRTC 暴露了与代理出口 (${exitIp}) 不同的公网 IP`,
          publicIps: pub,
          localIps: loc,
        });
      } else if (pub.length) {
        resolve({
          status: exitIp ? 'pass' : 'warn',
          title: exitIp ? `与出口一致 (${pub[0]})` : `暴露公网 (${pub[0]})`,
          detail: exitIp
            ? 'WebRTC 公网候选与代理出口一致，未见真实 IP 泄漏'
            : '未能比对代理出口 IP，请结合出口 IP 核对',
          publicIps: pub,
          localIps: loc,
        });
      } else if (loc.length) {
        resolve({
          status: 'pass',
          title: '未见公网 IP 泄漏',
          detail: `仅见内网候选 ${loc[0]}（无真实公网暴露）`,
          publicIps: [],
          localIps: loc,
        });
      } else {
        resolve({
          status: 'pass',
          title: '未见泄漏（受隐私保护）',
          detail: mdnsSeen
            ? '浏览器已启用 mDNS 隐藏真实地址，STUN 未暴露公网 IP'
            : 'STUN 未返回公网候选（UDP 已阻断或受浏览器保护）',
          publicIps: [],
          localIps: [],
        });
      }
    };

    const timer = setTimeout(finish, timeoutMs);

    try {
      pc = new RTC({
        iceServers: [
          { urls: 'stun:stun.cloudflare.com:3478' },
          { urls: 'stun:stun.l.google.com:19302' },
        ],
      });
      pc.createDataChannel('gcheck');
      pc.onicecandidate = (ev) => {
        if (!ev || !ev.candidate) {
          clearTimeout(timer);
          finish();
          return;
        }
        const cand = ev.candidate.candidate || '';
        if (/\.local\b/i.test(cand)) mdnsSeen = true;
        // 提取 IPv4 地址
        const m4 = cand.match(/\b(\d{1,3}(?:\.\d{1,3}){3})\b/);
        if (m4) {
          const ip = m4[1];
          if (isPrivateIp(ip)) localIps.add(ip);
          else if (ip !== '0.0.0.0') publicIps.add(ip);
        }
      };
      pc.createOffer()
        .then((offer) => pc.setLocalDescription(offer))
        .catch(() => {
          clearTimeout(timer);
          finish();
        });
    } catch {
      clearTimeout(timer);
      finish();
    }
  });
}
