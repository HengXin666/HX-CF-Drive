-- 客户端声明的 SHA1 (#50): rclone vendor=nextcloud 上传时带 OC-Checksum: SHA1:..., PROPFIND 的 oc:checksums 原样回给它做 rclone check
-- 和 sha256 一样由客户端声明、服务端不重算 (Nextcloud 也是这样存的); 不参与秒传, 不建索引, 写 blob 时同一行, 不多写行
ALTER TABLE blobs ADD COLUMN sha1 TEXT;
