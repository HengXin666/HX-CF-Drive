-- 文件修改时间 (#50): WebDAV 客户端 (rclone, Windows, Finder) 声明的源文件 mtime, 毫秒
-- 来源: PUT 的 X-OC-Mtime 头, PROPPATCH 的 getlastmodified / lastmodified / Win32LastModifiedTime
-- 为空时 PROPFIND 的 getlastmodified 退回 updated_at; 只是普通列, 不建索引, 不多写行
ALTER TABLE nodes ADD COLUMN mtime INTEGER;
