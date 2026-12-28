# WebDAV 外部接入 (#50) 前后对比

同一个脚本 `scripts/e2e-dav.mjs` 分别对基线 (`7372381`, feat/i42-derived-thumbs) 和本分支的本地 Worker 跑一遍, 输出原样贴在下面。

环境: `wrangler dev` (Miniflare) + `scripts/mock-tg.mjs`, `.dev.vars` 开 `D1_METER=1`; rclone v1.76.1 (linux-arm64 官方二进制); 测试文件 150 MB 随机数据, mtime 设为 2020-01-02 03:04:05 UTC。

```bash
npm run db:migrate:local
node scripts/mock-tg.mjs 8892 &
npx wrangler dev --port 8792 &            # .dev.vars: ADMIN_TOKEN=test-admin, TG_API_BASE=http://127.0.0.1:8892, D1_METER=1 ...
BASE=http://127.0.0.1:8792 RCLONE=rclone node scripts/e2e-dav.mjs
```

注意:

- 本地没有 Cloudflare 的 100 MB 请求体上限, 所以 (d') 150 MB 一个 PUT 在本地能过; 线上 Free / Pro 计划请求体上限 100 MB, 超过直接 413 (<https://developers.cloudflare.com/workers/platform/limits/#request-limits>)。基线上 rclone 只能走这条路, 线上传不了 100 MB 以上的文件; 改动后 (d) 每个请求 ≤ 19 MiB, 线上同样可用。
- (f) 的 SHA1 是 rclone 上传时自己声明、服务端原样存下的 (和 Nextcloud 一样不重算), 只证明元数据一致; (f') 再按内容抽样比对 4 段 (含跨 19 MiB 块边界)。没有整份下载比对: 本地 workerd 连 mock-tg 下载 150 MB 会报 `Too many open files` 耗尽文件描述符, 基线一样, 与本改动无关。
- 基线的 (e)(f) 用的是 (d') 那份 (vendor=other), 因为 (d) 没传上去。

## 改动前 (基线 7372381)

| # | 场景 | 结果 | 详情 |
| --- | --- | --- | --- |
| a | PUT 300 KB, Transfer-Encoding: chunked | ❌ 411 | Content-Length required (chunked PUT not supported) |
| b | PROPFIND Depth: infinity | ❌ 207 | 207, 实际只列了一层 (1 项), 客户端会误以为拿到了整棵树 |
| c | PUT 带 X-OC-Mtime: 1577934245, PROPFIND 读回 getlastmodified | ❌ | 读回 Mon, 28 Dec 2026 16:51:20 GMT (源 Thu, 02 Jan 2020 03:04:05 GMT); 响应头 X-OC-MTime: 无 |
| d | rclone vendor=nextcloud copyto 150 MB (url=/remote.php/dav/files/me, 19Mi 分块) | ❌ exit 1 | ERROR : big.bin: Failed to copy: Update mkParentDir failed: 404 Not Found / ERROR : Attempt 1/1 failed with 1 errors and: Update mkParentDir failed: 404 Not Found / NOTICE: Failed to copyto: Update mkParentDir failed: 40… |
| d' | rclone vendor=other copyto 150 MB (url=/dav, 一个 PUT) | ⚠️ 本地通过 | 1.0s; 线上一个请求体 > 100 MB 会被 CF 413 (developers.cloudflare.com/workers/platform/limits/#request-limits) |
| e | rclone lsl (other) 的时间 = 源 mtime | ❌ | lsl: 2026-12-28 16:51:21.000000000; 源: 2020-01-02 03:04:05.000000000 |
| f | rclone check (other) 大小 + 哈希 | ⚠️ 只比了大小 | NOTICE: webdav root 'e2edav-1798476679680': 0 differences found / NOTICE: webdav root 'e2edav-1798476679680': 1 hashes could not be checked / NOTICE: webdav root 'e2edav-1798476679680': 1 matching files |
| f' | rclone cat --offset 抽样比对内容 (other, 4 段 x 1 MiB, 含跨块边界) | ✅ | 偏移 0, 19398656, 79691899, 156237824 全部一致 |

| 请求 | D1 (查询 / 行读 / 行写) |
| --- | --- |
| PUT 5 B (带 X-OC-Mtime) | q=7 r=8 w=5 |
| PROPFIND Depth 1 带 oc:checksums (2 个子项) | q=2 r=9 w=0 |
| PROPFIND Depth 1 Finder 式 (不要 checksums, 2 个子项) | q=2 r=9 w=0 |
| PROPFIND Depth 0 单个文件带 oc:checksums | q=1 r=9 w=0 |

## 改动后 (feat/webdav-write)

| # | 场景 | 结果 | 详情 |
| --- | --- | --- | --- |
| a | PUT 300 KB, Transfer-Encoding: chunked | ✅ 201 | 读回内容一致 |
| b | PROPFIND Depth: infinity | ✅ 403 | <D:error xmlns:D="DAV:"><D:propfind-finite-depth/></D:error> |
| c | PUT 带 X-OC-Mtime: 1577934245, PROPFIND 读回 getlastmodified | ✅ | 读回 Thu, 02 Jan 2020 03:04:05 GMT (源 Thu, 02 Jan 2020 03:04:05 GMT); 响应头 X-OC-MTime: accepted |
| d | rclone vendor=nextcloud copyto 150 MB (url=/remote.php/dav/files/me, 19Mi 分块) | ✅ | 1.5s, 每块 ≤ 19 MiB, 不受 CF 100 MB 上限影响 |
| d' | rclone vendor=other copyto 150 MB (url=/dav, 一个 PUT) | ⚠️ 本地通过 | 0.8s; 线上一个请求体 > 100 MB 会被 CF 413 (developers.cloudflare.com/workers/platform/limits/#request-limits) |
| e | rclone lsl (nextcloud) 的时间 = 源 mtime | ✅ | lsl: 2020-01-02 03:04:05.000000000; 源: 2020-01-02 03:04:05.000000000 |
| f | rclone check (nextcloud) 大小 + 哈希 | ✅ 大小 + SHA1 | NOTICE: webdav root 'e2edav-1798476761431': 0 differences found / NOTICE: webdav root 'e2edav-1798476761431': 1 matching files |
| f' | rclone cat --offset 抽样比对内容 (nextcloud, 4 段 x 1 MiB, 含跨块边界) | ✅ | 偏移 0, 19398656, 79691899, 156237824 全部一致 |

| 请求 | D1 (查询 / 行读 / 行写) |
| --- | --- |
| PUT 5 B (带 X-OC-Mtime) | q=6 r=6 w=5 |
| 分块 MKCOL | q=0 r=0 w=0 |
| 分块 PUT 第 1 块 (1 MiB) | q=1 r=0 w=1 |
| 分块 PUT 第 2 块 (1 MiB) | q=1 r=0 w=1 |
| 分块 PUT 第 3 块 (1 MiB) | q=1 r=0 w=1 |
| 分块 MOVE .file (3 块, 新文件, 状态 201) | q=7 r=12 w=8 |
| PROPFIND Depth 1 带 oc:checksums (5 个子项) | q=2 r=16 w=0 |
| PROPFIND Depth 1 Finder 式 (不要 checksums, 5 个子项) | q=2 r=11 w=0 |
| PROPFIND Depth 0 单个文件带 oc:checksums | q=2 r=10 w=0 |
