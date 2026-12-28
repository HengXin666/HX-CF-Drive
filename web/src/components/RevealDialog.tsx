// 展示刚生成的令牌或链接 (#43): 只读输入框 + 复制按钮。复制在按钮点击里直接发起, 不跟在创建请求后面。
// 实现在 RevealDialogImpl.tsx, 第一次打开时才加载, 不进首屏
import { lazyDialog } from './lazyDialog';

export interface RevealRequest { title: string; label: string; value: string; description?: string; once?: boolean }

export const RevealDialog = lazyDialog(() => import('./RevealDialogImpl').then((m) => m.RevealDialogImpl), (p) => !!p.req);
