import json, math, glob, os, re
from lib import *

# 数据: docs/bench/<日期>.json 是 Actions 上的一轮 (带 CF GraphQL 统计和页面加载),
# docs/bench/<日期>-local.json 是同一天在作者本机去掉代理后跑的一轮 (只有客户端数据)。2026-11-25 那轮已归档到 docs/history/
# 同一天多轮: <日期>-r<N>.json, N 越大越新
def _round(f):
    m = re.match(r'(\d{4}-\d\d-\d\d)(?:-r(\d+))?\.json$', os.path.basename(f))
    return (m.group(1), int(m.group(2) or 0)) if m else None
MAIN = max((f for f in glob.glob('docs/bench/20*.json') if _round(f)), key=_round)
DATE = os.path.basename(MAIN)[:10]
d = json.load(open(MAIN))
LOCAL = f'docs/bench/{DATE}-local.json'
# 线上部署的存储集群 (#25 实测时)
CLUSTER = '8 个 Bot、4 个频道'
loc = json.load(open(LOCAL)) if os.path.exists(LOCAL) else None
OLD = json.load(open('docs/bench/2026-11-25.json'))
PH = {p['key']: p for p in d['phases']}
OPH = {p['key']: p for p in OLD['phases']}
# 这轮 CF 统计缺失时, CPU 和 D1 行数沿用上一轮 (与客户端网络无关)
def cf(k, f):
    v = PH[k].get(f)
    return v if v is not None else OPH[k].get(f)
# 同一分钟混进别的请求 (如搜索阶段和收尾清理同一分钟) 时 CF 计数明显多于客户端, 这类阶段的行数沿用上一轮
def rows(k, f):
    p = PH[k]; n = p.get('cf_requests') or p['requests']
    if n > p['requests'] * 1.5 or p.get(f) is None:
        o = OPH[k]; return (o.get(f) or 0) / (o.get('cf_requests') or o['requests'])
    return (p.get(f) or 0) / n

# ---------- 图 1: 各接口实测 (客户端耗时 / Worker CPU / D1 行) ----------
ops = [
    ('stat', '按路径 stat'),
    ('list', '列目录 50 项'),
    ('search', '模糊搜索'),
    ('range', 'Range 读 1KB'),
    ('link', '直链 /f 300KB'),
    ('upload_small', '上传 300KB'),
    ('upload_chunk', '分片上传 (每请求)'),
    ('download', '完整下载 40MB'),
]
W, H = 960, 600
b = [T(40, 50, '线上实测: 每个接口的开销', 24, TXT, bold=True),
     T(40, 78, f'{DATE}, GitHub Actions 直连 (无代理), Workers Free, {CLUSTER}, 共 {sum(p["requests"] for p in d["phases"])} 次请求。CPU 来自 CF GraphQL, 按分钟对齐。', 13, SUB, maxw=900)]
x0, y0, rh = 40, 130, 46
cols = [(x0, '接口'), (230, '客户端耗时 p50'), (470, 'Worker CPU p50 / p99'), (800, 'D1 行 读 / 写')]
for x, s in cols: b.append(T(x, y0 - 14, s, 13, MUTED, bold=True))
lat_max = 2500
cpu_hi = []
for i, (k, name) in enumerate(ops):
    p = PH[k]; y = y0 + i * rh
    b.append(R(x0 - 12, y, W - 2 * x0 + 24, rh - 8, CARD if i % 2 == 0 else BG, None, 8))
    cy = y + (rh - 8) / 2 + 5
    b.append(T(x0, cy, name, 14, TXT))
    v = p['p50']; bw = min(v, lat_max) / lat_max * 150
    b.append(R(230, cy - 11, max(bw, 3), 14, 'url(#gBl)', None, 4))
    lab = f'{v / 1000:.1f} s' if v >= 10000 else f'{v} ms'
    b.append(T(230 + max(bw, 3) + 8, cy, lab, 12.5, SUB))
    c50, c99 = cf(k, 'cpu_p50') / 1000, cf(k, 'cpu_p99') / 1000
    if c99 > 10: cpu_hi.append(name)
    sc = 200 / 20
    b.append(R(470, cy - 11, min(c99, 20) * sc, 14, blend(OR, 0.35), None, 4))
    b.append(R(470, cy - 11, min(c50, 20) * sc, 14, 'url(#gOr)', None, 4))
    b.append(T(682, cy, f'{c50:.1f} / {c99:.1f} ms', 12.5, SUB))
    rr, rw = rows(k, 'rows_read'), rows(k, 'rows_written')
    fm = lambda v: f'{v:.0f}' if v >= 10 or v == 0 else f'{v:.1f}'
    b.append(T(800, cy, f'{fm(rr)} / {fm(rw)}', 13, TXT, mono=True))
lx = 470 + 10 * 10
b.append(f'<line x1="{lx}" y1="{y0 - 6}" x2="{lx}" y2="{y0 + len(ops) * rh - 8}" stroke="{OR}" stroke-dasharray="4 4" stroke-width="1.2"/>')
b.append(T(lx, y0 + len(ops) * rh + 10, 'Free 10ms', 11.5, OR, 'middle'))
yb = y0 + len(ops) * rh + 40
c50s = [cf(k, 'cpu_p50') / 1000 for k, _ in ops]
errs = sum(p.get('errors') or 0 for p in d['phases'])
b.append(T(40, yb, f'CPU 中位数在 {min(c50s):.1f} 到 {max(c50s):.1f} ms' + (f', p99 超过 10 ms 的: {"、".join(cpu_hi)}' if cpu_hi else ', p99 都在 10 ms 以内') + f'; 本轮 {errs} 错误。', 12.5, SUB, maxw=900))
dl = PH['download']
b.append(T(40, yb + 22, f'完整下载 40MB 端到端 {dl["down_mbps"]} MB/s, Worker 只用 {cf("download", "cpu_p50") / 1000:.1f} ms CPU; 吞吐与基线的对比见 bench-speed。', 12.5, SUB, maxw=900))
write('bench-ops', W, H, b, '线上实测: 每个接口的开销')

# ---------- 图 2: 吞吐与页面加载, 和同一台机器的原始网络基线对比 ----------
def runs():
    out = [('GitHub Actions 机房 (无代理)', d)]
    if loc: out.append(('作者本机 (去掉代理直连)', loc))
    return out

def mbps(x, k):
    if not x or 'error' in x: return None
    return x.get(k) if k in x else x.get('mbps')

W4 = 960
R_ = runs()
colw = (W4 - 80 - 40 * (len(R_) - 1)) / len(R_)
H4 = 640
b = [T(40, 50, '吞吐与页面加载: 本服务 vs 网络基线', 24, TXT, bold=True),
     T(40, 78, f'{DATE}。基线是同一台机器直连 speed.cloudflare.com 和 telegram.org 的速度, 用来区分 "网络多快" 和 "本服务多快"。', 13, SUB, maxw=900)]
vmax = 0
rowsets = []
for title, x in R_:
    p = {q['key']: q for q in x['phases']}
    bl = x.get('baseline', {})
    rs = [('上传 本服务 (分片 40MB)', mbps(p.get('upload_chunk'), 'up_mbps'), 'url(#gOr)'),
          ('上传 基线 CF 测速', mbps(bl.get('cf_up'), 'mbps'), BL),
          ('下载 本服务 (40MB)', mbps(p.get('download'), 'down_mbps'), 'url(#gOr)'),
          ('下载 基线 CF 测速', mbps(bl.get('cf_down'), 'mbps'), BL),
          ('下载 基线 telegram.org', mbps(bl.get('tg_down'), 'mbps'), PU)]
    vmax = max([vmax] + [v for _, v, _ in rs if v])
    rowsets.append((title, x, rs))
vmax = max(10, math.ceil(vmax / 10) * 10)
lcp_max = 3000
for ci, (title, x, rs) in enumerate(rowsets):
    ox = 40 + ci * (colw + 40)
    b.append(R(ox - 12, 100, colw + 24, H4 - 120, CARD, STROKE, 12))
    b.append(T(ox + 4, 128, title, 14, TXT, bold=True))
    b.append(T(ox + 4, 156, '吞吐 MB/s (越长越快)', 12, MUTED, bold=True))
    lab_w, bar_w = 168, colw - 168 - 70
    for i, (name, v, color) in enumerate(rs):
        cy = 184 + i * 30
        b.append(T(ox + 4, cy, name, 12.5, SUB))
        if v is None:
            b.append(T(ox + lab_w, cy, '未测得', 12, MUTED)); continue
        bw = max(v / vmax * bar_w, 3)
        b.append(R(ox + lab_w, cy - 11, round(bw, 1), 14, color, None, 4))
        b.append(T(ox + lab_w + bw + 6, cy, f'{v:g}', 12.5, TXT, mono=True))
    # 页面加载
    pg = x.get('page')
    yp = 184 + len(rs) * 30 + 26
    b.append(T(ox + 4, yp, '页面加载 LCP 中位数 (越短越快)', 12, MUTED, bold=True))
    if not pg:
        b.append(T(ox + 4, yp + 28, '未测得: CF 对机房 IP 的无头浏览器弹出人机质询 (Just a moment),', 12, MUTED, maxw=colw - 8))
        b.append(T(ox + 4, yp + 50, '页面数据以右侧本机直连为准; 接口请求走 curl, 不受影响。', 12, MUTED, maxw=colw - 8))
        continue
    i = 0
    for page in pg['pages']:
        pname = '首页' if page['path'] == '/' else '文件页'
        for kind, kn in (('first', '首次'), ('repeat', '重复')):
            cy = yp + 28 + i * 30; i += 1
            v = page[kind]['lcp']; ld = page[kind]['load']
            b.append(T(ox + 4, cy, f'{pname} {kn}', 12.5, SUB))
            bw = max(min(v, lcp_max) / lcp_max * bar_w, 3)
            b.append(R(ox + lab_w, cy - 11, round(bw, 1), 14, 'url(#gBl)' if kind == 'first' else GR, None, 4))
            b.append(T(ox + lab_w + bw + 6, cy, f'{v} ms', 12.5, TXT, mono=True))
    b.append(T(ox + 4, yp + 28 + i * 30 + 4, f'首次 = 新上下文无缓存, 重复 = 刷新走 HTTP 缓存', 11.5, MUTED, maxw=colw - 8))
write('bench-speed', W4, H4, b, '吞吐与页面加载')

# ---------- 图 3: 用量随读写量线性增长 ----------
LIM_REQ, LIM_R, LIM_W = 100_000, 5_000_000, 100_000
W2, H2 = 960, 490
b = [T(40, 50, '读写量每涨一点, 哪项额度先见底', 24, TXT, bold=True),
     T(40, 78, '按实测单价线性外推, 纵轴为占 Free 日额度的百分比。下载按每文件一次直链, 上传按每文件 1 次 init+commit 加每 19 MiB 一片。', 13, SUB, maxw=900)]

def chart(ox, oy, cw, ch, xmax, xlabel, series, ticks, title=''):
    o = [R(ox - 50, oy - 50, cw + 80, ch + 110, CARD, STROKE, 12), T(ox - 30, oy - 24, title, 14, TXT, bold=True)]
    for t in (0, 25, 50, 75, 100):
        y = oy + ch - t / 100 * ch
        o.append(f'<line x1="{ox}" y1="{y}" x2="{ox + cw}" y2="{y}" stroke="{STROKE}" stroke-width="1"/>')
        o.append(T(ox - 8, y + 4, f'{t}%', 11, MUTED, 'end'))
    for t in ticks:
        x = ox + t / xmax * cw
        o.append(T(x, oy + ch + 18, f'{t}', 11, MUTED, 'middle'))
    o.append(T(ox + cw / 2, oy + ch + 38, xlabel, 12, SUB, 'middle'))
    for name, color, f in series:
        pts = []
        for i in range(101):
            x = xmax * i / 100; v = f(x)
            if v > 100:
                pts.append((ox + x / xmax * cw, oy)); break
            pts.append((ox + x / xmax * cw, oy + ch - v / 100 * ch))
        o.append(P('M' + ' L'.join(f'{a:.1f},{c:.1f}' for a, c in pts), color, 2.4))
    ly = oy + 8
    for name, color, f in series:
        o.append(R(ox + 10, ly - 9, 14, 4, color, None, 2)); o.append(T(ox + 30, ly - 3, name, 11.5, SUB)); ly += 18
    return o

MB = 1024
dl_ = lambda S: (lambda g: g * MB / S / LIM_REQ * 100)
b += chart(90, 170, 330, 230, 500, '每日下载量 (GB)', [
    ('平均 2 MB 图片', BL, dl_(2)), ('平均 20 MB', PU, dl_(20)), ('平均 200 MB 视频', GR, dl_(200))], (0, 100, 200, 300, 400, 500), '下载: Workers 请求数')
up_req = lambda S: (lambda g: g * MB / S * (1 if S < 19 else 2 + math.ceil(S / 19)) / LIM_REQ * 100)
W_UP = math.ceil(rows('upload_small', 'rows_written'))  # 每个文件的 D1 行写, 实测向上取整
up_w = lambda S: (lambda g: g * MB / S * W_UP / LIM_W * 100)
b += chart(560, 170, 330, 230, 50, '每日上传量 (GB)', [
    ('2 MB 文件 D1 写', OR, up_w(2)), ('2 MB 文件 请求数', BL, up_req(2)), ('20 MB 文件 D1 写', PU, up_w(20)), ('20 MB 文件 请求数', GR, up_req(20))], (0, 10, 20, 30, 40, 50), '上传: D1 写入与 Workers 请求')
write('bench-scale', W2, H2, b, '读写量与额度')

# ---------- 图 4: 日常场景的日用量 ----------
D, U, S = 100, 10, 20
files_dl = D * MB / S
files_up = U * MB / S
req = files_dl + files_up * (2 + math.ceil(S / 19)) + 500 * 2
R_DL, R_UP, R_LS = rows('link', 'rows_read'), rows('upload_small', 'rows_read'), rows('list', 'rows_read')
reads = files_dl * R_DL + files_up * R_UP + 500 * R_LS
writes = files_up * W_UP
up_s = PH['upload_chunk']['up_mbps']; dn_s = PH['download']['down_mbps']
rws = [('Workers 请求', req, LIM_REQ, '10 万/天'), ('D1 行读', reads, LIM_R, '500 万/天'), ('D1 行写', writes, LIM_W, '10 万/天'), ('R2', 0, 1, '不使用')]
W3, H3 = 960, 370
b = [T(40, 50, '日常场景的日用量', 24, TXT, bold=True),
     T(40, 78, f'每天下载 {D} GB, 上传 {U} GB, 平均文件 {S} MB, 外加 500 次打开目录。按实测单价计算。', 13, SUB)]
for i, (n, v, lim, ls) in enumerate(rws):
    y = 120 + i * 50
    pct = v / lim * 100 if lim > 1 else 0
    b.append(T(40, y + 16, n, 14, TXT))
    b.append(R(170, y + 2, 560, 20, CARD, STROKE, 6))
    if lim > 1: b.append(R(170, y + 2, max(560 * pct / 100, 4), 20, 'url(#gOr)' if pct > 20 else 'url(#gBl)', None, 6))
    b.append(T(745, y + 17, f'{pct:.1f}%' if lim > 1 else '0', 13, TXT, bold=True))
    b.append(T(810, y + 17, f'{v:,.0f} / {ls}' if lim > 1 else ls, 12, MUTED))
b.append(T(40, 345, f'按 Actions 实测吞吐, 单连接传完要: 下载 {D * 1024 / dn_s / 3600:.1f} 小时, 上传 {U * 1024 / up_s / 3600:.1f} 小时; 额度方面下载看请求数, 小文件上传看 D1 写入。', 12.5, SUB, maxw=900))
write('bench-budget', W3, H3, b, '日常场景的日用量')

# ---------- 图 5: 大文件并发 (bench-big.mjs) ----------
bg = d.get('big')
if bg:
    BP = {p['key']: p for p in bg['phases'] if 'key' in p}
    MiB = bg['size'] // (1024 * 1024)
    W5, H5 = 960, 600
    b = [T(40, 50, f'大文件 {MiB} MiB: 并发越多越快, 每个请求的 CPU 不变', 24, TXT, bold=True),
         T(40, 78, f'{DATE}, Actions 直连, {CLUSTER}。上传每片 19 MiB 一个请求, 各片轮转到不同 Bot 和频道; 下载按分片对齐的 Range 并行。', 13, SUB, maxw=900)]
    def bars(ox, title, rows_, note):
        o = [R(ox - 12, 100, 436, 330, CARD, STROKE, 12), T(ox + 4, 128, title, 15, TXT, bold=True),
             T(ox + 4, 150, f'端到端吞吐 Mbit/s ({note})', 11.5, MUTED), T(ox + 412, 150, '每请求 CPU p99', 11.5, MUTED, 'end')]
        vmax = max(v for _, v, _ in rows_ if v) or 1
        for i, (name, v, cpu) in enumerate(rows_):
            cy = 186 + i * 56
            o.append(T(ox + 4, cy, name, 13, SUB))
            bw = max(v / vmax * 230, 3)
            o.append(R(ox + 4, cy + 10, round(bw, 1), 16, 'url(#gOr)' if i == len(rows_) - 1 else 'url(#gBl)', None, 4))
            o.append(T(ox + 4 + bw + 8, cy + 23, f'{v:g}', 13, TXT, bold=True, mono=True))
            if cpu is not None:
                o.append(T(ox + 412, cy + 23, f'{cpu / 1000:.1f} ms', 12.5, OR if cpu > 10000 else GR, 'end', mono=True))
        return o
    up = [(f'{c} 路并发', BP[f'big_up_c{c}']['mbps'], BP[f'big_up_c{c}'].get('cpu_p99')) for c in (1, 2, 4, 6) if f'big_up_c{c}' in BP]
    dn = [('单连接顺序续拉', BP['big_dl_seq']['mbps'], BP['big_dl_seq'].get('cpu_p99'))] if 'big_dl_seq' in BP else []
    dn += [(f'{c} 路并行', BP[f'big_dl_par{c}']['mbps'], BP[f'big_dl_par{c}'].get('cpu_p99')) for c in (2, 4, 6) if f'big_dl_par{c}' in BP]
    b += bars(52, '分片上传', up, '含 init / commit')
    b += bars(512, '完整下载', dn, '新上传的文件, 冷读')
    yb = 470
    if up and dn:
        b.append(T(40, yb, f'上传 1 → {up[-1][0]}: {up[0][1]:g} → {up[-1][1]:g} Mbit/s (×{up[-1][1] / up[0][1]:.1f}); 下载 单连接 → {dn[-1][0]}: {dn[0][1]:g} → {dn[-1][1]:g} Mbit/s (×{dn[-1][1] / dn[0][1]:.1f})。', 13, TXT, maxw=900))
    bl = d.get('baseline', {})
    if bl.get('cf_up', {}).get('mbps'):
        b.append(T(40, yb + 26, f'同一台机器的网络基线: 直连 CF 测速上传 {bl["cf_up"]["mbps"] * 8.39:.0f} Mbit/s, 下载 {bl["cf_down"]["mbps"] * 8.39:.0f} Mbit/s, telegram.org 下载 {bl["tg_down"]["mbps"] * 8.39:.0f} Mbit/s。', 12.5, SUB, maxw=900))
    raw = BP.get('big_raw95')
    if raw:
        b.append(T(40, yb + 50, f'一次性上传 95 MB (一个请求里服务端切成 5 片): {raw["mbps"]:g} Mbit/s, CPU {raw.get("cpu_p99", 0) / 1000:.0f} ms; 大文件请用分片上传 (每请求 CPU 1~5 ms)。', 12.5, SUB, maxw=900))
    b.append(T(40, yb + 74, 'CPU 来自 CF GraphQL, 按阶段所在分钟取各分钟 p99 的最大值。Free 计划每请求 10 ms, 超过的标橙。', 12, MUTED, maxw=900))
    write('bench-big', W5, H5, b, '大文件并发上传与并行下载')

print(WARN, round(req), round(reads), round(writes))
