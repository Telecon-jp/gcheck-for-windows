/**
 * lib/discover.mjs —— 只读发现层（L0）
 *
 * 目标：不靠固定路径，自动找出「用户装的是哪个客户端、装在哪、配置在哪、控制接口开没开」。
 * 全部操作只读：不写文件、不杀进程、不改配置。
 *
 * 发现链：进程 → exe 路径 → 推导数据目录 → 扫配置文件 → 认内容签名
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as P from './probe.mjs';

const execFileP = promisify(execFile);

/** 代理类客户端的进程名/路径关键词 */
const CLIENT_RE =
  /clash|mihomo|verge|flclash|sing-?box|v2ray|xray|shadowsocks|ss-local|trojan|hysteria|nekoray|nekobox|stash|surge|qv2ray|v2raya|tun2socks/i;

/** 扫描时跳过的目录名（缓存/日志，几万个文件且没有配置） */
const SKIP_DIRS = new Set([
  'node_modules', '.git', 'cache', 'Cache', 'caches', 'GPUCache', 'Code Cache',
  'Crashpad', 'logs', 'Logs', 'log', 'temp', 'Temp', 'tmp', 'backup', 'Backups',
  'Service Worker', 'DawnGraphiteCache', 'DawnWebGPUCache', 'blob_storage',
]);

const CFG_EXT = new Set(['.yaml', '.yml', '.json', '.conf', '.txt']);
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_FILES = 600;
const MAX_DIRS = 400;

function uniq(arr) {
  return [...new Set(arr.filter(Boolean))];
}

/* ------------------------------------------------ 进程 */

async function listProcesses() {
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

/* ------------------------------------------------ 目录推导 */

function normaliseClientName(name) {
  return String(name || '')
    .replace(/\.exe$/i, '')
    .replace(/\s*(core|helper|service|gui|main|launcher|agent)\s*$/i, '')
    .trim();
}

/**
 * 从 exe 路径推导可能的配置目录。
 * 这是「安装路径不固定」的解：exe 路径由系统给出，绝对准确。
 */
function dirCandidatesFromExe(exePath) {
  const out = [];
  const exeDir = path.dirname(exePath);
  const parent = path.dirname(exeDir);
  out.push(exeDir, path.join(exeDir, 'data'), path.join(exeDir, 'config'), path.join(exeDir, 'profiles'));

  const names = uniq([
    path.basename(exeDir),
    path.basename(parent),
    normaliseClientName(path.basename(exePath)),
  ]).filter((n) => n && !/^(Program Files.*|bin|resources|app|dist|build)$/i.test(n));

  const roots = [process.env.APPDATA, process.env.LOCALAPPDATA].filter(Boolean);
  for (const root of roots) {
    for (const n of names) {
      out.push(path.join(root, n));
      out.push(path.join(root, n, n)); // 很多 Flutter 客户端是 AppData\<厂商>\<产品>\
    }
  }
  return uniq(out);
}

/** 客户端没在跑时，从 APPDATA 里按名字猜目录 */
function dirCandidatesFromAppData() {
  const out = [];
  for (const root of [process.env.APPDATA, process.env.LOCALAPPDATA].filter(Boolean)) {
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
        /* 读不到就算了 */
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
  const mp = text.match(/["']?mixed-port["']?\s*:\s*(\d+)/i);
  if (mp) keys.mixedPort = parseInt(mp[1], 10);
  const sk = text.match(/["']?secret["']?\s*:\s*["']([^"'\r\n]*)["']/i);
  if (sk) keys.secret = sk[1].trim();
  return keys;
}

function looksLikeClientConfig(filePath, text) {
  if (/external-controller|mixed-port/i.test(text)) return true;
  if (/^proxies\s*:/im.test(text) && /^proxy-groups\s*:/im.test(text)) return true;
  if (/^\s*rules\s*:/im.test(text) && /GEOIP|MATCH|DOMAIN-SUFFIX/i.test(text)) return true;
  return /patchClashConfig|clashConfig|verge/i.test(path.basename(path.dirname(filePath)));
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
      // 精确命中：*.yaml / *.yml；json 只认名字像配置的，避免把浏览器级 json 全扫了
      const isYaml = lower.endsWith('.yaml') || lower.endsWith('.yml');
      const isJson = lower.endsWith('.json') && /(pref|config|setting|clash|verge|mihomo|profile)/i.test(lower);
      if (!isYaml && !isJson) continue;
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
  const withController = configs.filter((c) => c.keys.externalController !== undefined);
  return {
    /** 明确写了 external-controller 的（不管值是空还是地址） */
    controllerFiles: withController.map((c) => ({
      file: c.file,
      value: c.keys.externalController,
      enabled: !!c.keys.externalController,
      mixedPort: c.keys.mixedPort ?? null,
    })),
    others: configs
      .filter((c) => c.keys.externalController === undefined)
      .map((c) => ({ file: c.file, mixedPort: c.keys.mixedPort ?? null })),
  };
}

export async function discoverAll() {
  const t0 = Date.now();
  const [ports, procs] = await Promise.all([P.listeningPorts(), listProcesses()]);

  const clients = procs
    .filter((p) => CLIENT_RE.test(p.ProcessName || '') || CLIENT_RE.test(p.Path || ''))
    .map((p) => ({
      pid: p.Id,
      name: p.ProcessName,
      path: p.Path,
      /** 内核类进程通常带 core/helper/service 后缀 */
      isCore: /core|helper|service|tun|daemon/i.test(p.ProcessName || ''),
    }))
    .filter((c) => c.path);

  const exeDirs = clients.flatMap((c) => dirCandidatesFromExe(c.path));
  const fallbackDirs = clients.length ? [] : dirCandidatesFromAppData();
  const configs = await scanConfigs(uniq([...exeDirs, ...fallbackDirs]));

  const candidates = uniq(configs.map((c) => c.file));
  const grouped = groupConfigs(configs);

  // 控制接口：先扫已知端口
  const knownPorts = ports.filter((p) => p.known).map((p) => p.port);
  const controller = await P.findController(knownPorts);

  // 状态判定
  let verdict;
  if (controller) {
    verdict = 'already-on';
  } else if (grouped.controllerFiles.some((c) => c.enabled)) {
    verdict = 'configured-but-off';
  } else if (grouped.controllerFiles.length) {
    verdict = 'off';
  } else {
    verdict = 'unknown';
  }

  const hints = [];
  if (verdict === 'already-on') {
    hints.push(`控制接口已在 ${controller.base} 运行（版本 ${controller.version}），可以直接读取分组。`);
  } else if (verdict === 'configured-but-off') {
    const f = grouped.controllerFiles.find((c) => c.enabled);
    hints.push(`配置里已经写了 ${f.value}，但端口没监听 —— 通常是改完没重启内核，或客户端把值写回去了。`);
  } else if (verdict === 'off') {
    hints.push('找到了配置文件，但 external-controller 是空的 —— 客户端没有开启控制接口。');
  } else {
    hints.push('没找到任何 Clash 系配置文件。可能是未知客户端、便携版装在非常规目录，或根本没在跑。');
  }
  if (!clients.length) hints.push('没有检测到正在运行的代理客户端进程。');

  return {
    ok: true,
    elapsed: (Date.now() - t0) / 1000,
    verdict,
    clients,
    configs: candidates,
    controllerFiles: grouped.controllerFiles,
    otherConfigs: grouped.others.slice(0, 20),
    controller,
    ports: ports.slice(0, 40),
    hints,
  };
}
