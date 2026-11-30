// 读 B 站视频，排成给模型看的样子（docs/bilibili-links-design.md 第 5～7 节）。挑哪些视频由调用方定（src/images/look.js）。
// - 一轮最多读 maxVideos 个（按给的顺序，同一个视频只算一次）；超出的、读不到的，卡片退回卡片标题（only: 'title'），
//   文字里的链接什么都不加；
// - 先展开短链、读详情，再同时读标签、热评、弹幕和 B 站的 AI 总结（第 13 节，要登录，没配 cookie 就没有）；
//   后几样哪样失败就少哪样；
// - 一共最多等 budgetMs：到点取消没回来的请求，已经拿到的用上；不重试；
// - 读成功的在内存里记 cacheMs（最多 cacheSize 个），重启就没；
// - 日志只记个数、结果和耗时（video.looked），不记 BV 号、链接、标题、总结。
import { setTimeout as defaultSetTimeout, clearTimeout as defaultClearTimeout } from 'node:timers';
import { topDanmaku } from '../adapters/bilibili.js';
import { refKey } from './refs.js';
import { silentLogger } from '../log.js';

export const VIDEO_DEFAULTS = {
  budgetMs: 8000,
  maxVideos: 2,
  cacheMs: 60 * 60_000,
  cacheSize: 200,
  maxDescChars: 150,
  maxComments: 3,
  maxCommentChars: 60,
  maxTags: 6,
  maxDanmaku: 5,
  maxDanmakuChars: 20, // 有人刷很长的复制弹幕
  maxSummaryChars: 200, // AI 总结实测 106～161 字，截 200 只是保险
  maxOutline: 5, // 提纲只取小标题
};

function cut(text, max) {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('')}…`;
}

const oneLine = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();

function duration(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return null;
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = String(Math.floor(sec % 60)).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

function count(n) {
  if (!Number.isFinite(n) || n < 0) return null;
  if (n < 1e4) return String(n);
  const [unit, size] = n < 1e8 ? ['万', 1e4] : ['亿', 1e8];
  return `${(n / size).toFixed(1).replace(/\.0$/, '')}${unit}`;
}

// 北京时间的日期
const dateOf = (ms) => (Number.isFinite(ms) ? new Date(ms + 8 * 3_600_000).toISOString().slice(0, 10) : null);

/** 只知道卡片标题时给模型的样子。 */
export const titleOnly = (title) => ({ type: 'video', site: 'B站', title, only: 'title' });

/**
 * 读到的东西排成给模型看的样子（6.1 节）。空的项不放。
 * @param {object} video BilibiliAdapter.video() 的结果
 * @param {{page?: number, tags?: string[], comments?: Array<{text: string}>, danmaku?: Array<{text: string, count: number}>,
 *   summary?: ?{summary: string, outline: Array<{title: string}>}}} more summary 是 BilibiliAdapter.summary() 的结果
 */
export function videoForModel(video, { page, tags = [], comments = [], danmaku = [], summary = null } = {}, options = VIDEO_DEFAULTS) {
  const part = video.pages?.length > 1 && page ? video.pages[page - 1] : null;
  const desc = cut(oneLine(video.desc), options.maxDescChars);
  const out = {
    type: 'video',
    site: 'B站',
    title: oneLine(video.title),
    up: video.author ?? undefined,
    part: part ? `P${page} ${oneLine(part.part)}`.trim() : undefined,
    duration: duration(part?.durationSec ?? video.durationSec) ?? undefined,
    published: dateOf(video.publishedAt) ?? undefined,
    views: count(video.stats?.view) ?? undefined,
    summary: summary ? cut(oneLine(summary.summary), options.maxSummaryChars) || undefined : undefined,
    outline: summary ? summary.outline.map((o) => oneLine(o.title)).filter(Boolean).slice(0, options.maxOutline) : undefined,
    tags: tags.slice(0, options.maxTags),
    desc: [...desc].length >= 2 ? desc : undefined, // 空的、只有“-”的不放
    hotComments: comments.slice(0, options.maxComments).map((c) => cut(oneLine(c.text), options.maxCommentChars)).filter(Boolean),
    danmaku: danmaku.slice(0, options.maxDanmaku).map((d) => `${cut(d.text, options.maxDanmakuChars)}（${d.count}）`),
  };
  for (const [key, value] of Object.entries(out)) {
    if (value === undefined || (Array.isArray(value) && !value.length)) delete out[key];
  }
  return out;
}

const reasonOf = (error) => (error?.code ? error.code.toLowerCase() : 'error');

export class VideoLooker {
  /**
   * @param {object} options
   * @param {import('../adapters/bilibili.js').BilibiliAdapter} options.bili 进程里共用的那一个
   * @param {object} [options.logger]
   * @param {() => number} [options.now] 缓存用的时间，测试用
   * @param {{setTimeout: Function, clearTimeout: Function}} [options.timers] 测试用
   * 其余见 VIDEO_DEFAULTS。
   */
  constructor({ bili, logger = silentLogger, now = () => Date.now(), timers = { setTimeout: defaultSetTimeout, clearTimeout: defaultClearTimeout }, ...options }) {
    if (!bili) throw new TypeError('VideoLooker: bili is required');
    const given = Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined));
    this.options = { ...VIDEO_DEFAULTS, ...given };
    this.bili = bili;
    this.log = logger;
    this.now = now;
    this.timers = timers;
    this.cache = new Map(); // refKey -> { at, value }
  }

  /**
   * 读一轮要读的视频，把结果放回各自的位置。
   * @param {Array<{ref: object, title?: ?string, place: (video: object) => void}>} wanted 按优先顺序；
   *   title 是卡片标题，有它的读不到时放回 titleOnly(title)
   * @param {{signal?: AbortSignal, log?: object}} [opts] signal：外面的截止时间到了就取消
   */
  async look(wanted, { signal = null, log = this.log } = {}) {
    if (!wanted.length) return;
    const startedAt = Date.now();
    const groups = new Map(); // refKey -> { ref, wants }
    for (const want of wanted) {
      const key = refKey(want.ref);
      if (!groups.has(key)) groups.set(key, { ref: want.ref, wants: [] });
      groups.get(key).wants.push(want);
    }
    const chosen = [...groups.entries()].slice(0, this.options.maxVideos);
    const stats = { videos: groups.size, read: 0, cached: 0, summaries: 0, titleOnly: 0, overLimit: groups.size - chosen.length, failed: {} };
    const fallback = (wants) => {
      for (const want of wants) {
        if (!want.title) continue;
        want.place(titleOnly(want.title));
        stats.titleOnly += 1;
      }
    };
    for (const [, group] of [...groups.entries()].slice(this.options.maxVideos)) fallback(group.wants);

    const controller = new AbortController();
    const onOuterAbort = () => controller.abort();
    signal?.addEventListener('abort', onOuterAbort, { once: true });
    if (signal?.aborted) controller.abort();
    let timer;
    let timedOut = false;
    const expired = new Promise((resolve) => {
      timer = this.timers.setTimeout(() => {
        timedOut = true;
        controller.abort();
        resolve();
      }, this.options.budgetMs);
    });
    const results = new Map(); // refKey -> { ok, video?, reason? }
    const partial = new Map(); // refKey -> 只读到详情时的样子：到点时标签、热评、弹幕还没回来，就先用这个
    const work = Promise.all(chosen.map(async ([key, group]) => {
      const cached = this._cached(key);
      if (cached) {
        results.set(key, { ok: true, video: cached, cached: true });
        return;
      }
      const result = await this._read(group.ref, controller.signal, (video) => partial.set(key, video));
      if (controller.signal.aborted) return; // 到点以后才回来的不用
      results.set(key, result);
      if (result.ok) this._remember(key, result.video);
    }));
    try {
      await Promise.race([work, expired, new Promise((resolve) => controller.signal.addEventListener('abort', resolve, { once: true }))]);
    } catch (error) {
      log.error('video.failed', { msg: '读 B 站视频时出现意外错误，这一轮按没读处理', error });
    } finally {
      this.timers.clearTimeout(timer);
      signal?.removeEventListener('abort', onOuterAbort);
      controller.abort(); // 还没回来的请求不要了
      work.catch(() => {});
    }

    for (const [key, group] of chosen) {
      const result = results.get(key) ?? (partial.has(key) ? { ok: true, video: partial.get(key) } : { ok: false, reason: 'timeout' });
      if (result.ok) {
        stats.read += 1;
        if (result.cached) stats.cached += 1;
        if (result.video.summary) stats.summaries += 1;
        for (const want of group.wants) want.place(result.video);
        continue;
      }
      stats.failed[result.reason] = (stats.failed[result.reason] ?? 0) + 1;
      fallback(group.wants);
    }
    log.info('video.looked', {
      videos: stats.videos, read: stats.read || undefined, cached: stats.cached || undefined, summaries: stats.summaries || undefined,
      titleOnly: stats.titleOnly || undefined, overLimit: stats.overLimit || undefined,
      failed: Object.keys(stats.failed).length ? stats.failed : undefined, timedOut: timedOut || undefined,
      ms: Date.now() - startedAt,
    });
  }

  // 读一个视频：短链 → 详情 → 标签、热评、弹幕。返回 { ok: true, video } 或 { ok: false, reason }。
  async _read(ref, signal, onDetail = () => {}) {
    let target = ref;
    try {
      if (ref.shortUrl) {
        const resolved = await this.bili.resolveShortLink(ref.shortUrl, { signal });
        if (resolved.kind !== 'video') return { ok: false, reason: 'not_video' };
        target = resolved;
      }
      const video = await this.bili.video({ bvid: target.bvid, aid: target.aid, signal });
      const page = video.pages[(target.page ?? 1) - 1] ? target.page : undefined;
      const cid = page ? video.pages[page - 1].cid : video.cid;
      onDetail(videoForModel(video, { page }, this.options));
      const hasCid = Number.isSafeInteger(cid);
      const [tags, comments, danmaku, summary] = await Promise.allSettled([
        this.bili.tags({ bvid: video.bvid, signal }),
        this.bili.hotComments({ aid: video.aid, limit: this.options.maxComments, signal }),
        hasCid ? this.bili.danmaku({ cid, signal }) : Promise.resolve([]),
        hasCid ? this.bili.summary({ bvid: video.bvid, cid, upMid: video.authorMid, signal }) : Promise.resolve(null),
      ]);
      const value = (settled, empty = []) => (settled.status === 'fulfilled' ? settled.value : empty);
      return {
        ok: true,
        video: videoForModel(video, {
          page, tags: value(tags), comments: value(comments),
          danmaku: topDanmaku(value(danmaku), { limit: this.options.maxDanmaku }),
          summary: value(summary, null),
        }, this.options),
      };
    } catch (error) {
      return { ok: false, reason: reasonOf(error) };
    }
  }

  _cached(key) {
    const entry = this.cache.get(key);
    if (!entry) return null;
    if (this.now() - entry.at > this.options.cacheMs) {
      this.cache.delete(key);
      return null;
    }
    return entry.value;
  }

  _remember(key, value) {
    this.cache.delete(key);
    this.cache.set(key, { at: this.now(), value });
    while (this.cache.size > this.options.cacheSize) this.cache.delete(this.cache.keys().next().value);
  }
}
