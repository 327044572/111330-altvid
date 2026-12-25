/**
 * yt-dlp + ffmpeg 参数构造、进度解析与限流自动重试引擎（com.111330.altvid）。
 *
 * 能力覆盖：
 *   - 5 档画质/音频选择：4K / 1080P / 720P / 480P / Audio-only (MP3)
 *   - 字幕下载（支持多语、自动字幕与 SRT 转换）
 *   - 封面嵌入（--embed-thumbnail + --add-metadata）
 *   - 频道/播放列表选集范围（如 1-20、1,3,5-10）校验与解析
 *   - 代理（http/https/socks4/socks5）与 Cookie 文件接入 + 日志敏感字段脱敏
 *   - 统一进度行解析（兼容 kit [zc-progress] 与原生 yt-dlp [download]/[Merger]/[ExtractAudio]）
 *   - 限流（HTTP 429 / 503 / Too Many Requests / 瞬断）指数退避重试（可中断）
 */

'use strict';

const FORMAT_MAP = {
  '4k': 'bestvideo[height<=2160]+bestaudio/best[height<=2160]/best',
  '1080p': 'bestvideo[height<=1080]+bestaudio/best[height<=1080]/best',
  '720p': 'bestvideo[height<=720]+bestaudio/best[height<=720]/best',
  '480p': 'bestvideo[height<=480]+bestaudio/best[height<=480]/best',
  'audio': 'bestaudio/best'
};

const QUALITY_OPTIONS = [
  { value: '4k', label: '4K 超清 (2160P)' },
  { value: '1080p', label: '1080P 高清' },
  { value: '720p', label: '720P 标清' },
  { value: '480p', label: '480P 流畅' },
  { value: 'audio', label: '仅音频 (MP3)' }
];

const SIZE_MULTIPLIERS = {
  B: 1,
  KB: 1e3,
  KIB: 1024,
  MB: 1e6,
  MIB: 1024 * 1024,
  GB: 1e9,
  GIB: 1024 * 1024 * 1024,
  TB: 1e12,
  TIB: 1024 * 1024 * 1024 * 1024
};

const RATE_LIMIT_PATTERNS = [
  /HTTP Error 429/i,
  /too many requests/i,
  /rate[- ]?limit/i,
  /try again later/i,
  /HTTP Error 503/i,
  /temporarily unavailable/i,
  /cloudflare.*challenge/i,
  /connection reset by peer/i,
  /timed out/i
];

const NON_RETRYABLE_CODES = new Set([
  'ABORTED',
  'YTDLP_DRM',
  'YTDLP_AGE',
  'YTDLP_MEMBERS',
  'YTDLP_PRIVATE',
  'YTDLP_LOGIN',
  'YTDLP_UNSUPPORTED',
  'YTDLP_UNAVAILABLE',
  'YTDLP_FORMAT',
  'YTDLP_DISK',
  'YTDLP_FFMPEG',
  'TOOL_MISSING'
]);

/** 校验并规范化代理地址：空串表示禁用，合法返回规范地址，非法返回 null */
function normalizeProxy(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  let u;
  try {
    u = new URL(s);
  } catch (e) {
    return null;
  }
  if (!/^(https?|socks4a?|socks5h?):$/.test(u.protocol) || !u.hostname || !u.port) {
    return null;
  }
  return s.replace(/\/+$/, '');
}

/** 校验并规范化画质键 */
function normalizeQuality(raw) {
  const q = String(raw || '1080p').trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(FORMAT_MAP, q)) return q;
  if (q === '2160p' || q === 'best') return '4k';
  if (q === 'audio-only' || q === 'mp3') return 'audio';
  return '1080p';
}

/**
 * 校验并规范化频道/播放列表范围表达式（例如 "1-20"、"1,3,5-10"、"5"）。
 * 空串返回 ""，非法返回 null。
 */
function normalizePlaylistRange(raw) {
  const s = String(raw || '').trim().replace(/\s+/g, '');
  if (!s) return '';
  const tokens = s.split(',');
  const out = [];
  for (const tok of tokens) {
    if (!tok) return null;
    const single = /^(\d+)$/.exec(tok);
    if (single) {
      const n = Number(single[1]);
      if (n < 1 || n > 10000) return null;
      out.push(String(n));
      continue;
    }
    const range = /^(\d+)-(\d+)$/.exec(tok);
    if (range) {
      const start = Number(range[1]);
      const end = Number(range[2]);
      if (start < 1 || end < start || end > 10000) return null;
      out.push(`${start}-${end}`);
      continue;
    }
    return null;
  }
  return out.join(',');
}

/** 把选集范围表达式展开成 1-based 索引集合（用于前端/内存过滤） */
function expandPlaylistRange(rangeStr, total) {
  const norm = normalizePlaylistRange(rangeStr);
  const max = Number(total) > 0 ? Math.floor(Number(total)) : 0;
  if (!norm) {
    if (!max) return [];
    return Array.from({ length: max }, (_, i) => i + 1);
  }
  const set = new Set();
  for (const tok of norm.split(',')) {
    if (tok.includes('-')) {
      const [a, b] = tok.split('-').map(Number);
      const upper = max ? Math.min(b, max) : b;
      for (let i = a; i <= upper; i++) set.add(i);
    } else {
      const n = Number(tok);
      if (!max || n <= max) set.add(n);
    }
  }
  return Array.from(set).sort((a, b) => a - b);
}

/** 构造频道/播放列表元信息拉取参数（--flat-playlist -J） */
function buildPlaylistProbeArgs(opts) {
  const o = opts || {};
  const args = [
    '--ignore-config',
    '--no-cache-dir',
    '--encoding', 'utf-8',
    '--socket-timeout', String(o.socketTimeout || 30),
    '--dump-single-json',
    '--flat-playlist',
    '--skip-download',
    '--no-warnings'
  ];
  const range = normalizePlaylistRange(o.playlistRange);
  if (range) {
    args.push('--playlist-items', range);
  } else if (o.isPlaylist) {
    args.push('--playlist-items', '1-20');
  } else {
    args.push('--no-playlist');
  }
  const proxy = normalizeProxy(o.proxy);
  if (proxy) args.push('--proxy', proxy);
  if (o.cookieFile) args.push('--cookies', String(o.cookieFile));
  if (o.referer) args.push('--referer', String(o.referer));
  args.push('--', String(o.url || ''));
  return args;
}

/**
 * 构造 yt-dlp 下载命令行参数数组（绝不经过 shell 拼接）。
 * @param {object} opts
 * @returns {string[]}
 */
function buildDownloadArgs(opts) {
  const o = opts || {};
  const quality = normalizeQuality(o.quality);
  const args = [
    '--ignore-config',
    '--no-cache-dir',
    '--encoding', 'utf-8',
    '--socket-timeout', String(o.socketTimeout || 30),
    '--retries', String(o.retries !== undefined ? o.retries : 5),
    '--fragment-retries', String(o.fragmentRetries !== undefined ? o.fragmentRetries : 8),
    '--retry-sleep', String(o.retrySleep || 'http:exp=1:20'),
    '--concurrent-fragments', String(o.concurrentFragments || 4)
  ];

  // 单视频 vs 频道/播放列表范围
  const range = normalizePlaylistRange(o.playlistRange);
  if (o.isPlaylist) {
    args.push('--yes-playlist');
    if (range) args.push('--playlist-items', range);
  } else {
    args.push('--no-playlist');
  }

  // 分辨率与仅音频模式
  args.push('-f', FORMAT_MAP[quality]);
  if (quality === 'audio') {
    args.push('-x', '--audio-format', 'mp3', '--audio-quality', '0');
  } else {
    args.push('--merge-output-format', 'mp4');
  }

  // FFmpeg 路径
  if (o.ffmpegPath) {
    args.push('--ffmpeg-location', String(o.ffmpegPath));
  }

  // 字幕下载
  if (o.downloadSubs) {
    args.push('--write-subs');
    if (o.autoSubs !== false) args.push('--write-auto-subs');
    args.push('--sub-langs', String(o.subLangs || 'zh-Hans,zh-CN,zh,en.*,en'));
    args.push('--convert-subs', 'srt');
    if (o.embedSubs && quality !== 'audio') {
      args.push('--embed-subs');
    }
  }

  // 封面嵌入与元数据写入
  if (o.embedThumbnail) {
    args.push('--embed-thumbnail', '--add-metadata');
  }

  // 代理与 Cookie
  const proxy = normalizeProxy(o.proxy);
  if (proxy) {
    args.push('--proxy', proxy);
  }
  if (o.cookieFile) {
    args.push('--cookies', String(o.cookieFile));
  }
  if (o.referer) {
    args.push('--referer', String(o.referer));
  }

  // 速率限制（可选）
  if (o.rateLimit) {
    args.push('-r', String(o.rateLimit));
  }

  // 输出模板
  if (o.outputTemplate) {
    args.push('-o', String(o.outputTemplate));
  }

  // 附加 kit 结构化进度模板参数
  if (Array.isArray(o.progressArgs) && o.progressArgs.length) {
    args.push(...o.progressArgs);
  } else {
    args.push('--newline', '--progress');
  }

  args.push('--', String(o.url || ''));
  return args;
}

/** 日志脱敏：屏蔽 Cookie 文件路径、代理内嵌账号密码 */
function sanitizeArgsForLog(args) {
  const list = Array.isArray(args) ? args.slice() : [];
  for (let i = 0; i < list.length; i++) {
    if (list[i] === '--cookies' && i + 1 < list.length) {
      list[i + 1] = '<COOKIE_FILE>';
    } else if (list[i] === '--proxy' && i + 1 < list.length) {
      list[i + 1] = String(list[i + 1]).replace(/(\/\/)([^/@:]+):([^/@]+)@/, '$1***:***@');
    }
  }
  return list;
}

// ---------------- 进度行解析器 ----------------

function parseHumanBytes(val, unit) {
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0) return 0;
  const key = String(unit || 'B').toUpperCase();
  const mult = SIZE_MULTIPLIERS[key] || 1;
  return Math.round(n * mult);
}

function parseEtaSeconds(etaStr) {
  const s = String(etaStr || '').trim();
  if (!s || s === 'Unknown' || s === 'NA') return 0;
  const parts = s.split(':').map(Number);
  if (parts.some((x) => !Number.isFinite(x) || x < 0)) return 0;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return Number(s) || 0;
}

/**
 * 解析一行 yt-dlp 输出（兼容 kit `[zc-progress]`/`[zc-stage]`/`[zc-file]` 与原生 `[download]` 行）。
 * @param {string} line
 * @returns {object}
 */
function parseProgressLine(line) {
  const s = String(line || '').replace(/\r$/, '').trim();
  if (!s) return { type: 'empty' };

  // 1. Kit 结构化进度行
  if (s.startsWith('[zc-progress]')) {
    const f = s.slice('[zc-progress]'.length).split('|');
    const downloaded = Math.max(0, Number(f[1]) || 0);
    const exactTotal = Math.max(0, Number(f[2]) || 0);
    const estTotal = Math.max(0, Number(f[3]) || 0);
    const total = exactTotal || estTotal;
    const speed = Math.max(0, Number(f[4]) || 0);
    const eta = Math.max(0, Number(f[5]) || 0);
    const fragment = Math.max(0, Number(f[6]) || 0);
    const fragments = Math.max(0, Number(f[7]) || 0);
    const percent = total > 0 ? Math.min(100, (downloaded / total) * 100) : (fragments > 0 ? Math.min(99, (fragment / fragments) * 100) : 0);
    return {
      type: 'progress',
      status: f[0] === 'finished' ? 'finished' : 'downloading',
      percent: Math.round(percent * 10) / 10,
      received: downloaded,
      total,
      speed,
      eta,
      fragment,
      fragments,
      formatId: f[8] && f[8] !== 'NA' ? f[8] : '',
      text: fragments > 0 ? `下载中（分片 ${fragment}/${fragments}）` : '下载中'
    };
  }

  if (s.startsWith('[zc-stage]')) {
    const f = s.slice('[zc-stage]'.length).split('|');
    return {
      type: 'stage',
      status: f[0] || '',
      postprocessor: f[1] || '',
      text: mapStageLabel(f[1] || '')
    };
  }

  if (s.startsWith('[zc-file]')) {
    const rest = s.slice('[zc-file]'.length);
    const idx = rest.indexOf('|');
    return {
      type: 'file',
      id: idx >= 0 ? rest.slice(0, idx) : '',
      filepath: idx >= 0 ? rest.slice(idx + 1) : rest
    };
  }

  // 2. 原生 yt-dlp 播放列表项提示：[download] Downloading item 3 of 20
  const itemMatch = /^\[download\]\s+Downloading item\s+(\d+)\s+of\s+(\d+)/i.exec(s);
  if (itemMatch) {
    const current = Number(itemMatch[1]);
    const totalItems = Number(itemMatch[2]);
    return {
      type: 'playlist-item',
      current,
      totalItems,
      text: `正在下载第 ${current} / ${totalItems} 集`
    };
  }

  // 3. 原生 yt-dlp 进度行：[download]  42.3% of ~ 152.40MiB at   5.21MiB/s ETA 00:17 (frag 12/45)
  const dlMatch = /^\[download\]\s+(\d+(?:\.\d+)?)%\s+of\s+~?\s*(\d+(?:\.\d+)?)([KMGTP]?i?B)(?:\s+at\s+(?:(\d+(?:\.\d+)?)([KMGTP]?i?B)\/s|Unknown(?: B\/s)?))?(?:\s+ETA\s+([0-9:]+|Unknown))?(?:.*?\(frag\s+(\d+)\/(\d+)\))?/i.exec(s);
  if (dlMatch) {
    const percent = Math.min(100, Math.max(0, Number(dlMatch[1])));
    const total = parseHumanBytes(dlMatch[2], dlMatch[3]);
    const received = Math.round((total * percent) / 100);
    const speed = dlMatch[4] ? parseHumanBytes(dlMatch[4], dlMatch[5]) : 0;
    const eta = dlMatch[6] ? parseEtaSeconds(dlMatch[6]) : 0;
    const fragment = dlMatch[7] ? Number(dlMatch[7]) : 0;
    const fragments = dlMatch[8] ? Number(dlMatch[8]) : 0;
    return {
      type: 'progress',
      status: percent >= 100 ? 'finished' : 'downloading',
      percent,
      received,
      total,
      speed,
      eta,
      fragment,
      fragments,
      text: fragments > 0 ? `下载中 ${percent.toFixed(1)}%（分片 ${fragment}/${fragments}）` : `下载中 ${percent.toFixed(1)}%`
    };
  }

  // 4. 原生目标文件 / 合并文件行
  const destMatch = /^\[(?:download|Merger|ExtractAudio)\]\s+(?:Destination:|Merging formats into)\s+"?([^"]+)"?$/i.exec(s);
  if (destMatch) {
    return {
      type: 'file',
      filepath: destMatch[1].trim()
    };
  }

  // 5. 后处理阶段行：[Merger] / [ExtractAudio] / [EmbedThumbnail] / [EmbedSubtitle] / [Metadata]
  const ppMatch = /^\[(Merger|ExtractAudio|EmbedThumbnail|EmbedSubtitle|Metadata|SubtitlesConvertor|VideoRemuxer)\]/i.exec(s);
  if (ppMatch) {
    return {
      type: 'stage',
      status: 'started',
      postprocessor: ppMatch[1],
      text: mapStageLabel(ppMatch[1])
    };
  }

  // 6. 错误与警告
  if (/^ERROR:/i.test(s)) {
    const message = s.replace(/^ERROR:\s*/i, '');
    return {
      type: 'error',
      message,
      isRateLimit: isRateLimitText(message)
    };
  }
  if (/^WARNING:/i.test(s)) {
    return {
      type: 'warning',
      message: s.replace(/^WARNING:\s*/i, '')
    };
  }

  return { type: 'text', text: s };
}

function mapStageLabel(name) {
  const key = String(name || '').replace(/^FFmpeg/, '').replace(/PP$/, '');
  const map = {
    Merger: '正在合并音视频…',
    ExtractAudio: '正在提取 MP3 音频…',
    EmbedThumbnail: '正在嵌入视频封面…',
    EmbedSubtitle: '正在嵌入字幕…',
    SubtitlesConvertor: '正在转换 SRT 字幕…',
    Metadata: '正在写入元数据…',
    VideoRemuxer: '正在封装 MP4…'
  };
  return map[key] || '正在后处理文件…';
}

// ---------------- 限流重试机制 ----------------

function isRateLimitText(text) {
  const s = String(text || '');
  return RATE_LIMIT_PATTERNS.some((re) => re.test(s));
}

function isRetryableError(err) {
  if (!err) return false;
  if (err.code && NON_RETRYABLE_CODES.has(err.code)) return false;
  if (err.code === 'YTDLP_RATE' || err.code === 'RATE_LIMITED' || err.code === 'YTDLP_NETWORK' || err.status === 429 || err.status === 503) {
    return true;
  }
  const combined = `${err.message || ''} ${err.detail || ''}`;
  return isRateLimitText(combined);
}

function computeBackoffMs(attempt, opts) {
  const o = opts || {};
  const base = Number(o.baseDelayMs) > 0 ? Number(o.baseDelayMs) : 2000;
  const cap = Number(o.maxDelayMs) > 0 ? Number(o.maxDelayMs) : 30000;
  const jitter = o.jitter === false ? 0 : Math.floor(Math.random() * 400);
  const exp = base * Math.pow(2, Math.max(0, attempt - 1));
  return Math.min(cap, Math.round(exp + jitter));
}

function abortableSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(Object.assign(new Error('任务已取消'), { code: 'ABORTED' }));
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(Object.assign(new Error('任务已取消'), { code: 'ABORTED' }));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * 带限流退避的通用执行器。
 * @param {(attempt: number) => Promise<T>} taskFn
 * @param {{ maxRetries?: number, baseDelayMs?: number, maxDelayMs?: number, jitter?: boolean, signal?: AbortSignal, sleepFn?: (ms:number, signal?:AbortSignal)=>Promise<void>, onRetry?: (info: object)=>void }} [options]
 * @returns {Promise<T>}
 */
async function runWithRetry(taskFn, options) {
  const o = options || {};
  const maxRetries = Math.max(0, Number.isFinite(Number(o.maxRetries)) ? Number(o.maxRetries) : 3);
  const sleep = typeof o.sleepFn === 'function' ? o.sleepFn : abortableSleep;

  let attempt = 0;
  while (true) {
    if (o.signal && o.signal.aborted) {
      throw Object.assign(new Error('任务已取消'), { code: 'ABORTED' });
    }
    attempt += 1;
    try {
      return await taskFn(attempt);
    } catch (err) {
      if (o.signal && o.signal.aborted) {
        throw Object.assign(new Error('任务已取消'), { code: 'ABORTED' });
      }
      if (attempt > maxRetries || !isRetryableError(err)) {
        throw err;
      }
      const delayMs = computeBackoffMs(attempt, o);
      if (typeof o.onRetry === 'function') {
        try {
          o.onRetry({
            attempt,
            maxRetries,
            delayMs,
            error: (err && err.message) || String(err)
          });
        } catch (e) { /* 回调异常不影响重试 */ }
      }
      await sleep(delayMs, o.signal);
    }
  }
}

module.exports = {
  FORMAT_MAP,
  QUALITY_OPTIONS,
  normalizeProxy,
  normalizeQuality,
  normalizePlaylistRange,
  expandPlaylistRange,
  buildPlaylistProbeArgs,
  buildDownloadArgs,
  sanitizeArgsForLog,
  parseHumanBytes,
  parseEtaSeconds,
  parseProgressLine,
  isRateLimitText,
  isRetryableError,
  computeBackoffMs,
  runWithRetry
};
