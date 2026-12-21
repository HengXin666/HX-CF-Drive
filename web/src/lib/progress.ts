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
