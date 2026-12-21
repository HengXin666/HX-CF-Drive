// 前端纯函数 (#22): 批量重命名规则, 链接格式
import { describe, expect, it } from 'vitest';
import { formatLink } from '../web/src/lib/linkfmt';
import { applyRename } from '../web/src/lib/rename';
import { chunkLen, uploadRatio } from '../web/src/lib/progress';
import { chunkUrlAt } from '../web/src/lib/chunkurl';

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

describe('分片 URL 轮转', () => {
  it('多个分片域名按序号轮转', () => {
    const urls = ['https://drive.example.com/api/v1/uploads/chunk', 'https://u1.example.com/api/v1/uploads/chunk'];
    expect(chunkUrlAt(urls, 0, 't')).toBe('https://drive.example.com/api/v1/uploads/chunk?i=0&ticket=t');
    expect(chunkUrlAt(urls, 1, 't')).toBe('https://u1.example.com/api/v1/uploads/chunk?i=1&ticket=t');
    expect(chunkUrlAt(urls, 3, 't')).toBe('https://u1.example.com/api/v1/uploads/chunk?i=3&ticket=t');
  });
  it('没有配置 chunkUrls 时退回同源相对地址', () => {
    expect(chunkUrlAt(undefined, 2, 'a b')).toBe('/api/v1/uploads/chunk?i=2&ticket=a%20b');
    expect(chunkUrlAt([], 0, 't')).toBe('/api/v1/uploads/chunk?i=0&ticket=t');
  });
});
