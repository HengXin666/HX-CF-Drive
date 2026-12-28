-- WebDAV 分块上传 (#50, Nextcloud chunking v2 / rclone vendor=nextcloud) 的分片回执
-- 每个分块 PUT 原生直通 TG 成为一片, 回执写 1 行; MOVE .file 时一次读出, 写成 blob + node 后删掉
-- 主键 (owner, upload_id, idx): owner 是令牌 id, 不同令牌的同名会话互不影响; idx 是偏移 (rclone 的 <起>-<止>) 或序号 (v2 的 1..10000)
-- WITHOUT ROWID: 每块只写主键这一份, 不另写索引; 维护任务删掉超过 24 小时的残留 (全表扫, 表里只有进行中的上传)
CREATE TABLE upload_parts (
  owner TEXT NOT NULL,
  upload_id TEXT NOT NULL,
  idx INTEGER NOT NULL,
  off INTEGER,
  size INTEGER NOT NULL,
  ref TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (owner, upload_id, idx)
) WITHOUT ROWID;
