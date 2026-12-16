/**
 * lib/discover.mjs —— 只读发现层（L0，跨平台 Win / macOS / Linux）
 *
 * 目标：不靠固定路径，自动找出「用户装的是哪个客户端、装在哪、配置在哪、控制接口开没开」。
 * 全部操作只读：不写文件、不杀进程、不改配置。
 */
import fs from 'node:fs';
import path from 'node:path';
import * as plat from './platform/index.mjs';
import * as ctrl from './controller.mjs';

/** 代理类客户端的进程名/路径关键词（补全 2025-2026 主流客户端） */
const CLIENT_RE =
  /clash|mihomo|verge|flclash|nyanpasu|sparkle|sing-?box|hiddify|karing|v2ray|xray|shadowsocks|ss-local|trojan|hysteria|nekoray|nekobox|stash|surge|qv2ray|v2raya|tun2socks|metacube|party/i;

/** 扫描时跳过的目录名 */
const SKIP_DIRS = new Set([
  'node_modules', '.git', 'cache', 'Cache', 'caches', 'Caches', 'GPUCache', 'Code Cache',
  'Crashpad', 'logs', 'Logs', 'log', 'temp', 'Temp', 'tmp', 'backup', 'Backups',
  'Service Worker', 'DawnGraphiteCache', 'DawnWebGPUCache', 'blob_storage', 'WebKit',
]);

const CFG_EXT = new Set(['.yaml', '.yml', '.json', '.conf', '.txt']);
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_FILES = 600;
const MAX_DIRS = 400;

function uniq(arr) {
  return [...new Set(arr.filter(Boolean))];
}

/* ------------------------------------------------ 目录推导 */

function normaliseClientName(name) {
  return String(name || '')
    .replace(/\.exe$/i, '')
    .replace(/\s*(core|helper|service|gui|main|launcher|agent|daemon)\s*$/i, '')
    .trim();
}

function dirCandidatesFromExe(exePath) {
  const out = [];
  if (!exePath || !path.isAbsolute(exePath)) return out;
  const exeDir = path.dirname(exePath);
  const parent = path.dirname(exeDir);
  out.push(exeDir, path.join(exeDir, 'data'), path.join(exeDir, 'config'), path.join(exeDir, 'profiles'));

  const names = uniq([
    path.basename(exeDir),
    path.basename(parent),
    normaliseClientName(path.basename(exePath)),
  ]).filter((n) => n && !/^(Program Files.*|Applications|MacOS|Contents|bin|usr|local|resources|app|dist|build)$/i.test(n));

  for (const root of plat.appConfigRoots()) {
    for (const n of names) {
      out.push(path.join(root, n));
      out.push(path.join(root, n, n));
    }
  }
  return uniq(out);
}

function dirCandidatesFromRoots() {
  const out = [];
  for (const root of plat.appConfigRoots()) {
    let entries = [];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isDirectory() || !CLIENT_RE.test(e.name)) continue;
      const dir = path.join(root, e.name);
      out.push(dir);
      try {
        for (const sub of fs.readdirSync(dir, { withFileTypes: true })) {
          if (sub.isDirectory()) out.push(path.join(dir, sub.name));
        }
      } catch {
        /* ignore */
      }
    }
  }
  return out;
}

/* ------------------------------------------------ 配置扫描 */

function extractKeys(text) {
  const keys = {};
  const ec = text.match(/["']?external-controller["']?\s*:\s*["']?([^"'\r\n,}]*)/i);
  if (ec) keys.externalController = ec[1].trim();
  const surgeApi = text.match(/^\s*http-api\s*=\s*([^\r\n]+)/im);
  if (surgeApi) keys.surgeApi = surgeApi[1].trim();
  const mp = text.match(/["']?mixed-port["']?\s*:\s*(\d+)/i);
  if (mp) keys.mixedPort = parseInt(mp[1], 10);
  const sk = text.match(/["']?secret["']?\s*:\s*["']([^"'\r\n]*)["']/i);
  if (sk) keys.secret = sk[1].trim();
  return keys;
}

function looksLikeClientConfig(filePath, text) {
  if (/external-controller|mixed-port|http-api\s*=/i.test(text)) return true;
  if (/^proxies\s*:/im.test(text) && /^proxy-groups\s*:/im.test(text)) return true;
  if (/^\[Proxy\]/im.test(text) && /^\[Proxy Group\]/im.test(text)) return true;
  if (/^\s*rules\s*:/im.test(text) && /GEOIP|MATCH|DOMAIN-SUFFIX/i.test(text)) return true;
  return /patchClashConfig|clashConfig|verge|surge/i.test(path.basename(path.dirname(filePath)));
}

async function scanConfigs(dirs) {
  const found = [];
  const seenDirs = new Set();
  const seenFiles = new Set();
  let dirBudget = MAX_DIRS;
  let fileBudget = MAX_FILES;

  async function walk(dir, depth) {
    if (dirBudget <= 0 || fileBudget <= 0) return;
    let real;
    try {
      real = fs.realpathSync(dir);
    } catch {
      return;
    }
    if (seenDirs.has(real)) return;
    seenDirs.add(real);
    dirBudget--;

    let entries = [];
    try {
      entries = await fs.promises.readdir(real, { withFileTypes: true });
    } catch {
      return;
    }

    for (const e of entries) {
      if (fileBudget <= 0) return;
      const full = path.join(real, e.name);
      if (e.isDirectory()) {
        if (depth >= 3) continue;
        if (SKIP_DIRS.has(e.name) || e.name.startsWith('.')) continue;
        await walk(full, depth + 1);
        continue;
      }
      if (!e.isFile()) continue;
      const lower = e.name.toLowerCase();
      const isYaml = lower.endsWith('.yaml') || lower.endsWith('.yml');
      const isConf = lower.endsWith('.conf');
      const isJson = lower.endsWith('.json') && /(pref|config|setting|clash|verge|mihomo|profile|sing|hiddify)/i.test(lower);
      if (!isYaml && !isConf && !isJson) continue;
      if (!CFG_EXT.has(path.extname(lower))) continue;

      let stat;
      try {
        stat = await fs.promises.stat(full);
      } catch {
        continue;
      }
      if (stat.size > MAX_FILE_BYTES || stat.size < 2) continue;

      let text;
      try {
        text = await fs.promises.readFile(full, 'utf8');
      } catch {
        continue;
      }
      if (!text || text.includes('\u0000')) continue;
      if (!looksLikeClientConfig(full, text)) continue;
      if (seenFiles.has(full)) continue;
      seenFiles.add(full);
      fileBudget--;

      found.push({
        file: full,
        size: stat.size,
        mtime: stat.mtimeMs,
        keys: extractKeys(text),
      });
    }
  }

  for (const d of dirs) {
    if (dirBudget <= 0 || fileBudget <= 0) break;
    await walk(d, 0);
  }
  return found;
}

/* ------------------------------------------------ 汇总 */

function groupConfigs(configs) {
  const withController = configs.filter(
    (c) => c.keys.externalController !== undefined || c.keys.surgeApi !== undefined,
  );
  return {
    controllerFiles: withController.map((c) => ({
      file: c.file,
      value: c.keys.externalController ?? c.keys.surgeApi ?? '',
      kind: c.keys.surgeApi !== undefined && c.keys.externalController === undefined ? 'surge' : 'clash',
      enabled: !!(c.keys.externalController || c.keys.surgeApi),
      mixedPort: c.keys.mixedPort ?? null,
    })),
    others: configs
      .filter((c) => c.keys.externalController === undefined && c.keys.surgeApi === undefined)
      .map((c) => ({ file: c.file, mixedPort: c.keys.mixedPort ?? null })),
  };
}

export async function discoverAll() {
  const t0 = Date.now();
  const [sysProxy, ports, procs, tun] = await Promise.all([
    plat.detectSystemProxy(),
    plat.listeningPorts(),
    plat.listProcesses(),
    plat.detectTun(),
  ]);

  // 反查当前系统代理端口与已知代理端口对应的 PID（自动识别任意小众/定制 VPN 客户端）
  const sysPortMatch = String(sysProxy || '').match(/:(\d+)\s*$/);
  const sysPort = sysPortMatch ? parseInt(sysPortMatch[1], 10) : null;
  const proxyPids = new Set(
    ports
      .filter((p) => p.known || (sysPort && p.port === sysPort))
      .map((p) => String(p.pid))
      .filter(Boolean),
  );

  const clients = procs
    .filter(
      (p) =>
        CLIENT_RE.test(p.ProcessName || '') ||
        CLIENT_RE.test(p.Path || '') ||
        proxyPids.has(String(p.Id)),
    )
    .map((p) => ({
      pid: p.Id,
      name: p.ProcessName,
      path: p.Path,
      isCore: /core|helper|service|tun|daemon/i.test(p.ProcessName || ''),
      byPort: !CLIENT_RE.test(p.ProcessName || '') && !CLIENT_RE.test(p.Path || ''),
    }))
    .filter((c) => c.path);

  const exeDirs = clients.flatMap((c) => dirCandidatesFromExe(c.path));
  const fallbackDirs = dirCandidatesFromRoots();
  const configs = await scanConfigs(uniq([...exeDirs, ...fallbackDirs]));

  const candidates = uniq(configs.map((c) => c.file));
  const grouped = groupConfigs(configs);

  const knownPorts = ports.filter((p) => p.known).map((p) => p.port);
  const controller = await ctrl.findController(knownPorts);

  let verdict;
  if (controller) {
    verdict = 'already-on';
  } else if (clients.length && clients.every((c) => c.byPort)) {
    verdict = 'no-controller';
  } else if (grouped.controllerFiles.some((c) => c.enabled)) {
    verdict = 'configured-but-off';
  } else if (grouped.controllerFiles.length) {
    verdict = 'off';
  } else {
    verdict = 'unknown';
  }

  const hints = [];
  if (verdict === 'already-on') {
    const kindName = controller.type === 'surge' ? 'Surge HTTP API' : 'Clash 控制接口';
    hints.push(`${kindName} 已在 ${controller.base} 运行（${controller.version}），可以直接读取分组。`);
  } else if (verdict === 'no-controller') {
    const names = uniq(clients.map((c) => c.name)).join(' / ');
    hints.push(`当前正在运行的是专用客户端（${names}），未开放 Clash/Surge 外部控制接口，不支持全自动遍历分组。`);
    hints.push('推荐用法：在「综合体检」中开启「监听切换自动测」，在客户端里手动切节点时 gcheck 会自动体检并记录对比。');
  } else if (verdict === 'configured-but-off') {
    const f = grouped.controllerFiles.find((c) => c.enabled);
    hints.push(`配置里已经写了 ${f.value}，但端口没监听 —— 通常是改完没重启内核，或它属于未运行的旧客户端配置。`);
  } else if (verdict === 'off') {
    hints.push('找到了配置文件，但控制接口字段为空 —— 客户端没有开启外部控制。');
  } else {
    hints.push('没找到 Clash/Surge 配置文件。可能是 V2RayN、商业 VPN 或便携版装在非常规目录 —— 可直接使用「综合体检」或「监听切换自动测」。');
  }
  if (tun?.active) {
    hints.push(`检测到活跃虚拟网卡：${tun.brand}${tun.adapter ? `（${tun.adapter}）` : ''}。`);
  }
  if (!clients.length && !tun?.active) {
    hints.push('没有检测到正在运行的代理客户端进程或 VPN 虚拟网卡。');
  }

  return {
    ok: true,
    platform: plat.platformLabel,
    elapsed: (Date.now() - t0) / 1000,
    verdict,
    tun,
    clients,
    configs: candidates,
    controllerFiles: grouped.controllerFiles,
    otherConfigs: grouped.others.slice(0, 20),
    controller,
    ports: ports.slice(0, 40),
    hints,
  };
}
