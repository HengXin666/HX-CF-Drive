-- 令牌可再次查看 (#46): 认证仍只比对 token_hash; token_enc 另存一份 AES-GCM 密文 (密钥来自机密 TOKEN_ENC_KEY),
-- 只给 admin 的 POST /admin/tokens/:id/reveal 解开。NULL = 本次之前建的旧令牌, 或建令牌时没配密钥, 只能重建
ALTER TABLE tokens ADD COLUMN token_enc TEXT;
-- 查看审计: 次数与最近一次时间 (明细在 Workers 日志 event=token.reveal)
ALTER TABLE tokens ADD COLUMN reveal_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tokens ADD COLUMN revealed_at INTEGER;
