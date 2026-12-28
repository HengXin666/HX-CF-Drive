// Markdown 渲染: marked 转 HTML, DOMPurify 去掉脚本与事件属性; 两个库只在打开 .md 时下载
let ready: Promise<(md: string) => string> | null = null;

export function markdown(): Promise<(md: string) => string> {
  ready ??= Promise.all([import('marked'), import('dompurify')]).then(([{ marked }, { default: purify }]) => {
    // 链接一律新窗口打开, 不带来源
    purify.addHook('afterSanitizeAttributes', (el) => {
      if (el.tagName === 'A' && el.getAttribute('href')) { el.setAttribute('target', '_blank'); el.setAttribute('rel', 'noopener noreferrer'); }
    });
    return (md: string) => purify.sanitize(marked.parse(md, { gfm: true, async: false }), { ADD_ATTR: ['target'] });
  });
  ready.catch(() => { ready = null; });
  return ready;
}
