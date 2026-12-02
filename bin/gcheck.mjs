#!/usr/bin/env node
/**
 * bin/gcheck.mjs —— 命令行版
 *
 *   node bin/gcheck.mjs                         自动读取系统代理
 *   node bin/gcheck.mjs --proxy http://127.0.0.1:7877
 *   node bin/gcheck.mjs --proxy-file list.txt
 *   node bin/gcheck.mjs --clash http://127.0.0.1:9090 --group "🌐 Google"
 *   node bin/gcheck.mjs --json
 */
import fs from 'node:fs';
import * as P from '../lib/probe.mjs';

const argv = process.argv.slice(2);
const arg = (name, def = null) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};
const asJson = argv.includes('--json');

function line(r) {
  const flag = r.level === 'pass' ? '✅' : r.level === 'warn' ? '⚠️ ' : '❌';
  console.log(`${flag} ${r.label}`);
  console.log(`   出口 IP     ${r.ip?.ip || '-'}  (${r.ipCountry}${r.ip?.city ? '/' + r.ip.city : ''})`);
  console.log(`   Google 视角 ${r.googleSay}   （跳香港 ${r.google.hk}/${r.google.total}）`);
  if (r.gemini?.ok) {
    console.log(`   Gemini 页面 HTTP ${r.gemini.code}  ${r.gemini.time.toFixed(1)}s  ${Math.round(r.gemini.bytes / 1024)}KB`);
  }
  console.log(`   结论        ${r.verdict}`);
  console.log('');
}

async function main() {
  const clashBase = arg('--clash');
  if (clashBase) {
    const groupName = arg('--group', '🌐 Google');
    const mixedPort = parseInt(arg('--mixed-port', '7877'), 10);
    const secret = arg('--secret', '');
    const groups = await P.clashGroups(clashBase, secret);
    const target = groups.find((g) => g.name === groupName);
    if (!target) {
      console.error(`找不到分组 "${groupName}"，可用：`);
      groups.forEach((g) => console.error('  - ' + g.name));
      process.exit(1);
    }
    const nodes = (await nodesOf(clashBase, groupName, secret)).filter(
      (n) => !/^(DIRECT|REJECT|REJECT-DROP|PASS)$/i.test(n),
    );
    console.log(`分组 ${groupName}：${nodes.length} 个节点，当前 ${target.now}\n`);

    const out = [];
    for (const node of nodes) {
      await P.clashSwitch(clashBase, groupName, node, secret);
      await new Promise((r) => setTimeout(r, 1200));
      const r = await P.checkOne(`http://127.0.0.1:${mixedPort}`, { samples: 1, gemini: false, label: node });
      out.push(r);
      if (!asJson) line(r);
    }
    if (target.now) await P.clashSwitch(clashBase, groupName, target.now, secret);
    if (asJson) console.log(JSON.stringify(out, null, 2));
    else summarize(out);
    return;
  }

  const list = [];
  if (arg('--proxy')) list.push(arg('--proxy'));
  if (arg('--proxy-file')) {
    for (const l of fs.readFileSync(arg('--proxy-file'), 'utf8').split(/\r?\n/)) {
      const t = l.trim();
      if (t && !t.startsWith('#')) list.push(t);
    }
  }
  if (!list.length) {
    const detected = await P.detectSystemProxy();
    if (!detected) {
      console.error('未检测到系统代理，请用 --proxy 指定，例如：');
      console.error('  node bin/gcheck.mjs --proxy http://127.0.0.1:7877');
      process.exit(1);
    }
    list.push(detected);
    if (!asJson) console.log('系统代理：' + detected + '\n');
  }

  const out = [];
  for (const p of list) out.push(await P.checkOne(p, { label: p }));
  if (asJson) console.log(JSON.stringify(out, null, 2));
  else {
    out.forEach(line);
    summarize(out);
  }
  process.exitCode = out.some((r) => r.level === 'warn') ? 2 : 0;
}

function summarize(out) {
  const pass = out.filter((r) => r.level === 'pass').length;
  const warn = out.filter((r) => r.level === 'warn').length;
  const fail = out.filter((r) => r.level === 'fail').length;
  console.log('─'.repeat(60));
  console.log(`共 ${out.length} 个 | ✅ ${pass} | ⚠️ ${warn} | ❌ ${fail}`);
}

async function nodesOf(base, group, secret) {
  const r = await P.curl([
    '-s', '-m', '8',
    ...(secret ? ['-H', `Authorization: Bearer ${secret}`] : []),
    base.replace(/\/$/, '') + '/proxies',
  ]);
  const j = JSON.parse(r.out);
  return j.proxies[group].all;
}

main().catch((e) => {
  console.error('错误：' + e.message);
  process.exit(1);
});
