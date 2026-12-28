// 视频 / 音频: 外挂字幕 (同名 vtt / srt / ass), 续播与倍速记忆, 解码失败 (或只解出声音) 时提示改用外部播放器
import { type SyntheticEvent, useEffect, useRef, useState } from 'react';
import { type Node, tempLink } from '../../lib/api';
import { extOf } from '../../lib/kind';
import { fmtClock, resume } from '../../lib/resume';
import { sidecars, toVtt } from '../../lib/subtitle';
import { Alert, AlertDescription, toast } from '../../ui';
import { Icon } from '../Icon';
import { PlayerMenu } from './PlayerMenu';

interface Track { src: string; label: string; lang: string }

/** 取字幕并转成 VTT 的 blob URL; 卸载时释放 */
function useTracks(video: Node, siblings: Node[], on: boolean): Track[] {
  const [tracks, setTracks] = useState<Track[]>([]);
  const subs = on ? sidecars(video, siblings) : [];
  const sig = subs.map((s) => s.node.id).join(',');
  useEffect(() => {
    if (!sig) return;
    let dead = false;
    const urls: string[] = [];
    void Promise.all(subs.map(async (s) => {
      try {
        const r = await fetch(await tempLink(s.node));
        if (!r.ok) return null;
        const u = URL.createObjectURL(new Blob([toVtt(await r.text(), extOf(s.node.name))], { type: 'text/vtt' }));
        urls.push(u);
        return { src: u, label: s.label, lang: s.lang };
      } catch { return null; }
    })).then((list) => { if (!dead) setTracks(list.filter((x): x is Track => !!x)); });
    return () => { dead = true; urls.forEach(URL.revokeObjectURL); setTracks([]); };
  }, [sig]); // sig 已经代表了 subs
  return tracks;
}

export function MediaView({ node, src, video, siblings = [] }: { node: Node; src: string; video: boolean; siblings?: Node[] }) {
  const el = useRef<HTMLVideoElement & HTMLAudioElement>(null);
  const [bad, setBad] = useState<string | null>(null);
  const tracks = useTracks(node, siblings, video);
  // 恢复进度之前不记, 免得开头的 timeupdate(0) 把记录清掉
  const restored = useRef(false);
  const lastSave = useRef(0);

  // 第一条字幕默认打开 (动态加的 <track default> 浏览器不一定理会)
  useEffect(() => {
    const tt = el.current?.textTracks;
    if (tt?.length) for (let i = 0; i < tt.length; i++) tt[i].mode = i === 0 ? 'showing' : 'disabled';
  }, [tracks]);

  const save = () => {
    const m = el.current;
    if (m && restored.current && Number.isFinite(m.duration)) resume.save(node, m.currentTime, m.duration, m.playbackRate);
  };
  // 关闭或切走时记一次
  useEffect(() => () => save(), []);

  const onError = (e: SyntheticEvent<HTMLMediaElement>) => {
    const err = e.currentTarget.error;
    if (err && err.code !== err.MEDIA_ERR_ABORTED) setBad('浏览器无法解码, 试试外部播放器');
  };
  const onMeta = (e: SyntheticEvent<HTMLMediaElement>) => {
    const m = e.currentTarget;
    // HEVC 等编码常见情况: 能放声音, 画面是黑的
    if (video && (m as HTMLVideoElement).videoWidth === 0) setBad('浏览器只能解出声音, 画面请用外部播放器');
    m.playbackRate = resume.rate(node);
    const r = resume.get(node);
    if (r && r.t < m.duration * 0.95) {
      m.currentTime = r.t;
      toast(`从 ${fmtClock(r.t)} 继续播放`, { action: { label: '从头播放', onClick: () => { if (el.current) el.current.currentTime = 0; } } });
    }
    restored.current = true;
  };
  const onTime = () => {
    if (Date.now() - lastSave.current < 5000) return;
    lastSave.current = Date.now();
    save();
  };
  const common = {
    ref: el, src, controls: true, autoPlay: true, onError, onLoadedMetadata: onMeta, onTimeUpdate: onTime, onPause: save, onEnded: save,
    onRateChange: (e: SyntheticEvent<HTMLMediaElement>) => { if (restored.current) resume.setRate(node, e.currentTarget.playbackRate); },
  };
  return (
    <div className="flex flex-col gap-2">
      {bad && (
        <Alert variant="warning" className="flex items-center gap-3 py-2">
          <Icon name="warn" />
          <AlertDescription className="flex-1">{bad}</AlertDescription>
          <PlayerMenu node={node} label="用外部播放器打开" />
        </Alert>
      )}
      {video ? (
        <video {...common} playsInline className="max-h-[68vh] w-full rounded-lg bg-black">
          {tracks.map((t, i) => <track key={t.src} kind="subtitles" src={t.src} label={t.label} srcLang={t.lang || undefined} default={i === 0} />)}
        </video>
      ) : <audio {...common} className="w-full" />}
      {tracks.length > 0 && <p className="text-xs text-muted-foreground"><Icon name="fileText" className="mr-1 inline size-3.5" />已加载字幕: {tracks.map((t) => t.label).join(', ')}</p>}
    </div>
  );
}
