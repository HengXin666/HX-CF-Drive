import { describe, expect, it } from 'vitest';
import { openJson, sealJson, signLink, verifyLink } from '../src/lib/sign';
import { splitPath, validName } from '../src/lib/util';
import { chunkCountOf, expectedChunkSize, indexOf, MULTIPART_MAX, openMultipart, parseMultipart } from '../src/services/upload';
import { readCapped } from '../src/services/fetchurl';
import { multipartFrame, sliceStream } from '../src/drivers/tg';
import { BLOCK, BodyError, ByteReader, pumpBytes } from '../src/lib/bytes';
import { chunkOrigins } from '../src/env';
import { fitBudget, serveNode } from '../src/services/serve';
import type { NodeRow } from '../src/lib/tree';

describe('签名直链', () => {
  it('正确签名通过, 篡改失败', async () => {
    const q = new URLSearchParams(await signLink('k', 'node1', 0));
    expect(await verifyLink('k', 'node1', 0, q.get('s')!)).toBe(true);
    expect(await verifyLink('k', 'node2', 0, q.get('s')!)).toBe(false);
    expect(await verifyLink('k2', 'node1', 0, q.get('s')!)).toBe(false);
  });
  it('普通令牌签的直链绑定令牌 id, 不能冒充管理员链接或别的令牌', async () => {
    const q = new URLSearchParams(await signLink('k', 'n', 0, 'tokA'));
    expect(q.get('t')).toBe('tokA');
    expect(await verifyLink('k', 'n', 0, q.get('s')!, undefined, 'tokA')).toBe(true);
    expect(await verifyLink('k', 'n', 0, q.get('s')!, undefined, 'admin')).toBe(false);
    expect(await verifyLink('k', 'n', 0, q.get('s')!, undefined, 'tokB')).toBe(false);
  });
  it('过期失败', async () => {
    const q = new URLSearchParams(await signLink('k', 'n', 1000));
    expect(await verifyLink('k', 'n', 1000, q.get('s')!, 2000)).toBe(false);
    expect(await verifyLink('k', 'n', 1000, q.get('s')!, 500)).toBe(true);
  });
});

describe('上传凭证与回执', () => {
  it('签名对象可解出, 篡改或换用途失败', async () => {
    const s = await sealJson('k', 'up', { a: 1, n: '图片.png' });
    expect(await openJson('k', 'up', s)).toEqual({ a: 1, n: '图片.png' });
    expect(await openJson('k', 'rc', s)).toBeNull();
    expect(await openJson('k2', 'up', s)).toBeNull();
    expect(await openJson('k', 'up', 'x' + s)).toBeNull();
  });
  it('分片数与末片大小', () => {
    expect(chunkCountOf(10, 4)).toBe(3);
    expect(expectedChunkSize(10, 4, 2)).toBe(2);
    expect(expectedChunkSize(8, 4, 1)).toBe(4);
  });
});

describe('子请求预算', () => {
  const C = 10;
  it('冷分片每片 2 次', () => expect(fitBudget({ start: 0, end: 99 }, C, 6, () => false)).toEqual({ start: 0, end: 29 }));
  it('热分片每片 1 次', () => expect(fitBudget({ start: 0, end: 99 }, C, 6, () => true)).toEqual({ start: 0, end: 59 }));
  it('从中间开始, 末片不完整', () => expect(fitBudget({ start: 15, end: 33 }, C, 48, () => false)).toEqual({ start: 15, end: 33 }));
});

describe('multipart 帧', () => {
  it('拼上内容后能被标准解析器读出', async () => {
    const { head, tail } = multipartFrame('bb', { chat_id: '-100', x: 'y' }, 'a.bin');
    const data = new Uint8Array([1, 2, 3, 13, 10]);
    const body = new Uint8Array([...head, ...data, ...tail]);
    const fd = await new Request('http://x', { method: 'POST', headers: { 'content-type': 'multipart/form-data; boundary=bb' }, body }).formData();
    expect(fd.get('chat_id')).toBe('-100');
    const f = fd.get('document') as unknown as File;
    expect([...new Uint8Array(await f.arrayBuffer())]).toEqual([1, 2, 3, 13, 10]);
  });
});

describe('路径与文件名', () => {
  it('splitPath', () => expect(splitPath('/a//b%20c/')).toEqual(['a', 'b c']));
  it('非法名', () => {
    expect(validName('a/b')).toBe(false);
    expect(validName('..')).toBe(false);
    expect(validName('图片.png')).toBe(true);
  });
});

function streamOf(parts: number[]): ReadableStream<Uint8Array> {
  let i = 0, v = 0;
  return new ReadableStream({
    pull(ctl) {
      if (i >= parts.length) return ctl.close();
      const a = new Uint8Array(parts[i++]);
      for (let k = 0; k < a.length; k++) a[k] = v++ & 0xff;
      ctl.enqueue(a);
    },
  });
}

/** 收集写进 writable 的字节 */
function sink() {
  const got: number[] = [];
  let writes = 0;
  const ws = new WritableStream<Uint8Array>({ write(c) { writes++; if (c.length < 4096) got.push(...c); } });
  return { ws, got, writes: () => writes };
}

describe('流切片 (#25)', () => {
  it('ByteReader 按固定大小读, 不丢字节', async () => {
    const r = new ByteReader(streamOf([7, 3, 11, 1]));
    const out: number[][] = [];
    for (let i = 0; i < chunkCountOf(22, 5); i++) out.push([...(await r.read(expectedChunkSize(22, 5, i)))]);
    expect(out.map((x) => x.length)).toEqual([5, 5, 5, 5, 2]);
    expect(out.flat()).toEqual([...Array(22).keys()]);
  });
  it('byte 流走 BYOB, 网络切得再碎, 每块也只交给 JS 一次', async () => {
    let i = 0;
    const src = new ReadableStream({
      type: 'bytes',
      pull(ctl) {
        if (i >= 100) return ctl.close();
        ctl.enqueue(new Uint8Array([i++])); // 每次只来 1 字节, 模拟慢链路
      },
    });
    const r = new ByteReader(src);
    expect(r.clean).toBe(true);
    const { ws, got, writes } = sink();
    const w = ws.getWriter();
    await pumpBytes(r, 100, w, 40);
    await w.close();
    expect(got).toEqual([...Array(100).keys()]);
    expect(writes()).toBe(3); // 40 + 40 + 20, 和来了多少个 1 字节的包无关
  });
  it('pumpBytes 不够字节数时抛 BodyError', async () => {
    const { ws } = sink();
    await expect(pumpBytes(new ByteReader(streamOf([3])), 5, ws.getWriter())).rejects.toBeInstanceOf(BodyError);
  });
  it('内存里的数据: 读出来是视图, 不复制', async () => {
    const buf = new Uint8Array([1, 2, 3, 4, 5]);
    const r = new ByteReader(null, buf);
    const a = await r.read(2);
    expect(a.buffer).toBe(buf.buffer);
    expect([...(await r.read(9))]).toEqual([3, 4, 5]);
  });
  it('URL 远程上传按片切: 多片共用一个 ByteReader, 不丢字节', async () => {
    const src = new ByteReader(streamOf([7, 3, 11, 1]));
    const out: number[][] = [];
    for (let i = 0; i < chunkCountOf(22, 5); i++) {
      const { ws, got } = sink();
      const w = ws.getWriter();
      await pumpBytes(src, expectedChunkSize(22, 5, i), w);
      await w.close();
      out.push([...got]);
    }
    expect(out.map((x) => x.length)).toEqual([5, 5, 5, 5, 2]);
    expect(out.flat()).toEqual([...Array(22).keys()]);
  });
  it('readCapped: 长度未知的远程内容读满为止, 超过上限 413', async () => {
    expect([...(await readCapped(streamOf([4, 4, 2]), 10))]).toEqual([...Array(10).keys()]);
    await expect(readCapped(streamOf([4, 4, 3]), 10)).rejects.toMatchObject({ status: 413 });
  });
  it('sliceStream 裁剪中间段', async () => {
    const out = streamOf([4, 4, 4]).pipeThrough(sliceStream(3, 6));
    const bytes = new Uint8Array(await new Response(out).arrayBuffer());
    expect([...bytes]).toEqual([3, 4, 5, 6, 7, 8]);
  });
});

const te = new TextEncoder();
function form(boundary: string, parts: [string, string, string | Uint8Array][], trailer = '\r\n'): Uint8Array {
  const chunks: Uint8Array[] = [];
  for (const [name, filename, data] of parts) {
    const fn = filename ? `; filename="${filename}"\r\nContent-Type: application/octet-stream` : '';
    chunks.push(te.encode(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"${fn}\r\n\r\n`));
    chunks.push(typeof data === 'string' ? te.encode(data) : data);
    chunks.push(te.encode('\r\n'));
  }
  chunks.push(te.encode(`--${boundary}--${trailer}`));
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}
const bytesStream = (b: Uint8Array, piece = 4096) => {
  let o = 0;
  return new ReadableStream({
    type: 'bytes',
    pull(ctl) {
      // 规范要求关闭后对挂起的 BYOB 读 respond(0) 才会返回 done (workerd 的原生流自己处理)
      if (o >= b.length) { ctl.close(); ctl.byobRequest?.respond(0); return; }
      ctl.enqueue(b.slice(o, o + piece));
      o += piece;
    },
  });
};

describe('multipart 不用 formData (#25)', () => {
  it('indexOf 找字节序列 (首字节命中很多次的情况)', () => {
    const hay = te.encode('\r\r\n-\r\n--a\r\n--ab\r\n--abc');
    expect(indexOf(hay, te.encode('\r\n--ab'))).toBe(9);
    expect(indexOf(hay, te.encode('\r\n--abc'), 12)).toBe(15);
    expect(indexOf(hay, te.encode('\r\n--abcd'))).toBe(-1);
  });
  it('小表单: 多个文件, 跳过文本字段, 文件内容里有像分隔线的字节也不误切', () => {
    const body = form('XyZ', [['path', '', '/a'], ['file', 'a.txt', 'hello\r\n--Xy'], ['file', '图.png', new Uint8Array([0, 13, 10, 45, 45])]]);
    const files = parseMultipart(body, 'XyZ');
    expect(files.map((f) => f.name)).toEqual(['a.txt', '图.png']);
    expect(new TextDecoder().decode(files[0].data)).toBe('hello\r\n--Xy');
    expect([...files[1].data]).toEqual([0, 13, 10, 45, 45]);
  });
  it('表单读进内存解析, 长度由 Content-Length 给', async () => {
    const data = new Uint8Array(MULTIPART_MAX - 1000).map((_, i) => i * 7);
    const body = form('b0', [['note', '', 'x'], ['file', 'big.bin', data]]);
    const files = await openMultipart(bytesStream(body), 'multipart/form-data; boundary=b0', body.length);
    expect(files.length).toBe(1);
    expect(files[0].size).toBe(data.length);
    const got = await files[0].data.read(data.length);
    expect(got.length).toBe(data.length);
    expect(got[data.length - 1]).toBe(data[data.length - 1]);
  });
  it('解析路径的表单超过 1 MiB: 413, 提示改用分片 (有 Content-Length 的大表单在路由里走 uploadFormPass)', async () => {
    const body = form('b1', [['file', 'big.bin', new Uint8Array(MULTIPART_MAX)]]);
    await expect(openMultipart(bytesStream(body), 'multipart/form-data; boundary=b1', body.length)).rejects.toMatchObject({ status: 413 });
    // 没有 Content-Length (分块传输): 读到上限 + 1 字节就停
    await expect(openMultipart(bytesStream(body), 'multipart/form-data; boundary=b1', NaN)).rejects.toMatchObject({ status: 413, message: expect.stringMatching(/chunked upload/) });
  });
  it('没有 Content-Length 的小表单也能解析', async () => {
    const body = form('b2', [['file', 'a.txt', 'hi']]);
    const files = await openMultipart(bytesStream(body), 'multipart/form-data; boundary=b2', NaN);
    expect(new TextDecoder().decode(await files[0].data.read(9))).toBe('hi');
  });
});

import { extractToken } from '../src/lib/auth';
import { parseSweep, pickTarget, SAFE_AGE } from '../src/services/sweep';
import { publicOrigin } from '../src/env';

describe('令牌提取 (#11)', () => {
  it('只认 Authorization, 不认 ?token=', () => {
    expect(extractToken(new Request('https://x/api?token=abc'))).toBeNull();
    expect(extractToken(new Request('https://x/api', { headers: { Authorization: 'Bearer abc' } }))).toBe('abc');
    expect(extractToken(new Request('https://x/dav', { headers: { Authorization: `Basic ${btoa('u:pw')}` } }))).toBe('pw');
  });
});

describe('对外地址 (#10)', () => {
  it('PUBLIC_URL 优先, 否则用请求 origin', () => {
    expect(publicOrigin({ PUBLIC_URL: 'https://d.example.com/' } as never, 'https://drive/api')).toBe('https://d.example.com');
    expect(publicOrigin({} as never, 'https://a.workers.dev/api/v1/x')).toBe('https://a.workers.dev');
  });
});

describe('孤儿清扫水位 (#7)', () => {
  it('只取足够旧的最新水位', () => {
    const t = 100 * 3600_000;
    const sw = { s: 10, t: 0, k: [[20, t - SAFE_AGE - 10], [30, t - SAFE_AGE], [40, t - 1000]] as [number, number][] };
    expect(pickTarget(sw, t)).toBe(30);
    expect(pickTarget({ ...sw, s: 30 }, t)).toBeNull();
  });
  it('坏 JSON 视为未初始化', () => {
    expect(parseSweep(null)).toBeNull();
    expect(parseSweep('x')).toBeNull();
    expect(parseSweep('{"s":5,"t":1,"k":[]}')?.s).toBe(5);
  });
});

import { foldReceipts, PART_SIZE, type Ticket } from '../src/services/upload';
import { parseManifest } from '../src/services/serve';

describe('分批提交 (#12)', () => {
  const env = { SIGNING_KEY: 'k' } as never;
  const t: Ticket = { u: 'a', p: 'root', n: 'x', z: 300 * 10, t: 'x', h: null, o: 0, id: 'B', k: 10, c: '-100', x: 9e9 };
  const rc = (i: number) => sealJson('k', 'rc', { id: 'B', i, c: '-100', m: 1000 + i, b: '1', f: 'f' + i, s: 10 });
  it('完整一组可以折叠, 跨组或缺片被拒', async () => {
    const g0 = await Promise.all(Array.from({ length: PART_SIZE }, (_, i) => rc(i)));
    const fold = await foldReceipts(env, t, g0);
    const f = await openJson<{ g: number; r: string }>('k', 'fd', fold);
    expect(f?.g).toBe(0);
    expect(JSON.parse(f!.r)).toHaveLength(PART_SIZE);
    await expect(foldReceipts(env, t, g0.slice(1))).rejects.toThrow(/missing/);
    await expect(foldReceipts(env, t, [...g0.slice(200), await rc(256)])).rejects.toThrow();
    // 最后一组不足 256 片
    const g1 = await Promise.all(Array.from({ length: 44 }, (_, i) => rc(256 + i)));
    const f1 = await openJson<{ g: number; r: string }>('k', 'fd', await foldReceipts(env, t, g1));
    expect(f1?.g).toBe(1);
    expect(JSON.parse(f1!.r)[0].m).toBe(1256);
  });
  it('清单格式', () => {
    expect(parseManifest('[{"c":"1","m":2,"b":"3","f":"4","s":5}]').parts).toBe(0);
    expect(parseManifest('{"parts":3}')).toEqual({ parts: 3, refs: [] });
  });
});

describe('Content-Type 清洗', () => {
  it('合法 mime 保留, 非法的按扩展名猜', async () => {
    const { cleanMime } = await import('../src/lib/util');
    expect(cleanMime('image/PNG', 'a.bin')).toBe('image/png');
    expect(cleanMime('text/plain; charset=utf-8', 'a')).toBe('text/plain; charset=utf-8');
    expect(cleanMime('text/html\r\nX: y', 'a.jpg')).toBe('image/jpeg');
    expect(cleanMime('', 'a.unknown')).toBe('application/octet-stream');
  });
});

describe('媒体直链的 CSP', () => {
  const headersFor = async (mime: string) => {
    const node: NodeRow = { id: 'n', parent_id: 'root', name: 'a', kind: 'file', size: 0, mime, blob_id: 'b', created_at: 0, updated_at: 0, deleted_at: null };
    const res = await serveNode({} as never, node, new Request('https://x.test/f/n', { method: 'HEAD' }));
    return res.headers;
  };
  it('视频/音频去掉 sandbox (新标签页内置播放器才能播), 其余限制保留', async () => {
    for (const mime of ['video/mp4', 'audio/mpeg']) {
      const h = await headersFor(mime);
      const csp = h.get('content-security-policy') ?? '';
      expect(csp).not.toContain('sandbox');
      expect(csp).toContain("media-src 'self'");
      expect(h.get('x-content-type-options')).toBe('nosniff');
    }
  });
  it('HTML / SVG 仍然带 sandbox', async () => {
    for (const mime of ['text/html; charset=utf-8', 'image/svg+xml']) {
      expect((await headersFor(mime)).get('content-security-policy')).toContain('sandbox');
    }
  });
});

describe('分片上传地址列表 (CHUNK_ORIGINS)', () => {
  it('默认只有主地址 (PUBLIC_URL 或请求 origin)', () => {
    expect(chunkOrigins({ PUBLIC_URL: 'https://drive.example.com/' } as never, 'https://x.test/api/v1/uploads'))
      .toEqual(['https://drive.example.com']);
    expect(chunkOrigins({} as never, 'https://x.test/api/v1/uploads')).toEqual(['https://x.test']);
  });
  it('额外子域去重、去尾斜杠, 非法项忽略', () => {
    const env = { PUBLIC_URL: 'https://drive.example.com', CHUNK_ORIGINS: ' https://u1.example.com/ , https://drive.example.com, ftp://bad, not-a-url ' } as never;
    expect(chunkOrigins(env, 'https://drive.example.com/api/v1/uploads')).toEqual(['https://drive.example.com', 'https://u1.example.com']);
  });
});
