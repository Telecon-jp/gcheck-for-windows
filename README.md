# gcheck · Google 视角的节点体检

> 普通 IP 检查告诉你「这个 IP 归属地是哪里」；
> gcheck 告诉你「**Google 认为你在哪里**」。
> 两者经常打架 —— 那正是 Gemini 用不了的真正原因。

```
ipinfo 说：美国 / 洛杉矶        ✅ 看起来没问题
Google 说：香港                 ❌ 302 跳 google.com.hk
                                → Gemini 拒绝服务
                                → 改区申请被判「资料不一致」
```

## 不绑定任何客户端

| 你的客户端 | 怎么用 |
|---|---|
| Clash / Mihomo / Clash Verge / FlClash | 三种模式都能用，可用「自动探测控制接口」遍历全组 |
| sing-box（开了 clash_api） | 同上 |
| V2RayN / Xray / v2rayNG | 用「批量检测」，填本地端口（如 10809、10808） |
| Shadowrocket / Quantumult X / Surge | 把局域网地址 `http://电脑IP:端口` 填进「检测代理」 |
| Windows 系统代理模式 | 留空即可，自动读取注册表 |
| TUN / 全局模式 | 用「自动发现本机代理」扫出端口，勾选后直接测 |

**核心检测完全不需要控制接口**，只有「遍历分组」这一个可选功能依赖 Clash 系 API。

## 快速开始

双击 `start.cmd`，浏览器自动打开 `http://127.0.0.1:7888`。

或：

```powershell
cd gcheck-app
node server.mjs
```

零第三方依赖，不需要 `npm install`。

## 三种用法

### 0. 发现客户端与控制接口（只读）
点「扫描本机」，程序会自己找出：正在运行的代理客户端、它的 exe 路径、配置文件位置，以及控制接口开没开。**不写文件、不杀进程、不改配置。**

发现链是这样的（不依赖任何固定路径）：

```
运行中的进程（按名字模糊匹配 clash/mihomo/verge/sing-box/v2ray…）
        ↓ 查进程的 Path（系统给出，绝对准确）
exe 真实路径
        ↓ 从 exe 目录推导 + %APPDATA%/%LOCALAPPDATA% 候选
候选数据目录
        ↓ 读文件内容，认 external-controller / mixed-port / proxies 这些键
配置文件（可能是多份：主配置、订阅 profile、prefs）
        ↓ 逐个端口试 /version
控制接口是否真的在监听
```

四种结论：`已在运行` / `配置写了但没监听` / `客户端没开` / `没找到配置文件`。

### 1. 检测单个代理
留空 → 自动读 Windows 系统代理；也可手动填 `http://127.0.0.1:7877`。
点「自动发现本机代理」会扫描本机所有监听端口，把像代理的挑出来做成可点击的标签。

### 2. 批量检测
一行一个代理，任意协议前缀（http / socks5），逐个跑完出表。
**不切换任何节点、不需要任何 API**，所以任何客户端都适用。

### 3. 遍历分组节点（可选）
点「自动探测控制接口」，找到后读取分组，一键把组内每个节点切过去测一遍，结束自动还原原节点。

**出口 IP 为什么会一直是同一个？** 因为 `www.google.com` 和 `ipinfo.io` 走的是**两条不同的链路**：

```
www.google.com  → 规则 DomainKeyword:google  →  🌐 Google 组（正在被测的）
ipinfo.io       → 兜底 Match                →  🐟 漏网之鱼  →  🦄 独角兽
```

只切「🌐 Google」时，ipinfo 那条链路纹丝不动，所以出口 IP 列永远是同一个值。
勾上「同时切换『🐟 漏网之鱼』」后，两个组一起切，出口 IP 才会跟着节点变（遍历期间其它流量也会短暂走被测节点，结束自动还原）。

需要客户端开放 Clash 兼容的控制接口：
- Clash / Mihomo：设置 → 外部控制 → `127.0.0.1:9090`
- sing-box：`experimental.clash_api.external_controller = "127.0.0.1:9090"`
- 其余客户端不支持此功能，用上面两种方式即可

## 命令行

```powershell
node bin/gcheck.mjs                                   # 自动读系统代理
node bin/gcheck.mjs --proxy http://127.0.0.1:7877
node bin/gcheck.mjs --proxy-file list.txt             # 批量
node bin/gcheck.mjs --clash http://127.0.0.1:9090 --group "🌐 Google"
node bin/gcheck.mjs --json                            # 机器可读
```

退出码：`0` 全部正常 · `2` 存在被标记节点 · `1` 出错。

## 判据

不带 Cookie、不带 `Accept-Language`，向 `https://www.google.com/` 连发 N 次：

| 响应 | Google 认为你在 |
|---|---|
| `200` 停在 `www.google.com` | 美国 / 全球区 ✅ |
| `302` → `www.google.com.hk` | 香港 / 中国 ⚠️ |
| 超时 / `000` | 节点不通 ❌ |

同时抓取出口 IP、第三方归属地、`gemini.google.com/app` 的状态/耗时/体积/拦截关键字。

## 目录结构

```
gcheck-app/
├─ start.cmd              双击启动（Windows）
├─ server.mjs             本地 Web 服务 + API
├─ lib/probe.mjs          探测引擎（网页版与 CLI 共用）
├─ lib/discover.mjs       客户端/配置/控制接口发现（只读）
├─ bin/gcheck.mjs         命令行入口
├─ public/                网页界面
│  ├─ index.html
│  ├─ style.css
│  └─ app.js
├─ package.json
└─ README.md
```

## API（可二次开发）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/env` | 系统代理与运行环境 |
| GET | `/api/discover` | 扫描本机监听端口，挑出疑似代理 |
| GET | `/api/discover-client` | 只读发现：客户端进程、配置文件、控制接口状态 |
| POST | `/api/check` | 检测单个代理 `{proxy,samples,gemini}` |
| POST | `/api/batch` | 批量检测，返回 NDJSON 流 |
| POST | `/api/find-controller` | 自动探测 Clash 系控制接口 |
| POST | `/api/groups` | 列出分组 `{base,secret}` |
| POST | `/api/sweep` | 遍历分组，返回 NDJSON 流 |

## 已知局限

- 不跳 `.hk` ≠ 登录后 Gemini 一定能用（还看账号关联地区）
- `gemini.google.com/app` 返回 200 只是**匿名页**可访问
- 机房 IP 容易被 Google 判成香港/中国；家宽 IP 通过率更高
- 测的是代理出口；浏览器若装了代理类扩展（VeePN 等）会覆盖系统代理
- 仅支持 Windows（依赖 `reg`、`netstat`、`tasklist`、`curl.exe`）
