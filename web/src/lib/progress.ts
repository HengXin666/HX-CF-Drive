// 分片上传的进度纯函数 (不依赖 DOM, 单测见 test/weblib.test.ts)

/** 第 i 片的大小: 前 count-1 片是 chunkSize, 最后一片是余数 */
export function chunkLen(i: number, size: number, chunkSize: number, count: number): number {
  return i < count - 1 ? chunkSize : Math.max(0, size - chunkSize * (count - 1));
}

/** 上传进度: (已完成分片的字节 + 在途分片已发出的字节) / 总字节, 0..1 */
export function uploadRatio(doneBytes: number, inflightBytes: number, total: number): number {
  if (!(total > 0)) return 0;
  return Math.min(1, Math.max(0, (doneBytes + inflightBytes) / total));
}

export interface SpeedSample {
  t: number;
  n: number;
}

/** 记录一次 (时间, 已发送字节) 采样, 并丢掉 3 秒滑动窗口外的旧样本 */
export function addSpeedSample(samples: SpeedSample[], t: number, n: number, windowMs = 3000): SpeedSample[] {
  const next = [...samples, { t, n }];
  while (next.length > 2 && t - next[0].t > windowMs) next.shift();
  return next;
}

/** 由滑动窗口样本估算速度 (字节/秒): 覆盖不足 minMs 返回 undefined, 字节倒退时按 0 算 */
export function speedFromSamples(samples: SpeedSample[], minMs = 400): number | undefined {
  if (samples.length < 2) return undefined;
  const a = samples[0];
  const b = samples[samples.length - 1];
  const dt = b.t - a.t;
  if (dt < minMs) return undefined;
  return Math.max(0, ((b.n - a.n) / dt) * 1000);
}
