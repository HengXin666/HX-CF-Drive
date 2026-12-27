// 复制到剪贴板 (#43): 要在点击回调里直接调用, 不能先 await 别的请求, 否则浏览器认为用户激活已过期而拒绝写入。
// navigator.clipboard 缺失 (非 HTTPS) 或拒绝时退回 execCommand('copy'); 都不行返回 false, 由调用方提示手动复制。
// 只声明用到的 DOM 成员: 根目录的 tsc 也检查 test/ 引到的这个文件, 那里没有 DOM 类型。
interface Area { value: string; style: { position: string; opacity: string }; setAttribute(k: string, v: string): void; select(): void; remove(): void }
interface Doc { body: { appendChild(n: Area): unknown }; createElement(tag: 'textarea'): Area; execCommand(cmd: 'copy'): boolean }
interface Clip { writeText(text: string): Promise<void>; write?(items: unknown[]): Promise<void> }
type ItemCtor = new (items: Record<string, Promise<Blob>>) => unknown;
const env = () => globalThis as { navigator?: { clipboard?: Clip }; document?: Doc; ClipboardItem?: ItemCtor; Blob?: typeof Blob };

/**
 * 内容要先请求才拿得到时 (#46 再次查看令牌) 传 Promise: 支持 ClipboardItem 的浏览器在点击当下就发起写入, 内容到了再填进去,
 * Safari 不会因为先 await 了请求而拒绝; 不支持的退回等到内容再写。内容取不到时抛出原错误
 */
export async function copyText(text: string | Promise<string>): Promise<boolean> {
  if (typeof text !== 'string') {
    const g = env();
    if (g.navigator?.clipboard?.write && g.ClipboardItem && g.Blob) {
      const B = g.Blob;
      const blob = text.then((t) => new B([t], { type: 'text/plain' }));
      try {
        await g.navigator.clipboard.write([new g.ClipboardItem({ 'text/plain': blob })]);
        return true;
      } catch {
        await blob; // 取内容失败就把那个错误抛给调用方, 否则走下面的回退
      }
    }
    return copyText(await text);
  }
  try {
    const clip = env().navigator?.clipboard;
    if (clip?.writeText) {
      await clip.writeText(text);
      return true;
    }
  } catch {
    // 落到下面的回退
  }
  return legacyCopy(text);
}

function legacyCopy(text: string): boolean {
  const doc = env().document;
  if (!doc) return false;
  const ta = doc.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  doc.body.appendChild(ta);
  ta.select();
  try {
    return doc.execCommand('copy');
  } catch {
    return false;
  } finally {
    ta.remove();
  }
}
