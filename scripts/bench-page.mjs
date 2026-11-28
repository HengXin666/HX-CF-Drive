// 前端页面加载实测 (Playwright 导航计时 + LCP): 首次打开 (新的浏览器上下文, 无缓存) 和重复打开 (同一上下文刷新, 有 HTTP 缓存)
// BASE=https://... ADMIN=... CHROME=/usr/bin/google-chrome node scripts/bench-page.mjs [次数] > bench-page.json
// 需要 playwright-core (npm i --no-save playwright-core) 和一个 Chromium / Chrome。本地跑时同样要去掉代理环境变量
import { chromium } from 'playwright-core';

const BASE = process.env.BASE;
const UA = process.env.UA ?? 'hx-cf-drive-ci/1';
const N = Number(process.argv[2] ?? 5);
const browser = await chromium.launch({ executablePath: process.env.CHROME ?? '/usr/bin/google-chrome', args: ['--no-sandbox', '--no-proxy-server'] });

// 在页面里读 Navigation Timing 和 LCP (LCP 用 buffered PerformanceObserver 取最后一个候选)
const measure = (p) => p.evaluate(() => new Promise((ok) => {
  let lcp = 0;
  new PerformanceObserver((l) => { for (const e of l.getEntries()) lcp = e.startTime; }).observe({ type: 'largest-contentful-paint', buffered: true });
  setTimeout(() => {
    const n = performance.getEntriesByType('navigation')[0];
    const res = performance.getEntriesByType('resource');
    ok({
      ttfb: Math.round(n.responseStart), dcl: Math.round(n.domContentLoadedEventEnd), load: Math.round(n.loadEventEnd), lcp: Math.round(lcp),
      // transferSize 为 0 表示命中浏览器缓存
      transfer_kb: Math.round((n.transferSize + res.reduce((s, r) => s + (r.transferSize ?? 0), 0)) / 1024),
      requests: res.length + 1, cached: res.filter((r) => r.transferSize === 0 && r.decodedBodySize > 0).length,
    });
  }, 300);
}));

// 先等 load (最多 60s), 再尽量等网络空闲 (最多 10s); 机房 IP 可能被 CF 质询, 质询页单独标出来而不是当成正常加载
async function open(p, nav) {
  await nav({ waitUntil: 'load', timeout: 60000 });
  await p.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
  const title = await p.title();
  if (/just a moment|attention required|请稍候/i.test(title)) throw new Error(`被 CF 质询拦下: ${title}`);
}

async function run(path, auth) {
  const first = [], repeat = [];
  for (let i = 0; i < N; i++) {
    const ctx = await browser.newContext({ userAgent: `${UA} (Chrome)`, viewport: { width: 1280, height: 900 }, colorScheme: 'dark' });
    if (auth) await ctx.addInitScript((t) => { localStorage.setItem('hxd_token', t); localStorage.setItem('hxd_view', 'list'); }, process.env.ADMIN);
    const p = await ctx.newPage();
    // 首次: 全新上下文, 没有 HTTP 缓存 / Service Worker
    await open(p, (o) => p.goto(BASE + path, o));
    first.push(await measure(p));
    // 重复: 同一上下文刷新, /assets/* 带 immutable 走浏览器缓存
    await open(p, (o) => p.reload(o));
    repeat.push(await measure(p));
    await ctx.close();
  }
  const med = (arr, k) => { const v = arr.map((x) => x[k]).sort((a, b) => a - b); return v[Math.floor(v.length / 2)]; };
  const sum = (arr) => Object.fromEntries(['ttfb', 'dcl', 'load', 'lcp', 'transfer_kb', 'requests', 'cached'].map((k) => [k, med(arr, k)]));
  return { path, runs: N, first: sum(first), repeat: sum(repeat), raw: { first, repeat } };
}

const out = { base: BASE, at: new Date().toISOString(), runner: process.env.RUNNER ?? 'local', pages: [await run('/', false), await run('/#/files/', true)] };
for (const pg of out.pages) console.error(`${pg.path}: 首次 LCP ${pg.first.lcp} ms load ${pg.first.load} ms, 重复 LCP ${pg.repeat.lcp} ms load ${pg.repeat.load} ms`);
console.log(JSON.stringify(out, null, 2));
await browser.close();
