// 演示用的 2 秒 webm: canvas.captureStream + MediaRecorder 现录; 浏览器不支持或超时返回 null
export async function makeClip(ms = 2000): Promise<Blob | null> {
  if (typeof MediaRecorder === 'undefined' || !HTMLCanvasElement.prototype.captureStream) return null;
  const type = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'].find((t) => MediaRecorder.isTypeSupported(t));
  if (!type) return null;
  const c = document.createElement('canvas');
  c.width = 640;
  c.height = 360;
  const g = c.getContext('2d')!;
  const t0 = performance.now();
  // 海浪: 几层正弦波往右推, 左上角走时间码
  const draw = () => {
    const t = (performance.now() - t0) / 1000;
    const sky = g.createLinearGradient(0, 0, 0, 360);
    sky.addColorStop(0, '#0f2027');
    sky.addColorStop(1, '#2c5364');
    g.fillStyle = sky;
    g.fillRect(0, 0, 640, 360);
    for (let k = 0; k < 4; k++) {
      g.beginPath();
      g.moveTo(0, 360);
      for (let x = 0; x <= 640; x += 16) g.lineTo(x, 200 + k * 36 + Math.sin(x / (60 + k * 14) + t * (2 + k)) * (14 - k * 2));
      g.lineTo(640, 360);
      g.fillStyle = `hsl(${185 + k * 8} 60% ${42 - k * 7}%)`;
      g.fill();
    }
    g.fillStyle = 'rgba(230,237,243,.92)';
    g.font = '600 28px system-ui, sans-serif';
    g.fillText(`00:00:0${Math.min(9, Math.floor(t))}.${String(Math.floor((t % 1) * 10))}`, 24, 44);
  };
  draw();
  const rec = new MediaRecorder(c.captureStream(25), { mimeType: type, videoBitsPerSecond: 600_000 });
  const parts: Blob[] = [];
  rec.ondataavailable = (e) => { if (e.data.size) parts.push(e.data); };
  const done = new Promise<void>((ok) => { rec.onstop = () => ok(); });
  const timer = setInterval(draw, 40);
  rec.start(250);
  await new Promise((ok) => setTimeout(ok, ms));
  rec.stop();
  clearInterval(timer);
  const ok = await Promise.race([done.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 3000))]);
  if (!ok || !parts.length) return null;
  return new Blob(parts, { type: 'video/webm' });
}
