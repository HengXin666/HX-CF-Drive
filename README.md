<p align="center"><img src="docs/assets/hero.svg" width="100%" alt="HX-CF-Drive: 全部跑在 Cloudflare 上的网盘网关, 看板娘把大文件裁成等长分片, 交给绕着她转的 Bot 送进 Telegram 频道"></p>

<p align="center">
<a href="https://github.com/HengXin666/HX-CF-Drive/actions/workflows/deploy.yml"><img alt="Deploy" src="https://img.shields.io/github/actions/workflow/status/HengXin666/HX-CF-Drive/deploy.yml?branch=main&style=flat-square&label=deploy&color=f38020"></a>
<a href="https://github.com/HengXin666/HX-CF-Drive/blob/main/LICENSE"><img alt="License" src="https://img.shields.io/github/license/HengXin666/HX-CF-Drive?style=flat-square&color=ff88ff"></a>
<a href="https://workers.cloudflare.com/"><img alt="Cloudflare Workers" src="https://img.shields.io/badge/Cloudflare-Workers-F38020?style=flat-square&logo=cloudflareworkers&logoColor=white"></a>
<a href="https://core.telegram.org/bots/api"><img alt="Telegram Bot API" src="https://img.shields.io/badge/Telegram-Bot%20API-2AABEE?style=flat-square&logo=telegram&logoColor=white"></a>
<a href="docs/QUOTA.md"><img alt="chunk 阶段 D1 读写 0 行" src="https://img.shields.io/badge/chunk%20%E9%98%B6%E6%AE%B5%20D1-0%20%E8%A1%8C-2aabee?style=flat-square"></a>
<a href="docs/BENCHMARK.md"><img alt="CPU p99 在 10 ms 内" src="https://img.shields.io/badge/CPU%20p99-%E2%89%A4%2010%20ms-ff88ff?style=flat-square"></a>
</p>

<p align="center"><b>全部跑在 Cloudflare 上的网盘网关, 把 Telegram 私有频道当作块存储。</b><br>
目录树放在 D1, 文件切成 19 MiB 分片存进 Telegram, 不使用 R2 和 Durable Object。<br>对外提供 REST API, WebDAV, 签名直链, 分享链接, 以及给 AI Agent 用的 Skill 和命令行。</p>

<p align="center"><img src="docs/assets/flow.svg" width="100%" alt="上传数据流: 浏览器先算 sha256, init 只读查重, chunk 直通 Telegram 且 D1 零读写, 每 256 片 fold, commit 一次批量写 D1"></p>

<p align="center">
<a href="https://hengxin666.github.io/HX-CF-Drive/"><img alt="在线演示 (纯前端)" src="https://img.shields.io/badge/%E5%9C%A8%E7%BA%BF%E6%BC%94%E7%A4%BA-%E7%BA%AF%E5%89%8D%E7%AB%AF-7c8cff?style=for-the-badge&logo=githubpages&logoColor=white"></a><br>
<a href="https://hengxin666.github.io/HX-CF-Drive/"><b>在线演示 (纯前端)</b></a>: 接口在浏览器内模拟, 数据只存在你的浏览器里, 不连接任何后端或 Telegram
</p>

<p align="center">
<a href="#-快速开始">快速开始</a> |
<a href="docs/DEPLOY.md">部署指南</a> |
<a href="docs/INTEGRATION.md">接入文档</a> |
<a href="docs/QUOTA.md">额度分析</a> |
<a href="docs/COMPARISON.md">方案对比</a>
</p>

---

## 🧩 它是怎么工作的

文件内容切片进 Telegram, 目录树进 D1, Worker 只做转发与签名:

1. **算哈希**: 浏览器或 `hxd` 先在本地算 sha256, init 只读查重, 命中就秒传。
2. **直通分片**: 每片 19 MiB 的请求体流式直通 Telegram `sendDocument`, D1 零读写, 进度由客户端保存的签名回执表示。
3. **聚合回执**: 每凑满 256 片 fold 成一个聚合回执, commit 时验签很快。
4. **一次落库**: commit 一次批量写 blob 与 node (约 6 行), 读文件只读 1 行清单。
5. **拼片下载**: 按 Range 在子请求预算内拼接分片, 超出回 206 让客户端续拉。

### 🧭 架构

<p align="center"><img src="docs/assets/architecture.svg" width="100%" alt="HX-CF-Drive 架构图: 客户端经 Assets 与 Worker, 元数据进 D1, 字节进 Telegram 频道池"></p>

<p>
<a href="https://www.typescriptlang.org/"><img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-5-3178C6?style=flat-square&logo=typescript&logoColor=white"></a>
<a href="https://react.dev/"><img alt="React" src="https://img.shields.io/badge/React-19-61DAFB?style=flat-square&logo=react&logoColor=black"></a>
<a href="https://hono.dev/"><img alt="Hono" src="https://img.shields.io/badge/Hono-4-E36002?style=flat-square&logo=hono&logoColor=white"></a>
<a href="https://developers.cloudflare.com/d1/"><img alt="Cloudflare D1" src="https://img.shields.io/badge/Cloudflare-D1-F38020?style=flat-square&logo=cloudflare&logoColor=white"></a>
</p>


- 请求先匹配 Assets 静态文件 (`run_worker_first = false`), 只有 `/api` `/dav` `/f` `/s` 才进 Worker。
- Worker 用 Hono 挂载 REST, WebDAV, 签名直链和分享四组路由, 元数据读写走 D1, 文件内容走 Telegram Bot API。
- Bot 池 x 频道池: 写入按 blob id 哈希打散到所有可写频道; Bot 失效时用另一个 Bot 转发原消息拿新 file_id。
- 定时维护 (每 6 小时: Bot 探活, 回收站清理, 删除孤儿分片, 清扫放弃上传的消息) 默认由 GitHub Actions 调接口触发, 有积压时循环调用, 不占 Free 账户的 Cron 名额; keepalive.yml 每周重新启用定时工作流, 防止 60 天无活动被 GitHub 自动停用。

<details>
<summary><b>目录结构</b></summary>

```
src/
  index.ts                   入口, 路由挂载, 定时任务
  env.ts                     绑定与类型
  drivers/tg.ts              Telegram 驱动 (上传, 下载, Bot 池, 重新绑定)
  lib/                       鉴权, 目录树, Range, 签名, D1 计量, 工具函数
  routes/api.ts              REST API
  routes/dav.ts              WebDAV
  routes/mcp.ts              MCP 端点 (工具定义在 lib/mcpcore.ts, 演示模式共用)
  routes/public.ts           签名直链与分享
  routes/sharePage.ts        分享链接的浏览器页面
  services/upload.ts         无状态分片上传 (签名凭证 + 回执)
  services/serve.ts          读取与流式拼接
  services/maintenance.ts    定时维护
migrations/                  D1 表结构
web/                         前端 (React + TS + HX-UI), 构建到 dist/web 由 Assets 直接返回
  src/lib/transfer.ts        浏览器端 sha256 秒传, 断点续传, 大文件 Range 续拉
skills/hx-cf-drive/          给 AI Agent 的 Skill 与命令行脚本
scripts/quota.mjs            免费额度估算 (按实测单次行数)
scripts/meter.mjs            实测每个操作的 D1 行读写
scripts/mock-tg.mjs          本地模拟 Telegram
scripts/e2e.mjs              端到端冒烟测试
test/                        单元测试
docs/                        部署, 额度, 接入, Telegram 配置, 方案对比
```

</details>

### 📤 上传流程

<p align="center"><img src="docs/assets/upload-flow.svg" width="100%" alt="上传流程时序图"></p>

| 阶段 | 接口 | D1 | Telegram |
| --- | --- | --- | --- |
| init | `POST /api/v1/uploads` | 只读查重与解析路径, 新目录才写 | 0 |
| chunk | `PUT /api/v1/uploads/chunk` | **零读写** | 每片 1 次 `sendDocument` |
| fold (可选) | `POST /api/v1/uploads/fold` | **零读写**, 每 256 片验一次签名, 换一个聚合回执 | 0 |
| commit | `POST /api/v1/uploads/commit` | 一次批量写 (blob + node, 含索引约 6 行); 超过 256 片时每 256 片多 1 行 | 0 |
| 秒传 | `POST /api/v1/uploads` 命中 sha256 | 一次请求完成, 写约 4 行 (含索引) | 0 |

- 浏览器端先算 sha256, 命中已有 blob 时 1 次请求完成上传。秒传只认自己或管理员登记的哈希, 受限令牌秒传管理员的文件还要求它在自己根目录下。
- 每个分片返回一张签名回执, 客户端保存回执即可断点续传, 服务端不保存任何上传中的状态。网页端: 同一浏览器 24 小时内重新选择同一个文件 (同目录, 同名, 同大小, 同修改时间), 只补传缺的分片。
- 大文件 (多于 256 片, 约 4.75 GiB) 每凑满一组 256 片就 fold 成一个聚合回执, commit 时验签很快; 清单按 256 片一段存进 `blob_parts`, 读取时按 Range 只加载用到的段。单文件不再受 D1 单行 2 MB 的限制。
- 小文件也可以用 `POST /api/v1/upload` 一次性上传 (原始 body + `?name=`, 或 multipart 字段 file; 单个文件 ≤ 19 MiB), 适合 PicGo 和 ShareX。

### 📥 下载流程

<p align="center"><img src="docs/assets/download-flow.svg" width="100%" alt="下载流程与子请求预算"></p>

- Free 计划单次调用最多 50 个外部子请求, 默认预算 `SUBREQ_BUDGET = 48`。冷分片 2 次 (getFile + 下载), 热分片 1 次。
- 单次响应冷拼最多 24 片 (约 456 MiB), 热拼最多 48 片。带 Range 的超出部分不回 (206), 网页端, 播放器, 下载器按 Range 续拉; 不带 Range 的拼到上限就断开连接 (明确的传输中断, 不会静默存成残缺文件)。
- file_path 在 isolate 内存里缓存 50 分钟 (Telegram 保证至少有效 1 小时), 热文件不再调用 getFile。
- Workers Paid 计划子请求上限 10,000, 调大 `SUBREQ_BUDGET` 即可一次拼更多片。
- 断点续传: 服务端支持 Range 和 If-Range, aria2, IDM, `curl -C -` 都能续。网页端 (Chrome / Edge, 大于 400 MB 时用 File System Access 写本地文件) 每段失败自动重试 (指数退避, 最多 8 次); 最终失败或关掉页面后, 再点同一个文件的下载会接着写, 文件内容变了就从头开始。其他浏览器交给浏览器自带下载。

## ✨ 特性

<p align="center"><img src="docs/assets/features.svg" width="100%" alt="HX-CF-Drive 特性: 全在 Cloudflare 上, Telegram 当块存储, 无状态分片上传, Range 拼片下载, 多种接入方式, 为 AI Agent 准备"></p>

<p align="center"><img src="docs/assets/metrics.svg" width="100%" alt="线上实测: CPU 中位数 1 到 6 ms, chunk 阶段 D1 0 行, 100 MiB 分片上传 424 Mbit/s, 上传 9.0 MB/s, 下载 25.5 MB/s"></p>

v0.2 的目标只有两个: Cloudflare 各项额度尽量少用, Worker CPU 尽量低。具体做法:

- **上传无状态**: 分片阶段 D1 零读写, 请求体流式直通 Telegram, 整个文件只在 commit 时批量写一次。
- **读文件只读 1 行**: 分片清单整体存成一行 JSON, 清单, file_path, 节点都缓存在 isolate 内存, 热文件 D1 零读。
- **不用 Durable Object**: Bot 冷却放内存, TG 429 原样回给客户端按 Retry-After 重试, 下次自动换 Bot。
- **不写流水账**: 去掉审计日志, 分享计数, 令牌最后使用时间等每次操作都要写的行。
- **CPU 很低**: 下载由 FixedLengthStream 原生搬运, 上传不再 `arrayBuffer()`, 服务端不算哈希。
- **静态前端不进 Worker**: 由 Assets 直接返回, 不计 Workers 请求数。

> [!NOTE]
> 文中 D1 行数来自本地实测 (`wrangler dev` + 模拟 Telegram), CPU 时间来自线上实测。详见 [docs/QUOTA.md](docs/QUOTA.md)。
## ⚖️ 与同类项目

| | [CloudFlare-ImgBed](https://github.com/MarSeventh/CloudFlare-ImgBed) | [Teldrive](https://github.com/tgdrive/teldrive) | HX-CF-Drive |
| --- | --- | --- | --- |
| 运行环境 | CF Pages / Workers | 自有服务器 + PostgreSQL | CF Workers + D1 |
| Telegram 接入 | Bot API, 20 MB 分片 | 真人账号 (MTProto) + Bot | Bot API, 19 MiB 分片 |
| 其他存储后端 | R2, S3, Discord 等 | 无 | 无, 只用 TG |
| Web 界面与生态 | 完整, 社区活跃 | 完整 | 简洁, 个人项目 |
| 侧重点 | 图床 + 文件管理, 功能全 | 网盘, rclone 集成 | 额度占用低, 无状态上传, Agent 接入 |

如果你需要成熟完整的图床与文件管理, CloudFlare-ImgBed 是更稳妥的选择。HX-CF-Drive 更适合想把额度压到最低, 或者要让 AI Agent 直接读写网盘的场景。完整对比见 [docs/COMPARISON.md](docs/COMPARISON.md)。

## 🚀 快速开始

### 部署到 Cloudflare (推荐)

<a href="docs/DEPLOY.md"><img src="docs/assets/deploy-flow.svg" width="100%" alt="GitHub Actions 一键部署流程"></a>

Fork 仓库, 建一个 Cloudflare API 令牌, 填好仓库 Secrets, 在 Actions 里点一次 Run workflow。D1 建库, 迁移, 测试, 部署, 写机密, 登记频道和冒烟全部自动完成。图文步骤见 **[部署指南](docs/DEPLOY.md)**。

### 本地开发

```bash
npm install
npm install --prefix web
cp .dev.vars.example .dev.vars
npm run db:migrate:local
node scripts/mock-tg.mjs 8887 &  # 模拟 Telegram, .dev.vars 里设 TG_API_BASE=http://127.0.0.1:8887
npm run dev                      # Worker, 8787
npm run dev:web                  # 前端热更新, 5173, 接口代理到 8787
npm test                         # 单元测试
node scripts/e2e.mjs             # 端到端冒烟
```

## 🖥️ 前端

<img src="web/public/icon-192.png" width="72" align="right" alt="HX-CF-Drive 网页图标: 看板娘抱着一朵带闪电的云">

`web/` 是 React + TypeScript 前端, UI 用 [HX-UI](https://github.com/HengXin666/HX-UI), 只用暗色主题, 侧栏可切换 5 套皮肤, 图标全部为 SVG (Iconify Solar)。

- 令牌登录, 目录浏览, 拖放上传 (sha256 秒传, 断点续传, 同名可覆盖或保留两者)。
- 图片, 视频, 音频, PDF, 文本预览, 大文件分段下载。
- 重命名, 移动, 删除, 回收站, 搜索, 分享与永久直链。
- 后台: 统计, 频道, Bot, 令牌, 手动维护, 以及内置接口文档页 (`/#/docs`)。

`npm run build:web` 构建到 `dist/web`, 部署时作为静态资源上传。HX-UI 2 只发 GitHub Release 的 tgz, 存一份在 `web/vendor/hx-ui-2.1.0.tgz` 引入 (离线也能装)。

## 🤖 接入与 Agent

| 方式 | 说明 |
| --- | --- |
| REST API | `/api/v1`, 支持受限令牌 (按权限和目录隔离), 全部接口带 curl 示例 |
| WebDAV | `/dav`, 可挂到 rclone, RaiDrive, Finder, Infuse, OpenList |
| MCP | `/api/v1/mcp`, 远程 HTTP MCP 服务器, 工具 list / stat / search / upload / link / share, 鉴权同 REST ([配置示例](docs/INTEGRATION.md#21-mcp-给-ai-agent-用)) |
| 直链与分享 | `/f/:id` 签名永久直链, `/s/:id` 分享链接 |
| 图床工具 | PicGo, ShareX 走一次性上传接口 |
| Agent Skill | [`skills/hx-cf-drive/SKILL.md`](skills/hx-cf-drive/SKILL.md), 部署后也发布在 `/skill.md` |
| 命令行 | `skills/hx-cf-drive/scripts/hxd.mjs`, 无依赖, 自动分片, 秒传, 429 重试, Range 续拉 |
| LLM 索引 | `/llms.txt` |

让 Agent 接入只需一句话:

```text
读取 https://你的域名/skill.md, 按其中说明使用 HX-CF-Drive, BASE=..., TOKEN=<受限令牌>
```

## 📊 实测

2026-11-29 线上实测 (Workers Free, 8 个 Bot、4 个频道)。主数据在 GitHub Actions 上跑 (机房直连, 无代理), 另在作者本机去掉代理再跑一轮作为第二数据点; 每轮同时测同一台机器直连 speed.cloudflare.com 和 telegram.org 的速度作基线。CPU 和 D1 行数来自 Cloudflare GraphQL, 不是推算。

<p align="center"><img src="docs/assets/bench-speed.svg" width="100%" alt="吞吐与页面加载"></p>
<p align="center"><img src="docs/assets/bench-ops.svg" width="100%" alt="每个接口的开销"></p>
<p align="center"><img src="docs/assets/bench-big.svg" width="100%" alt="大文件并发上传与并行下载"></p>
<p align="center"><img src="docs/assets/bench-scale.svg" width="100%" alt="读写量与额度"></p>

| | Actions (基线 CF ↑42.3 / ↓72.8 MB/s) | 本机直连 (基线 CF ↑5.8 / ↓3.4 MB/s) |
| --- | --- | --- |
| 上传 40 MB (分片) | 9.0 MB/s | 0.74 MB/s |
| 下载 40 MB | 25.5 MB/s 平均 | 4.9 MB/s |
| 元数据接口 p50 | 55 到 78 ms | 600 到 820 ms |
| 页面首次 / 重复 LCP | CF 对机房无头浏览器质询, 未测得 | 首页 1.6 s / 0.29 s, 文件页 2.0 s / 0.96 s |

- 下载单次热请求约 49 MB/s (这轮 CF 基线 181 MB/s, 只到约 1/4; 上一轮基线 68 MB/s 时约 2/3, 推测服务侧单连接上限在 50 MB/s 左右), 第一次冷请求约 5 s (getFile + 从 TG 拉片)。上传是客户端 → Worker → TG 串行, Worker 到 TG 约 10 MB/s, 单连接上传在 7 到 10 MB/s 封顶 (基线 102 MB/s 时也只有 7.4)。
- 大文件 100 MiB (Actions): 分片上传 1 / 2 / 4 / 6 路并发 94 / 207 / 285 / 424 Mbit/s; 下载单连接 54 Mbit/s, 按分片 6 路并行 280 Mbit/s; 每个请求 CPU 都在 2~6 ms。各片轮转到不同 Bot 和频道, 不撞 TG 单频道 20 条/分; web 客户端上传默认 4 路, 超过 3 片的下载 4 路并行。
- 每个请求 CPU 中位数 1 到 6 ms, p99 都在 Free 计划 10 ms 以内 (#25: 一次性上传 p50 14.7 → 5.2 ms、p99 25 → 10 ms, 完整下载 11.3 → 4.1 ms; 和文件大小、链路快慢无关, 新 isolate 的首次执行开销在启动时预热掉); D1 只在元数据操作时读写, R2 为 0。
- 额度: 下载先见底的是 Workers 请求数 (平均 20 MB 文件约 1.9 TB/天), 大量小文件上传先见底的是 D1 写入 (约 1.6 万个/天)。TG 每个 Bot 在每个频道约 20 条/分, 大文件的片会轮转到所有活跃频道, 量大请加 Bot 和频道。

完整报告, 代理处理方式和外推模型见 [docs/BENCHMARK.md](docs/BENCHMARK.md)。

### 历史

- [2026-11-25 第一轮实测](docs/history/benchmark-2026-11-25.md): 作者本机经代理测得, 吞吐受代理限制 (约 280 KB/s), CPU 和 D1 行数仍有效。

## 📈 项目进展

<p align="center"><img src="https://raw.githubusercontent.com/HengXin666/HX-CF-Drive/readme-stats/stats.svg" width="100%" alt="HX-CF-Drive 进展: 提交数, 合入的 PR, 净增代码行, 活跃天数, 以及从第一次提交到今天的净代码行折线与提交柱"></p>

由 [`readme-stats`](.github/workflows/readme-stats.yml) 工作流从 git 历史重画, 推到 `readme-stats` 分支, 每次合入 main 与每周一更新。

## 📚 文档

| 文档 | 内容 |
| --- | --- |
| [docs/DEPLOY.md](docs/DEPLOY.md) | 图文部署指南: GitHub Actions 一键部署, 手动部署, 升级, 备份 |
| [docs/TELEGRAM.md](docs/TELEGRAM.md) | 存储小号, 私有频道, Bot 池配置与风控 |
| [docs/INTEGRATION.md](docs/INTEGRATION.md) | API, WebDAV, PicGo, ShareX, rclone 接入 |
| [docs/BENCHMARK.md](docs/BENCHMARK.md) | 线上实测报告: 吞吐与网络基线, 页面加载, 每个接口的耗时, CPU, D1 行数, 外推模型 |
| [docs/history/](docs/history/benchmark-2026-11-25.md) | 历史实测存档 |
| [docs/QUOTA.md](docs/QUOTA.md) | 每个操作的请求量与 D1 行读写, 免费额度占用 |
| [docs/COMPARISON.md](docs/COMPARISON.md) | 与 CloudFlare-ImgBed, Teldrive 等方案对比 |

## 🛟 适用场景与风险

文件内容存在 Telegram, 不在你的控制之内: 存储账号或 Bot 被封, 频道被删, 文件就没了。D1 里的目录树是唯一不可再生的数据。

| 适合 | 不适合 |
| --- | --- |
| 图床, 公开分享的素材 | 唯一副本 |
| 备份的第二份 / 第三份副本 | 业务关键数据, 例如用户头像, 邮件正文, 附件原件 |
| 可以重新生成或重新下载的大文件 | 合规敏感数据 (个人信息, 医疗, 财务) |
| Agent 的临时文件, 中间产物 | 需要 SLA 的生产数据 |

如果要给别的服务当存储 (例如头像, 邮件正文), 主副本请放在 R2 / S3 / 数据库里, 这里只当缓存或备份。

备份建议:

- 定期导出目录树: `npx wrangler d1 export hx-cf-drive --remote --output=backup.sql`, 可以放进 GitHub Actions 定时跑。
- 重要文件另存一份到别处 (rclone 经 WebDAV 同步即可)。
- 多频道冗余写会让上传的 TG 调用和 manifest 翻倍, 目前不做。

## 🗺️ 路线图

- [x] 上传进度按字节平滑更新, 重试与排队阶段有提示 (#33)
- [x] 视频, 音频直链在新标签页可直接播放 (#31)
- [x] 分片上传卡住时看门狗中止并重试 (#41)
- [x] 新建令牌后弹框展示明文, 令牌可再次查看复制 (#44, #48)
- [x] 网页显示当前版本与更新记录 (#47)
- [ ] 生产环境上传, 下载的 CPU 超限定位与优化 (#25)
- [ ] 上传时本地生成视频缩略图与大图预览图 (#42)
- [ ] 对标 ImgBed, Teldrive 等的功能缺口 (#22)
- [ ] 挂载百度网盘等外部存储, 并持续同步到 TG (#21)
- [ ] 图片处理, PWA, i18n, 阅读器, S3 等 (#24)

## 📝 更新记录

网页侧栏的「更新记录」按版本列出每次改了什么, 旁边就是当前版本号; 部署了这个浏览器没看过的版本时会带个小点, 网页开着时有新部署也会提示刷新。

- 版本号从 main 的提交历史推出, 不用手改: 每次合入 main 就是一次发布, `feat` 升次版本号, `fix` / `perf` 升修订号, 其他类型 (docs, ci, test ...) 不升也不进记录; 需要定版本时在合并提交正文写 `Release-As: 1.0.0`
- squash 后的 PR 标题就是记录里的一行, 所以标题要写成用户看得懂的话; 想改写历史条目或隐藏内部改动, 改 [`changelog/notes.json`](changelog/notes.json)
- 构建网页时 [`scripts/changelog.mjs`](scripts/changelog.mjs) 生成 `/version.json` 与 `/changelog.json`, 公开接口 `GET /api/v1/version` 读同一份; 本地 `node scripts/changelog.mjs --md` 打印 Markdown
- v0.4.0 之前的详细说明见 [docs/history/changelog-v0.4.md](docs/history/changelog-v0.4.md)

## ⚠️ 已知限制

<details>
<summary>展开查看</summary>

- Telegram 单分片 ≤ 20 MB (getFile 上限), 因此固定 19 MiB 分片。
- Free 计划单次响应冷拼 24 片, 热拼 48 片。不带 Range 的客户端下更大的文件会在上限处断开: `curl -C -` / wget / aria2 能续传完, 网页端超过 3 片自动并行分段。
- Cache API 在 `*.workers.dev` 上不生效, 边缘缓存需要绑定自定义域名。
- 搜索用 `LIKE '%q%'`, 未命中时扫全表, 是 D1 读行的主要来源, 已按令牌限频 (`SEARCH_PER_MIN`, 默认 6/分)。
- WebDAV 的 LOCK 是假锁, 只为兼容 Windows 和 Finder。
- 同一分片被并发重传, 或上传了分片但没有提交时, 频道里会留下无引用消息, 由定时维护按消息 id 水位清扫 (`ORPHAN_SWEEP`, 默认开)。TG 只允许 Bot 删除 48 小时内的消息, 维护停掉超过 48 小时就清不掉了; 多个部署共用一个频道时必须设 `ORPHAN_SWEEP=0`。
- 回收站默认保留 `TRASH_DAYS` (7) 天, 也可以 `POST /api/v1/fs/purge` 立即彻底删除, 或 `POST /api/v1/fs/trash/empty` 清空。
- 秒传只认自己或管理员登记的哈希, 受限令牌秒传管理员的文件还要求文件在自己根目录下有引用。服务端不重算哈希, 哈希由上传者自己负责。
- TG 删除有 48 小时窗口, 回收站默认 7 天: 走回收站的文件, 字节基本都会留在频道里 (只删 D1 记录)。要真删, 删除后立即 `POST /api/v1/fs/purge`。
- 一次性上传 (`POST /api/v1/upload`) 一个请求做完全部步骤, CPU p50 5.4 ms、p99 7.4 ms, 一片 (19 MiB) 以内和文件大小无关。大于 64 KiB 的 multipart 表单原样直通 TG (一次一个文件), 和原始 body 一样不碰字节。原始 body 限一片 (19 MiB), 更大的回 413, 请用分片上传 (每请求 1~5 ms): 超过一片要在 Worker 里按片切字节, 约 1.2 ms/MB (95 MB 实测 112 ms)。WebDAV PUT 没法分片, 超过一片时同样约 1.2 ms/MB。MCP `upload` 限 1 MiB (见 [docs/BENCHMARK.md](docs/BENCHMARK.md) 与 #25)。

</details>

## 🤝 参与贡献

- 先开 issue (Bug, 功能, 提问都有模板), 说清问题再动手。
- 从 main 拉分支, 本地跑 `npm run typecheck`, `npm test` 与 `node scripts/e2e.mjs`。
- 提交与 PR 标题用 `type(scope): 描述` (见 [`.github/commit-convention.yml`](.github/commit-convention.yml)); 本地启用钩子 `git config core.hooksPath .github/hooks`。squash 后的 PR 标题就是更新记录里的一行。
- PR 正文写 `## Why` 和 `Closes #N`, CI 全绿后 squash 合入。
- README 卡片 (头图, 特性, 数据流, 指标) 由 [`docs/assets/showcase.json`](docs/assets/showcase.json) 生成, 改卡片先改它再用 hx-readme-showcase 重新生成, 不手改生成的 SVG; 架构, 流程与实测图由 `docs/assets/src/*.py` 生成 (仓库根跑 `python3 docs/assets/src/arch.py` 等)。

## 📄 许可

[MIT](LICENSE) © 2026 HengXin666

<p align="center"><img src="docs/assets/art/sticker.png" width="96" alt="看板娘贴纸: 举着载了一片文件分片的纸飞机"><br>
<sub>看板娘把裁好的 19 MiB 分片放上纸飞机, 交给 Bot 们送进频道</sub></p>
