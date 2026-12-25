/**
 * Kick与Rumble海外长视频下载器（com.111330.altvid）主进程入口。
 *
 * 覆盖 6 大海外独立视频与直播回放平台：
 *   Kick (VOD/Clips) · Rumble · Dailymotion · VK Video (vkvideo.ru/vk.com) · Odysee (LBRY) · BitChute
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { createApp } = require('./kit/main/app');
const util = require('./kit/main/util');
const ytdlp = require('./kit/main/ytdlp');
const platforms = require('./lib/platforms');
const runner = require('./lib/ytdlp-runner');

const DEFAULT_SETTINGS = {
  quality: '1080p',
  concurrency: 2,
  proxy: '',
  playlistRange: '1-20',
  downloadSubs: true,
  subLangs: 'zh-Hans,zh-CN,en',
  embedSubs: false,
  embedThumbnail: true,
  maxRetries: 3,
  folderByPlatform: true
};

const MAX_BATCH = 50;
const CACHE_LIMIT = 600;

const state = {
  items: new Map(),
  limiter: null,
  limiterSize: 0
};

function clamp(v, min, max, fallback) {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

function getLimiter(app) {
  const size = clamp(app.settings.get('concurrency'), 1, 5, 2);
  if (!state.limiter || state.limiterSize !== size) {
    state.limiter = util.createLimiter(size);
    state.limiterSize = size;
  }
  return state.limiter;
}

function cacheItem(key, item) {
  state.items.set(key, item);
  if (state.items.size > CACHE_LIMIT) {
    const first = state.items.keys().next().value;
    if (first) state.items.delete(first);
  }
}

function getValidatedProxy(app, override) {
  const raw = override !== undefined ? override : app.settings.get('proxy');
  const norm = runner.normalizeProxy(raw);
  if (norm === null) {
    throw util.userError('代理地址格式不正确，请填写完整地址（如 http://127.0.0.1:7890 或 socks5://127.0.0.1:1080）');
  }
  return norm;
}

function getValidatedRange(app, override) {
  const raw = override !== undefined ? override : app.settings.get('playlistRange');
  const norm = runner.normalizePlaylistRange(raw);
  if (norm === null) {
    throw util.userError('选集范围格式不正确，请填写如 1-20 或 1,3,5-10');
  }
  return norm;
}

async function resolveCookieHeader(app, url) {
  try {
    const creds = await app.credentials(url);
    return (creds && creds.cookie) || '';
  } catch (e) {
    return '';
  }
}

async function createTempCookieFile(app, platform) {
  try {
    const source = String(app.settings.get('accountSource') || 'none');
    if (source === 'none') return null;
    if (source === 'plugin') {
      return await app.cookieFile();
    }
    const header = await app.accounts.accountCookieHeader(source);
    if (!header) return null;
    const domain = platforms.primaryDomainForPlatform(platform);
    const cookies = ytdlp.cookiesFromHeader(header, domain);
    return cookies.length ? ytdlp.writeCookieFile(app.tmpDir(), cookies) : null;
  } catch (e) {
    return null;
  }
}

function normalizeYtdlpEntry(raw, index, fallbackPlatform, fallbackAuthor) {
  const entryUrl = raw.webpage_url || raw.url || '';
  const det = entryUrl ? platforms.detectPlatform(entryUrl) : null;
  const plat = (det && det.platform) || fallbackPlatform;
  const platInfo = platforms.PLATFORMS[plat] || platforms.PLATFORMS.kick;
  return {
    index: index + 1,
    id: String(raw.id || index + 1),
    title: raw.title || `${platInfo.name} #${index + 1}`,
    url: entryUrl,
    duration: Number(raw.duration) || 0,
    cover: raw.thumbnail || (Array.isArray(raw.thumbnails) && raw.thumbnails[0] && raw.thumbnails[0].url) || '',
    author: raw.uploader || raw.channel || fallbackAuthor || '',
    platform: plat,
    platformName: platInfo.name,
    color: platInfo.color,
    textColor: platInfo.textColor,
    kind: (det && det.kind) || 'video',
    kindLabel: (det && det.kindLabel) || platforms.KIND_LABELS.video
  };
}

/** 若本机已安装 yt-dlp，补全频道/播放列表条目与真实元数据 */
async function probeWithYtdlp(app, meta, opts) {
  const ytdlpBin = app.tools.resolve('yt-dlp');
  if (!ytdlpBin) return meta;

  let cookieTmp = null;
  try {
    cookieTmp = await createTempCookieFile(app, meta.platform);
    const args = runner.buildPlaylistProbeArgs({
      url: meta.url,
      isPlaylist: meta.isPlaylist,
      playlistRange: opts.playlistRange,
      proxy: opts.proxy,
      cookieFile: cookieTmp ? cookieTmp.file : '',
      referer: meta.referer || ''
    });

    const { data } = await runner.runWithRetry(
      () => ytdlp.runJson({ exe: ytdlpBin, args, timeout: 40000 }),
      { maxRetries: 2, baseDelayMs: 1500 }
    );

    if (!data || typeof data !== 'object') return meta;

    if (Array.isArray(data.entries) && data.entries.length > 0) {
      const entries = data.entries
        .filter((e) => e && (e.url || e.webpage_url))
        .map((e, i) => normalizeYtdlpEntry(e, i, meta.platform, data.uploader || data.channel || meta.author));
      return Object.assign({}, meta, {
        title: data.title || meta.title,
        author: data.uploader || data.channel || meta.author,
        description: data.description || meta.description || `通过 yt-dlp 解析到 ${entries.length} 条内容`,
        cover: data.thumbnail || (entries[0] && entries[0].cover) || meta.cover,
        isPlaylist: true,
        entries,
        probedByYtdlp: true
      });
    }

    const formats = Array.isArray(data.formats) ? data.formats : [];
    const heights = Array.from(new Set(
      formats.map((f) => Number(f && f.height) || 0).filter((h) => h > 0)
    )).sort((a, b) => b - a);
    const subLangs = data.subtitles && typeof data.subtitles === 'object' ? Object.keys(data.subtitles) : meta.subtitles;

    return Object.assign({}, meta, {
      title: data.title || meta.title,
      author: data.uploader || data.channel || meta.author,
      description: data.description || meta.description,
      cover: data.thumbnail || meta.cover,
      duration: Number(data.duration) || meta.duration,
      availableHeights: heights,
      subtitles: subLangs,
      probedByYtdlp: true
    });
  } catch (e) {
    return meta;
  } finally {
    if (cookieTmp) cookieTmp.remove();
  }
}

async function parseSingleUrl(app, rawUrl, opts) {
  const det = platforms.detectPlatform(rawUrl);
  if (!det) {
    throw util.userError(`暂不支持该链接：${rawUrl}`);
  }

  const cookie = await resolveCookieHeader(app, det.url);
  let meta;
  try {
    meta = await platforms.precheckMetadata(det.url, {
      http: app.http,
      cookie
    });
  } catch (err) {
    // 站点头条被 Cloudflare 或地区策略拦截时保留壳信息，交由 yt-dlp 接管解析与下载
    meta = {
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
      title: `${det.info.name} ${det.kindLabel} #${det.id}`,
      author: det.channel || '',
      description: err && err.message ? `HTTP 预检回退 yt-dlp：${err.message}` : '',
      cover: '',
      duration: 0,
      directUrl: '',
      subtitles: [],
      isPlaylist: det.isPlaylist,
      entries: [],
      prechecked: false
    };
  }

  // 频道/播放列表或 HTTP 预检不完整时，优先调用 yt-dlp 补全
  if (meta.isPlaylist || !meta.prechecked || !meta.duration) {
    meta = await probeWithYtdlp(app, meta, opts);
  }

  // 频道/播放列表按用户选集范围做过滤并标记原始序号
  if (meta.isPlaylist && Array.isArray(meta.entries) && meta.entries.length > 0 && opts.playlistRange) {
    const allowed = new Set(runner.expandPlaylistRange(opts.playlistRange, meta.entries.length));
    meta.totalEntries = meta.entries.length;
    meta.entries = meta.entries.filter((e, idx) => allowed.has(e.index || idx + 1));
  }

  const key = `${meta.platform}:${meta.kind}:${meta.id}`;
  meta.key = key;
  meta.capabilities = det.info.capabilities;
  cacheItem(key, meta);

  // 同时缓存每个子条目，便于用户勾选后精准下载
  if (Array.isArray(meta.entries)) {
    for (const entry of meta.entries) {
      const entryKey = `${entry.platform || meta.platform}:entry:${entry.id}`;
      entry.key = entryKey;
      entry.platform = entry.platform || meta.platform;
      entry.platformName = entry.platformName || meta.platformName;
      entry.color = entry.color || meta.color;
      entry.textColor = entry.textColor || meta.textColor;
      entry.referer = meta.referer;
      cacheItem(entryKey, entry);
    }
  }
  return meta;
}

async function runDownloadJob(app, meta, opts, job) {
  app.requireTools(['yt-dlp', 'ffmpeg']);
  const ytdlpBin = app.tools.resolve('yt-dlp');
  const ffmpegBin = app.tools.resolve('ffmpeg');

  const quality = runner.normalizeQuality(opts.quality || app.settings.get('quality'));
  const proxy = getValidatedProxy(app, opts.proxy);
  const playlistRange = meta.isPlaylist ? getValidatedRange(app, opts.playlistRange) : '';
  const maxRetries = clamp(opts.maxRetries !== undefined ? opts.maxRetries : app.settings.get('maxRetries'), 0, 8, 3);

  const saveDir = app.settings.get('folderByPlatform')
    ? app.subDir(meta.platformName || meta.platform)
    : app.downloadDir();
  fs.mkdirSync(saveDir, { recursive: true });

  const baseName = util.sanitizeFilename(meta.title || meta.id, `${meta.platform}_${meta.id}`, 96);
  const outputTemplate = meta.isPlaylist
    ? path.join(saveDir, `${baseName}`, '%(playlist_index)03d - %(title).80B [%(id)s].%(ext)s')
    : path.join(saveDir, `${baseName}.%(ext)s`);

  if (meta.isPlaylist) {
    fs.mkdirSync(path.join(saveDir, baseName), { recursive: true });
  }

  let cookieTmp = null;
  try {
    cookieTmp = await createTempCookieFile(app, meta.platform);
    const args = runner.buildDownloadArgs({
      url: meta.url,
      quality,
      ffmpegPath: ffmpegBin,
      proxy,
      cookieFile: cookieTmp ? cookieTmp.file : '',
      referer: meta.referer || '',
      downloadSubs: !!opts.downloadSubs,
      subLangs: opts.subLangs || 'zh-Hans,zh-CN,en',
      embedSubs: !!opts.embedSubs,
      embedThumbnail: !!opts.embedThumbnail,
      isPlaylist: !!meta.isPlaylist,
      playlistRange,
      outputTemplate,
      progressArgs: ytdlp.progressArgs()
    });

    app.log('执行下载参数:', runner.sanitizeArgsForLog(args).join(' '));

    const out = await runner.runWithRetry(async (attempt) => {
      job.throwIfCanceled();
      const tracker = new ytdlp.ProgressTracker();
      const attemptHint = attempt > 1 ? `（第 ${attempt} 次重试）` : '';
      job.update({ text: `正在连接 ${meta.platformName || meta.platform}${attemptHint}…`, percent: attempt > 1 ? 1 : 2 });

      const res = await ytdlp.run({
        exe: ytdlpBin,
        args,
        signal: job.signal,
        onEvent: (ev) => {
          const prog = tracker.apply(ev);
          if (prog) {
            job.update({
              percent: Math.min(99, prog.percent),
              received: prog.received,
              total: prog.total,
              speed: prog.speed,
              text: `${prog.text}${attemptHint}`
            });
            return;
          }
          if (ev && ev.type === 'text' && ev.text) {
            const parsed = runner.parseProgressLine(ev.text);
            if (parsed.type === 'playlist-item') {
              job.update({ text: `${parsed.text}${attemptHint}` });
            } else if (parsed.type === 'stage') {
              job.update({ text: parsed.text });
            }
          }
        }
      });

      if (res.code !== 0 && !res.files.length) {
        throw ytdlp.failure(res);
      }
      return res;
    }, {
      maxRetries,
      baseDelayMs: 2500,
      maxDelayMs: 30000,
      signal: job.signal,
      onRetry: ({ attempt, maxRetries: maxR, delayMs }) => {
        const sec = Math.max(1, Math.round(delayMs / 1000));
        job.update({
          speed: 0,
          text: `触发站点限流/网络波动，${sec} 秒后自动重试（${attempt}/${maxR}）…`
        });
      }
    });

    const files = (out.files || []).map((f) => f.path).filter(Boolean);
    const mainFile = files[files.length - 1]
      || (meta.isPlaylist ? '' : path.join(saveDir, `${baseName}.${quality === 'audio' ? 'mp3' : 'mp4'}`));

    let size = 0;
    try {
      if (mainFile && fs.existsSync(mainFile)) size = fs.statSync(mainFile).size;
    } catch (e) { /* ignore */ }

    return {
      path: mainFile,
      dir: meta.isPlaylist ? path.join(saveDir, baseName) : saveDir,
      files,
      size
    };
  } finally {
    if (cookieTmp) cookieTmp.remove();
  }
}

module.exports = createApp({
  title: 'Kick与Rumble海外长视频下载器',
  page: 'ui/index.html',
  width: 1200,
  height: 790,
  minWidth: 940,
  minHeight: 620,
  tools: ['yt-dlp', 'ffmpeg'],
  hosts: [
    'kick.com',
    'rumble.com',
    'dailymotion.com',
    'dai.ly',
    'vkvideo.ru',
    'vk.com',
    'odysee.com',
    'lbry.tv',
    'bitchute.com'
  ],
  login: {
    url: 'https://kick.com/',
    importCookies: true
  },
  settings: DEFAULT_SETTINGS,

  setup(app) {
    // 校验代理与选集范围后再写入设置
    const origSet = app.fns.get('kit:settings.set');
    app.handle('kit:settings.set', async (patch) => {
      const next = Object.assign({}, patch || {});
      if (Object.prototype.hasOwnProperty.call(next, 'proxy')) {
        const norm = runner.normalizeProxy(next.proxy);
        if (norm === null) {
          throw util.userError('代理地址格式不正确，例如 http://127.0.0.1:7890 或 socks5://127.0.0.1:1080');
        }
        next.proxy = norm;
      }
      if (Object.prototype.hasOwnProperty.call(next, 'playlistRange')) {
        const normRange = runner.normalizePlaylistRange(next.playlistRange);
        if (normRange === null) {
          throw util.userError('选集范围格式不正确，请填写如 1-20 或 1,3,5-10');
        }
        next.playlistRange = normRange;
      }
      return origSet(next);
    });

    app.handle('platforms', async () => ({
      platforms: platforms.PLATFORM_LIST,
      qualities: runner.QUALITY_OPTIONS
    }));

    app.handle('detect', async (payload) => {
      const items = platforms.extractAndDetectLinks(payload && payload.text);
      return { items, count: items.length };
    });

    app.handle('parse', async (payload) => {
      const p = payload || {};
      const urls = Array.isArray(p.urls) && p.urls.length
        ? p.urls.map((u) => String(u || '').trim()).filter(Boolean)
        : platforms.extractAndDetectLinks(p.text || '').map((x) => x.rawUrl);
      if (!urls.length) {
        throw util.userError('请先粘贴至少一条 Kick / Rumble / Dailymotion / VK / Odysee / BitChute 链接');
      }
      const slice = urls.slice(0, MAX_BATCH);
      const proxy = getValidatedProxy(app, p.proxy);
      const playlistRange = getValidatedRange(app, p.playlistRange);
      const parseLimit = util.createLimiter(3);

      const results = await Promise.all(slice.map((url) => parseLimit(async () => {
        try {
          const item = await parseSingleUrl(app, url, { proxy, playlistRange });
          return { ok: true, item };
        } catch (err) {
          const det = platforms.detectPlatform(url);
          return {
            ok: false,
            url,
            platform: det ? det.platform : 'unknown',
            platformName: det ? det.info.name : '未识别',
            error: (err && err.message) || '解析失败'
          };
        }
      })));

      return {
        total: slice.length,
        succeeded: results.filter((r) => r.ok).length,
        results
      };
    });

    app.handle('download', async (payload) => {
      const p = payload || {};
      const list = Array.isArray(p.items) ? p.items : [];
      if (!list.length) {
        throw util.userError('请先解析并勾选要下载的视频或播放列表条目');
      }

      // 提前验证代理、选集范围与组件依赖
      getValidatedProxy(app, p.proxy);
      if (p.playlistRange !== undefined) getValidatedRange(app, p.playlistRange);
      app.requireTools(['yt-dlp', 'ffmpeg']);

      const limiter = getLimiter(app);
      const jobs = [];

      for (const entry of list.slice(0, MAX_BATCH)) {
        const key = entry && entry.key ? String(entry.key) : '';
        const cached = key ? state.items.get(key) : null;
        const meta = cached ? Object.assign({}, cached, entry) : entry;
        if (!meta || !meta.url) continue;

        const det = platforms.detectPlatform(meta.url);
        if (!meta.platform && det) {
          meta.platform = det.platform;
          meta.platformName = det.info.name;
          meta.referer = det.info.referer;
        }

        const jobOpts = {
          quality: entry.quality || p.quality || app.settings.get('quality'),
          proxy: p.proxy !== undefined ? p.proxy : app.settings.get('proxy'),
          playlistRange: entry.playlistRange !== undefined ? entry.playlistRange : (p.playlistRange !== undefined ? p.playlistRange : app.settings.get('playlistRange')),
          downloadSubs: p.downloadSubs !== undefined ? !!p.downloadSubs : !!app.settings.get('downloadSubs'),
          subLangs: p.subLangs !== undefined ? String(p.subLangs) : String(app.settings.get('subLangs') || 'zh-Hans,zh-CN,en'),
          embedSubs: p.embedSubs !== undefined ? !!p.embedSubs : !!app.settings.get('embedSubs'),
          embedThumbnail: p.embedThumbnail !== undefined ? !!p.embedThumbnail : !!app.settings.get('embedThumbnail'),
          maxRetries: p.maxRetries !== undefined ? p.maxRetries : app.settings.get('maxRetries')
        };

        const qualityTag = runner.normalizeQuality(jobOpts.quality).toUpperCase();
        const snap = app.jobs.start({
          title: `[${meta.platformName || meta.platform} · ${qualityTag}] ${meta.title || meta.id}`,
          kind: jobOpts.quality === 'audio' ? 'audio' : 'video',
          source: meta.platform,
          cover: meta.cover || '',
          meta: { key: meta.key, url: meta.url, platform: meta.platform }
        }, (job) => limiter(() => {
          job.throwIfCanceled();
          return runDownloadJob(app, meta, jobOpts, job);
        }));
        jobs.push(snap);
      }

      if (!jobs.length) {
        throw util.userError('没有可加入下载队列的有效任务');
      }
      return { queued: jobs.length, jobs };
    });
  },

  teardown() {
    state.items.clear();
    state.limiter = null;
  }
});
