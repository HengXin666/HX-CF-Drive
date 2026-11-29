/**
 * 按固定块读字节流 (#25): 每次 JS 迭代处理一整块 (默认 1 MiB), 迭代次数只和字节数有关,
 * 和网络把数据切得多碎无关。慢链路上 TCP 一次只送来几 KB, 以前逐块 enqueue / transform,
 * JS 迭代次数随网络变差而变多, CPU 跟着涨; 这里用 BYOB reader 的 readAtLeast (workerd 扩展)
 * 让运行时在原生代码里攒满一块再交给 JS。
 * 没有 BYOB 的流 (测试里 JS 构造的流) 退回普通 reader, 结果一样, 只是没有这个保证。
 */
import { HttpError } from './util';

// 块大小对 CPU 没影响 (线上 60 MB: 4 MiB 块 76 ms, 95 MB: 1 MiB 块 112 ms, 都约 1.2 ms/MB, 花在字节进出 JS 的拷贝上), 取小的省内存 (#25)
export const BLOCK = 1 << 20;

/** 请求体 (客户端那一侧) 读失败或比声明的短: 是客户端的问题, 不能算到 Bot 头上 */
export class BodyError extends Error {}

type ReadResult = { done: boolean; value?: Uint8Array };
type Byob = {
  read(view: Uint8Array): Promise<ReadResult>;
  readAtLeast?: (min: number, view: Uint8Array) => Promise<ReadResult>;
  cancel(reason?: unknown): Promise<void>;
  releaseLock(): void;
};

export class ByteReader {
  private byob: Byob | null = null;
  private def: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private carry: Uint8Array | null;

  /** stream 为 null 时只读 head 里的字节 (已在内存里的数据) */
  constructor(stream: ReadableStream<Uint8Array> | null, head?: Uint8Array) {
    this.carry = head && head.length ? head : null;
    if (!stream) return;
    try {
      this.byob = (stream as unknown as { getReader(o: { mode: 'byob' }): Byob }).getReader({ mode: 'byob' });
    } catch {
      this.def = stream.getReader();
    }
  }

  /** 是否走原生块读 (BYOB) 且没有残留 */
  get clean(): boolean { return !!this.byob && !this.carry; }

  /** 把已经读出来的字节放回最前面 */
  unshift(b: Uint8Array) {
    if (!b.length) return;
    if (!this.carry) { this.carry = b; return; }
    const m = new Uint8Array(b.length + this.carry.length);
    m.set(b); m.set(this.carry, b.length);
    this.carry = m;
  }

  /**
   * 读恰好 n 字节; 流提前结束时返回读到的部分 (调用方检查长度)。读失败抛 BodyError。
   * into: 可复用的缓冲区 (≥ n 字节, 没被转移走), 省掉每块新分配 1 MiB (大文件时触发频繁 GC, #25)
   */
  async read(n: number, into?: ArrayBuffer | null): Promise<Uint8Array> {
    if (n <= 0) return new Uint8Array(0);
    // 残留够用: 直接给视图, 不复制
    if (this.carry && this.carry.length >= n) {
      const out = this.carry.subarray(0, n);
      this.carry = this.carry.length > n ? this.carry.subarray(n) : null;
      return out;
    }
    let buf = into && into.byteLength >= n ? into : new ArrayBuffer(n);
    let off = 0;
    if (this.carry) {
      new Uint8Array(buf).set(this.carry);
      off = this.carry.length;
      this.carry = null;
    }
    try {
      if (this.byob) {
        const b = this.byob;
        while (off < n) {
          const view = new Uint8Array(buf, off, n - off);
          const r = b.readAtLeast ? await b.readAtLeast(n - off, view) : await b.read(view);
          if (r.value) { buf = r.value.buffer as ArrayBuffer; off += r.value.byteLength; }
          if (r.done || !r.value) break;
        }
      } else if (this.def) {
        const out = new Uint8Array(buf);
        while (off < n) {
          const { done, value } = await this.def.read();
          if (done || !value) break;
          const take = Math.min(value.length, n - off);
          out.set(value.subarray(0, take), off);
          off += take;
          if (take < value.length) this.carry = value.subarray(take);
        }
      }
    } catch (e) {
      throw new BodyError(`body read failed: ${String(e)}`);
    }
    return new Uint8Array(buf, 0, off);
  }

  release() { (this.byob ?? this.def)?.releaseLock(); }
  async cancel() { await (this.byob ?? this.def)?.cancel().catch(() => {}); }
}

/**
 * 从 src 读恰好 n 字节写进 w, 一块一块来 (读一块, 写一块)。不够 n 字节时抛 BodyError (400)。
 */
export async function pumpBytes(src: ByteReader, n: number, w: WritableStreamDefaultWriter<Uint8Array>, block = BLOCK): Promise<void> {
  let left = n;
  // 一块写完 (write 的 Promise 落定 = 下游已经取走这块) 后缓冲区接着用来读下一块。
  // 线上 95 MB 原始 body 每块新分配时 CPU 241 ms (#25): 每块 1 MiB 的外部内存逼着 V8 一次次 GC
  let spare: ArrayBuffer | null = null;
  while (left > 0) {
    const want = Math.min(block, left);
    const b = await src.read(want, spare);
    if (b.length < want) throw new BodyError('body shorter than declared size');
    await w.write(b);
    // 被转移 (detached) 的缓冲区 byteLength 为 0, 不能再用
    spare = b.byteOffset === 0 && b.buffer.byteLength >= block ? (b.buffer as ArrayBuffer) : null;
    left -= want;
  }
}

/** BodyError 转成给客户端的 400 */
export function bodyHttpError(e: BodyError): HttpError {
  return new HttpError(400, /shorter/.test(e.message) ? 'body shorter than declared size' : 'upload body interrupted');
}
