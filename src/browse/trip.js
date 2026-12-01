// 逛一次 B 站（docs/bilibili-browse-design.md 第 2、3、5 节）：取候选、筛、问 flash、审、写见闻、挪心情。
// - 候选：爱看的分区里随机挑一个读排行，加上全站热门；两边各打乱，轮流取。
// - 看过的（7 天内）、碰到“不看”词的跳过；flash 说不记的也算看过。
// - 每条读：详情 → 同时读标签、热评、弹幕、B 站的 AI 总结；没有总结才读字幕（两样讲的是同一件事，少一个请求）。
//   总结、字幕要登录（BILIBILI_COOKIE），没配就都没有，照旧看标题、简介、评论。
// - 被风控（BLOCKED）这一次收工；视频看不了、网络错误跳过这一条；标签、热评、弹幕、总结、字幕失败只少这一项。
// - 今天的花费过了上限的 80% 不逛；逛到一半碰上上限也收工。
// - 热评、弹幕、总结、字幕只在这一下交给 flash，不存；日志只记数量和原因。
// - 按真人的节奏看（防风控）：划列表、点开之前随机停几秒到几十秒；点开一条就大约“看”它的时长（打个随机折扣，
//   有头有尾），再看下一条。逛 3 条要十几、二十分钟。关机时 stop()：停在哪儿算哪儿，这一段不补。
import { setTimeout as wait } from 'node:timers/promises';
import { topDanmaku } from '../adapters/bilibili.js';
import { silentLogger } from '../log.js';
import { moodDay } from '../mood/mood.js';
import { browsePrompt, buildMaterial, checkNote } from './prompt.js';

export const TRIP_DEFAULTS = {
  listSize: 20, // 每个来源拿几条候选
  pickPauseMs: [3_000, 40_000], // 划列表、点开之前随机停这么久
  watchShare: [0.3, 1], // 一条视频“看”它时长的几成（真人常看一半就划走）
  watchMs: [15_000, 600_000], // 每条至少停 15 秒，最多 10 分钟
  budgetRatio: 0.8, // 今天花费过了上限的这个比例就不逛
  maxOutputTokens: 300,
  danmakuTop: 8, // 弹幕里刷得最多的给几句
};
export const BROWSE_CONVERSATION = 'browse:bilibili'; // 记账、挪心情时用的“会话”

const blocked = (error) => error?.code === 'BLOCKED';
class Blocked extends Error {}
class Stopped extends Error {}

// 不挡住关机：stop() 时提前醒。计时器要拖住进程（不能 unref），不然 naiwa browse now 在第一次停顿时就直接退出了。
const sleepFor = (ms, signal) => wait(ms, undefined, { signal }).catch(() => {});
const between = ([low, high], random) => low + random() * (high - low);


function shuffle(list, random) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

// 两个列表轮流取，去重。
function interleave(lists) {
  const out = [];
  const seen = new Set();
  for (let i = 0; lists.some((l) => i < l.length); i += 1) {
    for (const list of lists) {
      const item = list[i];
      if (item && !seen.has(item.id)) {
        seen.add(item.id);
        out.push(item);
      }
    }
  }
  return out;
}

export class BrowseTrip {
  /**
   * @param {object} opts
   * @param {import('../adapters/bilibili.js').BilibiliAdapter} opts.adapter 进程里共用的那一个（bin/fish-bot.mjs 建的）
   * @param {{chat: Function}} opts.brain flash（见 src/model/brain.js）
   * @param {import('./notes.js').BrowseStore} opts.store
   * @param {ReturnType<import('./config.js').loadBrowseConfig>} opts.config
   * @param {import('../mood/mood.js').Mood} [opts.mood] 不传就不挪心情
   * @param {import('../model/usage-ledger.js').ModelUsageLedger} [opts.ledger] 和 dailyBudgetCny 一起用来判断“快到上限了”
   */
  constructor({ adapter, brain, store, config, mood = null, ledger = null, dailyBudgetCny = 0,
    logger = silentLogger, now = () => new Date(), random = Math.random,
    sleep = sleepFor, ...options } = {}) {
    if (!adapter || !brain || !store || !config) throw new Error('BrowseTrip 需要 adapter、brain、store、config');
    Object.assign(this, { adapter, brain, store, config, mood, ledger, log: logger, now, random, sleep });
    this.budget = typeof dailyBudgetCny === 'function' ? dailyBudgetCny : () => dailyBudgetCny;
    const given = Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined));
    this.options = { ...TRIP_DEFAULTS, ...given };
    this.stopping = new AbortController();
  }

  // 关机时调：正在等的马上醒，逛到这儿就收工（outcome 为 'stopped'）。
  stop() {
    this.stopping.abort();
  }

  // 拿不到就用 fallback；被风控、叫停不吞，往外抛。
  async _soft(promise, fallback, onError) {
    try {
      return await promise;
    } catch (error) {
      if (blocked(error)) throw new Blocked();
      if (this.stopping.signal.aborted) throw new Stopped();
      onError?.(error);
      return fallback;
    }
  }

  async _pause(ms) {
    if (this.stopping.signal.aborted) throw new Stopped();
    await this.sleep(Math.round(ms), this.stopping.signal);
    if (this.stopping.signal.aborted) throw new Stopped();
  }

  // 点开一条以后停多久：时长 × 随机几成，夹在最少、最多之间。不知道时长就按最少。
  _watchMs(durationSec) {
    const [least, most] = this.options.watchMs;
    const ms = (Number(durationSec) || 0) * 1000 * between(this.options.watchShare, this.random);
    return Math.min(most, Math.max(least, ms));
  }

  /**
   * 逛一次。slot 是今天第几段（null 是手动逛，不占段）；同一段已经逛过就不逛（outcome 为 'taken'）。
   * @returns {Promise<{outcome: 'ok'|'budget'|'blocked'|'stopped'|'failed'|'taken', looked?: number, written?: number, dropped?: object}>}
   */
  async run({ slot = null, count = 3 } = {}) {
    const day = moodDay(this.now().getTime());
    const tripId = await this.store.startTrip(day, slot);
    if (tripId === null) return { outcome: 'taken' };
    const state = { looked: [], written: 0, dropped: {}, summaries: 0, subtitles: 0 };
    let outcome = 'ok';
    try {
      outcome = await this._nearBudget() ? 'budget' : await this._browse(day, count, state);
    } catch (error) {
      if (error instanceof Blocked) outcome = 'blocked';
      else if (error instanceof Stopped) outcome = 'stopped';
      else {
        outcome = 'failed';
        this.log.error('browse.trip_failed', { msg: '逛 B 站出错', error });
      }
    }
    await this.store.finishTrip(tripId, { outcome, looked: state.looked, written: state.written });
    const result = { outcome, looked: state.looked.length, written: state.written, dropped: state.dropped, summaries: state.summaries, subtitles: state.subtitles };
    this.log.info('browse.trip_done', { slot: slot ?? undefined, ...result, dropped: Object.keys(state.dropped).length ? state.dropped : undefined });
    return result;
  }

  async _nearBudget() {
    const budget = Number(this.budget());
    if (!this.ledger || !(budget > 0)) return false;
    const { costCny } = await this.ledger.day(this.now());
    return costCny >= budget * this.options.budgetRatio;
  }

  async _candidates() {
    const { regions, avoid } = this.config;
    const region = regions.length ? regions[Math.floor(this.random() * regions.length)] : null;
    const signal = this.stopping.signal;
    const warn = (what) => (error) => this.log.warn('browse.list_failed', { msg: `读${what}失败`, region: region ?? undefined, code: error?.code });
    const [byRegion, popular] = await Promise.all([
      region ? this._soft(this.adapter.regionRanking(region, { limit: this.options.listSize, signal }), [], warn('分区排行')) : [],
      this._soft(this.adapter.popular({ ps: this.options.listSize, signal }), [], warn('热门')),
    ]);
    const seen = await this.store.seenVideos();
    const ok = (v) => v?.bvid && !seen.has(v.id) && !mentionsAny([v.title, v.region], avoid);
    return interleave([
      shuffle(byRegion.filter(ok), this.random).map((v) => ({ ...v, source: `region:${region}` })),
      shuffle(popular.filter(ok), this.random).map((v) => ({ ...v, source: 'popular' })),
    ]);
  }

  async _browse(day, count, state) {
    const drop = (reason) => { state.dropped[reason] = (state.dropped[reason] ?? 0) + 1; };
    const pick = () => between(this.options.pickPauseMs, this.random);
    await this._pause(pick()); // 划一会儿列表
    let watched = 0;
    state.watchMs = 0; // 上一条“看”多久：到点开下一条之前才等，看完最后一条不用等
    for (const candidate of await this._candidates()) {
      if (watched >= count) break;
      await this._pause(state.watchMs + pick());
      state.watchMs = 0;
      const r = await this._watch(candidate, day, state);
      if (r === 'budget') return 'budget';
      if (r === 'unavailable') continue; // 视频看不了：换下一条，不算看过一条
      watched += 1;
      if (r !== 'written') drop(r);
    }
    return 'ok';
  }

  // 看一条。返回 'written'、'unavailable'、'budget'，或者没记下的原因。
  async _watch(candidate, day, state) {
    const signal = this.stopping.signal;
    const { bvid } = candidate;
    const video = await this._soft(this.adapter.video({ bvid, signal }), null,
      (error) => this.log.info('browse.video_unavailable', { code: error?.code }));
    if (!video) return 'unavailable';
    const cid = Number.isSafeInteger(video.cid) ? video.cid : null;
    const [tags, comments, danmaku, summary] = await Promise.all([
      this._soft(this.adapter.tags({ bvid, signal }), []),
      Number.isSafeInteger(video.aid) ? this._soft(this.adapter.hotComments({ aid: video.aid, limit: 3, signal }), []) : [],
      cid ? this._soft(this.adapter.danmaku({ cid, signal }), []) : [],
      cid ? this._soft(this.adapter.summary({ bvid, cid, upMid: video.authorMid ?? undefined, signal }), null) : null,
    ]);
    const subtitle = cid && !summary ? await this._soft(this.adapter.subtitle({ bvid, cid, signal }), null) : null;
    if (summary) state.summaries += 1;
    if (subtitle) state.subtitles += 1;
    state.looked.push(candidate.id);
    state.watchMs = this._watchMs(video.durationSec ?? candidate.durationSec);
    if (mentionsAny(tags, this.config.avoid)) return 'avoid';
    const top = topDanmaku(danmaku, { limit: this.options.danmakuTop });
    const material = buildMaterial(
      { title: video.title || candidate.title, author: video.author ?? candidate.author, region: video.region ?? candidate.region, desc: video.desc },
      { tags, comments, danmaku: top, summary, subtitle },
    );
    let output;
    try {
      output = await this.brain.chat([
        { role: 'system', content: browsePrompt(this.config.taste, this.config.avoid) },
        { role: 'user', content: material },
      ], { conversationKey: BROWSE_CONVERSATION, webSearch: false, maxOutputTokens: this.options.maxOutputTokens, signal });
    } catch (error) {
      if (error?.code === 'BUDGET_EXCEEDED') return 'budget';
      if (signal.aborted) throw new Stopped();
      this.log.warn('browse.model_failed', { msg: 'flash 没看成这一条', code: error?.code });
      return 'model_failed';
    }
    const checked = checkNote(output, [...comments.map((c) => c.text), ...top.map((d) => d.text)]);
    if (!checked.ok) return checked.reason;
    const note = await this.store.write({
      videoKey: candidate.id, url: video.url ?? candidate.url, title: video.title || candidate.title,
      upName: video.author ?? candidate.author ?? null, source: candidate.source, day, ...checked.note,
    });
    state.written += 1;
    await this._feel(note, day);
    return 'written';
  }

  // 好笑或讨厌的：心情往那边垫一下，一天最多一次（第 5 节）。出错不影响逛。
  async _feel(note, day) {
    if (!this.mood || note.mood === '无') return;
    try {
      if (await this.store.moodCountedOn(day)) return;
      const result = await this.mood.nudge(note.mood === '好笑' ? 1 : -1, { personKey: BROWSE_CONVERSATION, conversationKey: BROWSE_CONVERSATION });
      if (result.counted) await this.store.markMoodCounted(note.id);
      this.log.info('browse.mood', { direction: note.mood === '好笑' ? 1 : -1, counted: result.counted, reason: result.reason });
    } catch (error) {
      this.log.warn('browse.mood_failed', { msg: '挪心情失败，不影响逛', error });
    }
  }
}

function mentionsAny(texts, words) {
  const all = texts.filter(Boolean).join(' ');
  return words.some((w) => all.includes(w));
}
