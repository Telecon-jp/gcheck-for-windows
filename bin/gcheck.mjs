#!/usr/bin/env node
/**
 * bin/gcheck.mjs —— 跨平台命令行版（Windows / macOS / Linux）
 *
 * 用法示例：
 *   node bin/gcheck.mjs                                           自动读取系统代理/TUN
 *   node bin/gcheck.mjs --proxy http://127.0.0.1:7890             检测指定代理（含 Google/YT/Claude/ChatGPT）
 *   node bin/gcheck.mjs --env                                     额外执行通用环境泄漏体检（IP类型/IPv6/DNS）
 *   node bin/gcheck.mjs --proxy-file list.txt                     批量检测
 *   node bin/gcheck.mjs --clash http://127.0.0.1:9090 --group "🌐 Google"
 *   node bin/gcheck.mjs --surge http://127.0.0.1:6171 --secret mykey --group "AI"
 *   node bin/gcheck.mjs --json                                    机器可读输出
 */
import fs from 'node:fs';
import * as plat from '../lib/platform/index.mjs';
import * as P from '../lib/probe.mjs';
import * as ctrl from '../lib/controller.mjs';

const argv = process.argv.slice(2);
const arg = (name, def = null) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};
const has = (name) => argv.includes(name);

const asJson = has('--json');
const wantEnv = has('--env');
const fastMode = has('--fast');

function line(r) {
  const flag = r.level === 'pass' ? '✅' : r.level === 'warn' ? '⚠️ ' : '❌';
  console.log(`${flag} ${r.label}`);
  const qStr = r.ipQuality?.ok ? ` · ${r.ipQuality.label}` : '';
  const tzStr = r.ip?.timezone ? ` · ${r.ip.timezone}` : '';
  console.log(`   出口 IP     ${r.ip?.ip || '-'}  (${r.ipCountry}${r.ip?.city ? '/' + r.ip.city : ''}${qStr}${tzStr})`);
  console.log(`   Google 视角 ${r.googleSay}   （跳香港 ${r.google.hk}/${r.google.total}）`);
  if (r.youtube && !r.youtube.skipped) {
    console.log(`   YouTube     ${r.youtube.verdict || r.youtube.err || '-'}`);
  }
  if (r.gemini && !r.gemini.skipped && r.gemini.ok) {
    console.log(`   Gemini 页面 HTTP ${r.gemini.code}  ${r.gemini.time.toFixed(1)}s  ${Math.round(r.gemini.bytes / 1024)}KB${r.gemini.blocked ? ' (受限)' : ''}`);
  }
  if (r.claude && !r.claude.skipped) {
    console.log(`   Claude 视角 ${r.claude.verdict || '-'}`);
  }
  if (r.chatgpt && !r.chatgpt.skipped) {
    console.log(`   ChatGPT视角 ${r.chatgpt.verdict || '-'}`);
  }
  if (r.split?.checked) {
    console.log(`   分流一致性  ${r.split.verdict}`);
  }
  if (r.ipv6 && !r.ipv6.skipped) {
    console.log(`   IPv6 双栈   ${r.ipv6.verdict}`);
  }
  if (r.dns && !r.dns.skipped && r.dns.ok) {
    console.log(`   DNS 出口    ${r.dns.verdict}`);
  }
  console.log(`   综合结论    ${r.verdict}`);
  console.log('');
}

function summarize(out) {
  const pass = out.filter((r) => r.level === 'pass').length;
  const warn = out.filter((r) => r.level === 'warn').length;
  const fail = out.filter((r) => r.level === 'fail').length;
  console.log('─'.repeat(64));
  console.log(`共 ${out.length} 个 | ✅ 正常 ${pass} | ⚠️ 注意 ${warn} | ❌ 异常 ${fail}`);
}

async function runSweep(base, type) {
  const groupName = arg('--group', '🌐 Google');
  const secret = arg('--secret', '');
  const info = await ctrl.listGroups(base, secret, type);
  const target = info.groups.find((g) => g.name === groupName);
  if (!target) {
    console.error(`找不到分组 "${groupName}"，可用分组：`);
    info.groups.forEach((g) => console.error(`  - ${g.name} (${g.count})`));
    process.exit(1);
  }
  const mixedPort = parseInt(arg('--mixed-port', String(info.configs?.mixedPort || 0)), 10);
  const proxyUrl = mixedPort ? `http://127.0.0.1:${mixedPort}` : '';
  const nodes = (target.all || []).filter((n) => !/^(DIRECT|REJECT|REJECT-DROP|PASS)$/i.test(n));

  if (!asJson) {
    console.log(`[${info.type.toUpperCase()}] 分组 ${groupName}：${nodes.length} 个节点，当前 ${target.now || '未知'}\n`);
  }

  const out = [];
  try {
    for (const node of nodes) {
      await ctrl.switchNode(base, groupName, node, secret, info.type);
      await new Promise((r) => setTimeout(r, 1200));
      const r = await P.checkOne(proxyUrl, {
        samples: 1,
        gemini: false,
        youtube: false,
        claude: true,
        chatgpt: true,
        deepPage: false,
        ipQuality: false,
        label: node,
      });
      out.push(r);
      if (!asJson) line(r);
    }
  } finally {
    if (target.now) {
      try {
        await ctrl.switchNode(base, groupName, target.now, secret, info.type);
      } catch { /* ignore */ }
    }
  }

  if (asJson) console.log(JSON.stringify(out, null, 2));
  else summarize(out);
  process.exitCode = out.some((r) => r.level === 'warn') ? 2 : 0;
}

async function main() {
  const clashBase = arg('--clash');
  if (clashBase) return runSweep(clashBase, 'clash');

  const surgeBase = arg('--surge');
  if (surgeBase) return runSweep(surgeBase, 'surge');

  const list = [];
  if (arg('--proxy')) list.push({ proxy: arg('--proxy'), label: arg('--proxy') });
  if (arg('--proxy-file')) {
    for (const l of fs.readFileSync(arg('--proxy-file'), 'utf8').split(/\r?\n/)) {
      const t = l.trim();
      if (t && !t.startsWith('#')) list.push({ proxy: t, label: t });
    }
  }

  if (!list.length) {
    const [detected, tun] = await Promise.all([plat.detectSystemProxy(), plat.detectTun()]);
    if (detected) {
      list.push({ proxy: detected, label: `系统代理 (${detected})` });
      if (!asJson) console.log(`[${plat.platformLabel}] 系统代理：${detected}\n`);
    } else if (tun?.active) {
      list.push({ proxy: '', label: `当前链路（${tun.brand || 'TUN'}）` });
      if (!asJson) console.log(`[${plat.platformLabel}] 检测到 ${tun.brand || 'TUN'} 虚拟网卡，直测当前链路\n`);
    } else {
      console.error('未检测到系统代理或活跃 VPN/TUN，请使用 --proxy 指定，例如：');
      console.error('  node bin/gcheck.mjs --proxy http://127.0.0.1:7890');
      process.exit(1);
    }
  }

  const out = [];
  for (const item of list) {
    const r = await P.checkOne(item.proxy, {
      samples: fastMode ? 1 : 3,
      gemini: !fastMode,
      youtube: !fastMode,
      claude: true,
      chatgpt: true,
      deepPage: !fastMode,
      ipQuality: wantEnv || !fastMode,
      ipv6: wantEnv,
      dns: wantEnv,
      label: item.label,
    });
    out.push(r);
  }

  if (asJson) console.log(JSON.stringify(out, null, 2));
  else {
    out.forEach(line);
    summarize(out);
  }
  process.exitCode = out.some((r) => r.level === 'warn') ? 2 : 0;
}

main().catch((e) => {
  console.error('错误：' + e.message);
  process.exit(1);
});
