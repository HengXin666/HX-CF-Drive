// 分片 PUT 的卡死看门狗 (纯函数, 计时器可注入, 单测见 test/weblib.test.ts)

/** 发送中多久没有新进度算卡死 */
export const SEND_IDLE_MS = 60_000;
/** 字节发完后等响应的上限; 服务端此时在等 TG sendDocument, 放宽些, 免得中止后重传出重复文件 */
export const RESP_WAIT_MS = 120_000;

export interface Timers { set: (fn: () => void, ms: number) => unknown; clear: (id: unknown) => void }

const realTimers: Timers = { set: (fn, ms) => setTimeout(fn, ms), clear: (id) => clearTimeout(id as ReturnType<typeof setTimeout>) };

/** progress() 重置发送窗口, sent() 切到等响应窗口, stop() 之后不再触发 */
export function stallWatch(onStall: () => void, t: Timers = realTimers) {
  let id: unknown;
  let live = true;
  const arm = (ms: number) => {
    if (!live) return;
    t.clear(id);
    id = t.set(() => { if (live) { live = false; onStall(); } }, ms);
  };
  arm(SEND_IDLE_MS);
  return {
    progress: () => arm(SEND_IDLE_MS),
    sent: () => arm(RESP_WAIT_MS),
    stop: () => { live = false; t.clear(id); },
  };
}
