// API 令牌明文加密存放 (#46), 让 admin 之后还能在后台再次查看 / 复制。
// 密钥由机密 TOKEN_ENC_KEY 经 HKDF 派生, 和签直链的 SIGNING_KEY 分开: 只泄露 D1 (导出, 备份) 拿不到能用的令牌。
// 附加数据 (AAD) 绑令牌 id, 把一行的密文挪到另一行解不开。格式 enc1:<base64url(12 字节 iv + 密文)>。
// 没配 TOKEN_ENC_KEY 时不存密文, 令牌退回「只显示一次」; 换了密钥旧密文解不开, 同样只能重建
import type { Env } from '../env';

const ENC = 'enc1:';
const te = new TextEncoder();
let cached: { secret: string; key: Promise<CryptoKey> } | null = null;

function keyFor(secret: string): Promise<CryptoKey> {
  if (cached?.secret !== secret) {
    cached = {
      secret,
      key: crypto.subtle.importKey('raw', te.encode(secret), 'HKDF', false, ['deriveKey']).then((base) => crypto.subtle.deriveKey(
        { name: 'HKDF', hash: 'SHA-256', salt: te.encode('hx-cf-drive'), info: te.encode('api-token-v1') },
        base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
      )),
    };
  }
  return cached.key;
}

const toB64u = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64u = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));

export const canReveal = (env: Pick<Env, 'TOKEN_ENC_KEY'>) => !!env.TOKEN_ENC_KEY;

/** 加密令牌明文; 没配密钥返回 null (不存) */
export async function sealApiToken(env: Pick<Env, 'TOKEN_ENC_KEY'>, id: string, plain: string): Promise<string | null> {
  if (!env.TOKEN_ENC_KEY) return null;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: te.encode(id) }, await keyFor(env.TOKEN_ENC_KEY), te.encode(plain)));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv);
  out.set(ct, 12);
  return ENC + toB64u(out);
}

/** 解开; 没密钥, 格式不对, 换过密钥或挪过行都返回 null */
export async function openApiToken(env: Pick<Env, 'TOKEN_ENC_KEY'>, id: string, enc: string): Promise<string | null> {
  if (!env.TOKEN_ENC_KEY || !enc.startsWith(ENC)) return null;
  try {
    const raw = fromB64u(enc.slice(ENC.length));
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: raw.subarray(0, 12), additionalData: te.encode(id) }, await keyFor(env.TOKEN_ENC_KEY), raw.subarray(12));
    return new TextDecoder().decode(pt);
  } catch {
    return null;
  }
}
