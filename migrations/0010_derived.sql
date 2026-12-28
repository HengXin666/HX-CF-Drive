-- 派生件 (#42): 缩略图 (长边 320) 与大图预览图 (长边 2560), 由客户端生成后经 POST /api/v1/files/:id/derived 挂上
-- 派生件就是 blobs 里的普通单片 blob, 引用计数与主 blob 一样; 节点通过这两列引用, 读节点时随那一行读出, 不多读
-- blob id 以 dw (WebP) 或 dj (JPEG) 开头, 读取时据此给 Content-Type
ALTER TABLE nodes ADD COLUMN thumb_blob TEXT;
ALTER TABLE nodes ADD COLUMN preview_blob TEXT;
