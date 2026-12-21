// 分片上传地址选择 (纯函数, 单测见 test/weblib.test.ts)

/**
 * 第 i 片的上传地址。服务端返回 chunkUrls (主域 + CHUNK_ORIGINS 的额外子域) 时按分片序号轮转:
 * 浏览器对每个 origin 只开一条 HTTP/2 连接, 轮转后分片分散到多条连接上。
 * hostIndex 可选: 显式指定用哪个域名 (重试换域名 / 按历史耗时自适应派片用)。
 * 没配置 chunkUrls (旧服务端或续传的旧状态) 时退回同源相对地址。
 */
export function chunkUrlAt(urls: string[] | undefined, i: number, ticket: string, hostIndex?: number): string {
  const list = urls && urls.length ? urls : ['/api/v1/uploads/chunk'];
  const n = list.length;
  const idx = hostIndex === undefined ? ((i % n) + n) % n : ((hostIndex % n) + n) % n;
  return `${list[idx]}?i=${i}&ticket=${encodeURIComponent(ticket)}`;
}

/**
 * 按历史耗时与在途数给第 i 片挑域名: score = emaMs * (1 + 在途数), 越小越优先。
 * 没有历史数据时所有域名等权, 从 i % n 开始轮转铺开; 历史不足时用已知平均值垫底。
 * emaMs / inflight 的长度应等于域名数。
 */
export function pickChunkHost(i: number, emaMs: (number | undefined)[], inflight: number[]): number {
  const n = emaMs.length;
  if (n <= 0) return 0;
  const known = emaMs.filter((x): x is number => typeof x === 'number' && x > 0);
  const fallback = known.length ? known.reduce((a, b) => a + b, 0) / known.length : 1;
  let best = ((i % n) + n) % n;
  let bestScore = Infinity;
  for (let k = 0; k < n; k++) {
    const idx = (((i + k) % n) + n) % n;
    const score = (emaMs[idx] ?? fallback) * (1 + (inflight[idx] ?? 0));
    if (score < bestScore) {
      bestScore = score;
      best = idx;
    }
  }
  return best;
}
