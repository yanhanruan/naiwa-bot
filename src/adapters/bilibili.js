// B 站读取层（docs/bilibili-links-design.md 第 8 节）。奶蛙“看懂 B 站视频链接”和“自己逛 B 站”共用，只管拿数据、整理字段，
// 不含奶蛙自己的规则（读不读、读几个、怎么给模型，都在调用方）。
// - 只读，不写评论、不点赞。只有 AI 总结和字幕带小号的登录 cookie（第 13 节），其余都匿名（只带领来的 buvid）；
//   cookie 不进日志、报错和输出；
// - 要 wbi 签名的接口（总结、字幕）才签名，密钥从 nav 取、缓存几小时；
// - 整个进程只建一个实例：被风控（412、-352、-412）以后停 blockMs，这段时间所有调用直接抛 BLOCKED、不发请求；
//   同一时间最多 maxConcurrent 个请求。两边共用一个实例，熔断和限流才共享；
// - 评论只留文字、点赞数和时间，弹幕只留文字和出现的秒数：评论人的名字、账号，弹幕里的用户哈希都不留；
// - 网址里的分享参数（share_source、bbid、ts……）不要，只留视频号和分 P。

import { randomUUID, createHash } from 'node:crypto';

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

// 主分区的排行（/x/web-interface/ranking/v2?rid=编号）。2026-11-30 不登录实测能用。番剧、电影这些是另一套接口，不在这里。
export const REGIONS = Object.freeze({
  全站: 0, 动画: 1, 音乐: 3, 舞蹈: 129, 游戏: 4, 知识: 36, 科技: 188, 运动: 234, 汽车: 223,
  生活: 160, 美食: 211, 动物圈: 217, 鬼畜: 119, 时尚: 155, 娱乐: 5, 影视: 181,
});

const BLOCKED_CODES = new Set([-352, -412]); // 风控
const NOT_FOUND_CODES = new Set([-404, 62002, 62004, 62012]); // 不存在、不可见、审核中、仅自己可见
const CLOSED_CODES = new Set([12002]); // 评论区已关闭
const SHORT_HOSTS = new Set(['b23.tv', 'www.b23.tv', 'bili2233.cn', 'www.bili2233.cn']);
const MAX_REDIRECTS = 3;
const NOT_LOGGED_IN = -101;
const WBI_KEY_MS = 4 * 3_600_000; // wbi 密钥缓存多久（B 站大约每天换）
const RESIGN_CODES = new Set([-403, -352]); // 签名请求回这两个：重取密钥再发一次
// wbi 签名的换位表（B 站网页里固定的一串）
const WBI_MIX = [46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39,
  12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36,
  20, 34, 44, 52];
const SUBTITLE_HOST = /(^|\.)hdslb\.com$|(^|\.)bilibili\.com$/; // 字幕正文只从这些地方取

export class BilibiliError extends Error {
  /**
   * @param {'NOT_FOUND'|'BLOCKED'|'CLOSED'|'LOGIN'|'BAD_INPUT'|'TIMEOUT'|'ABORTED'|'NETWORK'|'HTTP'|'API'} code
   * @param {string} message
   * @param {{apiCode?: number, status?: number, retryAt?: number}} [details]
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'BilibiliError';
    this.code = code;
    Object.assign(this, details);
  }
}

// buvid3 领不到时自己编一个，样子和真的一样（UUID + 5 位数字 + infoc）。
function makeBuvid() {
  return `${randomUUID().toUpperCase()}${String(Math.floor(Math.random() * 1e5)).padStart(5, '0')}infoc`;
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'" };
function decodeEntities(s) {
  return s.replace(/&(amp|lt|gt|quot|apos|#39);/g, (_, name) => ENTITIES[name])
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));
}

function stripHtml(s) {
  return decodeEntities(String(s ?? '').replace(/<[^>]+>/g, ''));
}

// 时长：数字（秒），或搜索结果里的“16:23”“1:02:03”。
function durationOf(value) {
  if (Number.isFinite(value)) return value;
  if (typeof value !== 'string' || !/^\d+(:\d+){1,2}$/.test(value)) return null;
  return value.split(':').reduce((total, part) => total * 60 + Number(part), 0);
}

const numberOr = (value, fallback) => (Number.isFinite(Number(value)) && value !== null && value !== '' ? Number(value) : fallback);

/**
 * 视频列表的一项（8.2 节）。兼容热门、分区排行、搜索、视频详情几种返回结构。
 * @returns {{id: string, platform: 'bilibili', kind: 'content.video', bvid: ?string, aid: ?number, title: string,
 *   author: ?string, authorMid: ?number, region: ?string, durationSec: ?number, url: ?string,
 *   stats: {view: number, like: number, danmaku: number, reply: number}, publishedAt: ?number}}
 */
export function normalizeVideo(v) {
  const bvid = v.bvid ?? null;
  const aid = numberOr(v.aid ?? v.id, null);
  return {
    id: bvid ? `bilibili:video:${bvid}` : `bilibili:video:${aid}`,
    platform: 'bilibili',
    kind: 'content.video',
    bvid,
    aid,
    title: stripHtml(v.title),
    author: v.author ?? v.owner?.name ?? null,
    authorMid: numberOr(v.owner?.mid ?? v.mid, null),
    region: v.tname || v.typename || null,
    durationSec: durationOf(v.duration),
    url: bvid ? `https://www.bilibili.com/video/${bvid}` : null,
    stats: {
      view: numberOr(v.play ?? v.stat?.view, 0),
      like: numberOr(v.like ?? v.stat?.like, 0),
      danmaku: numberOr(v.video_review ?? v.stat?.danmaku, 0),
      reply: numberOr(v.review ?? v.stat?.reply, 0),
    },
    publishedAt: v.pubdate ? Number(v.pubdate) * 1000 : null,
  };
}

// BV 号：BV1 后面 9 位（不含 0、I、O、l）。
const BV = 'BV1[1-9A-HJ-NP-Za-km-z]{9}';
const LONG_LINK = new RegExp(`(?:https?://)?(?:www\\.|m\\.)?bilibili\\.com/video/(${BV}|av\\d+)[^\\s"'<>\\]]*`, 'g');
const SHORT_LINK = /(?:https?:\/\/)?(?:www\.)?(?:b23\.tv|bili2233\.cn)\/([0-9A-Za-z]{4,16})(?![0-9A-Za-z])/g;
const LONE_BV = new RegExp(`(?<![0-9A-Za-z])(${BV})(?![0-9A-Za-z])`, 'g');

function pageOf(link) {
  const page = Number(/[?&]p=(\d+)/.exec(link)?.[1]);
  return Number.isSafeInteger(page) && page > 1 ? page : undefined;
}

function idRef(id) {
  return id.startsWith('BV') ? { bvid: id } : { aid: Number(id.slice(2)) };
}

/**
 * 从一段文字里认出 B 站视频（3.2 节）：视频网址、b23 短链、单独的 BV 号。单独的“av123”不认。按出现的先后，去重。
 * 也可以传卡片的 JSON 原文。
 * @param {string} text
 * @returns {Array<{bvid?: string, aid?: number, page?: number, shortUrl?: string}>}
 */
export function parseVideoRefs(text) {
  const input = String(text ?? '').replace(/\\\//g, '/'); // 卡片 JSON 里的“https:\/\/”
  const found = []; // [位置, ref]
  const taken = []; // 已经认过的网址范围，里面的 BV 号不再单独算
  for (const match of input.matchAll(LONG_LINK)) {
    const ref = idRef(match[1]);
    const page = pageOf(match[0]);
    found.push([match.index, page ? { ...ref, page } : ref]);
    taken.push([match.index, match.index + match[0].length]);
  }
  for (const match of input.matchAll(SHORT_LINK)) {
    const code = match[1];
    found.push([match.index, new RegExp(`^${BV}$`).test(code) ? { bvid: code } : { shortUrl: `https://b23.tv/${code}` }]);
    taken.push([match.index, match.index + match[0].length]);
  }
  for (const match of input.matchAll(LONE_BV)) {
    if (taken.some(([from, to]) => match.index >= from && match.index < to)) continue;
    found.push([match.index, { bvid: match[1] }]);
  }
  const seen = new Set();
  return found.sort((a, b) => a[0] - b[0]).map(([, ref]) => ref).filter((ref) => {
    const key = `${ref.bvid ?? ref.aid ?? ref.shortUrl}#${ref.page ?? 1}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// 弹幕归一：去掉空白和末尾标点，连着重复 4 次以上的字压成 3 个，英文字母小写。整条都是标点的（“？？？”）保留。
function danmakuKey(text) {
  const plain = text.replace(/\s+/g, '').toLowerCase().replace(/(.)\1{3,}/gu, '$1$1$1');
  const trimmed = plain.replace(/[。.，,！!？?~～…、]+$/u, '');
  return trimmed || plain;
}

/**
 * 弹幕里出现最多的说法（第 5 节）。
 * @param {Array<{text: string}>} list danmaku() 的结果
 * @returns {Array<{text: string, count: number}>} 出现至少 minCount 次的前 limit 个，多的在前
 */
export function topDanmaku(list, { limit = 5, minCount = 3 } = {}) {
  const counts = new Map();
  for (const { text } of list ?? []) {
    const key = danmakuKey(String(text ?? ''));
    if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts].filter(([, count]) => count >= minCount)
    .sort((a, b) => b[1] - a[1]) // 稳定排序：一样多的，先出现的在前
    .slice(0, limit)
    .map(([text, count]) => ({ text, count }));
}

/**
 * .env 里的 BILIBILI_COOKIE：去掉两头的空白和引号；有换行、控制字符的直接拒绝（报错里不带值）。空的返回 ''。
 * @returns {string}
 */
export function loginCookieFrom(raw) {
  let value = String(raw ?? '').trim();
  if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0]) value = value.slice(1, -1).trim();
  if (!value) return '';
  if (/[\u0000-\u001f\u007f]/.test(value) || !value.includes('=')) {
    throw new BilibiliError('BAD_INPUT', 'BILIBILI_COOKIE 格式不对，应该像 SESSDATA=…（这里不显示内容）');
  }
  return value;
}

// wbi 签名：参数按名字排好，去掉 !'()*，加上 wts（秒），再用密钥算 md5（w_rid）。
export function wbiSign(params, mixinKey, nowMs = Date.now()) {
  const all = { ...params, wts: Math.floor(nowMs / 1000) };
  const query = Object.keys(all).sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(all[k]).replace(/[!'()*]/g, ''))}`)
    .join('&');
  return `${query}&w_rid=${createHash('md5').update(query + mixinKey).digest('hex')}`;
}

// nav 里 wbi_img 的两个地址 → 签名用的密钥
function mixinKeyOf(wbiImg) {
  const name = (url) => String(url ?? '').split('/').pop().split('.')[0];
  const raw = name(wbiImg?.img_url) + name(wbiImg?.sub_url);
  if (raw.length < 64) return null;
  return WBI_MIX.map((i) => raw[i]).join('').slice(0, 32);
}

function parseDanmakuXml(xml) {
  const out = [];
  for (const match of String(xml).matchAll(/<d p="([^"]*)">([^<]*)<\/d>/g)) {
    const atSec = Number(match[1].split(',')[0]); // p 的第一项是出现的秒数；后面有一项是用户哈希，不留
    const text = decodeEntities(match[2]).trim();
    if (text) out.push({ text, atSec: Number.isFinite(atSec) ? atSec : 0 });
  }
  return out;
}

export class BilibiliAdapter {
  /**
   * @param {object} [options]
   * @param {string} [options.baseUrl]
   * @param {object} [options.headers] 额外的请求头；带了 Cookie 就不去领 buvid
   * @param {typeof fetch} [options.fetch] 测试用
   * @param {() => number} [options.now] 测试用
   * @param {number} [options.timeoutMs] 每个请求最多等多久
   * @param {number} [options.blockMs] 被风控以后停多久
   * @param {number} [options.maxConcurrent] 同一时间最多几个请求
   * @param {(info: {retryAt: number, reason: string}) => void} [options.onBlocked] 被风控时调一次，给调用方记日志
   * @param {string} [options.loginCookie] 小号的登录 cookie（BILIBILI_COOKIE），只在总结、字幕上带；没配就不拿这两样
   * @param {(info: {ok: boolean}) => void} [options.onLogin] 登录状态变了（第一次知道、失效、又好了）调一次
   */
  constructor({
    baseUrl = 'https://api.bilibili.com', headers = {}, fetch: fetchImpl = globalThis.fetch, now = () => Date.now(),
    timeoutMs = 5000, blockMs = 10 * 60_000, maxConcurrent = 3, onBlocked = () => {}, loginCookie = '', onLogin = () => {},
  } = {}) {
    this.baseUrl = baseUrl;
    this.headers = { 'User-Agent': UA, Referer: 'https://www.bilibili.com/', ...headers };
    this.fetch = fetchImpl;
    this.now = now;
    this.timeoutMs = timeoutMs;
    this.blockMs = blockMs;
    this.maxConcurrent = maxConcurrent;
    this.onBlocked = onBlocked;
    this.blockedUntil = 0;
    this.active = 0;
    this.waiting = [];
    this.cookie = headers.Cookie ? Promise.resolve(headers.Cookie) : null;
    this.loginCookie = loginCookieFrom(loginCookie);
    this.onLogin = onLogin;
    this.loginOk = null; // 不知道 / true / false
    this.wbi = null; // { key: Promise<string>, at }
  }

  /** 配没配登录 cookie。 */
  get hasLogin() {
    return Boolean(this.loginCookie);
  }

  _noteLogin(ok) {
    if (this.loginOk === ok) return;
    this.loginOk = ok;
    try {
      this.onLogin({ ok });
    } catch {
      // 记状态出错不影响
    }
  }

  // 第一次用时领一个真的 buvid3/buvid4（第 5 节）：没有像样的 buvid 最容易被风控。领不到就自己编一个。
  _cookie() {
    this.cookie ??= (async () => {
      try {
        const res = await this.fetch(`${this.baseUrl}/x/frontend/finger/spi`, {
          headers: this.headers, signal: AbortSignal.timeout(this.timeoutMs),
        });
        const body = await res.json();
        if (body?.code === 0 && body.data?.b_3) return `buvid3=${body.data.b_3}; buvid4=${body.data.b_4 ?? ''}`;
      } catch {
        // 领不到：用编的
      }
      return `buvid3=${makeBuvid()}; buvid4=0`;
    })();
    return this.cookie;
  }

  _block(reason) {
    this.blockedUntil = this.now() + this.blockMs;
    try {
      this.onBlocked({ retryAt: this.blockedUntil, reason });
    } catch {
      // 记日志出错不影响
    }
    return new BilibiliError('BLOCKED', `bilibili blocked (${reason})`, { retryAt: this.blockedUntil });
  }

  async _slot(run) {
    while (this.active >= this.maxConcurrent) await new Promise((resolve) => this.waiting.push(resolve));
    this.active += 1;
    try {
      return await run();
    } finally {
      this.active -= 1;
      this.waiting.shift()?.();
    }
  }

  // 发一个请求：熔断、限流、超时、取消、412 都在这里。返回 Response。
  // auth：'anon' 只带领来的 buvid（默认）；'login' 再带登录 cookie；'none' 什么 cookie 都不带（字幕正文在别的域名上）。
  async _request(url, { signal = null, redirect = 'follow', auth = 'anon' } = {}) {
    if (this.now() < this.blockedUntil) {
      throw new BilibiliError('BLOCKED', 'bilibili blocked, waiting', { retryAt: this.blockedUntil });
    }
    if (signal?.aborted) throw new BilibiliError('ABORTED', 'bilibili request aborted');
    const headers = { ...this.headers };
    if (auth !== 'none') headers.Cookie = await this._cookie();
    if (auth === 'login') headers.Cookie = `${headers.Cookie}; ${this.loginCookie}`;
    return this._slot(async () => {
      if (this.now() < this.blockedUntil) {
        throw new BilibiliError('BLOCKED', 'bilibili blocked, waiting', { retryAt: this.blockedUntil });
      }
      if (signal?.aborted) throw new BilibiliError('ABORTED', 'bilibili request aborted'); // 排队的时候被取消
      const timeout = AbortSignal.timeout(this.timeoutMs);
      let res;
      try {
        res = await this.fetch(url, { headers, redirect, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      } catch (error) {
        if (signal?.aborted) throw new BilibiliError('ABORTED', 'bilibili request aborted');
        if (timeout.aborted) throw new BilibiliError('TIMEOUT', 'bilibili request timed out');
        throw new BilibiliError('NETWORK', `bilibili network error: ${error.message}`);
      }
      if (res.status === 412) throw this._block('http 412');
      return res;
    });
  }

  // 发请求，返回 JSON 原样（不看 code）。query 是拼好的查询串或参数对象。
  async _json(path, query = {}, { signal, auth } = {}) {
    const qs = typeof query === 'string' ? query : new URLSearchParams(query).toString();
    const res = await this._request(`${this.baseUrl}${path}${qs ? `?${qs}` : ''}`, { signal, auth });
    if (!res.ok) throw new BilibiliError('HTTP', `bilibili http ${res.status}`, { status: res.status });
    try {
      return await res.json();
    } catch {
      throw new BilibiliError('API', 'bilibili returned non-JSON');
    }
  }

  // 看 code：0 返回 data，其余换成 BilibiliError。
  _data(body, { auth } = {}) {
    const code = body?.code;
    if (auth === 'login') {
      if (code === NOT_LOGGED_IN) this._noteLogin(false);
      else if (code === 0) this._noteLogin(true);
    }
    if (code === 0) return body.data;
    if (BLOCKED_CODES.has(code)) throw this._block(`code ${code}`);
    if (code === NOT_LOGGED_IN) throw new BilibiliError('LOGIN', 'bilibili not logged in', { apiCode: code });
    const kind = NOT_FOUND_CODES.has(code) ? 'NOT_FOUND' : CLOSED_CODES.has(code) ? 'CLOSED' : 'API';
    throw new BilibiliError(kind, `bilibili api code ${code}: ${body?.message ?? ''}`, { apiCode: code });
  }

  async _get(path, params = {}, { signal } = {}) {
    return this._data(await this._json(path, params, { signal }));
  }

  // wbi 签名用的密钥：匿名问 nav（没登录也给 wbi_img），缓存 WBI_KEY_MS。fresh：签名被拒以后重取。
  async _wbiKey({ signal, fresh = false } = {}) {
    if (fresh || !this.wbi || this.now() - this.wbi.at > WBI_KEY_MS) {
      const key = this._json('/x/web-interface/nav', {}, { signal }).then((body) => {
        const k = mixinKeyOf(body?.data?.wbi_img);
        if (!k) throw new BilibiliError('API', 'bilibili nav has no wbi keys', { apiCode: body?.code });
        return k;
      });
      this.wbi = { key, at: this.now() };
      key.catch(() => { if (this.wbi?.key === key) this.wbi = null; }); // 取失败了下次重取
    }
    return this.wbi.key;
  }

  // 要 wbi 签名的请求：回 -403/-352 时重取密钥再发一次，还不行才按 _data 处理（-352 照旧算风控）。
  async _signedGet(path, params, { signal, auth } = {}) {
    let body = await this._json(path, wbiSign(params, await this._wbiKey({ signal }), this.now()), { signal, auth });
    if (RESIGN_CODES.has(body?.code)) {
      body = await this._json(path, wbiSign(params, await this._wbiKey({ signal, fresh: true }), this.now()), { signal, auth });
    }
    return this._data(body, { auth });
  }

  /**
   * 展开 b23 短链：不自动跳转，只读跳转地址，最多 3 次。
   * @returns {Promise<{kind: 'video', bvid?: string, aid?: number, page?: number} | {kind: 'other', host: string}>}
   */
  async resolveShortLink(url, { signal } = {}) {
    let current;
    try {
      current = new URL(url);
    } catch {
      throw new BilibiliError('BAD_INPUT', 'not a URL');
    }
    if (!SHORT_HOSTS.has(current.host)) throw new BilibiliError('BAD_INPUT', 'not a bilibili short link');
    for (let hop = 0; hop < MAX_REDIRECTS; hop += 1) {
      const res = await this._request(current.href, { signal, redirect: 'manual' });
      const location = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
      await res.body?.cancel().catch(() => {});
      if (!location) throw new BilibiliError('NOT_FOUND', `short link not found (http ${res.status})`, { status: res.status });
      try {
        current = new URL(location, current);
      } catch {
        return { kind: 'other', host: '' };
      }
      if (SHORT_HOSTS.has(current.host)) continue;
      if (current.host === 'bilibili.com' || current.host.endsWith('.bilibili.com')) {
        const [ref] = parseVideoRefs(current.href);
        if (ref && !ref.shortUrl) return { kind: 'video', ...ref };
      }
      return { kind: 'other', host: current.host };
    }
    return { kind: 'other', host: current.host };
  }

  /** 视频详情：视频列表的字段，再加 cid、desc、cover、pages，stats 里多 coin、favorite、share。 */
  async video({ bvid, aid, signal } = {}) {
    if (!bvid && !Number.isSafeInteger(aid)) throw new BilibiliError('BAD_INPUT', 'bvid or aid required');
    let data;
    try {
      data = await this._get('/x/web-interface/view', bvid ? { bvid } : { aid }, { signal });
    } catch (error) {
      // -400：BV 号格式对、但没有这个视频
      if (error.code === 'API' && error.apiCode === -400) throw new BilibiliError('NOT_FOUND', error.message, { apiCode: -400 });
      throw error;
    }
    const base = normalizeVideo(data);
    return {
      ...base,
      cid: data.cid ?? null,
      desc: String(data.desc ?? ''),
      cover: data.pic ?? null,
      pages: (data.pages ?? []).map((p) => ({ cid: p.cid, part: String(p.part ?? ''), durationSec: durationOf(p.duration) })),
      stats: {
        ...base.stats,
        coin: numberOr(data.stat?.coin, 0),
        favorite: numberOr(data.stat?.favorite, 0),
        share: numberOr(data.stat?.share, 0),
      },
    };
  }

  /** 标签名。 */
  async tags({ bvid, signal } = {}) {
    if (!bvid) throw new BilibiliError('BAD_INPUT', 'bvid required');
    const data = await this._get('/x/tag/archive/tags', { bvid }, { signal });
    return (data ?? []).map((t) => t.tag_name).filter((name) => typeof name === 'string' && name);
  }

  /** 热评（按赞），不含评论人名字和账号。不登录最多 3 条。 */
  async hotComments({ aid, limit = 3, signal } = {}) {
    if (!Number.isSafeInteger(aid)) throw new BilibiliError('BAD_INPUT', 'aid required');
    const data = await this._get('/x/v2/reply', { type: 1, oid: aid, sort: 1, ps: 20, pn: 1 }, { signal });
    return (data?.replies ?? []).slice(0, limit).map((r) => ({
      text: String(r.content?.message ?? ''),
      likes: numberOr(r.like, 0),
      publishedAt: r.ctime ? Number(r.ctime) * 1000 : null,
    })).filter((c) => c.text);
  }

  /** 弹幕（XML 接口，一次 1000 多条），不含用户哈希。 */
  async danmaku({ cid, signal } = {}) {
    if (!Number.isSafeInteger(cid)) throw new BilibiliError('BAD_INPUT', 'cid required');
    const res = await this._request(`${this.baseUrl}/x/v1/dm/list.so?oid=${cid}`, { signal });
    if (!res.ok) throw new BilibiliError('HTTP', `bilibili http ${res.status}`, { status: res.status });
    return parseDanmakuXml(await res.text());
  }

  /** 登录 cookie 还有效没有：带着它问一次 nav。没配 cookie 返回 false。连不上照常抛错。 */
  async checkLogin({ signal } = {}) {
    if (!this.hasLogin) return false;
    const body = await this._json('/x/web-interface/nav', {}, { signal, auth: 'login' });
    const ok = body?.code === 0 && Boolean(body.data?.isLogin);
    if (body?.code === 0 || body?.code === NOT_LOGGED_IN) this._noteLogin(ok);
    else this._data(body); // 风控之类照常抛
    return ok;
  }

  /**
   * B 站的 AI 视频总结（要登录、要签名）。这个视频没有总结、不支持，或者没配 cookie，返回 null。
   * @returns {Promise<{summary: string, outline: Array<{title: string, atSec: number, points: Array<{atSec: number, text: string}>}>} | null>}
   */
  async summary({ bvid, cid, upMid, signal } = {}) {
    if (!bvid || !Number.isSafeInteger(cid)) throw new BilibiliError('BAD_INPUT', 'bvid and cid required');
    if (!this.hasLogin) return null;
    const params = { bvid, cid };
    if (Number.isSafeInteger(upMid)) params.up_mid = upMid;
    const data = await this._signedGet('/x/web-interface/view/conclusion/get', params, { signal, auth: 'login' });
    const result = data?.code === 0 ? data.model_result : null; // 1：没有总结；-1：不支持
    const summary = String(result?.summary ?? '').trim();
    if (!summary) return null;
    return {
      summary,
      outline: (result.outline ?? []).map((o) => ({
        title: String(o.title ?? ''),
        atSec: numberOr(o.timestamp, 0),
        points: (o.part_outline ?? []).map((p) => ({ atSec: numberOr(p.timestamp, 0), text: String(p.content ?? '') })),
      })),
    };
  }

  /**
   * 字幕纯文本（各句用换行接起来，要登录、要签名），优先中文：人工的在前，AI 的其次。没有字幕或者没配 cookie 返回 null。
   * 登录过期时 B 站不报错、只说“要登录才给字幕”，这里当 LOGIN。
   */
  async subtitle({ bvid, cid, signal } = {}) {
    if (!bvid || !Number.isSafeInteger(cid)) throw new BilibiliError('BAD_INPUT', 'bvid and cid required');
    if (!this.hasLogin) return null;
    const data = await this._signedGet('/x/player/wbi/v2', { bvid, cid }, { signal, auth: 'login' });
    if (data?.need_login_subtitle) {
      this._noteLogin(false);
      throw new BilibiliError('LOGIN', 'bilibili not logged in (subtitle)');
    }
    const tracks = data?.subtitle?.subtitles ?? [];
    const rank = (t) => {
      const lan = String(t.lan ?? '');
      if (/^zh/.test(lan)) return 0;
      if (/^ai-zh/.test(lan)) return 1;
      return 2;
    };
    const track = [...tracks].filter((t) => t.subtitle_url).sort((a, b) => rank(a) - rank(b))[0];
    if (!track) return null;
    let url;
    try {
      url = new URL(String(track.subtitle_url).startsWith('//') ? `https:${track.subtitle_url}` : track.subtitle_url);
    } catch {
      return null;
    }
    if (url.protocol !== 'https:' || !SUBTITLE_HOST.test(url.hostname)) return null;
    const res = await this._request(url.href, { signal, auth: 'none' });
    if (!res.ok) throw new BilibiliError('HTTP', `bilibili subtitle http ${res.status}`, { status: res.status });
    let body;
    try {
      body = await res.json();
    } catch {
      throw new BilibiliError('API', 'bilibili subtitle is not JSON');
    }
    const text = (body?.body ?? []).map((line) => String(line.content ?? '').trim()).filter(Boolean).join('\n');
    return text || null;
  }

  async popular({ ps = 10, pn = 1, signal } = {}) {
    const data = await this._get('/x/web-interface/popular', { ps, pn }, { signal });
    return (data?.list ?? []).map(normalizeVideo);
  }

  /** 某个主分区的排行（'全站' 是全站排行）。分区名见 REGIONS，不认识的抛 BAD_INPUT。 */
  async regionRanking(region, { limit = 10, signal } = {}) {
    if (!Object.hasOwn(REGIONS, region)) throw new BilibiliError('BAD_INPUT', `unknown region: ${region}`);
    const data = await this._get('/x/web-interface/ranking/v2', { rid: REGIONS[region], type: 'all' }, { signal });
    return (data?.list ?? []).slice(0, limit).map(normalizeVideo);
  }

  async search(keyword, { pageSize = 10, page = 1, signal } = {}) {
    if (!keyword) throw new BilibiliError('BAD_INPUT', 'search keyword required');
    const data = await this._get('/x/web-interface/search/type', {
      search_type: 'video',
      keyword,
      page,
      page_size: pageSize,
    }, { signal });
    return (data?.result ?? []).map(normalizeVideo);
  }
}
