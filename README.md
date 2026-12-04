# gcheck for Windows

> 从 **Google 的视角**体检你的代理节点。

普通的 IP 检查告诉你「这个 IP 归属地是哪里」；gcheck 告诉你「**Google 认为你在哪里**」。这两件事经常不一致——而那正是 Gemini 打不开、Google 账号地区被判错、改区申请被拒的真正原因。

```
ipinfo 说： 美国 / 洛杉矶          ✅ 看起来没问题
Google 说： 香港                   ❌ 302 跳 google.com.hk
                                      → Gemini 拒绝服务
                                      → 改区申请被判「资料不一致」
```

![界面截图](docs/promo-hero.png)

<details>
<summary>展开看检测结果与遍历结果</summary>

单个节点检测：出口 IP、IP 库归属、Google 视角、Gemini 页面四层证据并排。

![检测结果](docs/promo-detect.png)

遍历分组节点：一次跑完整个分组，直接标出哪些节点被 Google 当成香港/中国。

![遍历结果](docs/promo-sweep.png)

</details>

---

## 它解决什么问题

你可能遇到过这些情况：

- 机场标着「美国 IEPL」，`ipinfo.io` 显示洛杉矶，但 Gemini 说「你所在地区不支持」
- 换了好几个节点，每个都「延迟 80ms」，但没有一个能用 Gemini
- 想改 Google 账号地区，却不知道该用哪个节点提交申请
- 自己搭建/购买了一堆节点，不知道哪个真的干净

gcheck 用一个可验证的判据回答：**Google 到底把这条出口当成什么地区。**

---

## 快速开始

### 环境要求

| 依赖 | 说明 |
|---|---|
| Windows 10/11 | 目前仅支持 Windows（依赖 `reg`、`netstat`、`tasklist`） |
| Node.js ≥ 18 | 用 `node -v` 检查 |
| `curl` | Win10 1803+ 自带，无需安装 |
| 代理客户端 | 任意：Clash / Mihomo / Clash Verge / FlClash / sing-box / V2RayN 等，甚至手机共享过来的代理 |

**零第三方依赖，不需要 `npm install`。**

### 网页版（推荐）

```bash
git clone https://github.com/Telecon-jp/gcheck-app.git
cd gcheck-app
```

双击 `start.cmd`，浏览器会自动打开 `http://127.0.0.1:7888`。

或者手动：

```bash
node server.mjs
```

### 命令行

```bash
node bin/gcheck.mjs                                    # 自动读取 Windows 系统代理
node bin/gcheck.mjs --proxy http://127.0.0.1:7877
node bin/gcheck.mjs --proxy-file list.txt              # 一行一个，批量测
node bin/gcheck.mjs --clash http://127.0.0.1:9090 --group "🌐 Google"
node bin/gcheck.mjs --json                             # 机器可读输出
```

退出码：`0` 全部正常 · `2` 存在被 Google 标记的节点 · `1` 出错。

---

## 判据

不带 Cookie、不带 `Accept-Language`，向 `https://www.google.com/` 连续发 N 次请求：

| 响应 | Google 认为你在 |
|---|---|
| `200` 停在 `www.google.com` | 全球（未被地区重定向）✅ |
| `302` → `www.google.com.hk` | 香港 / 中国 ⚠️ |
| 超时 / `000` | 节点不通或超时 ❌ |

> **注意「全球」不等于「美国」**。Google 只会把港澳台/中国大陆等少数地区 302 到国别站；日本、加拿大、德国、新加坡的出口同样是 `200` 停在 `.com`。所以「全球」的正确读法是「**没有被地区重定向**」，具体在哪个国家要看上面的「出口 IP」。
>
> 另外，**「出口 IP」和「Google 出口」可能是两条链路**：很多机场会把 `google` 关键字单独分流到「🌐 Google」组，而你手选的节点可能只影响兜底流量。结果是 `ipinfo` 显示东京、Google 却从加拿大出去。程序会额外显示一行「Google 出口：节点名（分组 🌐 Google）」，就是为了让你一眼看出这种分叉。

同时抓取：出口 IP、第三方 IP 库归属地、`gemini.google.com/app` 的状态码 / 耗时 / 体积 / 拦截关键字。

### 为什么要采样多次

Google 的 `.hk` 跳转**本身就有抖动**。实测同一个 IP 连发 5 次，可能出现 `1 × 200 + 4 × 302`。因此：

- 快速筛：采样 1 次（默认，快）
- 最终确认：采样 3 次，看「跳 hk 次数 / 采样数」

程序会把每一档都列出来，而不是只给一个布尔值。

---

## 四种用法

### 0. 发现客户端与控制接口（只读）

点「扫描本机」，自动找出：正在运行的代理客户端、它的 exe 路径、配置文件位置、控制接口开没开。

**不写文件、不杀进程、不改配置。**

发现链如下（**不依赖任何固定路径**，换用户名、换安装盘、换客户端都能工作）：

```
运行中的进程（按名字模糊匹配 clash / mihomo / verge / sing-box / v2ray …）
        ↓ 查进程 Path（系统给出，绝对准确）
exe 真实路径
        ↓ 从 exe 目录推导 + %APPDATA% / %LOCALAPPDATA% 候选
候选数据目录
        ↓ 读文件内容，认 external-controller / mixed-port / proxies 这些键
配置文件（可能有多份：主配置、订阅 profile、prefs）
        ↓ 逐个端口试 /version
控制接口是否真的在监听
```

四种结论：`已在运行` / `配置写了但没监听` / `客户端没开` / `没找到配置文件`。

### 1. 检测单个代理

留空 → 自动读 Windows 系统代理；也可手动填 `http://127.0.0.1:7877`。

点「自动发现本机代理」会扫描本机监听端口，把像代理的挑出来做成可点击的标签（支持 TUN 模式、V2RayN 等不写系统代理的客户端）。

### 2. 批量检测

一行一个代理，任意协议前缀（`http://` / `socks5://`），逐个跑完出表。

**不切换任何节点、不需要任何 API**，所以任何客户端都适用。

### 3. 遍历分组节点（可选）

读取 Clash 系分组，把组内每个节点切过去测一遍，结束自动还原。

需要客户端开放 Clash 兼容的控制接口：

| 客户端 | 怎么开 |
|---|---|
| Clash / Mihomo | 设置 → 外部控制 / External Controller → `127.0.0.1:9090` |
| Clash Verge / FlClash | 设置 → 外部控制，同上 |
| sing-box | `experimental.clash_api.external_controller = "127.0.0.1:9090"` |
| 其余客户端 | 不支持此功能，用上面两种方式即可 |

> 很多客户端的这个开关藏在**高级/开发者设置**里，甚至界面上根本没有入口（只能改配置文件）。开不出来也没关系——前两种模式完全不依赖它。

**换一台机器也能用吗？** 能，只要满足三个条件：Clash 系客户端 + 控制接口开着 + 本地有 `curl.exe`（Win10/11 自带）。程序里没有写死任何路径或端口：

| 容易不一样的地方 | 程序怎么处理 |
|---|---|
| 控制地址 | 可填，或用「自动探测控制接口」扫 9090/9091/9097… |
| 密钥 secret | 有独立输入框（Clash Verge 常会自己生成一个随机密钥） |
| 混合端口 | 从内核 `/configs` 自动读，读不到就退回走系统/TUN 链路 |
| 分组名字 | 从 `/proxies` 动态列出，不预设名字 |
| 兜底分组 | 自动按名字识别（漏网 / 兜底 / final / 其他流量 / 默认 / match），识别不到会**明确提示本次只测 Google 视角**，不会静默出错 |

---

## 结果管理

| 能力 | 说明 |
|---|---|
| 本机时间戳 | 每条结果头部显示测试时刻（`2026-12-02 21:01:42`），取的是**你电脑的本地时间**，方便对照"当时我用的是哪条线路/哪个网络" |
| 单条删除 | 结果卡右上角 `✕`，只删这一条 |
| 全部清空 | 汇总栏 →「清空记录」，清完汇总栏自动收起 |
| CSV 导出 | 第一列就是 `测试时间`，按本地时区格式化，Excel 直接可读 |

时间戳由浏览器本地生成（不是服务器时间），所以跨时区、跨设备看到的都是"你自己那台机器的时钟"。

---

## 遍历时的两个坑

这两个坑我们都踩过，写进代码了。

### 坑 1：出口 IP 永远显示同一个值

因为 `www.google.com` 和 `ipinfo.io` 走的是**两条不同的链路**：

```
www.google.com  → 规则 DomainKeyword:google  →  🌐 Google 组（正在被测的）
ipinfo.io       → 兜底规则 Match             →  🐟 漏网之鱼  →  🦄 独角兽
```

只切「🌐 Google」时，「🐟 漏网之鱼」纹丝不动，出口 IP 自然不变。

**解法**：勾上「同时切换『🐟 漏网之鱼』以测真实出口」，两个组一起切，结束一起还原。

> 副作用：遍历期间其它流量也会短暂走到被测节点。每个节点约 2 秒。

### 坑 2：单次采样会误判

见上文「为什么要采样多次」。遍历默认 1 次是为了速度，最终确认建议 3 次。

---

## 工作原理

### 探测层：为什么用 `curl.exe` 而不是 `fetch`

Node 内置的 `fetch` / `undici` **不支持 `http://` 代理和 `socks5` 代理**（要自己写 dispatcher，还容易踩 TLS 的坑）。而 `curl` 原生支持全部代理协议、超时、重定向控制，且 Windows 自带。

所以所有探测请求都通过 `child_process.execFile('curl.exe', …)` 发出——这也是为什么这个工具能同时支持 HTTP 代理、SOCKS5 代理、TUN 模式。

### 为什么叫「Google 视角」

Google 的 `.hk` 跳转是**请求级的 IP 地理判定**，和你的账号无关：同一个账号，换个出口 IP，结果就变。

这也意味着：**不跳 `.hk` ≠ 一定能用 Gemini**。账号关联地区是另一套机制（见 FAQ）。

---

## 隐私与安全

| 项 | 现状 |
|---|---|
| 数据收集 | **无**。没有遥测、没有统计、没有外部上报 |
| 网络监听 | 只监听 `127.0.0.1`，局域网内其它设备访问不到 |
| 发出的请求 | 仅 `www.google.com`、`ipinfo.io`，勾选后加 `gemini.google.com/app` |
| Cookie | 一律不带，每次都是匿名会话 |
| 发现功能 | 纯只读，不写配置、不杀进程 |
| 遍历功能 | **有副作用**（会切换节点），需手动勾选且结束自动还原 |

### 本地服务的访问边界

服务虽然只绑 `127.0.0.1`，但"只绑回环"并不等于"只有你能用"——浏览器里的任意网页也够得到 `127.0.0.1`。所以加了两道门：

| 门 | 做法 | 挡住的攻击 |
|---|---|---|
| Host 校验 | 只接受 `127.0.0.1` / `localhost` / `[::1]` 的 Host 头，否则 403 | **DNS rebinding**：攻击者把自己的域名解析到 `127.0.0.1`，靠"同源"读走 `/api/discover-client` 里的客户端和配置路径 |
| Content-Type 校验 | 所有写接口只收 `application/json`，否则 415 | **跨站简单请求**：`text/plain` / 表单这类不触发预检的 POST，能直接打到 `/api/sweep` 切换你的节点 |

代理地址参数另外做了格式白名单（`http(s)://` / `socks5(h)://` + 主机 + 端口），挡掉 `file://` 之类的奇怪输入和参数注入。

**仍然没有鉴权，这是有意的取舍。** 同一台机器上、以你身份运行的任何程序，都能直接调这些接口。加 token 防不住"已经在本机跑起来的东西"——它读得到配置文件，也读得到进程内存；而浏览器那条路已经被上面两道门堵住了。

对应的使用建议只有一句：**不要把 7888 端口映射到公网**（别用 `netsh interface portproxy`、别做端口转发）。

### 会不会被 Google 标记为危险账号？

不会。匿名、无 Cookie、不登录——Google 无法把这些请求关联到你的账号。

真正可能受影响的是**节点 IP 可能被限流**：一次全组遍历约 76 个请求，平均每个出口 IP 只有 2 次，比正常打开一次浏览器还少。但如果你反复遍历同一个组、或把采样开到 5，可能触发验证页，导致「假死」污染结果。

建议：日常用采样 1，选定节点后再单独复核。

---

## 已知局限

- 不跳 `.hk` ≠ 登录后 Gemini 一定能用（还看账号关联地区）
- `gemini.google.com/app` 返回 200 只是**匿名页**可访问
- 机房 IP 容易被 Google 判成香港/中国；家宽 IP 通过率更高
- 测的是代理出口；浏览器若装了代理类扩展（VeePN 等）会覆盖系统代理，测出来的不是浏览器真实出口
- 仅支持 Windows
- 只支持 Clash 系控制接口（Mihomo / sing-box 的 clash_api），其它客户端只能用批量模式
- 本地服务**没有鉴权**：同机、同用户运行的程序可以直接调用全部接口（浏览器侧已用 Host + Content-Type 校验挡住，见上一节）
- 遍历中途若**服务进程本身被强杀**，还原逻辑来不及执行，节点会停在最后一个被测节点上；正常关标签页/关浏览器不受影响（服务端会在 `finally` 里还原）
- 混合端口优先取内核 `/configs` 的值；若只开了 TUN、没有 mixed-port，则改用当前系统链路实测，此时"出口 IP"反映的是系统链路而非被测节点

---

## FAQ

**Q：「跳 hk」是什么意思？**

Google 会根据请求来源 IP 决定给你哪个地区版本。中国大陆、香港、澳门的 IP 会被 302 重定向到 `www.google.com.hk`，并带上 `hl=zh-CN&pref=hkredirect` 参数。这是 Google 把你当香港/中国区的直接证据。

**Q：我明明挂着日本节点，为什么「Google 视角」显示全球（或美国）？**

两个原因，都很常见：

1. **「全球」不等于「美国」**，它只表示「没有被地区重定向」。日本、加拿大、德国、新加坡的出口访问 `www.google.com` 都是 `200` 停在 `.com`。
2. **你选的节点可能根本没在处理 Google 流量**。多数机场会把 `google` 关键字单独分流到一个「🌐 Google」组，你手选的节点只影响兜底流量（`ipinfo` 这类）。打开结果卡里的「Google 出口」一行，就能看到 Google 实际走的是哪个节点。

发现分叉后，去 Clash 里把「🌐 Google」组切到你想用的节点，再点一次检测即可。

**Q：我的账号地区已经是美国了，为什么还用不了 Gemini？**

三条链路要同时对：① 出口 IP 不在受限地区（本工具负责这个）② 账号关联地区在支持范围内（`policies.google.com/terms` 可以看）③ 桌面端/浏览器没有绕过代理。三者缺一不可。

**Q：双击 `start.cmd` 没反应 / 窗口一闪而过？**

旧版本（v4.0 及更早）的 `start.cmd` 在仓库里是 LF 换行，Windows 的 `cmd.exe` 只认 CRLF，下载后会解析失败——典型症状是窗口闪一下就没了，或者报 `'d' 不是内部或外部命令`。

已修复：仓库里现在用 `.gitattributes` 的 `*.cmd -text` 强制按原样（CRLF）存储。如果你手上的还是旧版：

1. 重新从 GitHub 下载最新版（推荐）；
2. 或者用记事本 / Notepad++ 打开 `start.cmd`，改成 Windows(CRLF) 换行后保存；
3. 或者直接在该目录打开终端运行 `node server.mjs`。

**Q：能测 socks5 吗？**

可以，`--proxy socks5://127.0.0.1:1080` 或批量列表里直接写。

**Q：支持 macOS / Linux 吗？**

暂不支持。发现功能依赖 `reg` / `netstat` / `tasklist`。欢迎 PR——把这三个命令抽象成平台适配层即可。

**Q：为什么不打包成 exe？**

依赖 Node 是刻意的取舍：代码可以审计（安全工具的底线）、不需要信任第三方二进制、改起来方便。如果你需要单文件分发，可以用 `pkg` 或 `node --experimental-sea-config` 自行打包。

---

## 开发

### 目录结构

```
gcheck/
├─ start.cmd              双击启动（Windows）
├─ server.mjs             本地 Web 服务 + API
├─ lib/
│  ├─ probe.mjs           探测引擎（网页版与 CLI 共用）
│  └─ discover.mjs        客户端/配置/控制接口发现（只读）
├─ bin/gcheck.mjs         命令行入口
├─ public/                网页界面（原生 HTML/CSS/JS，无框架无构建）
├─ docs/promo-hero.png
│  ├─ docs/promo-detect.png
│  └─ docs/promo-sweep.png
```

### API

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/env` | 系统代理与运行环境 |
| GET | `/api/discover` | 扫描本机监听端口，挑出疑似代理 |
| GET | `/api/discover-client` | 只读发现：客户端进程、配置文件、控制接口状态 |
| POST | `/api/check` | 检测单个代理 `{proxy, samples, gemini}` |
| POST | `/api/batch` | 批量检测，返回 NDJSON 流 |
| POST | `/api/find-controller` | 自动探测 Clash 系控制接口 |
| POST | `/api/groups` | 列出分组 `{base, secret}` |
| POST | `/api/sweep` | 遍历分组，返回 NDJSON 流 |

流式接口用 NDJSON（一行一个 JSON），前端边收边渲染。

### 加一个新客户端适配器

`lib/discover.mjs` 里现在是通用发现逻辑（进程名正则 + 内容签名），大部分客户端不需要改代码就能认出来。只有当某个客户端把配置存在**非文件**位置（比如数据库、注册表）时，才需要加专用适配器。

---

## 许可

[MIT](LICENSE)

## 免责声明

本项目与 Google、Clash、Mihomo 及各代理服务商均无关联。仅供个人检测自己的网络环境使用。使用者需自行遵守所在地区法律法规及服务条款。

---

<details>
<summary>English summary</summary>

**gcheck** checks your proxy exits the way **Google** sees them, not the way IP databases do.

Many nodes advertise "US / Los Angeles" and still get redirected to `google.com.hk` — which breaks Gemini and gets region-change requests rejected. gcheck probes `www.google.com` without cookies and reports whether Google treats your exit as US/global or as Hong Kong/China.

- Zero dependencies, Node.js ≥ 18, Windows only
- Works with any client: Clash/Mihomo, sing-box, V2RayN, or a phone hotspot proxy
- Three modes: single proxy, batch list, or full Clash-group sweep (restores your original node)
- Read-only client discovery: finds the running client, its config files and control endpoint without touching anything

</details>
