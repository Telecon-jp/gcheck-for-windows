# gcheck

> 从 **Google / YouTube / Gemini / Claude / ChatGPT** 的真实视角体检你的代理节点，并排查**时区、IPv6 双栈、DNS 与 WebRTC** 隐形泄漏。
> 支持 **Windows / macOS / Linux**，零第三方依赖，无需 `npm install`。

普通的 IP 检查只告诉你「IP 库认为你在哪」；`gcheck` 把体检拆成清晰的两层：

- **通用检测（本机环境与隐形泄漏）**：出口 IP 与机房/住宅类型、浏览器时区与语言一致性、IPv6 双栈泄漏（IPv4 海外但 IPv6 送中）、递归 DNS 出口、浏览器原生 WebRTC 泄漏。
- **平台专门检测（多平台 AI 视角）**：Google `.hk` 跳转采样、YouTube Premium 送中（`INNERTUBE_CONTEXT_GL`）、Gemini 匿名页、Claude 视角（`cdn-cgi/trace` + CF 拦截）、ChatGPT 视角（`cdn-cgi/trace` + CF 拦截），以及**跨平台分流分叉 / 动态多出口池**自动告警。

```
ipinfo 说： 美国 / 洛杉矶          ✅ 看起来没问题
Google 说： 香港                   ❌ 302 跳 google.com.hk → Gemini 拒绝服务
Claude 说： loc=HK                 ❌ 规则分流分叉 → 登录即封号高危
IPv6   说： loc=CN                 ❌ 双栈送中 → 挂着梯子仍暴露国内
```

---

## 快速开始

### 环境要求

| 依赖 | 说明 |
|---|---|
| 操作系统 | **Windows 10/11**、**macOS**、**Linux**（含 Android Termux） |
| Node.js ≥ 18 | 用 `node -v` 检查 |
| `curl` | Windows 10 1803+、macOS 与大多数 Linux 自带 |
| 代理 / VPN | 任意客户端：Clash / Mihomo / Clash Verge / FlClash / sing-box / Surge / V2RayN / Hiddify / 机场专用客户端 / 商业 VPN（Tailscale / WARP / NordVPN / Proton / Mullvad 等） |

**零第三方依赖，clone 后直接运行。**

### 网页版（推荐）

```bash
git clone https://github.com/Telecon-jp/gcheck-app.git
cd gcheck-app
```

- **Windows**：双击 `start.cmd`
- **macOS**：双击 `start.command`（或终端执行 `./start.sh`）
- **Linux**：终端执行 `./start.sh`
- **通用命令**：`node server.mjs`

浏览器会自动打开 `http://127.0.0.1:7888`。

### 命令行（CLI）

```bash
node bin/gcheck.mjs                                              # 自动读取系统代理或活跃 TUN/VPN
node bin/gcheck.mjs --env                                        # 额外执行 IPv6 / DNS / IP类型 体检
node bin/gcheck.mjs --fast                                       # 快速模式（1 次采样，跳过重页面）
node bin/gcheck.mjs --proxy http://127.0.0.1:7890                # 检测指定代理
node bin/gcheck.mjs --proxy-file list.txt                        # 批量检测
node bin/gcheck.mjs --clash http://127.0.0.1:9090 --group "🌐 Google"
node bin/gcheck.mjs --surge http://127.0.0.1:6171 --secret mykey --group "AI"
node bin/gcheck.mjs --json                                       # 机器可读 JSON 输出
```

退出码：`0` 全部正常 · `2` 存在预警/被标记节点 · `1` 出错。

---

## 判据说明

### 1. 通用检测（本机环境与隐形泄漏）

| 检测项 | 探测方式 | 判定逻辑 |
|---|---|---|
| 出口与 IP 类型 | `ipinfo.io/json` + `ip-api.com`（`hosting`/`proxy`/`mobile`） | 区分住宅/商宽 ISP、移动网络、机房/数据中心 IP、已知代理池 |
| 时区与语言 | 对比浏览器真实 `Intl` 时区/语言与出口 `timezone` | 一致为绿；跨时区标黄提示（日常用 AI 影响小，改区/注册/支付高危） |
| IPv6 双栈泄漏 | 分别用 `curl -4` 和 `curl -6` 探测 Cloudflare trace | 无 IPv6 或双栈同区为绿；IPv6 暴露国内 `CN` 标红（双栈送中）；跨区标黄 |
| DNS 解析出口 | `edns.ip-api.com`（32 位随机子域名） | 落在中国大陆标红（DNS 泄漏）；出口在非港澳地区但 DNS 落在香港标黄跨区；其余海外正常为绿 |
| WebRTC 泄漏 | 主力浏览器原生 `RTCPeerConnection` + 公共 STUN | 暴露与代理出口不同的公网 IP 标红；与出口一致或受 mDNS/浏览器隐私保护为绿 |

### 2. 平台专门检测（多平台 AI 视角）

| 平台 | 探测方式 | 判定逻辑 |
|---|---|---|
| Google 视角 | 匿名多次请求 `https://www.google.com/` 抓 302 `Location` | `200` 停在 `.com` 为正常（未地区重定向）；跳 `.com.hk`/`.cn` 标黄 |
| YouTube 送中 | 解析 `youtube.com/premium` 的 `INNERTUBE_CONTEXT_GL` | 识别出 `CN` 或地区不可用即标黄（可抓出不跳 `.hk` 但已被 Google 送中的隐形节点） |
| Gemini 页面 | 匿名访问 `gemini.google.com/app` | 核对状态码、体积与地区不支持字样（匿名页 200 不代表账号地区已解限） |
| Claude 视角 | `claude.ai/cdn-cgi/trace` + 可选入口页拦截检查 | `loc` 为 `CN/HK/RU` 等受限区标红；硬 403 标黄；地区正常但 `curl` 触发 CF 常规验证盾保持绿灯并温和标注 |
| ChatGPT 视角 | `chatgpt.com/cdn-cgi/trace` + 可选入口页拦截检查 | 同上 |
| 分流分叉检测 | 横向比对 `ipinfo` / `Claude` / `ChatGPT` 的出口 IP 与地区 | 出口跨国家分叉或同节点多出口 IP 漂移自动标黄预警 |

---

## 四大核心模式

### 1. 综合体检（通用检测 + 平台专门检测）
- **通用检测区**：5 格 KPI 磁贴一键核对出口类型、时区/语言、IPv6 双栈、DNS 出口与浏览器 WebRTC 泄漏。
- **平台专门检测台**：按需开关 Google / YouTube / Gemini / Claude / ChatGPT，自动发现本机代理端口，支持卡片与矩阵表双视图及按平台筛选。
- **监听切换自动测（Watch Mode）**：专为**商业 VPN（NordVPN / Proton / Tailscale / WARP 等）、V2RayN 及机场专用客户端**设计——开启后每 3 秒轻查出口 IP，你在 VPN 软件里手动切节点，`gcheck` 自动触发体检并汇总到对比表。

### 2. 分组遍历（支持 Clash 系 & macOS Surge）
- 自动探测 **Clash / Mihomo / Clash Verge / FlClash / sing-box (`clash_api`)** 与 **macOS Surge (`HTTP API`)**；
- 逐个切换组内节点体检，支持联动切换兜底分组（测真实出口 IP），遍历时自动切为紧凑**矩阵对比表**，点击任意行可展开 302 URL 与 `cdn-cgi/trace` 原始证据；
- 无论遍历完成、报错还是关闭页面，服务端都会在 `finally` 中自动还原原始节点。

### 3. 批量代理（客户端无关）
- 每行填一个 `http://` 或 `socks5://` 代理（支持局域网手机共享代理，如 `http://192.168.1.50:7890`），无需控制接口即可批量跑完并输出矩阵对比表与 CSV。

### 4. L0 只读发现
- 跨平台只读扫描运行中的代理进程（覆盖主流客户端，并**支持按系统代理/监听端口反查任意小众或机场专用客户端进程**）、活跃虚拟网卡品牌（Clash / sing-box / Surge / Tailscale / WARP / WireGuard / NordVPN / Proton / Mullvad / OpenVPN）、配置文件以及 Clash / Surge 控制接口状态。

---

## macOS / Linux 协作者验证清单

如果你在 macOS 或 Linux 上运行本工具，可按以下清单快速验证平台适配层：

1. **运行单元测试**：`npm test`（或 `node --test test/smoke.test.mjs`），确认 10 项跨平台解析与引擎测试全部通过。
2. **启动服务**：macOS 双击 `start.command` 或终端执行 `./start.sh`；Linux 执行 `./start.sh`。
3. **验证系统代理与 TUN 识别**：检查页面右上角胶囊是否正确识别当前系统代理（`scutil --proxy` / `http_proxy` / `gsettings`）或虚拟网卡品牌（`ifconfig utun*` / `ip link`）。
4. **验证 L0 扫描与端口发现**：进入「发现客户端」Tab 点击「扫描本机环境」，确认 `lsof` / `ss` / `ps` 能正常列出本机监听端口和客户端进程。
5. **macOS Surge HTTP API 遍历**：在 Surge 设置开启 HTTP API（如 `127.0.0.1:6171`），进入「分组遍历」填入地址与 `X-Key` 测试读取分组与自动切换还原。

---

## 常见问题（FAQ）

**Q：Claude / ChatGPT 显示「地区正常 (US) · 入口有 CF 验证盾」是什么意思？**
Cloudflare 对 `curl` 等非浏览器 TLS 指纹非常敏感，哪怕干净节点访问登录页也常会返回常规人机验证盾。只要 `loc` 地区正常、真实浏览器过一次验证码即可正常使用，因此工具将其归为绿灯并做温和标注；只有真正落入受限地区（`CN/HK`）或硬 403 拒绝时才会标红/标黄。

**Q：我用的是机场专用客户端或商业 VPN，能自动遍历所有节点吗？**
不能自动切换（因为这类客户端未开放标准的 Clash / Surge 控制接口），但可以正常做全部体检。建议打开「综合体检」里的 **`监听切换自动测`** 并切到 **`矩阵表`** 视图，在你的 VPN 里逐个手点切换节点，程序会自动感知出口 IP 变化并把结果汇总到同一张表里。

**Q：为什么节点全绿了，登录 Gemini 还是提示地区不可用？**
Gemini 同时校验三件事：① 出口 IP 不在受限区（本工具检测）；② **Google 账号自身关联地区**（请登录浏览器访问 `https://policies.google.com/terms` 看顶部国家/地区）；③ 浏览器内没有安装覆盖系统代理的 VPN 扩展。

**Q：为什么坚持零依赖、不打包成 exe？**
代理体检工具直接接触本机代理端口与配置，保持零依赖纯源码（不引第三方 `node_modules`、不发闭源二进制）是为了让任何人都能直接审计全部代码。

---

## 隐私与安全边界

- **零数据上报**：无遥测、无统计，所有探测仅在本地发起。
- **匿名无 Cookie**：所有 `curl` 探测不带 Cookie、不登录账号，不会关联你的 Google / Claude / OpenAI 账号。
- **仅监听回环地址**：服务绑定 `127.0.0.1`，并实施 **Host 白名单校验**（防 DNS rebinding）与 **写接口 `application/json` Content-Type 校验**（防跨站表单/简单请求 CSRF）。请勿将 7888 端口映射到公网。

---

## 开发与 API

### 目录结构

```
gcheck-app/
├─ start.cmd / start.command / start.sh   三端启动入口
├─ server.mjs                             本地 Web 服务与流式 API
├─ bin/gcheck.mjs                         跨平台 CLI
├─ lib/
│  ├─ platform/                           Win / macOS / Linux 系统适配层
│  ├─ controller.mjs                      Clash / Surge 控制接口适配
│  ├─ probe.mjs                           通用检测 + 多平台 AI 探测引擎
│  └─ discover.mjs                        L0 只读客户端/配置/网卡发现
├─ public/
│  ├─ index.html & style.css              原生暗色诊断仪表盘
│  └─ js/                                 零构建 ES Modules 前端模块
└─ test/smoke.test.mjs                    零依赖单元测试（node --test）
```

### 本地 HTTP API

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/env` | 运行平台、系统代理与活跃虚拟网卡状态 |
| GET | `/api/discover` | 扫描本机监听端口，挑出候选代理端口 |
| GET | `/api/discover-client` | L0 只读发现：客户端进程（含按端口反查）、TUN/VPN、配置文件与控制接口 |
| POST | `/api/env-check` | 通用环境体检：出口 IP/时区/类型、IPv6 双栈泄漏、DNS 出口 |
| POST | `/api/ip-peek` | 极轻出口 IP 窥探（Watch Mode 监听切换用） |
| POST | `/api/check` | 单代理综合体检（Google / YT / Gemini / Claude / ChatGPT / 分流分叉） |
| POST | `/api/batch` | 批量代理检测（NDJSON 流式返回） |
| POST | `/api/find-controller` | 并发探测 Clash / Surge 控制接口 |
| POST | `/api/groups` | 读取 Clash / Surge 分组列表 |
| POST | `/api/sweep` | 遍历分组节点并自动还原（NDJSON 流式返回） |

## 许可

[MIT](LICENSE)
