/**
 * 运行时钩子 (#25): 外部请求, 随机数, HMAC / 哈希都经过这里。
 * 平时就是原生实现; 启动预热 (services/warmup.ts) 时在 AsyncLocalStorage 的作用域里换成假的,
 * 因为全局作用域不许发请求, 不许取随机数。作用域只跟着预热自己的异步调用链走, 真实请求永远拿到原生实现,
 * 预热哪一步卡住 (全局作用域里流可能等不到事件循环) 也不会漏到真实请求里。
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export interface Fakes {
  fetch(input: string, init?: RequestInit): Promise<Response>;
}

const warmScope = new AsyncLocalStorage<Fakes>();

/** 在预热作用域里运行 fn */
export function inWarmup<T>(fakes: Fakes, fn: () => T): T {
  return warmScope.run(fakes, fn);
}

/** 当前是否在预热作用域里 (缓存据此不写入, 免得假数据留在 isolate 里) */
export const warming = (): boolean => warmScope.getStore() !== undefined;

export function rtFetch(input: string, init?: RequestInit): Promise<Response> {
  const f = warmScope.getStore();
  return f ? f.fetch(input, init) : fetch(input, init);
}

export function rtRandom(n: number): Uint8Array {
  if (warming()) return new Uint8Array(n).map((_, i) => (i * 37 + 11) & 255);
  return crypto.getRandomValues(new Uint8Array(n));
}

export function rtUuid(): string {
  return warming() ? '00000000-0000-4000-8000-000000000000' : crypto.randomUUID();
}

/** 原生 HMAC-SHA256 的 CryptoKey, 按密钥缓存 */
const keyCache = new Map<string, Promise<CryptoKey>>();

export async function rtHmac(key: string, msg: Uint8Array): Promise<ArrayBuffer> {
  if (warming()) return new Uint8Array(32).buffer as ArrayBuffer;
  let k = keyCache.get(key);
  if (!k) {
    k = crypto.subtle.importKey('raw', new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    keyCache.set(key, k);
  }
  return crypto.subtle.sign('HMAC', await k, msg);
}

export async function rtSha256(data: Uint8Array): Promise<ArrayBuffer> {
  if (warming()) return new Uint8Array(32).buffer as ArrayBuffer;
  return crypto.subtle.digest('SHA-256', data);
}

/** 预热走到全局作用域做不了的地方 (建流, 带 body 的响应) 时抛这个, 调用方原样往上抛, 不当成真实故障处理 */
export class WarmStop extends Error {}

/**
 * 恰好 n 字节的管道。workerd 下是 FixedLengthStream: 字节由运行时原生搬运, 并自动带 Content-Length;
 * 其他环境 (node 测试) 是 TransformStream, 调用方自己加 Content-Length。预热时到这里为止
 */
export function lengthStream(n: number): { stream: TransformStream<Uint8Array, Uint8Array>; native: boolean } {
  if (warming()) throw new WarmStop('warmup stops before streams');
  const FLS = (globalThis as { FixedLengthStream?: new (n: number) => TransformStream<Uint8Array, Uint8Array> }).FixedLengthStream;
  return FLS ? { stream: new FLS(n), native: true } : { stream: new TransformStream<Uint8Array, Uint8Array>(), native: false };
}
