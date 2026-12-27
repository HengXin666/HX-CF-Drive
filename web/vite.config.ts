import { copyFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { generate, writeOut } from '../scripts/changelog.mjs';

// 开发时把接口代理到 wrangler dev (默认 8787); 构建产物输出到 ../dist/web, 由 Worker 的 Assets 直接返回
const API = process.env.API ?? 'http://127.0.0.1:8787';
// VITE_DEMO=1: 纯前端演示站 (GitHub Pages), 接口全部在浏览器内模拟, 产物输出到 ../dist/demo
const DEMO = process.env.VITE_DEMO === '1';
const OUT = DEMO ? '../dist/demo' : '../dist/web';
const out = (f: string) => new URL(`${OUT}/${f}`, import.meta.url);
// 版本号与更新记录从提交历史生成 (#45): 版本信息编进网页 (__BUILD__), 两个 JSON 随静态资源发布, Worker 的 /api/v1/version 读同一份
const LOG = generate();

export default defineConfig({
  base: DEMO ? (process.env.DEMO_BASE ?? '/HX-CF-Drive/') : '/',
  define: { __DEMO__: JSON.stringify(DEMO), __BUILD__: JSON.stringify(LOG.current) },
  plugins: [
    // 演示构建才让 Tailwind 扫描 src/demo, 正常构建的样式保持不变
    { name: 'demo-css', enforce: 'pre', transform: (code, id) => (DEMO && id.endsWith('/src/styles.css') ? code.replace('@source not "./demo";', '') : undefined) },
    react(),
    tailwindcss(),
    // 把仓库里的 Agent Skill 发布为 /skill.md, 部署后 Agent 可以直接读; 更新记录发布为 /version.json 与 /changelog.json
    {
      name: 'copy-skill-and-changelog',
      configureServer: (server) => {
        server.middlewares.use((req, res, next) => {
          const f = req.url?.split('?')[0];
          if (f !== '/version.json' && f !== '/changelog.json') return next();
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(f === '/version.json' ? LOG.current : LOG));
        });
      },
      closeBundle: () => {
        writeOut(fileURLToPath(out('')), LOG);
        copyFileSync(new URL('../skills/hx-cf-drive/SKILL.md', import.meta.url), out('skill.md'));
        // Pages 没有服务端路由: /s/xxx, /f/xxx 等未知路径回落到 404.html, 由演示层接管
        if (DEMO) copyFileSync(out('index.html'), out('404.html'));
      },
    },
  ],
  build: {
    outDir: OUT,
    emptyOutDir: true,
    chunkSizeWarningLimit: 1500,
    rollupOptions: {
      output: {
        // React 单独成块: 应用代码更新时它的文件名 (hash) 不变, 浏览器继续用缓存 (/assets/* 是 immutable, 见 public/_headers)
        manualChunks: (id) => (/node_modules\/(react|react-dom|scheduler)\//.test(id) ? 'react' : undefined),
      },
    },
  },
  server: {
    proxy: Object.fromEntries(['/api', '/f', '/s', '/dav'].map((p) => [p, { target: API, changeOrigin: true }])),
  },
});
