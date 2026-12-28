# 外部接入

下文 `$BASE` 为服务地址, `$TOKEN` 为 API 令牌。

## 1. 令牌

管理员令牌拥有全部权限, 不要发给第三方工具。给每个工具单独发一个受限令牌:

```bash
curl -X POST -H "Authorization: Bearer $ADMIN" -H "Content-Type: application/json" \
  -d '{"name":"picgo","scopes":["read","write"],"rootPath":"/picgo","expiresIn":31536000}' \
  $BASE/api/v1/admin/tokens
# 返回 {"token":"hxd_...", ...}, 只显示这一次
```

- `scopes`: `read`, `write`, `admin`, `stats` 的组合。`stats` 只能读 `/api/v1/admin/stats`, 适合给监控或调用方的额度页。
- `rootPath`: 令牌只能看到这个目录及其子目录, 路径都相对它。
- 令牌签的直链 (`/f/...&t=<令牌id>`) 和建的分享跟随令牌: 吊销令牌即全部失效 (直链最多 60 秒内)。管理员签的直链只能靠删除文件或更换 `SIGNING_KEY` 作废。
- 秒传按令牌隔离, 服务端不重算 sha256: 如果你的服务把终端用户声明的哈希原样转发过来, 用户就能在你的令牌空间里投毒, 请只转发自己算过的哈希。
- 收窄范围: 请求头 `X-Drive-Scope: /子目录` (相对令牌根) 把这一次请求的根目录收窄到该子目录, 路径, 列表, 搜索, 回收站, 分享列表都按它隔离, 效果等同于根目录是它的令牌; 不存在时令牌有写权限就自动创建, 否则 404; 不以 `/` 开头或编码不合法 400, 指向文件 409。请求头只能放 ASCII, 中文等目录名**按段 URL 编码** (每段 `encodeURIComponent`, 和 `?path=` 一样只解码一次): `/drive/%E5%85%B1%E4%BA%AB` 就是 `/drive/共享`, 名字里本来的 `%` 写成 `%25` (#26)。它只收窄可信调用方自己的请求 (如 HX-AIOA 的网盘只看 `/drive`, 聊天附件在别处), 持有同一令牌的人不带这个头就能看到整个令牌根; 要隔离不可信的调用方, 给它单独发一个 `rootPath` 令牌。返回里的 `path` (`/fs/stat`, 搜索) 仍是 Drive 里的绝对路径, 和平时一样。
- 传递方式: `Authorization: Bearer <token>`, WebDAV 用 Basic (用户名随意, 密码填令牌)。不支持 `?token=` (会进浏览器历史, 代理日志和 Referer); 需要免令牌访问时用签名直链 `/f/` 或分享链接 `/s/`。

## 2. REST API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/v1/fs/list?path=/a` 或 `?id=` | 列目录 |
| GET | `/api/v1/fs/stat?path=` | 节点信息 |
| POST | `/api/v1/fs/mkdir` `{path}` | 逐级创建 |
| POST | `/api/v1/fs/move` `{id或path, toParentId或toPath, name, overwrite}` | 移动或重命名 |
| POST | `/api/v1/fs/copy` `{id或path, toParentId或toPath, name}` | 复制 (只复制元数据) |
| POST | `/api/v1/fs/delete` `{id或path}` | 移入回收站 |
| GET | `/api/v1/fs/trash` | 回收站 |
| POST | `/api/v1/fs/restore` `{id}` | 恢复 |
| POST | `/api/v1/fs/purge` `{id}` | 彻底删除 (返回 `more=1` 表示有积压, 由维护接着清) |
| POST | `/api/v1/fs/trash/empty` | 清空回收站 (受限令牌只清自己根下的) |
| GET | `/api/v1/fs/search?q=&type=&dir=&limit=` | 搜索: 文件名 (q) 和 / 或类型 (type: image, video, audio, doc, archive, other); dir 只搜该目录子树 |
| POST | `/api/v1/fs/link` `{id, expiresIn}` | 签名直链, expiresIn 秒, 0 为永久 |
| POST | `/api/v1/fs/batch` `{op, ids \| items, toPath, overwrite}` | 批量 move / copy / delete / restore / rename, 一个 D1 batch; 失败项在 `failed` |
| POST | `/api/v1/fs/links` `{ids, expiresIn}` | 批量签直链 (≤ 200 个), 无效 id 进 `missing` |
| POST | `/api/v1/fs/fetch` `{url, path或parentId, name, overwrite, expiresIn}` | URL 远程上传: Worker 拉远程内容原样直通写进 TG (字节不进 JS)。≤ 1 片 (19 MiB) 一次完成, 返回 `{done:true, node, url}`; 更大的先用 Range 写第 1 片, 返回 `{done:false, ticket, receipts, next, chunkCount}`, 接着用 `POST /api/v1/uploads/fetch {ticket, url, from: next}` 一片片续拉 (远程须支持 Range, 每次 1 片), 拿到 `next: null` 后把全部回执交给 `/uploads/commit`。远程非 2xx 返回 502, 没有 Content-Length 时限 1 片 |
| GET | `/api/v1/fs/stars` | 收藏列表 (每个令牌各自收藏, 最新在前, 带 `path` / `starredAt`, 已删除的不列) |
| POST | `/api/v1/fs/star` `{id或path, on}` | 加星 / 取消 (`on: false`); read scope 即可 |
| POST | `/api/v1/fs/expire` `{id或path, expiresIn}` | 文件到期自动删除 (TTL): expiresIn 秒 (60 ~ 10 年), `null` 取消; 到期后访问返回 410, 定时维护移进回收站 (目录连同内容)。上传接口 (`/upload?expiresIn=`, `/uploads` 的 `expiresIn`, MCP `upload`) 也能直接带 |
| GET | `/api/v1/fs/manifest?id=` | 分片清单 `{size, chunkSize, chunks: [{bot, fileId, size}]}`; 持有对应 Bot 令牌的客户端可直接从 TG 拉取 (read, 只限自己的子树; file_id 没有 Bot 令牌用不了) |
| GET | `/api/v1/files/:id/content` | 读取内容, 支持 Range, `?download=1`; `?v=thumb` / `?v=preview` 读缩略图 / 预览图 (#42), 没有时 404 (调用方回落原图) |
| POST | `/api/v1/files/:id/derived?v=thumb\|preview` | 挂缩略图 (长边 320) / 预览图 (长边 2560) (#42): 原始 body, `image/webp` 或 `image/jpeg`, ≤ 2 MiB (超过 413), 单片直通 TG, 返回 `{node}`; 替换已有的会释放旧的。节点有派生件时带 `thumb: true` / `preview: true`。秒传, WebDAV 上传的文件同样能挂 |
| POST | `/api/v1/upload?path=&rename=1` | 一次性上传: 原始 body + `?name=` (推荐; Worker 不碰字节, **≤ 一片 19 MiB**, 更大的回 413, 请用分片上传: 超过一片要在 Worker 里按片切字节, 约 1.2 ms/MB CPU, 见 #25), 或 multipart 字段 file: ≤ 64 KiB 的表单在 Worker 里解析 (可以多个文件); 更大的原样直通 TG (字节不进 Worker), 只能有一个文件且后面不能再有字段, 文件 ≤ 一片 19 MiB, 不符合的回 400 / 413 (review #25) |
| POST | `/api/v1/uploads` | 分片上传: 初始化, 返回签名凭证 ticket 与公网分片地址 chunkUrl (v0.4) |
| PUT | `/api/v1/uploads/chunk?i=&ticket=` | 分片上传: 传第 i 片, 返回签名回执 receipt。可以不带令牌, 只凭票据 (v0.4, 见下文 "只凭票据直传") |
| POST | `/api/v1/uploads/fold` `{ticket, receipts}` | 分片上传 (可选): 一组 256 片的回执换一个聚合回执 fold |
| POST | `/api/v1/uploads/commit` `{ticket, receipts, folds}` | 分片上传: 提交回执和聚合回执 |
| POST/GET/DELETE | `/api/v1/shares` | 分享链接 (创建时可带 `remark`) |
| PATCH | `/api/v1/shares/:id` `{password, expiresIn, disabled, remark, maxDownloads, resetDownloads}` | 编辑分享, 只改传了的字段; `password: null` 去掉密码, `expiresIn: null` 永久, 停用后访问返回 410; `maxDownloads` 下载次数上限 (创建时也能带, `null` 不限也不计数), 用完返回 410, `resetDownloads: true` 清零 |
| GET | `/f/:id/:name?e=&s=` | 签名直链 (公开); 加 `&v=thumb` / `&v=preview` 用同一个签名读缩略图 / 预览图 |
| GET | `/random?dir=&orientation=auto\|landscape\|portrait&type=img\|url` | 随机图 (公开, **默认关闭**): 设了 `RANDOM_DIR` (如 `/random`) 才开放, 只取该目录子树里的图片; `dir` 是其下的子目录。方向按子目录约定: `landscape` / `portrait` (或 `横屏` / `竖屏`), `auto` 按 UA (手机取竖屏), 对应子目录没有图时退回全部。`type=img` 302 到 1 小时有效的直链, `type=url` 返回 `{url, name, orientation}` |
| GET | `/s/:id?path=子路径` | 分享 (公开); 有密码时用 `X-Share-Password` 头 (也接受 `?p=`, 但会进日志和历史), 连错 10 次锁 15 分钟。浏览器打开 (`Accept: text/html`) 时返回页面 (v0.4): 密码输入, 文件夹列表, 下载按钮; `?download=1` 下载, `?raw=1` 照旧返回 JSON / 文件本身。页面里的密码表单 `POST /s/:id` (表单字段 `p`, `path`), 输对后发一个只对该分享有效 1 天的 HttpOnly Cookie, 之后的链接不带密码 |
| GET | `/api/v1/admin/export?table=&after=&limit=` | 元数据导出 (admin): 不带 table 返回表名列表; 带 table 返回一页 `{rows, next}` (≤ 2000 行), 下一页带 `after=<next 的 JSON>`。备份含 Bot Token 和令牌哈希 |
| POST | `/api/v1/admin/import` `{table, rows}` | 元数据导入 (admin): 每批 ≤ 1000 行, 同主键覆盖, 不删其他记录; 后台页面有 "导出 JSON / 从备份导入" 按钮 |
| * | `/api/v1/admin/*` | 管理: stats, bots, channels, tokens, maintenance |

错误统一返回 `{"error": "..."}`; 服务端内部错误只返回 `{"error":"internal error","requestId":"..."}`。429 和 503 带 `Retry-After` 头, 客户端按它等待后重试。

### 分片上传流程

服务端不保存上传中间状态: 初始化返回一个 HMAC 签名的凭证, 每片返回一个签名回执, 最后把回执全部交回来。续传只要客户端留着回执 (网页端存在 localStorage, 见 `web/src/lib/transfer.ts`)。凭证 24 小时有效。

```bash
# 1. 初始化。带 sha256 (客户端自己算) 可以秒传
curl -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"path":"/video","name":"a.mp4","size":52428800,"sha256":"..."}' $BASE/api/v1/uploads
# => {"done":false,"ticket":"...","chunkSize":19922944,"chunkCount":3,"chunkUrl":"https://drive.example.com/api/v1/uploads/chunk"}
# 或 {"done":true,"node":{...}} 表示秒传成功

# 2. 逐片上传, 每片恰好 chunkSize 字节 (最后一片除外)。可并发, 429 时按 Retry-After 重试
curl -X PUT -H "Authorization: Bearer $TOKEN" --data-binary @part0 "$BASE/api/v1/uploads/chunk?i=0&ticket=$TICKET"
# => {"receipt":"..."}

# 3. 提交。缺片时返回 400 并列出缺的序号
curl -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d "{\"ticket\":\"$TICKET\",\"receipts\":[\"...\",\"...\",\"...\"]}" $BASE/api/v1/uploads/commit
```

秒传规则 (v0.3.1): 哈希按上传者登记 (`blobs.owner`)。每个令牌只能秒传自己登记过的文件, 或管理员登记的文件; 受限令牌秒传管理员的文件时还要求该文件已在它自己的根目录里。别的令牌伪造哈希最多污染它自己的空间。

#### 断点续传

- 凭证 24 小时有效。中断后用同一个 ticket 补传缺的分片 (已有回执的不用重传), 再 commit。
- 回执只是签名字符串, 可以存在任何地方 (文件, 数据库)。网页端存在 localStorage, 键是目录 + 文件名 + 大小 + 修改时间。

#### 只凭票据直传 (v0.4)

服务端 (持有令牌) 申请上传, 让没有令牌的客户端 (手机 App, 浏览器) 直接把字节传给 Drive, 不经服务端转发:

1. 服务端用自己的令牌 `POST /api/v1/uploads`, 把返回的 `ticket`, `chunkSize`, `chunkCount`, `chunkUrl` 交给客户端。
2. 客户端 `PUT <chunkUrl>?i=<序号>&ticket=<票据>`, 不带 `Authorization`, 请求体是这一片的字节 (要有 `Content-Length`), 返回 `{"receipt":"..."}`。
3. 客户端把回执交回服务端, 服务端用令牌 fold / commit (fold 与 commit 仍然要令牌)。

```bash
curl -X PUT --data-binary @part0 "$CHUNK_URL?i=0&ticket=$TICKET"
```

- 票据是 HMAC 签过的凭证, 只能往这一个上传里写字节, 不能读, 不能提交, 不能写别的文件; 24 小时到期。
- 签发票据的令牌被吊销或过期后, 它签的票据最多 60 秒内作废 (令牌状态每个 isolate 缓存 60 秒)。
- D1: 带令牌传分片仍是零读写; 只凭票据时要查一次令牌是否还在, 每个 isolate 每个令牌每分钟最多读 1 行 (管理员签的票据不查)。
- 带了 `Authorization` 时按令牌校验 (票据必须是这个令牌签的), 和以前一样; 带了坏令牌回 401, 不会退回只凭票据。
- 票据在 URL 里, 会进访问日志; 它只能补这一个上传的分片, 泄露的后果是别人能往这个上传里塞字节 (commit 时内容不对由调用方自己校验哈希)。
- CORS: `/api/*` 允许任意来源的 PUT, 浏览器直传不需要额外配置。
- `chunkUrl` 是 `PUBLIC_URL` (没配时为请求地址) 下的分片接口。经 Service Binding 调用的服务要配 `PUBLIC_URL`, 或像 HX-AIOA 一样用公网地址做请求 URL, 返回的地址才是客户端能访问的。`/uploads` 的返回里没有 `chunkUrl` 说明 Drive 是 v0.4 之前的版本, 只能由服务端转发分片。

#### 分批提交 (fold)

分片很多时 (例如 100 GB 约 5390 片), 一次 commit 验几千个签名可能超出 Free 计划的 CPU 时间。多于 256 片时建议:

1. 分片按 256 对齐分组: 第 g 组是第 `g*256` 到 `g*256+255` 片, 最后一组可以不足 256。
2. 一组的回执凑齐后, `POST /api/v1/uploads/fold {ticket, receipts: [这一组的全部回执]}`, 返回 `{"fold":"..."}`, 之后这组的回执可以丢掉。
3. commit 时 `{ticket, folds: [...], receipts: [没折叠的零散回执]}`。两者可以混用, 同一组给了聚合回执就忽略它的零散回执。

限制: 一次 fold 只接受一个完整的组, 跨组或缺片返回 400; 聚合回执和凭证一样 24 小时内有效。256 片以内的文件不需要 fold。

超过 256 片的文件请一定按组 fold: 10 GB 约 540 片 = 3 组, commit 只验 3 个聚合回执的签名, 清单分 3 段写进 `blob_parts`。直传时客户端拿到一组的全部回执后交给服务端 fold, 服务端只需在 commit 时交聚合回执。

### 下载与续传

- `GET /api/v1/files/:id/content` 和签名直链都支持 `Range`; 带 `If-Range: <ETag>` 时内容变了会返回 200 整个文件。
- Free 计划单次响应最多拼约 456 MB。带 Range 的请求超出部分不回 (206, 按 `Content-Range` 的结束位置继续发 `Range: bytes=<end+1>-` 直到拿满); 不带 Range 的请求照样回 200 和完整的 Content-Length, 拼到上限就断开连接, 客户端会看到传输中断 (curl 退出码 18, 用 `curl -C -` 续传; wget / aria2 自动续传), 不会把残缺文件当成完整的。浏览器 `<video>` / `<audio>` 的开放式 Range 每次只回到所在分片的末尾 (单片直通, CPU 最低), 播放器会接着要。
- aria2, IDM, `curl -C - -o a.bin "<直链>"` 都能断点续传 (curl 每次只拿到一段, 需要循环到文件大小为止)。

可选参数: `overwrite` 覆盖同名文件, `mkdirs: false` 禁止自动建目录。一次性上传 (`POST /upload` 原始 body) 限一片 19 MiB, 超过的文件必须走分片接口。

## 2.1 MCP (给 AI Agent 用)

`POST /api/v1/mcp` 是 [Model Context Protocol](https://modelcontextprotocol.io) 端点 (Streamable HTTP 传输的无状态子集: 每个 POST 直接返回 JSON, 不开 SSE, 没有会话)。鉴权和 REST 完全一样: `Authorization: Bearer <令牌>`, 可带 `X-Drive-Scope`; 每个工具在 Worker 进程内转给对应的 REST 接口 (不发子请求), 所以 scope, 令牌根目录隔离, 搜索限频, 额度都和直接调接口相同。给 Agent 单独发一个 `rootPath` 令牌 (如 `/agent`, `read,write`) 最稳妥。

| 工具 | 对应接口 | 需要 |
| --- | --- | --- |
| `list` `{path \| id, limit?, after?}` | `GET /fs/list` | read |
| `stat` `{path \| id}` | `GET /fs/stat` | read |
| `search` `{q?, type?, dir?, limit?}` | `GET /fs/search` (每分钟 6 次) | read |
| `upload` `{dir?, name, text \| base64, mime?, overwrite?}` | `POST /upload` (≤ 1 MiB: JSON 解析和 base64 解码都花 Worker CPU; 更大的用 REST 原始 body 或分片上传) | write |
| `link` `{path \| id, expiresIn?}` | `POST /fs/link` | read |
| `share` `{path \| id, password?, expiresIn?, remark?}` | `POST /shares` | read |

接口报错时工具结果带 `isError: true`, 文本里是 `HTTP 状态: 错误信息`; 成功时 `structuredContent` 就是 REST 的返回体。

Claude Code:

```bash
claude mcp add --transport http hx-drive https://drive.example.com/api/v1/mcp --header "Authorization: Bearer hxd_xxx"
```

Claude Desktop / Cursor 等支持远程 HTTP 服务器的客户端 (`mcpServers` 配置):

```json
{
  "mcpServers": {
    "hx-drive": {
      "type": "http",
      "url": "https://drive.example.com/api/v1/mcp",
      "headers": { "Authorization": "Bearer hxd_xxx" }
    }
  }
}
```

只支持 stdio 的客户端可以用 [`mcp-remote`](https://www.npmjs.com/package/mcp-remote) 转一下: `npx mcp-remote https://drive.example.com/api/v1/mcp --header "Authorization: Bearer hxd_xxx"`。

用 curl 手动调用:

```bash
curl -s https://drive.example.com/api/v1/mcp -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"upload","arguments":{"dir":"/agent/tmp","name":"a.md","text":"# hi"}}}'
```

## 3. WebDAV

地址 `$BASE/dav/`, 用户名随意, 密码填令牌。同一套接口也挂在 Nextcloud 形状的 `$BASE/remote.php/dav/files/<任意用户名>/` (#50), 给认 Nextcloud 的客户端用, 两个地址看到的是同一棵树。

支持: 读写, 移动, 复制, 假锁 (Windows / Finder 要求), 配额 (RFC 4331), 修改时间 (`X-OC-Mtime` 与 PROPPATCH), 校验和 (`oc:checksums`), Nextcloud 分块上传。不支持: `Depth: infinity` 的 PROPFIND (回 403 `propfind-finite-depth`, 客户端会改成逐级列目录)。

### rclone (推荐 vendor=nextcloud)

```bash
rclone config create hxd webdav url=$BASE/remote.php/dav/files/me vendor=nextcloud user=me pass=$(rclone obscure $TOKEN) \
  nextcloud_chunk_size=19Mi
rclone ls hxd:
rclone copy ./photos hxd:/photos --transfers 2      # 或命令行加 --webdav-nextcloud-chunk-size 19Mi
rclone check ./photos hxd:/photos                    # 大小 + SHA1
```

- 大文件: 大于块大小的文件按块 PUT 到 `/remote.php/dav/uploads/me/<会话>/`, 最后 MOVE 合并。每块原生直通 Telegram 成为一片, 不受 Cloudflare 单请求 100 MB 上限影响, Worker CPU 也不随文件大小涨。块大小必须 ≤ 19 MiB (`19Mi` 正好是上限, rclone 默认 10Mi 也能用, 只是 TG 消息多一倍); 大了回 400 提示改这个参数。
- 修改时间: 上传带 `X-OC-Mtime`, `rclone lsl` / 同步按源文件时间比较, 不会每次重传。
- 校验和: rclone 上传时带 `OC-Checksum: SHA1:...`, 服务端原样存下 (不重算, 和 Nextcloud 一样), PROPFIND 回给 `rclone check`。要按内容核对用 `rclone check --download`。
- 分块会话 24 小时内要 MOVE, 过期作废 (那些片由维护任务的孤儿清扫删掉)。
- `vendor=other url=$BASE/dav` 仍可用, 但一个文件一个 PUT: 超过 100 MB 线上会被 Cloudflare 回 413; 超过一片 (19 MiB) 要在 Worker 里按片切字节, 约 1.2 ms/MB CPU, 会超过 Free 计划每请求 10 ms。也没有修改时间和校验和 (rclone 对 other 不发这些)。

### 其他客户端

- Windows: RaiDrive 选 WebDAV, 或资源管理器 "映射网络驱动器" (需要 HTTPS)。资源管理器默认只下载 50 MB 以内的文件, 改注册表 `HKLM\SYSTEM\CurrentControlSet\Services\WebClient\Parameters\FileSizeLimitInBytes` (DWORD, 最大 `0xFFFFFFFF` 约 4 GB) 后重启 WebClient 服务。
- macOS Finder: 前往, 连接服务器, 填 `https://drive.example.com/dav/`。Finder 上传不带 Content-Length (分块传输编码), 这种 PUT 只收一片 (19 MiB) 以内, 更大的文件 413, 请用 rclone 或网页。
- Infuse, nPlayer, Kodi: 添加 WebDAV 源, 地址 `$BASE/dav/`, 视频可直接拖动播放 (Range 原生支持)。
- OpenList / AList: 添加 WebDAV 存储, 地址同上, 可把 HX-CF-Drive 和其他网盘挂在一起。

### NAS 与媒体服务器

- 群晖 Cloud Sync / Hyper Backup (WebDAV 目标): 只认 HTTPS, 填自定义域名或 `*.workers.dev`, 端口 443, 路径 `/dav`。它们要求目标根目录可写: 令牌要有 `write`, 用 `rootPath` 令牌时根就是那个目录。它们按普通 PUT 一次传整个文件, 单文件超过 100 MB 会被 Cloudflare 413: 大文件 (视频, 备份包) 改用 NAS 上的 rclone (群晖套件中心或 Docker) 走上面的 vendor=nextcloud。
- Jellyfin / Emby / Plex: 媒体库要本地路径, 在 NAS 上用 rclone 挂载:
  ```bash
  rclone mount hxd:/media /mnt/hxd --vfs-cache-mode full --vfs-cache-max-size 50G --dir-cache-time 1h --allow-other
  ```
  `--vfs-cache-mode full` 让播放器的随机读和扫库读元数据走本地缓存, 不反复回源; 写入也先落盘再按块上传。
- 只认 SMB / 只认普通 WebDAV 的设备 (电视, 老 NAS, 扫描仪): 在 NAS 上用 rclone 转一层, 设备连 NAS:
  ```bash
  rclone serve smb hxd: --addr :445 --vfs-cache-mode writes          # 新版 rclone
  rclone serve webdav hxd: --addr :8080 --vfs-cache-mode writes --user u --pass p
  ```
  这样设备那边的大文件 PUT 由 rclone 收下, 再按块传上来, 绕过 100 MB 上限。
- Infuse (Apple TV / iPhone) 可以直连 `$BASE/dav/` 播放, 不需要中转。
- Cloudflare 安全设置: WAF 托管规则, Bot Fight Mode, 浏览器完整性检查会把 WebDAV 客户端 (没有浏览器指纹, 方法是 PROPFIND / MKCOL) 当机器人拦下, 表现为 403 或返回一页 HTML 挑战。在 Security → WAF → 自定义规则里给 `(starts_with(http.request.uri.path, "/dav") or starts_with(http.request.uri.path, "/remote.php"))` 加一条 Skip (跳过托管规则, 超级 Bot Fight Mode, 浏览器完整性检查); 免费计划的 Bot Fight Mode 不能按路径跳过, 只能整站关掉。

## 4. PicGo

安装插件 `web-uploader` (自定义 Web 图床), 配置:

| 字段 | 值 |
| --- | --- |
| API 地址 | `https://drive.example.com/api/v1/upload?path=/picgo&rename=1` |
| POST 参数名 | `file` |
| JSON 路径 | `url` |
| 自定义请求头 | `{"Authorization":"Bearer hxd_..."}` |

`web-uploader` 发 multipart, 一次一个文件: 大于 64 KiB 的表单原样直通 TG, 单个文件 ≤ 19 MiB (review #25)。

## 5. ShareX

新建自定义上传器, 导入以下 JSON (改地址和令牌):

```json
{
  "Version": "16.0.0",
  "Name": "HX-CF-Drive",
  "DestinationType": "ImageUploader, FileUploader",
  "RequestMethod": "POST",
  "RequestURL": "https://drive.example.com/api/v1/upload",
  "Parameters": { "path": "/sharex", "rename": "1", "name": "{filename}" },
  "Headers": { "Authorization": "Bearer hxd_..." },
  "Body": "Binary",
  "URL": "{json:url}"
}
```

`Binary` (原始 body + `?name=`) 和 `MultipartFormData` (字段名 file, 一次一个文件) 都可以, Worker 都不碰文件字节, 单个文件 ≤ 19 MiB (review #25)。

## 6. 在代码里调用

```js
// 浏览器或 Node 18+
const BASE = 'https://drive.example.com', TOKEN = 'hxd_...';
const H = { Authorization: `Bearer ${TOKEN}` };

async function upload(file, path = '/') {
  const post = (u, b) => fetch(BASE + u, { method: 'POST', headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify(b) }).then((r) => r.json());
  const init = await post('/api/v1/uploads', { path, name: file.name, size: file.size, mime: file.type });
  if (init.done) return init.node;
  const receipts = [];
  for (let i = 0; i < init.chunkCount; i++) {
    const body = file.slice(i * init.chunkSize, (i + 1) * init.chunkSize);
    for (;;) {
      const r = await fetch(`${BASE}/api/v1/uploads/chunk?i=${i}&ticket=${encodeURIComponent(init.ticket)}`, { method: 'PUT', headers: H, body });
      if (r.ok) { receipts.push((await r.json()).receipt); break; }
      if (r.status !== 429 && r.status !== 503) throw new Error(await r.text());
      await new Promise((s) => setTimeout(s, Number(r.headers.get('Retry-After') ?? 5) * 1000));
    }
  }
  return (await post('/api/v1/uploads/commit', { ticket: init.ticket, receipts })).node;
}
```

## 7. 嵌入网页

```html
<img src="https://drive.example.com/f/<id>/a.png?e=0&s=...">
<video controls src="https://drive.example.com/f/<id>/v.mp4?e=0&s=..."></video>
```

`/f/*` 已开启 CORS, 可以跨域加载。文件内容带 `Content-Security-Policy: sandbox`: 图片, 音视频照常内联显示, html / svg 打开后脚本不执行 (PDF 和音视频例外, 不带 sandbox 以便浏览器内置查看器和播放器打开)。

大文件 (冷读超过约 456 MB) 一个响应拼不完: 不带 Range 时传到上限就断开 (浏览器显示下载失败, 点 "继续" 会带 Range 接着下), 所以大文件请用网页端 (超过 3 片自动 4 路并行分段, `web/src/lib/transfer.ts` 的 `download`) 或支持断点续传的下载器 (aria2 `-x4`, wget, IDM, `curl -C -`)。播放器本身就按 Range 请求, 不受影响。另外不带 Range 拼多片时每片约 2 ms CPU, 超过约 4 片 (76 MiB) 会超过 Free 计划每请求 10 ms (CF 对偶尔超出有宽限)。

## 8. 从其他 Worker 或服务端调用

### Service Binding (推荐)

同一账户下的其他 Worker 不要走公网域名: 账户的 Bot 防护可能对非浏览器 UA 弹托管质询, 而且每次调用都算一次公网请求。用 Service Binding 直接调用, 不经过公网, 不过质询:

```toml
# 调用方的 wrangler.toml
[[services]]
binding = "DRIVE"
service = "hx-cf-drive"
```

```ts
// 主机名随便写, 路由只看路径
const r = await env.DRIVE.fetch('https://drive/api/v1/fs/list?path=/', {
  headers: { Authorization: `Bearer ${env.DRIVE_TOKEN}` },
});
```

返回的直链和分享链接用 `PUBLIC_URL` (在 `wrangler.toml` 的 `[vars]` 或部署变量里设置) 拼出, 没设时用请求的 origin。经 Service Binding 调用时请务必设置 `PUBLIC_URL`, 否则链接会是 `https://drive/...` 这样的内部地址。

### 外部 HTTP 调用

从 VPS, CI 等外部服务器调用时, 请带一个自定义 User-Agent (例如 `curl -A hxd/1`, 或代码里设置 `User-Agent: my-service/1`)。curl, node 等默认 UA 可能被 Cloudflare 的托管质询拦下, 返回一个 HTML 页面而不是 JSON。不需要也不建议为此修改账户或区域的安全设置。

### 错误响应

服务端内部错误只返回 `{"error":"internal error","requestId":"..."}`, 响应头带 `X-Request-Id`; 详细原因在 `wrangler tail` 的日志里按这个 id 查。请求体不是合法 JSON 时返回 400。
