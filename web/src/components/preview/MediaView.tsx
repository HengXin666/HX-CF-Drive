// 视频 / 音频: 解码失败 (或只解出声音) 时在播放器上方提示改用外部播放器
import { type SyntheticEvent, useState } from 'react';
import type { Node } from '../../lib/api';
import { Alert, AlertDescription } from '../../ui';
import { Icon } from '../Icon';
import { PlayerMenu } from './PlayerMenu';

export function MediaView({ node, src, video }: { node: Node; src: string; video: boolean }) {
  const [bad, setBad] = useState<string | null>(null);
  const onError = (e: SyntheticEvent<HTMLMediaElement>) => {
    const err = e.currentTarget.error;
    if (err && err.code !== err.MEDIA_ERR_ABORTED) setBad('浏览器无法解码, 试试外部播放器');
  };
  // HEVC 等编码常见情况: 能放声音, 画面是黑的
  const onMeta = (e: SyntheticEvent<HTMLVideoElement>) => {
    if (e.currentTarget.videoWidth === 0) setBad('浏览器只能解出声音, 画面请用外部播放器');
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
      {video
        ? <video src={src} controls autoPlay playsInline onError={onError} onLoadedMetadata={onMeta} className="max-h-[68vh] w-full rounded-lg bg-black" />
        : <audio src={src} controls autoPlay onError={onError} className="w-full" />}
    </div>
  );
}
