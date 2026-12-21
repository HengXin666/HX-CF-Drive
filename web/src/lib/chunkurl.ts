// 分片上传地址选择 (纯函数, 单测见 test/weblib.test.ts)

/**
 * 第 i 片的上传地址。服务端返回 chunkUrls (主域 + CHUNK_ORIGINS 的额外子域) 时按分片序号轮转:
 * 浏览器对每个 origin 只开一条 HTTP/2 连接, 轮转后分片分散到多条连接上。
 * 没配置 chunkUrls (旧服务端或续传的旧状态) 时退回同源相对地址。
 */
export function chunkUrlAt(urls: string[] | undefined, i: number, ticket: string): string {
  const list = urls && urls.length ? urls : ['/api/v1/uploads/chunk'];
  const base = list[((i % list.length) + list.length) % list.length];
  return `${base}?i=${i}&ticket=${encodeURIComponent(ticket)}`;
}
