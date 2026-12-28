// 通用输入框弹窗: 新建目录, 重命名, 分享密码, 新建令牌等
// 实现在 PromptDialogImpl.tsx, 第一次打开时才加载, 不进首屏
import { lazyDialog } from './lazyDialog';

export interface PromptField { key: string; label: string; value?: string; placeholder?: string; type?: string; description?: string }

export interface PromptRequest {
  title: string;
  fields: PromptField[];
  okText?: string;
  /** 输入框上方的说明 */
  note?: string;
  onOk: (values: Record<string, string>) => Promise<void> | void;
}

export const PromptDialog = lazyDialog(() => import('./PromptDialogImpl').then((m) => m.PromptDialogImpl), (p) => !!p.req);
