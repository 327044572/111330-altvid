/**
 * 海外 6 大独立视频平台识别、频道/播放列表检测与纯 HTTP 元数据预检引擎。
 *
 * 覆盖平台：
 *   1. Kick (VOD 回放 / Clips 剪辑 / 频道批量)
 *   2. Rumble (单视频 / Embed / 频道 / 用户 / 播放列表)
 *   3. Dailymotion (单视频 / dai.ly 短链 / Embed / 播放列表 / 频道)
 *   4. VK Video (vkvideo.ru & vk.com 视频 / 剪辑 / 频道 / 播放列表)
 *   5. Odysee (LBRY 单视频 / 频道 / 播放列表)
 *   6. BitChute (单视频 / Embed / 频道 / 播放列表)
 */

'use strict';

const httpMod = require('http');
const httpsMod = require('https');

const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const PLATFORMS = {
  kick: {
    id: 'kick',
    name: 'Kick',
    shortName: 'Kick',
    color: '#53fc18',
    textColor: '#0b1407',
    domains: ['kick.com'],
    referer: 'https://kick.com/',
    capabilities: ['VOD 回放', 'Clips 剪辑', '频道批量']
  },
  rumble: {
    id: 'rumble',
    name: 'Rumble',
    shortName: 'Rumble',
    color: '#85c742',
    textColor: '#0d1a06',
    domains: ['rumble.com'],
    referer: 'https://rumble.com/',
    capabilities: ['长视频', '频道/用户批量', '播放列表']
  },
  dailymotion: {
    id: 'dailymotion',
    name: 'Dailymotion',
    shortName: 'Dailymotion',
    color: '#0066dc',
    textColor: '#ffffff',
    domains: ['dailymotion.com', 'dai.ly'],
    referer: 'https://www.dailymotion.com/',
    capabilities: ['高清视频', '多语字幕', '播放列表/频道']
  },
  vkvideo: {
    id: 'vkvideo',
    name: 'VK Video',
    shortName: 'VK Video',
    color: '#0077ff',
    textColor: '#ffffff',
    domains: ['vkvideo.ru', 'vk.com'],
    referer: 'https://vkvideo.ru/',
    capabilities: ['长视频/剪辑', 'vkvideo.ru/vk.com', '合集/频道']
  },
  odysee: {
    id: 'odysee',
    name: 'Odysee',
    shortName: 'Odysee',
    color: '#ef1970',
    textColor: '#ffffff',
    domains: ['odysee.com', 'lbry.tv'],
    referer: 'https://odysee.com/',
    capabilities: ['LBRY 去中心化', '原画直出', '频道/列表']
  },
  bitchute: {
    id: 'bitchute',
    name: 'BitChute',
    shortName: 'BitChute',
    color: '#ef4136',
    textColor: '#ffffff',
    domains: ['bitchute.com'],
    referer: 'https://www.bitchute.com/',
    capabilities: ['独立视频', '频道批量', '播放列表']
  }
};

const PLATFORM_LIST = Object.values(PLATFORMS);

const KIND_LABELS = {
  video: '单视频',
  vod: 'VOD 回放',
  clip: '剪辑 Clip',
  channel: '频道批量',
  playlist: '播放列表'
};

function makeError(message, code) {
  const err = new Error(message);
  err.code = code || 'ALTVID_ERROR';
  return err;
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => {
      const code = Number(n);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : _;
    });
}

function stripTags(str) {
  return decodeHtmlEntities(String(str || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
}

/** ISO-8601 时长（PT1H2M3S）或 mm:ss / hh:mm:ss 转秒数 */
function parseDuration(raw) {
  if (raw === null || raw === undefined || raw === '') return 0;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1000000 ? Math.round(raw / 1000) : Math.max(0, Math.round(raw));
  }
  const s = String(raw).trim();
  if (/^\d+(\.\d+)?$/.test(s)) {
    const n = Number(s);
    return n > 1000000 ? Math.round(n / 1000) : Math.max(0, Math.round(n));
  }
  const iso = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/i.exec(s);
  if (iso) {
    const days = Number(iso[1] || 0);
    const hours = Number(iso[2] || 0);
    const mins = Number(iso[3] || 0);
    const secs = Number(iso[4] || 0);
    return Math.round(days * 86400 + hours * 3600 + mins * 60 + secs);
  }
  const parts = s.split(':').map((x) => Number(x));
  if (parts.length >= 2 && parts.length <= 3 && parts.every((n) => Number.isFinite(n) && n >= 0)) {
    if (parts.length === 2) return Math.round(parts[0] * 60 + parts[1]);
    return Math.round(parts[0] * 3600 + parts[1] * 60 + parts[2]);
  }
  return 0;
}

/** 清理单个 URL 字符串（去除尾部中文标点/括号） */
function cleanRawUrl(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  s = s.replace(/^[<("'`【（《「]+/, '').replace(/[>)"'`.,;!?，。！？；、】）》」]+$/, '');
  if (!/^https?:\/\//i.test(s) && /^(www\.|m\.|old\.|geo\.)?(kick\.com|rumble\.com|dailymotion\.com|dai\.ly|vkvideo\.ru|vk\.com|odysee\.com|lbry\.tv|bitchute\.com)\b/i.test(s)) {
    s = 'https://' + s;
  }
  return s;
}

/**
 * 识别单条链接所属平台、类型（video / vod / clip / channel / playlist）与规范化 URL。
 * @param {string} rawUrl
 * @returns {object|null}
 */
function detectPlatform(rawUrl) {
  const cleaned = cleanRawUrl(rawUrl);
  if (!cleaned) return null;
  let u;
  try {
    u = new URL(cleaned);
  } catch (e) {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;

  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  const pathname = u.pathname.replace(/\/+$/, '') || '/';
  const segs = pathname.split('/').filter(Boolean);

  // 1. Kick (kick.com)
  if (host === 'kick.com' || host.endsWith('.kick.com')) {
    const info = PLATFORMS.kick;
    const clipParam = u.searchParams.get('clip');
    if (clipParam) {
      const channel = segs[0] || '';
      return {
        platform: 'kick',
        kind: 'clip',
        kindLabel: KIND_LABELS.clip,
        isPlaylist: false,
        id: clipParam,
        channel,
        url: channel ? `https://kick.com/${channel}/clips/${clipParam}` : `https://kick.com/?clip=${encodeURIComponent(clipParam)}`,
        rawUrl: cleaned,
        info
      };
    }
    if (segs[0] === 'video' && segs[1]) {
      return {
        platform: 'kick',
        kind: 'vod',
        kindLabel: KIND_LABELS.vod,
        isPlaylist: false,
        id: segs[1],
        channel: '',
        url: `https://kick.com/video/${segs[1]}`,
        rawUrl: cleaned,
        info
      };
    }
    if (segs.length >= 3 && segs[1] === 'videos' && segs[2]) {
      return {
        platform: 'kick',
        kind: 'vod',
        kindLabel: KIND_LABELS.vod,
        isPlaylist: false,
        id: segs[2],
        channel: segs[0],
        url: `https://kick.com/${segs[0]}/videos/${segs[2]}`,
        rawUrl: cleaned,
        info
      };
    }
    if (segs.length >= 3 && segs[1] === 'clips' && segs[2]) {
      return {
        platform: 'kick',
        kind: 'clip',
        kindLabel: KIND_LABELS.clip,
        isPlaylist: false,
        id: segs[2],
        channel: segs[0],
        url: `https://kick.com/${segs[0]}/clips/${segs[2]}`,
        rawUrl: cleaned,
        info
      };
    }
    const reserved = new Set(['categories', 'browse', 'search', 'login', 'register', 'transactions', 'settings', 'about', 'terms-of-service', 'privacy-policy']);
    if (segs.length >= 1 && !reserved.has(segs[0].toLowerCase())) {
      const channel = segs[0];
      return {
        platform: 'kick',
        kind: 'channel',
        kindLabel: KIND_LABELS.channel,
        isPlaylist: true,
        id: `channel:${channel}`,
        channel,
        url: `https://kick.com/${channel}/videos`,
        rawUrl: cleaned,
        info
      };
    }
    return null;
  }

  // 2. Rumble (rumble.com)
  if (host === 'rumble.com' || host.endsWith('.rumble.com')) {
    const info = PLATFORMS.rumble;
    if (segs[0] === 'embed' && segs[1]) {
      const id = segs[1].replace(/\.html$/i, '');
      return {
        platform: 'rumble',
        kind: 'video',
        kindLabel: KIND_LABELS.video,
        isPlaylist: false,
        id,
        channel: '',
        url: `https://rumble.com/embed/${id}/`,
        rawUrl: cleaned,
        info
      };
    }
    if (segs[0] === 'playlists' && segs[1]) {
      return {
        platform: 'rumble',
        kind: 'playlist',
        kindLabel: KIND_LABELS.playlist,
        isPlaylist: true,
        id: `playlist:${segs[1]}`,
        channel: '',
        url: `https://rumble.com/playlists/${segs[1]}`,
        rawUrl: cleaned,
        info
      };
    }
    if ((segs[0] === 'c' || segs[0] === 'user') && segs[1]) {
      return {
        platform: 'rumble',
        kind: 'channel',
        kindLabel: KIND_LABELS.channel,
        isPlaylist: true,
        id: `${segs[0]}:${segs[1]}`,
        channel: segs[1],
        url: `https://rumble.com/${segs[0]}/${segs[1]}`,
        rawUrl: cleaned,
        info
      };
    }
    const vidMatch = /^\/(v[a-z0-9]+)(?:-[^/?#]+)?\.html$/i.exec(pathname);
    if (vidMatch) {
      return {
        platform: 'rumble',
        kind: 'video',
        kindLabel: KIND_LABELS.video,
        isPlaylist: false,
        id: vidMatch[1],
        channel: '',
        url: `https://rumble.com${pathname}`,
        rawUrl: cleaned,
        info
      };
    }
    return null;
  }

  // 3. Dailymotion (dailymotion.com / dai.ly)
  if (host === 'dai.ly' || host === 'dailymotion.com' || host.endsWith('.dailymotion.com')) {
    const info = PLATFORMS.dailymotion;
    if (host === 'dai.ly' && segs[0]) {
      return {
        platform: 'dailymotion',
        kind: 'video',
        kindLabel: KIND_LABELS.video,
        isPlaylist: false,
        id: segs[0],
        channel: '',
        url: `https://www.dailymotion.com/video/${segs[0]}`,
        rawUrl: cleaned,
        info
      };
    }
    if (host === 'geo.dailymotion.com') {
      const vid = u.searchParams.get('video');
      if (vid) {
        return {
          platform: 'dailymotion',
          kind: 'video',
          kindLabel: KIND_LABELS.video,
          isPlaylist: false,
          id: vid,
          channel: '',
          url: `https://www.dailymotion.com/video/${vid}`,
          rawUrl: cleaned,
          info
        };
      }
      const pl = u.searchParams.get('playlist');
      if (pl) {
        return {
          platform: 'dailymotion',
          kind: 'playlist',
          kindLabel: KIND_LABELS.playlist,
          isPlaylist: true,
          id: `playlist:${pl}`,
          channel: '',
          url: `https://www.dailymotion.com/playlist/${pl}`,
          rawUrl: cleaned,
          info
        };
      }
      return null;
    }
    if (segs[0] === 'video' && segs[1]) {
      const id = segs[1].split('_')[0];
      return {
        platform: 'dailymotion',
        kind: 'video',
        kindLabel: KIND_LABELS.video,
        isPlaylist: false,
        id,
        channel: '',
        url: `https://www.dailymotion.com/video/${id}`,
        rawUrl: cleaned,
        info
      };
    }
    if (segs[0] === 'embed' && segs[1] === 'video' && segs[2]) {
      const id = segs[2].split('_')[0];
      return {
        platform: 'dailymotion',
        kind: 'video',
        kindLabel: KIND_LABELS.video,
        isPlaylist: false,
        id,
        channel: '',
        url: `https://www.dailymotion.com/video/${id}`,
        rawUrl: cleaned,
        info
      };
    }
    if (segs[0] === 'playlist' && segs[1]) {
      return {
        platform: 'dailymotion',
        kind: 'playlist',
        kindLabel: KIND_LABELS.playlist,
        isPlaylist: true,
        id: `playlist:${segs[1]}`,
        channel: '',
        url: `https://www.dailymotion.com/playlist/${segs[1]}`,
        rawUrl: cleaned,
        info
      };
    }
    const reserved = new Set(['search', 'signin', 'signup', 'legal', 'about', 'us', 'fr', 'cn', 'zh']);
    if (segs[0] && !reserved.has(segs[0].toLowerCase())) {
      const channel = segs[0];
      return {
        platform: 'dailymotion',
        kind: 'channel',
        kindLabel: KIND_LABELS.channel,
        isPlaylist: true,
        id: `channel:${channel}`,
        channel,
        url: `https://www.dailymotion.com/${channel}/videos`,
        rawUrl: cleaned,
        info
      };
    }
    return null;
  }

  // 4. VK Video (vkvideo.ru / vk.com)
  if (host === 'vkvideo.ru' || host.endsWith('.vkvideo.ru') || host === 'vk.com' || host === 'm.vk.com') {
    const info = PLATFORMS.vkvideo;
    const baseHost = host.includes('vkvideo.ru') ? 'vkvideo.ru' : 'vk.com';

    // video_ext.php?oid=-12345&id=67890
    if (pathname === '/video_ext.php') {
      const oid = u.searchParams.get('oid');
      const id = u.searchParams.get('id');
      if (oid && id) {
        const vid = `${oid}_${id}`;
        return {
          platform: 'vkvideo',
          kind: 'video',
          kindLabel: KIND_LABELS.video,
          isPlaylist: false,
          id: `video${vid}`,
          channel: '',
          url: `https://${baseHost}/video${vid}`,
          rawUrl: cleaned,
          info
        };
      }
      return null;
    }

    // Query z=video-123_456 or z=clip-123_456
    const zParam = u.searchParams.get('z') || '';
    const zMatch = /^(video|clip)(-?\d+_\d+)/i.exec(zParam);
    if (zMatch) {
      const prefix = zMatch[1].toLowerCase();
      return {
        platform: 'vkvideo',
        kind: prefix === 'clip' ? 'clip' : 'video',
        kindLabel: prefix === 'clip' ? KIND_LABELS.clip : KIND_LABELS.video,
        isPlaylist: false,
        id: `${prefix}${zMatch[2]}`,
        channel: '',
        url: `https://${baseHost}/${prefix}${zMatch[2]}`,
        rawUrl: cleaned,
        info
      };
    }

    // /video-12345_67890 or /clip-12345_67890 or /video/video-12345_67890
    const directMatch = /^\/(?:video\/)?(video|clip)(-?\d+_\d+)/i.exec(pathname);
    if (directMatch) {
      const prefix = directMatch[1].toLowerCase();
      return {
        platform: 'vkvideo',
        kind: prefix === 'clip' ? 'clip' : 'video',
        kindLabel: prefix === 'clip' ? KIND_LABELS.clip : KIND_LABELS.video,
        isPlaylist: false,
        id: `${prefix}${directMatch[2]}`,
        channel: '',
        url: `https://${baseHost}/${prefix}${directMatch[2]}`,
        rawUrl: cleaned,
        info
      };
    }

    // /playlist/-12345_1 or /video/playlist/-12345_1
    const plMatch = /^\/(?:video\/)?playlist\/(-?\d+_\d+)/i.exec(pathname);
    if (plMatch) {
      return {
        platform: 'vkvideo',
        kind: 'playlist',
        kindLabel: KIND_LABELS.playlist,
        isPlaylist: true,
        id: `playlist:${plMatch[1]}`,
        channel: '',
        url: `https://${baseHost}/playlist/${plMatch[1]}`,
        rawUrl: cleaned,
        info
      };
    }

    // /@channel or /video/@channel or /videos-12345
    const chanAt = /^\/(?:video\/)?(@[a-zA-Z0-9._-]+)/.exec(pathname);
    if (chanAt) {
      return {
        platform: 'vkvideo',
        kind: 'channel',
        kindLabel: KIND_LABELS.channel,
        isPlaylist: true,
        id: `channel:${chanAt[1]}`,
        channel: chanAt[1],
        url: `https://${baseHost}/${chanAt[1]}`,
        rawUrl: cleaned,
        info
      };
    }
    const videosOwner = /^\/videos(-?\d+)$/.exec(pathname);
    if (videosOwner) {
      return {
        platform: 'vkvideo',
        kind: 'channel',
        kindLabel: KIND_LABELS.channel,
        isPlaylist: true,
        id: `videos:${videosOwner[1]}`,
        channel: videosOwner[1],
        url: `https://${baseHost}/videos${videosOwner[1]}`,
        rawUrl: cleaned,
        info
      };
    }
    return null;
  }

  // 5. Odysee (odysee.com / lbry.tv)
  if (host === 'odysee.com' || host.endsWith('.odysee.com') || host === 'lbry.tv' || host.endsWith('.lbry.tv')) {
    const info = PLATFORMS.odysee;
    if (segs[0] === '$' && (segs[1] === 'playlist' || segs[1] === 'list') && segs[2]) {
      return {
        platform: 'odysee',
        kind: 'playlist',
        kindLabel: KIND_LABELS.playlist,
        isPlaylist: true,
        id: `playlist:${segs[2]}`,
        channel: '',
        url: `https://odysee.com/$/playlist/${segs[2]}`,
        rawUrl: cleaned,
        info
      };
    }
    if (segs[0] === '$' && segs[1] === 'embed' && segs[2]) {
      const rest = segs.slice(2).join('/');
      return {
        platform: 'odysee',
        kind: 'video',
        kindLabel: KIND_LABELS.video,
        isPlaylist: false,
        id: decodeURIComponent(rest),
        channel: segs[2].startsWith('@') ? decodeURIComponent(segs[2]) : '',
        url: `https://odysee.com/${rest}`,
        rawUrl: cleaned,
        info
      };
    }
    // /@channel:claim/video:claim  or  /@channel/video
    if (segs[0] && segs[0].startsWith('@')) {
      const channel = decodeURIComponent(segs[0]);
      if (segs.length >= 2 && segs[1] && !['about', 'playlists', 'community', 'channels'].includes(segs[1].toLowerCase())) {
        const videoSeg = decodeURIComponent(segs[1]);
        return {
          platform: 'odysee',
          kind: 'video',
          kindLabel: KIND_LABELS.video,
          isPlaylist: false,
          id: `${channel}/${videoSeg}`,
          channel,
          url: `https://odysee.com/${segs[0]}/${segs[1]}`,
          rawUrl: cleaned,
          info
        };
      }
      return {
        platform: 'odysee',
        kind: 'channel',
        kindLabel: KIND_LABELS.channel,
        isPlaylist: true,
        id: `channel:${channel}`,
        channel,
        url: `https://odysee.com/${segs[0]}`,
        rawUrl: cleaned,
        info
      };
    }
    // /video-name:claimId
    if (segs.length === 1 && segs[0].includes(':')) {
      return {
        platform: 'odysee',
        kind: 'video',
        kindLabel: KIND_LABELS.video,
        isPlaylist: false,
        id: decodeURIComponent(segs[0]),
        channel: '',
        url: `https://odysee.com/${segs[0]}`,
        rawUrl: cleaned,
        info
      };
    }
    return null;
  }

  // 6. BitChute (bitchute.com / old.bitchute.com)
  if (host === 'bitchute.com' || host.endsWith('.bitchute.com')) {
    const info = PLATFORMS.bitchute;
    if ((segs[0] === 'video' || segs[0] === 'embed') && segs[1]) {
      return {
        platform: 'bitchute',
        kind: 'video',
        kindLabel: KIND_LABELS.video,
        isPlaylist: false,
        id: segs[1],
        channel: '',
        url: `https://www.bitchute.com/video/${segs[1]}/`,
        rawUrl: cleaned,
        info
      };
    }
    if (segs[0] === 'channel' && segs[1]) {
      return {
        platform: 'bitchute',
        kind: 'channel',
        kindLabel: KIND_LABELS.channel,
        isPlaylist: true,
        id: `channel:${segs[1]}`,
        channel: segs[1],
        url: `https://www.bitchute.com/channel/${segs[1]}/`,
        rawUrl: cleaned,
        info
      };
    }
    if (segs[0] === 'playlist' && segs[1]) {
      return {
        platform: 'bitchute',
        kind: 'playlist',
        kindLabel: KIND_LABELS.playlist,
        isPlaylist: true,
        id: `playlist:${segs[1]}`,
        channel: '',
        url: `https://www.bitchute.com/playlist/${segs[1]}/`,
        rawUrl: cleaned,
        info
      };
    }
    if (segs[0] === 'profile' && segs[1]) {
      return {
        platform: 'bitchute',
        kind: 'channel',
        kindLabel: KIND_LABELS.channel,
        isPlaylist: true,
        id: `profile:${segs[1]}`,
        channel: segs[1],
        url: `https://www.bitchute.com/profile/${segs[1]}/`,
        rawUrl: cleaned,
        info
      };
    }
    return null;
  }

  return null;
}

/**
 * 从多行粘贴文本 / 分享文案中批量提取并去重支持的 6 平台链接。
 * @param {string} text
 * @returns {object[]}
 */
function extractAndDetectLinks(text) {
  const src = String(text || '');
  if (!src.trim()) return [];
  const rawTokens = [];
  const urlRe = /https?:\/\/[^\s<>"'\u3000\u4e00-\u9fa5]+/gi;
  let m;
  while ((m = urlRe.exec(src)) !== null) {
    rawTokens.push(m[0]);
  }
  // 兼容用户没写 https:// 的裸域名粘贴
  for (const line of src.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^https?:\/\//i.test(trimmed)) continue;
    if (/^(www\.|m\.|old\.|geo\.)?(kick\.com|rumble\.com|dailymotion\.com|dai\.ly|vkvideo\.ru|vk\.com|odysee\.com|lbry\.tv|bitchute\.com)\/\S+/i.test(trimmed)) {
      rawTokens.push(trimmed.split(/\s+/)[0]);
    }
  }

  const seen = new Set();
  const out = [];
  for (const tok of rawTokens) {
    const det = detectPlatform(tok);
    if (!det) continue;
    const dedupKey = `${det.platform}:${det.kind}:${det.id}`.toLowerCase();
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    out.push(Object.assign({ supported: true }, det));
  }
  return out;
}

// ---------------- 纯 HTTP 抓取工具 ----------------

function nativeFetch(url, options) {
  const opts = options || {};
  const maxRedirects = opts.maxRedirects !== undefined ? opts.maxRedirects : 4;
  const timeout = opts.timeout || 15000;

  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(url);
    } catch (e) {
      reject(makeError(`无效的请求地址：${url}`, 'INVALID_URL'));
      return;
    }
    const mod = target.protocol === 'https:' ? httpsMod : httpMod;
    const headers = Object.assign({
      'User-Agent': DEFAULT_UA,
      'Accept': opts.accept || 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9,zh-CN;q=0.8'
    }, opts.headers || {});

    const req = mod.request(target, { method: opts.method || 'GET', headers, timeout }, (res) => {
      const code = res.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(code) && res.headers.location && maxRedirects > 0) {
        res.resume();
        const nextUrl = new URL(res.headers.location, target).href;
        nativeFetch(nextUrl, Object.assign({}, opts, { maxRedirects: maxRedirects - 1 })).then(resolve, reject);
        return;
      }
      const chunks = [];
      let total = 0;
      const limit = 4 * 1024 * 1024;
      res.on('data', (c) => {
        total += c.length;
        if (total <= limit) chunks.push(c);
      });
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        resolve({ status: code, headers: res.headers, body, url: target.href });
      });
    });

    req.on('timeout', () => {
      req.destroy(makeError('HTTP 预检请求超时', 'HTTP_TIMEOUT'));
    });
    req.on('error', (err) => reject(err));
    if (opts.signal) {
      if (opts.signal.aborted) {
        req.destroy(makeError('已取消', 'ABORTED'));
        return;
      }
      const onAbort = () => req.destroy(makeError('已取消', 'ABORTED'));
      opts.signal.addEventListener('abort', onAbort, { once: true });
      req.on('close', () => opts.signal.removeEventListener('abort', onAbort));
    }
    req.end();
  });
}

async function fetchResource(url, ctx) {
  const realUrl = typeof ctx.rewriteUrl === 'function' ? ctx.rewriteUrl(url) : url;
  const headers = Object.assign({}, ctx.headers || {});
  if (ctx.referer) headers.Referer = ctx.referer;
  if (ctx.cookie) headers.Cookie = ctx.cookie;

  if (ctx.http && typeof ctx.http.text === 'function' && typeof ctx.rewriteUrl !== 'function') {
    const body = await ctx.http.text(realUrl, { headers, timeout: ctx.timeout || 15000, signal: ctx.signal });
    return { status: 200, body, url: realUrl };
  }
  const res = await nativeFetch(realUrl, { headers, timeout: ctx.timeout || 15000, signal: ctx.signal });
  if (res.status >= 400) {
    const err = makeError(`HTTP ${res.status}`, res.status === 429 ? 'RATE_LIMITED' : `HTTP_${res.status}`);
    err.status = res.status;
    throw err;
  }
  return res;
}

async function fetchJson(url, ctx) {
  const res = await fetchResource(url, Object.assign({}, ctx, {
    headers: Object.assign({ Accept: 'application/json,text/plain,*/*' }, ctx.headers || {})
  }));
  return JSON.parse(res.body);
}

// ---------------- HTML 元数据通用提取 ----------------

function extractMetaTag(html, propOrName) {
  const esc = propOrName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re1 = new RegExp(`<meta[^>]+(?:property|name)=["']${esc}["'][^>]+content=["']([^"']*)["']`, 'i');
  const re2 = new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+(?:property|name)=["']${esc}["']`, 'i');
  const m = re1.exec(html) || re2.exec(html);
  return m ? decodeHtmlEntities(m[1]).trim() : '';
}

function extractTitleTag(html) {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  return m ? stripTags(m[1]) : '';
}

function extractJsonLd(html) {
  const out = [];
  const re = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    try {
      const parsed = JSON.parse(m[1].trim());
      if (Array.isArray(parsed)) out.push(...parsed);
      else if (parsed && typeof parsed === 'object') {
        if (Array.isArray(parsed['@graph'])) out.push(...parsed['@graph']);
        else out.push(parsed);
      }
    } catch (e) { /* ignore malformed JSON-LD */ }
  }
  return out;
}

function extractCommonHtmlMeta(html) {
  const ld = extractJsonLd(html);
  const videoObj = ld.find((x) => x && /VideoObject/i.test(String(x['@type'] || ''))) || null;
  const title = (videoObj && videoObj.name) || extractMetaTag(html, 'og:title') || extractMetaTag(html, 'twitter:title') || extractTitleTag(html);
  const description = (videoObj && videoObj.description) || extractMetaTag(html, 'og:description') || extractMetaTag(html, 'description');
  let cover = extractMetaTag(html, 'og:image') || extractMetaTag(html, 'twitter:image') || '';
  if (!cover && videoObj && videoObj.thumbnailUrl) {
    cover = Array.isArray(videoObj.thumbnailUrl) ? videoObj.thumbnailUrl[0] : String(videoObj.thumbnailUrl);
  }
  let author = '';
  if (videoObj && videoObj.author) {
    author = typeof videoObj.author === 'string' ? videoObj.author : (videoObj.author.name || '');
  }
  if (!author) author = extractMetaTag(html, 'author');
  const duration = parseDuration((videoObj && videoObj.duration) || extractMetaTag(html, 'video:duration') || extractMetaTag(html, 'og:video:duration'));
  const contentUrl = (videoObj && (videoObj.contentUrl || videoObj.embedUrl)) || extractMetaTag(html, 'og:video:secure_url') || extractMetaTag(html, 'og:video') || '';
  return { title: decodeHtmlEntities(title), description: decodeHtmlEntities(description), cover, author: decodeHtmlEntities(author), duration, contentUrl };
}

// ---------------- 6 平台元数据与频道/列表预检 ----------------

async function precheckKick(det, ctx) {
  if (det.isPlaylist && det.channel) {
    const data = await fetchJson(`https://kick.com/api/v2/channels/${encodeURIComponent(det.channel)}/videos`, ctx);
    const list = Array.isArray(data) ? data : (Array.isArray(data && data.data) ? data.data : []);
    const entries = list.map((item, idx) => {
      const uuid = (item.video && item.video.uuid) || item.uuid || item.slug || String(item.id || idx + 1);
      return {
        index: idx + 1,
        id: String(uuid),
        title: item.session_title || item.title || `Kick VOD #${idx + 1}`,
        url: `https://kick.com/${det.channel}/videos/${uuid}`,
        duration: parseDuration(item.duration),
        cover: (item.thumbnail && (item.thumbnail.src || item.thumbnail.url)) || item.thumbnail_url || '',
        author: det.channel,
        platform: 'kick',
        kind: 'vod'
      };
    });
    return {
      title: `${det.channel} - Kick 频道回放`,
      author: det.channel,
      description: `共发现 ${entries.length} 条 Kick VOD 回放`,
      cover: entries[0] ? entries[0].cover : '',
      duration: 0,
      isPlaylist: true,
      entries
    };
  }

  if (det.kind === 'clip') {
    const data = await fetchJson(`https://kick.com/api/v2/clips/${encodeURIComponent(det.id)}`, ctx);
    const clip = (data && data.clip) || data || {};
    return {
      title: clip.title || `Kick Clip ${det.id}`,
      author: (clip.channel && (clip.channel.username || clip.channel.slug)) || (clip.creator && clip.creator.username) || det.channel || '',
      description: clip.category ? `分类：${clip.category.name || ''}` : '',
      cover: clip.thumbnail_url || '',
      duration: parseDuration(clip.duration),
      directUrl: clip.clip_url || clip.video_url || '',
      isPlaylist: false,
      entries: []
    };
  }

  // Kick VOD
  const data = await fetchJson(`https://kick.com/api/v1/video/${encodeURIComponent(det.id)}`, ctx);
  const ls = (data && data.livestream) || {};
  const ch = ls.channel || {};
  const author = (ch.user && ch.user.username) || ch.slug || det.channel || '';
  const cover = (ls.thumbnail && (ls.thumbnail.src || ls.thumbnail.url)) || ls.thumbnail || data.thumbnail || '';
  return {
    title: ls.session_title || data.title || `Kick VOD ${det.id}`,
    author,
    description: ls.categories && ls.categories[0] ? `分类：${ls.categories[0].name}` : '',
    cover: typeof cover === 'string' ? cover : '',
    duration: parseDuration(ls.duration || data.duration),
    directUrl: data.source || '',
    isPlaylist: false,
    entries: []
  };
}

async function precheckRumble(det, ctx) {
  if (det.isPlaylist) {
    const res = await fetchResource(det.url, ctx);
    const html = res.body;
    const common = extractCommonHtmlMeta(html);
    const entries = [];
    const seen = new Set();
    const cardRe = /<a[^>]+href=["'](\/v[a-z0-9]+[^"']*\.html)["'][^>]*>([\s\S]*?)<\/a>/gi;
    let m;
    while ((m = cardRe.exec(html)) !== null) {
      const href = m[1];
      if (seen.has(href)) continue;
      const inner = stripTags(m[2]);
      const titleAttr = /title=["']([^"']+)["']/i.exec(m[0]);
      const title = decodeHtmlEntities((titleAttr && titleAttr[1]) || inner);
      if (!title || title.length < 2) continue;
      seen.add(href);
      const idMatch = /^\/(v[a-z0-9]+)/i.exec(href);
      entries.push({
        index: entries.length + 1,
        id: idMatch ? idMatch[1] : String(entries.length + 1),
        title,
        url: `https://rumble.com${href}`,
        duration: 0,
        cover: '',
        author: det.channel || common.title || '',
        platform: 'rumble',
        kind: 'video'
      });
    }
    return {
      title: common.title || `Rumble ${det.channel || det.id}`,
      author: det.channel || common.author || '',
      description: common.description || `共预检到 ${entries.length} 条 Rumble 视频`,
      cover: common.cover,
      duration: 0,
      isPlaylist: true,
      entries
    };
  }

  // Rumble 单视频：优先 oEmbed + 页面 JSON-LD
  let oembed = null;
  try {
    oembed = await fetchJson(`https://rumble.com/api/Media/oembed.json?url=${encodeURIComponent(det.url)}`, ctx);
  } catch (e) { /* 回退到 HTML */ }

  let common = { title: '', description: '', cover: '', author: '', duration: 0, contentUrl: '' };
  try {
    const res = await fetchResource(det.url, ctx);
    common = extractCommonHtmlMeta(res.body);
  } catch (e) {
    if (!oembed) throw e;
  }

  return {
    title: (oembed && oembed.title) || common.title || `Rumble ${det.id}`,
    author: (oembed && oembed.author_name) || common.author || '',
    description: common.description || '',
    cover: (oembed && oembed.thumbnail_url) || common.cover || '',
    duration: parseDuration((oembed && oembed.duration) || common.duration),
    directUrl: common.contentUrl || '',
    isPlaylist: false,
    entries: []
  };
}

async function precheckDailymotion(det, ctx) {
  if (det.isPlaylist) {
    const isPl = det.kind === 'playlist';
    const rawId = det.id.replace(/^(playlist|channel):/, '');
    const apiUrl = isPl
      ? `https://api.dailymotion.com/playlist/${encodeURIComponent(rawId)}/videos?fields=id,title,duration,thumbnail_480_url,owner.screenname&limit=50`
      : `https://api.dailymotion.com/user/${encodeURIComponent(rawId)}/videos?fields=id,title,duration,thumbnail_480_url,owner.screenname&limit=50`;
    const data = await fetchJson(apiUrl, ctx);
    const list = Array.isArray(data && data.list) ? data.list : [];
    const entries = list.map((item, idx) => ({
      index: idx + 1,
      id: String(item.id || idx + 1),
      title: item.title || `Dailymotion #${idx + 1}`,
      url: `https://www.dailymotion.com/video/${item.id}`,
      duration: parseDuration(item.duration),
      cover: item.thumbnail_480_url || item.thumbnail_url || '',
      author: item['owner.screenname'] || det.channel || '',
      platform: 'dailymotion',
      kind: 'video'
    }));
    return {
      title: data.name || `${rawId} - Dailymotion ${isPl ? '播放列表' : '频道'}`,
      author: det.channel || (entries[0] && entries[0].author) || '',
      description: `共发现 ${entries.length} 条 Dailymotion 视频`,
      cover: entries[0] ? entries[0].cover : '',
      duration: 0,
      isPlaylist: true,
      entries
    };
  }

  const data = await fetchJson(`https://www.dailymotion.com/player/metadata/video/${encodeURIComponent(det.id)}`, ctx);
  const posters = data.posters || {};
  const cover = posters['720'] || posters['480'] || posters['360'] || Object.values(posters)[0] || '';
  const subLangs = data.subtitles && data.subtitles.data ? Object.keys(data.subtitles.data) : [];
  return {
    title: data.title || `Dailymotion ${det.id}`,
    author: (data.owner && (data.owner.screenname || data.owner.username)) || '',
    description: data.description || '',
    cover,
    duration: parseDuration(data.duration),
    subtitles: subLangs,
    isPlaylist: false,
    entries: []
  };
}

async function precheckVkVideo(det, ctx) {
  const res = await fetchResource(det.url, ctx);
  const html = res.body;
  const common = extractCommonHtmlMeta(html);
  const baseHost = det.url.includes('vkvideo.ru') ? 'vkvideo.ru' : 'vk.com';

  if (det.isPlaylist) {
    const entries = [];
    const seen = new Set();
    const linkRe = /<a[^>]+href=["'](\/(?:video|clip)-?\d+_\d+)[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi;
    let m;
    while ((m = linkRe.exec(html)) !== null) {
      const pathPart = m[1];
      if (seen.has(pathPart)) continue;
      const titleAttr = /title=["']([^"']+)["']/i.exec(m[0]);
      const title = decodeHtmlEntities((titleAttr && titleAttr[1]) || stripTags(m[2]));
      if (!title) continue;
      seen.add(pathPart);
      entries.push({
        index: entries.length + 1,
        id: pathPart.slice(1),
        title,
        url: `https://${baseHost}${pathPart}`,
        duration: 0,
        cover: '',
        author: det.channel || common.title || '',
        platform: 'vkvideo',
        kind: pathPart.startsWith('/clip') ? 'clip' : 'video'
      });
    }
    return {
      title: common.title || `VK Video ${det.channel || det.id}`,
      author: det.channel || common.author || '',
      description: common.description || `共预检到 ${entries.length} 条 VK 视频`,
      cover: common.cover,
      duration: 0,
      isPlaylist: true,
      entries
    };
  }

  return {
    title: common.title.replace(/\s*\|\s*VK.*$/i, '').trim() || `VK Video ${det.id}`,
    author: common.author || '',
    description: common.description || '',
    cover: common.cover || '',
    duration: common.duration,
    directUrl: common.contentUrl || '',
    isPlaylist: false,
    entries: []
  };
}

async function precheckOdysee(det, ctx) {
  if (det.isPlaylist && det.kind === 'channel' && det.channel) {
    // Odysee 频道支持原生 RSS 预检，无需渲染 JS
    const rssUrl = `https://odysee.com/$/rss/${det.channel}`;
    try {
      const rssRes = await fetchResource(rssUrl, ctx);
      const xml = rssRes.body;
      const entries = [];
      const itemRe = /<item>([\s\S]*?)<\/item>/gi;
      let m;
      while ((m = itemRe.exec(xml)) !== null) {
        const block = m[1];
        const titleM = /<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/i.exec(block);
        const linkM = /<link>([\s\S]*?)<\/link>/i.exec(block);
        const durM = /<itunes:duration>([\s\S]*?)<\/itunes:duration>/i.exec(block);
        const imgM = /<itunes:image[^>]+href=["']([^"']+)["']/i.exec(block) || /<media:thumbnail[^>]+url=["']([^"']+)["']/i.exec(block);
        const link = linkM ? decodeHtmlEntities(linkM[1].trim()) : '';
        if (!link) continue;
        entries.push({
          index: entries.length + 1,
          id: link.replace(/^https?:\/\/[^/]+\//i, ''),
          title: titleM ? decodeHtmlEntities(titleM[1].trim()) : `Odysee #${entries.length + 1}`,
          url: link,
          duration: durM ? parseDuration(durM[1]) : 0,
          cover: imgM ? decodeHtmlEntities(imgM[1]) : '',
          author: det.channel,
          platform: 'odysee',
          kind: 'video'
        });
      }
      if (entries.length) {
        const chTitleM = /<channel>[\s\S]*?<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/i.exec(xml);
        return {
          title: chTitleM ? decodeHtmlEntities(chTitleM[1].trim()) : `${det.channel} - Odysee`,
          author: det.channel,
          description: `通过 RSS 预检到 ${entries.length} 条 Odysee 视频`,
          cover: entries[0].cover || '',
          duration: 0,
          isPlaylist: true,
          entries
        };
      }
    } catch (e) { /* 回退到 HTML 解析 */ }
  }

  const res = await fetchResource(det.url, ctx);
  const html = res.body;
  const common = extractCommonHtmlMeta(html);

  if (det.isPlaylist) {
    const entries = [];
    const seen = new Set();
    const linkRe = /<a[^>]+href=["'](\/@[^"']+\/[^"':?#]+:[a-f0-9]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
    let m;
    while ((m = linkRe.exec(html)) !== null) {
      const href = m[1];
      if (seen.has(href)) continue;
      const title = stripTags(m[2]);
      if (!title) continue;
      seen.add(href);
      entries.push({
        index: entries.length + 1,
        id: href.slice(1),
        title,
        url: `https://odysee.com${href}`,
        duration: 0,
        cover: '',
        author: det.channel || '',
        platform: 'odysee',
        kind: 'video'
      });
    }
    return {
      title: common.title || `Odysee ${det.channel || det.id}`,
      author: det.channel || common.author || '',
      description: common.description || `共预检到 ${entries.length} 条 Odysee 视频`,
      cover: common.cover,
      duration: 0,
      isPlaylist: true,
      entries
    };
  }

  return {
    title: common.title || `Odysee ${det.id}`,
    author: common.author || det.channel || '',
    description: common.description || '',
    cover: common.cover || '',
    duration: common.duration,
    directUrl: common.contentUrl || '',
    isPlaylist: false,
    entries: []
  };
}

async function precheckBitChute(det, ctx) {
  const res = await fetchResource(det.url, ctx);
  const html = res.body;
  const common = extractCommonHtmlMeta(html);

  if (det.isPlaylist) {
    const entries = [];
    const seen = new Set();
    const linkRe = /<a[^>]+href=["'](\/video\/([a-zA-Z0-9_-]+)\/?)["'][^>]*>([\s\S]*?)<\/a>/gi;
    let m;
    while ((m = linkRe.exec(html)) !== null) {
      const vid = m[2];
      if (seen.has(vid)) continue;
      const titleAttr = /title=["']([^"']+)["']/i.exec(m[0]);
      const title = decodeHtmlEntities((titleAttr && titleAttr[1]) || stripTags(m[3]));
      if (!title) continue;
      seen.add(vid);
      entries.push({
        index: entries.length + 1,
        id: vid,
        title,
        url: `https://www.bitchute.com/video/${vid}/`,
        duration: 0,
        cover: '',
        author: det.channel || common.title || '',
        platform: 'bitchute',
        kind: 'video'
      });
    }
    return {
      title: common.title || `BitChute ${det.channel || det.id}`,
      author: det.channel || common.author || '',
      description: common.description || `共预检到 ${entries.length} 条 BitChute 视频`,
      cover: common.cover,
      duration: 0,
      isPlaylist: true,
      entries
    };
  }

  const sourceMatch = /<source[^>]+src=["']([^"']+\.mp4[^"']*)["']/i.exec(html);
  const authorMatch = /class=["'][^"']*channel-banner[^"']*["'][\s\S]*?<p[^>]*class=["']name["'][^>]*>([\s\S]*?)<\/p>/i.exec(html);
  return {
    title: common.title || `BitChute ${det.id}`,
    author: common.author || (authorMatch ? stripTags(authorMatch[1]) : ''),
    description: common.description || '',
    cover: common.cover || '',
    duration: common.duration,
    directUrl: (sourceMatch && decodeHtmlEntities(sourceMatch[1])) || common.contentUrl || '',
    isPlaylist: false,
    entries: []
  };
}

/**
 * 纯 HTTP 元数据预检（不依赖 yt-dlp，支持本地 Mock 测试的 rewriteUrl）。
 * @param {string} rawUrl
 * @param {{ http?, cookie?, timeout?, signal?, rewriteUrl? }} [options]
 * @returns {Promise<object>}
 */
async function precheckMetadata(rawUrl, options) {
  const det = detectPlatform(rawUrl);
  if (!det) {
    throw makeError(`暂不支持该链接：${rawUrl}`, 'UNSUPPORTED_URL');
  }
  const opts = options || {};
  const ctx = {
    http: opts.http,
    cookie: opts.cookie || '',
    referer: det.info.referer,
    timeout: opts.timeout || 15000,
    signal: opts.signal,
    rewriteUrl: opts.rewriteUrl
  };

  let data;
  switch (det.platform) {
    case 'kick':
      data = await precheckKick(det, ctx);
      break;
    case 'rumble':
      data = await precheckRumble(det, ctx);
      break;
    case 'dailymotion':
      data = await precheckDailymotion(det, ctx);
      break;
    case 'vkvideo':
      data = await precheckVkVideo(det, ctx);
      break;
    case 'odysee':
      data = await precheckOdysee(det, ctx);
      break;
    case 'bitchute':
      data = await precheckBitChute(det, ctx);
      break;
    default:
      throw makeError(`暂不支持的平台：${det.platform}`, 'UNSUPPORTED_URL');
  }

  return {
    platform: det.platform,
    platformName: det.info.name,
    color: det.info.color,
    textColor: det.info.textColor,
    kind: det.kind,
    kindLabel: det.kindLabel,
    id: det.id,
    channel: det.channel || '',
    url: det.url,
    rawUrl: det.rawUrl,
    referer: det.info.referer,
    title: data.title || `${det.info.name} #${det.id}`,
    author: data.author || '',
    description: data.description || '',
    cover: data.cover || '',
    duration: Number(data.duration) || 0,
    directUrl: data.directUrl || '',
    subtitles: Array.isArray(data.subtitles) ? data.subtitles : [],
    isPlaylist: !!data.isPlaylist,
    entries: Array.isArray(data.entries) ? data.entries : [],
    prechecked: true
  };
}

/** 根据平台 ID 返回用于 Cookie 文件补全的主域名 */
function primaryDomainForPlatform(platform) {
  const info = PLATFORMS[platform];
  return (info && info.domains && info.domains[0]) || 'kick.com';
}

module.exports = {
  PLATFORMS,
  PLATFORM_LIST,
  KIND_LABELS,
  cleanRawUrl,
  parseDuration,
  detectPlatform,
  extractAndDetectLinks,
  extractCommonHtmlMeta,
  precheckMetadata,
  primaryDomainForPlatform
};
