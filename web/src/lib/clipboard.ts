// 复制到剪贴板 (#43): 要在点击回调里直接调用, 不能先 await 别的请求, 否则浏览器认为用户激活已过期而拒绝写入。
// navigator.clipboard 缺失 (非 HTTPS) 或拒绝时退回 execCommand('copy'); 都不行返回 false, 由调用方提示手动复制。
// 只声明用到的 DOM 成员: 根目录的 tsc 也检查 test/ 引到的这个文件, 那里没有 DOM 类型。
interface Area { value: string; style: { position: string; opacity: string }; setAttribute(k: string, v: string): void; select(): void; remove(): void }
interface Doc { body: { appendChild(n: Area): unknown }; createElement(tag: 'textarea'): Area; execCommand(cmd: 'copy'): boolean }
const env = () => globalThis as { navigator?: { clipboard?: { writeText(text: string): Promise<void> } }; document?: Doc };

export async function copyText(text: string): Promise<boolean> {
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
