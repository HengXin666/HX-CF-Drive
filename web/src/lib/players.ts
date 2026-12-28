// 外部播放器的 URL scheme, 写法参考 OpenList-Frontend src/utils/players.ts
// $durl: 直链原样; $edurl: URL 编码后的直链
export interface Player { id: string; name: string; scheme: string; hint: string }

export const PLAYERS: Player[] = [
  { id: 'iina', name: 'IINA', scheme: 'iina://weblink?url=$edurl', hint: 'macOS' },
  { id: 'potplayer', name: 'PotPlayer', scheme: 'potplayer://$durl', hint: 'Windows' },
  { id: 'vlc', name: 'VLC', scheme: 'vlc://$durl', hint: '全平台' },
  { id: 'mpv', name: 'MPV', scheme: 'mpv://$durl', hint: '桌面' },
  { id: 'nplayer', name: 'nPlayer', scheme: 'nplayer-$durl', hint: 'iOS / Android' },
  { id: 'infuse', name: 'Infuse', scheme: 'infuse://x-callback-url/play?url=$edurl', hint: 'Apple' },
];

export const playerHref = (p: Player, url: string) => p.scheme.replace('$edurl', encodeURIComponent(url)).replace('$durl', url);

/** 外部播放器用的直链有效期: 一部电影看完再暂停一阵也不过期 */
export const PLAYER_LINK_TTL = 24 * 3600;
