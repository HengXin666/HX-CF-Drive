// 前端纯函数 (#22): 批量重命名规则, 链接格式
import { afterEach, describe, expect, it, vi } from 'vitest';
import { copyText } from '../web/src/lib/clipboard';
import { formatLink } from '../web/src/lib/linkfmt';
import { applyRename } from '../web/src/lib/rename';
import { chunkLen, uploadRatio } from '../web/src/lib/progress';
import { stallWatch } from '../web/src/lib/stall';

describe('批量重命名', () => {
  it('序号模板, 补零, 保留扩展名', () => {
    expect(applyRename(['IMG_1.jpg', 'b.png', 'noext'], { mode: 'seq', template: '照片_{n}', start: 9, pad: 2, keepExt: true }))
      .toEqual(['照片_09.jpg', '照片_10.png', '照片_11']);
  });
  it('{name} 是不含扩展名的原名', () => {
    expect(applyRename(['a.tar.gz'], { mode: 'seq', template: '{name}-{n}', start: 1, pad: 0, keepExt: false })).toEqual(['a.tar-1']);
  });
  it('正则替换与分组', () => {
    expect(applyRename(['IMG_0012.JPG', 'img_3.jpg'], { mode: 'regex', find: 'img_(\\d+)', replace: '照片$1', ignoreCase: true })).toEqual(['照片0012.JPG', '照片3.jpg']);
  });
  it('正则写错时抛出', () => {
    expect(() => applyRename(['a'], { mode: 'regex', find: '(', replace: '', ignoreCase: false })).toThrow();
  });
});

describe('链接格式', () => {
  const img = { name: 'a [1].png', mime: 'image/png', url: 'https://x/f/1/a.png?e=0&s=y' };
  const doc = { name: '<b>.txt', mime: 'text/plain', url: 'https://x/f/2' };
  it('图片', () => {
    expect(formatLink(img, 'markdown')).toBe('![a \\[1\\].png](https://x/f/1/a.png?e=0&s=y)');
    expect(formatLink(img, 'html')).toBe('<img src="https://x/f/1/a.png?e=0&amp;s=y" alt="a [1].png">');
    expect(formatLink(img, 'bbcode')).toBe('[img]https://x/f/1/a.png?e=0&s=y[/img]');
  });
  it('普通文件', () => {
    expect(formatLink(doc, 'html')).toBe('<a href="https://x/f/2">&lt;b&gt;.txt</a>');
    expect(formatLink(doc, 'url')).toBe('https://x/f/2');
  });
});

describe('上传进度', () => {
  it('分片大小: 前 n-1 片是 chunkSize, 最后一片是余数', () => {
    expect([0, 1, 2].map((i) => chunkLen(i, 40, 19, 3))).toEqual([19, 19, 2]);
    expect(chunkLen(0, 5, 19, 1)).toBe(5);
  });
  it('进度 = (完成字节 + 在途字节) / 总字节, 限制在 0..1', () => {
    expect(uploadRatio(0, 0, 100)).toBe(0);
    expect(uploadRatio(50, 10, 100)).toBeCloseTo(0.6);
    expect(uploadRatio(90, 20, 100)).toBe(1);
    expect(uploadRatio(0, 0, 0)).toBe(0);
  });
});

describe('分片卡死看门狗', () => {
  // 假时钟: tick(ms) 推进时间并触发到期的计时器
  const clock = () => {
    let now = 0;
    let seq = 0;
    const timers = new Map<number, { at: number; fn: () => void }>();
    return {
      t: {
        set: (fn: () => void, ms: number) => { timers.set(++seq, { at: now + ms, fn }); return seq; },
        clear: (id: unknown) => { timers.delete(id as number); },
      },
      tick(ms: number) {
        now += ms;
        for (const [id, x] of [...timers]) if (x.at <= now) { timers.delete(id); x.fn(); }
      },
    };
  };
  it('发送中 60s 没有进度就触发', () => {
    const c = clock();
    let n = 0;
    stallWatch(() => n++, c.t);
    c.tick(59_999);
    expect(n).toBe(0);
    c.tick(1);
    expect(n).toBe(1);
    c.tick(600_000);
    expect(n).toBe(1);
  });
  it('有进度就重新计 60s', () => {
    const c = clock();
    let n = 0;
    const w = stallWatch(() => n++, c.t);
    for (let k = 0; k < 5; k++) { c.tick(50_000); w.progress(); }
    expect(n).toBe(0);
    c.tick(60_000);
    expect(n).toBe(1);
  });
  it('字节发完后等响应的上限是 120s', () => {
    const c = clock();
    let n = 0;
    const w = stallWatch(() => n++, c.t);
    c.tick(30_000);
    w.sent();
    c.tick(119_999);
    expect(n).toBe(0);
    c.tick(1);
    expect(n).toBe(1);
  });
  it('stop 之后不再触发', () => {
    const c = clock();
    let n = 0;
    const w = stallWatch(() => n++, c.t);
    w.sent();
    w.stop();
    w.progress();
    c.tick(600_000);
    expect(n).toBe(0);
  });
});

describe('复制到剪贴板 (#43)', () => {
  const fakeDoc = (ok: boolean | 'throw') => {
    const removed: string[] = [];
    const doc = {
      body: { appendChild: () => {} },
      createElement: () => ({ value: '', style: {}, setAttribute: () => {}, select: () => {}, remove() { removed.push(this.value); } }),
      execCommand: (cmd: string) => { if (ok === 'throw') throw new Error(cmd); return ok; },
    };
    return { doc, removed };
  };
  afterEach(() => vi.unstubAllGlobals());

  it('优先用 navigator.clipboard', async () => {
    const written: string[] = [];
    vi.stubGlobal('navigator', { clipboard: { writeText: async (t: string) => { written.push(t); } } });
    vi.stubGlobal('document', fakeDoc(false).doc);
    expect(await copyText('hxd_abc')).toBe(true);
    expect(written).toEqual(['hxd_abc']);
  });
  it('navigator.clipboard 拒绝时退回 execCommand, 并清掉临时输入框', async () => {
    vi.stubGlobal('navigator', { clipboard: { writeText: async () => { throw new DOMException('denied', 'NotAllowedError'); } } });
    const f = fakeDoc(true);
    vi.stubGlobal('document', f.doc);
    expect(await copyText('hxd_abc')).toBe(true);
    expect(f.removed).toEqual(['hxd_abc']);
  });
  it('非 HTTPS 下没有 navigator.clipboard 也能退回', async () => {
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('document', fakeDoc(true).doc);
    expect(await copyText('x')).toBe(true);
  });
  it('内容要先请求时 (#46): 有 ClipboardItem 就在点击当下写入, 内容到了再填', async () => {
    const items: unknown[] = [];
    vi.stubGlobal('ClipboardItem', class { constructor(public parts: Record<string, Promise<Blob>>) {} });
    vi.stubGlobal('navigator', { clipboard: { writeText: async () => { throw new Error('不该走这里'); }, write: async (list: { parts: Record<string, Promise<Blob>> }[]) => { items.push(await (await list[0].parts['text/plain']).text()); } } });
    expect(await copyText(Promise.resolve('hxd_later'))).toBe(true);
    expect(items).toEqual(['hxd_later']);
  });
  it('内容要先请求时: 没有 ClipboardItem 就等内容再写; 请求失败把错误抛给调用方', async () => {
    const written: string[] = [];
    vi.stubGlobal('navigator', { clipboard: { writeText: async (t: string) => { written.push(t); } } });
    expect(await copyText(Promise.resolve('hxd_later'))).toBe(true);
    expect(written).toEqual(['hxd_later']);
    vi.stubGlobal('ClipboardItem', class { constructor(public parts: Record<string, Promise<Blob>>) {} });
    vi.stubGlobal('navigator', { clipboard: { writeText: async () => {}, write: async (list: { parts: Record<string, Promise<Blob>> }[]) => { await list[0].parts['text/plain']; } } });
    await expect(copyText(Promise.reject(new Error('reveal rate limited')))).rejects.toThrow('reveal rate limited');
  });
  it('都失败时返回 false 而不是抛出', async () => {
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('document', fakeDoc('throw').doc);
    expect(await copyText('x')).toBe(false);
  });
});
