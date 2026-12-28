// 目录导航基准 (#50): 给 /api/ 加固定延迟模拟跨地区 RTT, 测进子目录, 返回上一级, 再进同一目录, 悬停后进入另一个目录
// 用法: node scripts/bench-nav.mjs <站点 URL> <标签> [截图路径]
// 站点是本地 wrangler dev (assets 来自 dist/web); 令牌取 ADMIN_TOKEN (默认 test-admin)
// Playwright 不在本仓库依赖里, 用 PW_DIR 指向装了 playwright 的 node_modules (默认 /workspace/work/shots/node_modules)
import { createRequire } from 'node:module';
import { join } from 'node:path';

const require = createRequire(join(process.env.PW_DIR ?? '/workspace/work/shots/node_modules', 'x.js'));
const { chromium } = require('playwright');

const [base, label = 'run', shotPath] = process.argv.slice(2);
if (!base) { console.error('用法: node scripts/bench-nav.mjs <URL> <标签> [截图路径]'); process.exit(1); }
const TOKEN = process.env.ADMIN_TOKEN ?? 'test-admin';
const DELAY = Number(process.env.DELAY ?? 250);
const REPS = Number(process.env.REPS ?? 5);
const N = 200;
/** 悬停多久再点 (预取 120 ms 后发出, 加上 250 ms 延迟) */
const HOVER = Number(process.env.HOVER ?? 500);

// 准备数据: /bench (f1-*, 目录 L2 与 H), /bench/L2 (f2-*, 目录 L3), /bench/L2/L3 (f3-*), /bench/H (h-*); 空文件秒传完成
const call = async (method, path, body) => {
  const r = await fetch(`${base}api/v1${path}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  if (!r.ok) throw new Error(`${method} ${path} ${r.status} ${await r.text()}`);
  return r.json();
};
const count = async (p) => (await call('GET', `/fs/list?path=${encodeURIComponent(p)}`).catch(() => ({ children: [] }))).children.filter((c) => c.kind === 'file').length;
const seed = async (dir, prefix) => {
  if ((await count(dir)) >= N) return;
  const names = Array.from({ length: N }, (_, i) => `${prefix}-${String(i).padStart(3, '0')}.txt`);
  for (let i = 0; i < names.length; i += 20) {
    await Promise.all(names.slice(i, i + 20).map((name) => call('POST', '/uploads', { path: dir, name, size: 0, mime: 'text/plain', overwrite: true })));
  }
};
await seed('/bench', 'f1');
await seed('/bench/L2', 'f2');
await seed('/bench/L2/L3', 'f3');
await seed('/bench/H', 'h');

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
await ctx.addInitScript((t) => { try { localStorage.setItem('hxd_token', t); localStorage.setItem('hxd_view', 'list'); } catch { /* about:blank */ } }, TOKEN);
const page = await ctx.newPage();
page.on('pageerror', (e) => console.log('pageerror', e.message));
let delay = DELAY;
await page.route('**/api/**', async (route) => { await new Promise((r) => setTimeout(r, delay)); await route.continue(); });
let lists = 0;
page.on('request', (r) => { if (r.url().includes('/api/v1/fs/list')) lists++; });

// 页面里记点击时刻, 等到目标行出现且没有加载态; 期间出现过骨架 (aria-busy) 或 "加载中" 记为 loading
const arm = (want) => page.evaluate((want) => new Promise((done) => {
  let t0 = 0, busy = false;
  const isBusy = () => !!document.querySelector('[aria-busy="true"], .animate-spin') || document.body.innerText.includes('加载中');
  const ready = () => [...document.querySelectorAll('[data-rk]')].some((e) => e.textContent?.startsWith(want));
  const check = () => {
    if (!t0) return;
    if (isBusy()) busy = true;
    else if (ready()) { mo.disconnect(); done({ ms: performance.now() - t0, busy }); }
  };
  const mo = new MutationObserver(check);
  mo.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
  addEventListener('click', () => { t0 = performance.now(); queueMicrotask(check); requestAnimationFrame(check); }, { capture: true, once: true });
}), want);
const row = (name) => page.locator('[data-rk]', { hasText: new RegExp(`^${name}`) }).first();
const crumb = (name) => page.getByRole('navigation', { name: '路径' }).getByRole('button', { name, exact: true });
/** 一次测量: 点击到渲染完成的毫秒数, 期间 (含渲染后 800 ms 的后台刷新) 的 /fs/list 次数, 是否出现 loading */
const measure = async (want, act) => {
  const before = lists;
  const p = arm(want);
  await act();
  const r = await p;
  await page.waitForTimeout(800);
  return { ...r, req: lists - before };
};

const runs = { enter: [], back: [], again: [], hover: [] };
for (let i = 0; i < REPS; i++) {
  // 每轮整页重新打开, 内存缓存清空 (只改 hash 的 goto 不会重载页面)
  await page.goto('about:blank');
  await page.goto(`${base}#/files/bench`);
  await row('f1-000').waitFor();
  await page.waitForTimeout(500);
  runs.enter.push(await measure('f2-000', () => row('L2').click()));
  runs.back.push(await measure('f1-000', () => crumb('bench').click()));
  runs.again.push(await measure('f2-000', () => row('L2').click()));
  await crumb('bench').click();
  await row('f1-000').waitFor();
  await page.waitForTimeout(800);
  // 悬停: 请求数从悬停开始算
  const before = lists;
  await row('H').hover();
  await page.waitForTimeout(HOVER);
  const h = await measure('h-000', () => row('H').click());
  runs.hover.push({ ...h, req: lists - before });
}

// 返回上一级瞬间的截图: 先进 /bench 再进 L2, 点面包屑回 /bench 后 300 ms; 截图本身也要时间, 这一步把接口延迟拉到 3 s, 保证拍到请求回来之前
if (shotPath) {
  await page.goto('about:blank');
  await page.goto(`${base}#/files/bench`);
  await row('f1-000').waitFor();
  await page.waitForTimeout(600);
  await row('L2').click();
  await row('f2-000').waitFor();
  await page.waitForTimeout(600);
  delay = 3000;
  await crumb('bench').click();
  await page.waitForTimeout(300);
  await page.screenshot({ path: shotPath });
}
await browser.close();
if (!REPS) process.exit(0);

const med = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
const NAME = { enter: '进子目录 (首次)', back: '返回上一级', again: '再进同一子目录', hover: `悬停 ${HOVER} ms 后进入另一子目录` };
const out = Object.fromEntries(Object.entries(runs).map(([k, v]) => [k, { name: NAME[k], ms: Math.round(med(v.map((x) => x.ms))), req: med(v.map((x) => x.req)), busy: v.filter((x) => x.busy).length, all: v.map((x) => Math.round(x.ms)) }]));
console.log(JSON.stringify({ label, delay: DELAY, hover: HOVER, reps: REPS, files: N, out }));
