// 复制到剪贴板 (#43): 要在点击回调里直接调用, 不能先 await 别的请求, 否则浏览器认为用户激活已过期而拒绝写入。
// navigator.clipboard 缺失 (非 HTTPS) 或拒绝时退回 execCommand('copy'); 都不行返回 false, 由调用方提示手动复制。
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 落到下面的回退
  }
  return legacyCopy(text);
}

function legacyCopy(text: string): boolean {
  if (typeof document === 'undefined') return false;
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    ta.remove();
  }
}
