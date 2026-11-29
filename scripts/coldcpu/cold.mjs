// 新 isolate 首个请求的 CPU (#25): 打包 src/index.ts, 每个场景开 N 个新 node 进程 (= 新 isolate), 取中位数。
// 用法: node scripts/coldcpu/cold.mjs <标签> [场景,...] [N]; 标签以 -nowarm 结尾时关掉启动预热。
// 预热期间模拟 workerd 全局作用域的限制 (见 run.mjs)。D1 用 node:sqlite, 花在 sqlite 里的 CPU 不计 (线上 D1 在 Worker 外)。
// node 的流 / WebCrypto 是 JS 实现, 绝对值偏高; 用来比较改动前后, 线上以 wrangler tail 为准
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
const tag = process.argv[2] ?? 'cur';
const scens = (process.argv[3] ?? 'raw,rawtok,multi,mcp,dl3,range,stat,health').split(',');
const N = Number(process.argv[4] ?? 7);
const out = `/tmp/cold-${tag}.mjs`;
await build({ entryPoints: [new URL('../../src/index.ts', import.meta.url).pathname], bundle: true, format: 'esm', platform: 'neutral', outfile: out, logLevel: 'error', mainFields: ['module', 'main'], conditions: ['workerd', 'worker', 'import'], external: ['node:*', 'cloudflare:*'] });
const med = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
for (const s of scens) {
  const cold = [], warm = [], imp = [];
  for (let i = 0; i < N; i++) {
    const r = JSON.parse(execFileSync('node', ['--no-warnings', new URL('./run.mjs', import.meta.url).pathname, out, s, '3'], { encoding: 'utf8', env: { ...process.env, ...(tag.endsWith('-nowarm') ? { NOWARM: '1' } : {}) } }).trim().split('\n').pop());
    cold.push(r.reqs[0]); warm.push(r.reqs[2]); imp.push(r.imp);
  }
  console.log(`${tag}\t${s.padEnd(10)} import ${med(imp).toFixed(1)}\tcold ${med(cold).toFixed(2)} (max ${Math.max(...cold).toFixed(2)})\twarm ${med(warm).toFixed(2)}`);
}
