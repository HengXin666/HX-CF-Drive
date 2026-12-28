// 预览功能截图 (#50): 对 demo 构建产物起静态服务, 进入演示, 新建目录并上传同一批素材, 依次截预览
// 用法: node scripts/shot-preview.mjs <dist/demo 目录> <输出前缀> [--light]
// Playwright 不在本仓库依赖里, 用 PW_DIR 指向装了 playwright 的 node_modules (默认 /workspace/work/shots/node_modules)
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { extname, join } from 'node:path';

const require = createRequire(join(process.env.PW_DIR ?? '/workspace/work/shots/node_modules', 'x.js'));
const { chromium } = require('playwright');

const [dist, out, flag] = process.argv.slice(2);
if (!dist || !out) { console.error('用法: node scripts/shot-preview.mjs <dist/demo> <输出前缀> [--light]'); process.exit(1); }
const MEDIA = process.env.MEDIA ?? '/workspace/work/shots/preview/media';
const BASE = '/HX-CF-Drive/';
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.txt': 'text/plain' };

// 静态服务: /HX-CF-Drive/* 指向产物, 找不到回落 index.html
const server = createServer((req, res) => {
  const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  let f = p.startsWith(BASE) ? join(dist, p.slice(BASE.length)) : '';
  if (!f || !existsSync(f) || statSync(f).isDirectory()) f = join(dist, 'index.html');
  res.writeHead(200, { 'Content-Type': TYPES[extname(f)] ?? 'application/octet-stream' });
  createReadStream(f).pipe(res);
});
await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
const url = `http://127.0.0.1:${server.address().port}${BASE}`;

// 上传时的 MIME 按真实浏览器的样子给: .json 存成 octet-stream, .ts 被认成 video/mp2t
const FILES = [
  ['config.json', 'application/octet-stream'], ['retry.ts', 'video/mp2t'], ['部署指南.md', 'text/markdown'], ['素材包.zip', 'application/zip'],
  ['照片A.png', 'image/png'], ['照片B.png', 'image/png'], ['海边.webm', 'video/webm'], ['海边.zh.srt', 'application/x-subrip'],
];

const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
const page = await ctx.newPage();
page.on('pageerror', (e) => console.log('pageerror', e.message));
const wait = (ms) => page.waitForTimeout(ms);
const shot = async (name) => { await page.screenshot({ path: `${out}-${name}.png` }); console.log('shot', `${out}-${name}.png`); };
const row = (name) => page.getByText(name, { exact: true }).first();
const dialog = page.locator('[role=dialog]');
const close = async () => { await page.keyboard.press('Escape'); await wait(400); };

await page.goto(url);
await page.getByRole('button', { name: '进入演示' }).click();
await wait(2500);
// 演示默认暗色, --light 切到亮色看一遍
if (flag === '--light') await page.getByRole('button', { name: '切换到亮色' }).click();
// 新目录里只放这批素材, 两边一样
await page.getByRole('button', { name: '新建目录' }).first().click();
await page.locator('[role=dialog] input').first().fill('预览对比');
await page.keyboard.press('Enter');
await wait(800);
await row('预览对比').click();
await wait(1200);
await page.locator('input[type=file]').first().setInputFiles(FILES.map(([name, mimeType]) => ({ name, mimeType, buffer: readFileSync(join(MEDIA, name)) })));
for (const [name] of FILES) await row(name).waitFor({ timeout: 60_000 });
await wait(2500);
// 上传队列收起来, 别挡住截图
const fold = page.getByRole('button', { name: '收起' });
if (await fold.count()) await fold.first().click();
await wait(300);

const open = async (name, ms = 1500) => { await row(name).click(); await wait(ms); };

await open('config.json'); await shot('json'); await close();
await open('retry.ts'); await shot('ts'); await close();
await open('部署指南.md', 2000); await shot('md'); await close();
await open('素材包.zip'); await shot('zip'); await close();

await open('照片A.png', 2000);
await page.keyboard.press('ArrowRight');
await wait(1500);
await shot('image-next');
// 放大: 在图片中心双击 (适应窗口 -> 100%), 再滚轮放大一点
const box = await dialog.boundingBox();
if (box) {
  const cx = box.x + box.width / 2, cy = box.y + box.height / 2 + 30;
  await page.mouse.dblclick(cx, cy);
  await wait(300);
  await page.mouse.move(cx + 120, cy - 60);
  await page.mouse.wheel(0, -400);
  await wait(600);
}
await shot('image-zoom');
await close();

await open('海边.webm', 2500);
// 停在第 1 秒, 字幕在这一段
await page.evaluate(() => { const v = document.querySelector('[role=dialog] video'); if (v) { v.pause(); v.currentTime = 1; } });
await wait(600);
const menu = page.getByRole('button', { name: '外部播放器' });
if (await menu.count()) { await menu.first().click(); await wait(500); }
await shot('video');

await browser.close();
server.close();
