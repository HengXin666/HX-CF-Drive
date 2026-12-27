import { Hono } from 'hono';
import { PatternRouter } from 'hono/router/pattern-router';
import { cors } from 'hono/cors';
import type { AppEnv, Env } from './env';
import { buildInfo } from './lib/build';
import { HttpError } from './lib/util';
import { api } from './routes/api';
import { dav } from './routes/dav';
import { mcp } from './routes/mcp';
import { pub } from './routes/public';
import { runMaintenance } from './services/maintenance';
import { setTgApiBase } from './drivers/tg';
import { meterDb, meterHeader, type Meter } from './lib/d1meter';
import { warmup } from './services/warmup';
import { warming } from './lib/rt';

// PatternRouter: 每条路由一个小正则, 不在第一个请求时把全部路由编译成一个大正则 (默认 SmartRouter 会)。
// Workers 的请求会落到很多新 isolate 上, 每个都要付这次编译: 本机量得冷启动首个请求 CPU 约 8 ms → 2.5 ms (#25)。
// LinearRouter 同样快, 但本地 e2e-22 全量跑到 URL 远程上传大文件时 workerd 卡死, 不用
const app = new Hono<AppEnv>({ router: new PatternRouter() });

app.onError((err, c) => {
  if (err instanceof HttpError) {
    return c.json({ error: err.message }, err.status as 400, err.headers);
  }
  // 请求体不是合法 JSON (c.req.json 抛 SyntaxError)
  if (err instanceof SyntaxError) return c.json({ error: 'invalid json body' }, 400);
  // 启动预热 (services/warmup.ts) 里的失败是预期的 (全局作用域不许建带 body 的响应等), 不打日志
  if (warming()) throw err;
  // 详细错误只进日志, 客户端只拿到请求 ID, 不暴露 SQL, 上游返回等内部信息
  const requestId = c.req.header('cf-ray') ?? crypto.randomUUID();
  console.error(`[${requestId}] ${c.req.method} ${new URL(c.req.url).pathname}`, err);
  return c.json({ error: 'internal error', requestId }, 500, { 'X-Request-Id': requestId });
});

app.use(
  '/api/*',
  cors({
    origin: '*',
    allowHeaders: ['Authorization', 'Content-Type', 'Range', 'If-Range', 'X-Share-Password', 'X-Drive-Scope', 'Mcp-Protocol-Version', 'Mcp-Session-Id'],
    allowMethods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    exposeHeaders: ['Content-Range', 'Content-Length', 'ETag', 'Retry-After', 'X-Request-Id'],
    maxAge: 86400,
  }),
);
app.use('/f/*', cors({ origin: '*', exposeHeaders: ['Content-Range', 'Content-Length', 'ETag'] }));

app.get('/api/health', async (c) => c.json({ ok: true, name: 'HX-CF-Drive', version: (await buildInfo(c.env)).version }));
// 当前部署的版本, 公开 (不含机密); 更新记录在静态资源 /changelog.json
app.get('/api/v1/version', async (c) => c.json(await buildInfo(c.env), 200, { 'Cache-Control': 'no-cache' }));
app.route('/api/v1/mcp', mcp);
app.route('/api/v1', api);
app.route('/dav', dav);
app.route('/', pub);

// 其余路径交给静态前端
app.all('*', (c) => c.env.ASSETS.fetch(c.req.raw));

// 启动预热: 模块加载时用假数据把热路径跑一遍, 新 isolate 的第一个请求不再付首次执行的 CPU (#25, 见 services/warmup.ts)。
// 不等它: 全局作用域里卡住的部分 (如流要等事件循环) 只是少热一段
const g = globalThis as { __HXD_NO_WARMUP__?: boolean; __HXD_WARMUP__?: Promise<unknown> };
if (!g.__HXD_NO_WARMUP__) g.__HXD_WARMUP__ = warmup(app).catch(() => []);

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext) {
    setTgApiBase(env.TG_API_BASE);
    if (env.D1_METER !== '1') return app.fetch(req, env, ctx);
    // 实测模式: 响应头带上本请求的 D1 用量
    const m: Meter = { q: 0, r: 0, w: 0 };
    const res = await app.fetch(req, { ...env, DB: meterDb(env.DB, m) }, ctx);
    const out = new Response(res.body, res);
    out.headers.set('X-D1-Rows', meterHeader(m));
    return out;
  },
  async scheduled(_ev: ScheduledController, env: Env, ctx: ExecutionContext) {
    setTgApiBase(env.TG_API_BASE);
    ctx.waitUntil(runMaintenance(env).then((r) => console.log('maintenance', JSON.stringify(r))));
  },
} satisfies ExportedHandler<Env>;
