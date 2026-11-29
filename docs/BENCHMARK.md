# 线上实测报告

2026-11-29 在线上 (Workers Free, 自定义域名, 单 Bot 单频道) 跑了两轮同样的实测:

| 轮次 | 机器 | 网络 | 用途 |
| --- | --- | --- | --- |
| **主数据** | GitHub Actions `ubuntu-latest` | 机房直连, 无代理环境变量 | 吞吐, 接口耗时, 配合 CF GraphQL 取 CPU 和 D1 行数 |
| 第二数据点 | 作者本机 | 去掉所有代理 (见下文) | 吞吐, 接口耗时, 页面加载 |

- 每轮约 150 次计量请求, 上传约 90 MB 到 Telegram, 不到 Free 日额度的 1%; 结束时测试目录彻底删除 (`purge` 后 `leftNodes: 0`)。
- Worker CPU, 子请求, D1 行读写: 每类操作独占一个整分钟, 由 `scripts/cfstats.mjs` 从 Cloudflare GraphQL 按分钟取出, 与 CF 后台口径一致, 和客户端网络无关。
- 原始数据: [docs/bench/2026-11-29.json](bench/2026-11-29.json) (Actions, #25 之后重跑的 run 46187982155), [docs/bench/2026-11-29-local.json](bench/2026-11-29-local.json) (本机, #25 之前)。
- 上一轮 (2026-11-25, 经代理) 已归档到 [docs/history/benchmark-2026-11-25.md](history/benchmark-2026-11-25.md)。

## 代理与基线

上一轮的客户端数字是经代理测的, 下载只有约 280 KB/s, 测的其实是代理。这一轮这样处理:

- **Actions**: 机器上没有代理, 日志里先打印 `env | grep -i _proxy` (本轮输出 "无代理环境变量")。CF Bot Fight Mode 会拦 Node fetch 的 TLS 指纹, 所以接口请求改用 curl (`TRANSPORT=curl`), 耗时取 curl 自己的 `time_total`, 不含起进程。
- **本机**: `env -u HTTP_PROXY -u HTTPS_PROXY -u ALL_PROXY` (含小写和 `NO_PROXY`) 后再跑; curl 带 `--noproxy '*'`, Chromium 带 `--no-proxy-server`。结果里 `proxy_env: false`。系统层的透明代理 / TUN 无法从进程里排除, 所以要看下面的基线。
- **网络基线**: 同一台机器、同一时刻直连 `speed.cloudflare.com` (下行 25 MB, 上行 10 MB) 和 `telegram.org` (下行 10 MB), 不经过本服务。用它把 "网络本身多快" 和 "本服务多快" 分开: 本服务吞吐 / 基线 才是可以跨机器比较的数字。

## 1. 吞吐与页面加载

<p align="center"><img src="assets/bench-speed.svg" width="100%" alt="吞吐与页面加载"></p>

| | Actions 本服务 | Actions 基线 | 本机 本服务 | 本机 基线 |
| --- | --- | --- | --- | --- |
| 上传 (分片 40 MB, 含 init / commit) | **7.40 MB/s** | CF 101.91 MB/s | **0.74 MB/s** | CF 5.77 MB/s |
| 下载 (完整 40 MB, 4 次平均) | **22.00 MB/s** | CF 181.43, TG 2.31 MB/s | **4.90 MB/s** | CF 3.37, TG 1.86 MB/s |
| 下载 单次 p50 (热) | 810 ms, 约 49 MB/s | | 7.9 s, 约 5 MB/s | |
| 接口往返 (stat / Range p50) | 63 / 55 ms | | 669 / 613 ms | |

页面加载 (本机直连, Playwright, 5 轮中位数; 首次 = 全新浏览器上下文, 重复 = 同一上下文刷新):

| 页面 | 首次 LCP | 首次 load | 首次传输 | 重复 LCP | 重复 load | 重复传输 |
| --- | --- | --- | --- | --- | --- | --- |
| 首页 `/` | 1596 ms | 1858 ms | 328 KB | 288 ms | 263 ms | 3 KB |
| 文件页 `/#/files/` | 1992 ms | 1532 ms | 331 KB | 964 ms | 270 ms | 6 KB |

读数说明:

- **下载** 在 Actions 上单次热请求约 49 MB/s, 只到这轮 CF 基线 (181 MB/s) 的 27%; 上一轮基线 68 MB/s 时热请求约 45 MB/s, 为基线的 66%, 推测服务侧单连接上限在 50 MB/s 左右。4 次平均 22 MB/s 被第一次冷请求 (要先 getFile 再从 TG 拉, p90 5.3 s) 拉低。比同机直连 telegram.org 还快 (推测是 Worker 到 TG 的链路比机房到 telegram.org 好)。本机下载 4.9 MB/s 高于同机 CF 基线 (3.37), 说明本机瓶颈在本地出口而不在服务。
- **上传** 是串行的两段: 客户端 → Worker, Worker → Telegram Bot API, 片收完 TG 回执后才返回。Actions 上 7.4 MB/s, 只有基线的 7% (上一轮基线 48.7 MB/s 时 8.12 MB/s), 瓶颈在 Worker → TG; 本机 0.74 MB/s, 为基线的 13%。
- **页面**: 首次约 330 KB (JS + CSS + 字体), LCP 1.6 到 2 s, 其中 TTFB 约 0.45 s。重复打开 `/assets/*` 全部走浏览器缓存, 只传 3 到 6 KB; 文件页重复 LCP 近 1 s, 是等目录接口返回 (本机到 CF 一次往返约 0.6 s)。
- **Actions 上的页面加载没有数据**: CF 对机房 IP 上的无头 Chrome 弹出人机质询 (Just a moment), `scripts/bench-page.mjs` 会识别并报错, 该步骤 `continue-on-error`, 不影响接口数据。要在 Actions 上测页面, 需要在 CF WAF 里对该 UA 跳过质询。

## 2. 每个接口的开销

<p align="center"><img src="assets/bench-ops.svg" width="100%" alt="每个接口的开销"></p>

| 接口 | Actions p50 | Actions p90 | 本机 p50 | CPU p50 | CPU p99 | D1 行读 / 次 | D1 行写 / 次 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 按路径 stat | 63 ms | 72 ms | 669 ms | 1.8 ms | 6.5 ms | 12 | 0 |
| 列目录 (50 项) | 71 ms | 91 ms | 817 ms | 2.2 ms | 9.4 ms | 60 | 0 |
| 模糊搜索 | 78 ms | 94 ms | 604 ms | 2.4 ms | 14.8 ms | 约节点总数 | 0 |
| Range 读 1 KB | 55 ms | 129 ms | 613 ms | 2.2 ms | 12.7 ms | 约 5 | 0.2 |
| 签名直链 /f 300 KB | 65 ms | 106 ms | 1251 ms | 2.4 ms | 5.6 ms | 约 5 | 0 |
| 一次性上传 300 KB | 971 ms | 2155 ms | 3016 ms | 9.4 ms | 21.8 ms | 20 | 5.3 |
| 分片上传 (每请求, 19 MiB 片) | 1284 ms | 2984 ms | 4602 ms | 2.9 ms | 5.8 ms | 2.5 | 1.5 |
| 完整下载 40 MB (3 片) | 810 ms | 5333 ms | 7893 ms | 8.5 ms | 16.9 ms | 16 | 0.8 |

- Actions 列和 CPU / D1 列是 #25 之后的一轮 (run 46187982155); 本机 p50 列是 #25 之前同日那轮, 只看网络往返。
- 本轮 0 错误, 0 次 429 重试。
- 一次性上传的 CPU 中位数 9.4 ms (#25 之前 14.7 ms), p99 21.8 ms 仍超过 Free 的 10 ms 名义上限; CF 对单次超限有宽限, 本轮没有报错。
- 搜索阶段和收尾清理落在同一分钟, CF 计数混入了删除请求, 行数按上一轮 (约等于节点总数) 计。Range 和完整下载的少量写入同理来自同分钟的后台请求。

### #25 前后对比

#25 把一次性上传改成按 1 MiB 块读流 / 单片原生直通、multipart 不再 `formData()` 且限 1 MiB、URL 远程上传同样按块读、主 app 换 PatternRouter, web 客户端小文件也改走分片。之后在 Actions 上重跑 (run 46187982155, 即上面两节的数据; #25 之前同日那轮的原始数据见提交 682e0e6 里的 `docs/bench/2026-11-29.json`), CPU (p50 / p90 / p99, ms):

| 接口 | #25 之前 | #25 之后 |
| --- | --- | --- |
| 一次性上传 300 KB (`POST /upload` 原始 body) | 14.7 / 23.2 / 25.2 | 9.4 / 15.7 / 21.8 |
| 分片上传 (每请求, 19 MiB 片) | 3.0 / 5.0 / 6.6 | 2.9 / 5.7 / 5.8 |
| 完整下载 40 MB (3 片) | 11.3 / 12.3 / 12.3 | 8.5 / 16.9 / 16.9 |
| Range 读 1 KB | 2.2 / 10.4 / 14.4 | 2.2 / 8.7 / 12.7 |
| 按路径 stat | 1.4 / 2.5 / 19.4 | 1.8 / 2.7 / 6.5 |

本机去代理 + `wrangler tail` 逐请求 (快链路 / `curl --limit-rate 200k` 慢链路, 每格 2~3 次, ms):

| 路径 | 之前 | 之后 快 | 之后 慢 |
| --- | --- | --- | --- |
| `POST /upload` 原始 body 300 KB | 7~16 | 11, 11, 11 | 5, 5, 28 |
| `POST /upload` 原始 body 4 MiB / 12 MiB | 62 / 98 | 4, 18 | 14, 4 |
| `POST /upload` multipart 300 KB | 20~33 | 7, 6 | 20, 20 |
| `POST /upload` multipart 2 MiB 以上 | 132 / 139 (4 / 12 MiB) | 413, 1 ms | 413 |
| 分片 init / chunk 4 MiB / commit (web 客户端) | 1 (chunk) | 1~4 / 2, 2 / 1~3 | 1~4 / 4, 5 / 1~3 |
| WebDAV PUT 2 MiB | (同原始 body) | 7, 8 | 4, 4 |
| URL 远程上传 3 MB | (逐包) | 6, 5 | - |
| MCP upload 200~900 KB (base64) | - | 12~24 | - |
| 完整下载 4 MiB / Range 1 KB | 5 / 1~15 | 6~9 / 3, 8 | 8, 8 |

期间 0 次 exceededCpu / exceededResources。和字节数、链路快慢相关的 CPU 已经去掉 (原始 body 4 MiB 和 300 KB 一样, 慢链路不比快链路高); 剩下的是每个请求的固定开销, 主要在新 isolate 上 (tail 里 wall ≈ 1 s 的请求)。

### #25 第三轮: 启动预热 (00f4509)

剩下的 CPU 几乎都是新 isolate 首个请求的 "首次执行" (V8 懒编译, 建内联缓存, Hono 初始化): 热 isolate 上 `POST /upload` 1~2 ms, 新 isolate 上 7~15 ms。改动:

- `src/services/warmup.ts`: 模块加载时用假 D1 / 假 TG 把上传, 分片, 下载, 直链, MCP, WebDAV 各走一遍。每请求的 cpuTime 不含启动阶段 (另有 1 秒启动上限), 首个真实请求就是热的。全局作用域不许建管道和带 body 的请求/响应, 预热停在那里; 假实现经 `src/lib/rt.ts` 的 AsyncLocalStorage 作用域切换, 不会漏到真实请求。
- 一次性上传在进程内不再签票据和回执 (省 4 次 HMAC + JSON + base64); MCP 内层 app 换 PatternRouter (以前首次调用时编译整张路由大正则)。
- 本机量法: `node scripts/coldcpu/cold.mjs <标签> [场景] [N]` (每个场景 N 个新进程取中位数, 标签以 `-nowarm` 结尾关预热)。node 下新 isolate 首个请求: 原始 body 上传 8~9 → 3.8 ms, MCP 10~11 → 4.6 ms, Range 7 → 4 ms, stat 3.3 → 1.2 ms。

Actions 重跑 (run 46243393608, 原始数据 `docs/bench/2026-11-29-r3.json`), CPU (p50 / p90 / p99, ms):

| 接口 | 第二轮 | 第三轮 (预热) |
| --- | --- | --- |
| 一次性上传 300 KB (`POST /upload` 原始 body) | 9.4 / 15.7 / 21.8 | 5.2 / 8.6 / 10.0 |
| 分片上传 (每请求, 19 MiB 片) | 2.9 / 5.7 / 5.8 | 2.3 / 3.4 / 3.5 |
| 完整下载 40 MB (3 片) | 8.5 / 16.9 / 16.9 | 4.1 / 5.1 / 5.1 |
| Range 读 1 KB | 2.2 / 8.7 / 12.7 | 1.2 / 4.5 / 8.4 |
| 签名直链 /f 300 KB | - | 1.2 / 3.6 / 4.2 |
| 按路径 stat | 1.8 / 2.7 / 6.5 | 0.8 / 1.1 / 1.3 |

本机去代理 + `wrangler tail` (部署后新 isolate 居多, ms): 原始 body 300 KB 8, 4, 3, 慢链路 9; multipart 300 KB 14, 10, 7, 慢链路 7; MCP upload 200~900 KB 5, 9, 8, 6 (第二轮 12~24); Range 1 KB 7, 6, 1; 分片 chunk 19 MiB 2 / 4。

web 客户端 < 1 MiB 的文件改回一次性上传 (1 个请求, 第二轮为了 CPU 拆成 init + chunk + commit 3 个), 省 Workers 请求额度。

已知限制:

- 新 isolate 上 multipart 偶尔仍 10~14 ms (表单解析和响应构造在全局作用域里热不到)。对 CPU 敏感的大量上传请用原始 body 或分片。
- MCP `upload` 仍限 1 MiB。multipart 表单后来 (review #25) 大于 64 KiB 的改成原样直通 TG, 一次一个文件, ≤ 19 MiB。
- 模糊搜索没命中时扫全表, CPU 随节点数涨 (本轮 p99 14 ms, 和清理请求同一分钟); 已按令牌限频。

### #25 第四轮: 大文件与集群并行 (run 46249798491)

部署: 8 个 Bot、4 个频道。原始数据 `docs/bench/2026-11-29-r6.json` (`big` 字段), 图 `docs/assets/bench-big.svg`, 脚本 `scripts/bench-big.mjs` (`gh workflow run bench.yml -f big=true`)。每种下载方式各用一份新上传的文件 (冷读), 内容全部按 sha256 核对。

<p align="center"><img src="assets/bench-big.svg" width="100%" alt="大文件并发上传与并行下载"></p>

| 100 MiB | 吞吐 (Mbit/s) | 每请求 CPU p99 (ms) |
| --- | --- | --- |
| 分片上传 1 / 2 / 4 / 6 路 | 94 / 207 / 285 / 424 | 4.2 / 3.8 / 4.0 / 4.5 |
| 下载 单连接续拉 / 2 / 4 / 6 路并行 | 54 / 99 / 151 / 280 | 4.9 / 5.4 / 4.8 / 5.2 |
| 一次性上传 95 MB (一个请求切 5 片) | 154 | 112 |

这一轮之前 (run 46248424540) 的对照: 下载单连接一个响应拼 6 片 CPU 11.7 ms, 一次性上传 95 MB CPU 241 ms。

结论和改动:

- **服务端本来就在并行**: 每片一个请求, 片按哈希落到不同 Bot; 下载一个响应内预取下一片 (同时 2 条 TG 连接)。但吞吐卡在单条连接 (客户端 → Worker → TG 串行), 所以要靠客户端多开请求。实测上传 6 路是 1 路的 4.5 倍, 下载 6 路是单连接的 5.2 倍, CPU 不随并发变。
- **频道轮转** (c092bc6): 以前整份文件进一个频道, TG 每个 Bot 在每个频道约 20 条/分, 大文件并发上传卡在约 380 MiB/分; 现在第 i 片发到第 (起始 + i) 个活跃频道, 4 个频道就是 4 倍上限。清单本来就按片记频道, 读取 / 删除 / 清扫不用改。
- **单片响应直通** (a2d56b6): 只涉及一片的响应直接把 TG 的响应体交出去; 浏览器 `<video>` / `<audio>` 发的开放式 Range (`bytes=N-`, 按 `Sec-Fetch-Dest` 认) 只回到所在片的末尾, 播放器按 Content-Range 续拉 (905e074 起只限媒体: curl -C / wget -c 拿到短的 206 会把残缺文件当完整的)。按片 Range 下载 (web 客户端, bench) 每片一个响应 2~5 ms, 不再是一个响应拼 6 片 11.7 ms。
- **web 客户端** (0641569): 上传默认 4 路并发; 超过 3 片 (约 57 MiB) 的下载按片对齐的 Range 4 路并行, 按顺序写盘, 断点续传不变。
- **一次性上传多片** (8086719): 读缓冲复用后 95 MB 从 241 ms 降到 112 ms; 剩下的是字节进出 JS 的拷贝, 约 1.2 ms/MB, 和块大小无关 (60 MB 用 4 MiB 块 76 ms)。超过一片的一次性上传 / WebDAV PUT 仍会超 10 ms, 大文件请用分片接口。

## 3. 外推模型

**时间** (单连接, 客户端带宽 v_c, 即上面的基线):

- 下载 S MB: `T ≈ t_冷 + S / v`, 冷启动 t_冷 约 5 s (只有第一次, 之后命中 isolate 内存里的分片清单缓存), v 取 v_c 的约 66% 且不超过约 50 MB/s (Actions 实测: 基线 68 MB/s 时热请求 45 MB/s, 基线 181 MB/s 时 49 MB/s)。本机 v_c 只有约 3 到 5 MB/s, 所以 1 GB 约 3.5 分钟; Actions 上 1 GB 约 25 到 50 s。
- 上传 S MB (n = ⌈S / 19 MiB⌉ 片): `T ≈ (n + 2) · RTT + S · (1 / v_c + 1 / v_tg)`。由 Actions 数据反推 Worker → TG 约 10 MB/s, 所以客户端带宽再高, 单连接上传也在 7 到 10 MB/s 封顶 (基线 102 MB/s 时实测 7.4 MB/s) (1 GB 约 2 分钟); 本机 0.74 MB/s 时 1 GB 约 23 分钟。

**额度** (Free: Workers 10 万请求/天, D1 500 万行读/天, 10 万行写/天, 每请求 CPU 10 ms), 按上表单价线性外推:

<p align="center"><img src="assets/bench-scale.svg" width="100%" alt="读写量与额度"></p>

| 每多 | Workers 请求 | D1 行读 | D1 行写 | TG 消息 |
| --- | --- | --- | --- | --- |
| 下载 1 个文件 (≤ 912 MiB) | 1 | 约 5 | 0 | 0 |
| 下载 1 GB, 平均 2 MB 文件 | 512 | 约 2.6 k | 0 | 0 |
| 下载 1 GB, 平均 20 MB 文件 | 51 | 约 260 | 0 | 0 |
| 打开 1 次目录 (N 项) | 1 | N + 10 | 0 | 0 |
| 搜索 1 次 | 1 | 约节点总数 | 0 | 0 |
| 上传 1 个小文件 (< 19 MiB) | 1 | 约 23 | 约 6 | 1 |
| 上传 1 个大文件 (n 片) | n + 2 | 约 16 (3 片时) | 约 8 | n |

能撑多少 (只看 Free):

- **下载**: 先见底的是 Workers 请求数。平均 20 MB 时约 1.9 TB/天, 平均 2 MB 图片时约 195 GB/天。
- **上传**: 小文件先见底的是 D1 写入, 约 1.6 万个文件/天 (2 MB 图片约 32 GB/天); 大文件看请求数和 TG 频道速率 (单频道约 20 条/分)。
- **D1 读** 和 **R2** 基本可以忽略。

## 4. 日常场景

<p align="center"><img src="assets/bench-budget.svg" width="100%" alt="日常场景的日用量"></p>

每天下载 100 GB, 上传 10 GB, 平均文件 20 MB, 再打开 500 次目录: Workers 请求约 8.2 k (8.2%), D1 行读约 6.4 万 (1.3%), D1 行写约 3.1 k (3.1%), R2 为 0。按 Actions 实测吞吐, 单连接传完约需下载 1.3 小时, 上传 0.4 小时。

## 复现

```bash
# 1. Actions 上跑 (推荐, 没有代理; 接口 + 页面 + CF 统计一次完成, 结果在 artifact "bench")
gh run download "$(gh run list -w Bench -L1 --json databaseId -q '.[0].databaseId')" -n bench -D /tmp/bench  # 先 gh workflow run bench.yml 并等它跑完
# 2. 本机第二数据点: 去掉代理
env -u HTTP_PROXY -u HTTPS_PROXY -u ALL_PROXY -u http_proxy -u https_proxy -u all_proxy -u NO_PROXY -u no_proxy \
  BASE=https://你的域名 ADMIN=你的ADMIN_TOKEN TRANSPORT=curl RUNNER=local-noproxy node scripts/bench.mjs > bench-client.json
env -u HTTP_PROXY -u HTTPS_PROXY -u ALL_PROXY -u http_proxy -u https_proxy -u all_proxy \
  BASE=https://你的域名 ADMIN=你的ADMIN_TOKEN CHROME=/usr/bin/chromium node scripts/bench-page.mjs 5 > bench-page.json
jq -s '.[0] + {page: .[1]}' bench-client.json bench-page.json > docs/bench/<日期>-local.json
# 3. 本机结果也想要 CF 统计时: gh workflow run bench.yml -f client="$(base64 -w0 bench-client.json)"
# 4. 重画图: 取 docs/bench/ 下最新一轮
PYTHONPATH=docs/assets/src python3 docs/assets/src/bench.py
```

`bench.mjs` 每阶段等到整分钟才开始, 两轮不要同时跑, 否则按分钟取的 CF 统计会混在一起。压测数据放在 `/bench-<时间戳>` 下, 结束时彻底删除。
