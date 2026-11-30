import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BilibiliAdapter, BilibiliError, parseVideoRefs, topDanmaku, normalizeVideo, REGIONS, wbiSign, loginCookieFrom,
} from '../src/adapters/bilibili.js';

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const ok = (data) => json({ code: 0, message: '0', data });

// 假的 B 站：按路径给回应，记下每个请求。
function fakeBili(routes, { now = () => 1_000_000 } = {}) {
  const calls = [];
  const fetch = async (url, opts = {}) => {
    const u = new URL(url);
    calls.push({ url: u, opts });
    if (u.pathname === '/x/frontend/finger/spi') return ok({ b_3: 'REAL-B3', b_4: 'REAL-B4' });
    const route = routes[`${u.host}${u.pathname}`] ?? routes[u.pathname];
    if (!route) return json({ code: -404, message: 'no route' });
    return route(u, opts);
  };
  return { bili: new BilibiliAdapter({ fetch, now }), calls };
}

test('认链接：网址、短链、单独的 BV 号、分 P；分享参数丢掉；去重；单独的 av 号不认', () => {
  const refs = parseVideoRefs([
    '看这个 https://www.bilibili.com/video/BV1GJ411x7h7?p=2&share_source=qq&bbid=XYZ',
    'm.bilibili.com/video/av170001',
    'https://b23.tv/AbC1234?share_medium=android',
    '还有 BV1xx411c7mD 和 av12345，再来一次 BV1GJ411x7h7',
    'b23.tv/BV1Qs411d7Ya',
  ].join(' '));
  assert.deepEqual(refs, [
    { bvid: 'BV1GJ411x7h7', page: 2 },
    { aid: 170001 },
    { shortUrl: 'https://b23.tv/AbC1234' },
    { bvid: 'BV1xx411c7mD' },
    { bvid: 'BV1GJ411x7h7' }, // 和第一个分 P 不同
    { bvid: 'BV1Qs411d7Ya' },
  ]);
  assert.deepEqual(parseVideoRefs('没有链接 av123 BV123'), []);
  // 卡片 JSON 原文里斜杠是转义的
  assert.deepEqual(parseVideoRefs('{"qqdocurl":"https:\\/\\/b23.tv\\/Zz9Yy8X"}'), [{ shortUrl: 'https://b23.tv/Zz9Yy8X' }]);
});

test('短链：只认跳到视频页的；跳到别处算“不是视频”；没有跳转算不存在；不是短链域名不请求', async () => {
  const { bili, calls } = fakeBili({
    'b23.tv/vid0001': () => new Response(null, { status: 302, headers: { location: 'https://www.bilibili.com/video/BV1GJ411x7h7?p=3&share_source=qq' } }),
    'b23.tv/live001': () => new Response(null, { status: 302, headers: { location: 'https://live.bilibili.com/123?x=1' } }),
    'b23.tv/hop0001': () => new Response(null, { status: 302, headers: { location: 'https://b23.tv/vid0001' } }),
    'b23.tv/loop001': () => new Response(null, { status: 302, headers: { location: 'https://b23.tv/loop001' } }),
    'b23.tv/gone001': () => new Response('<html></html>', { status: 200 }),
  });
  assert.deepEqual(await bili.resolveShortLink('https://b23.tv/vid0001'), { kind: 'video', bvid: 'BV1GJ411x7h7', page: 3 });
  assert.deepEqual(await bili.resolveShortLink('https://b23.tv/live001'), { kind: 'other', host: 'live.bilibili.com' });
  assert.deepEqual(await bili.resolveShortLink('https://b23.tv/hop0001'), { kind: 'video', bvid: 'BV1GJ411x7h7', page: 3 });
  assert.equal((await bili.resolveShortLink('https://b23.tv/loop001')).kind, 'other');
  await assert.rejects(bili.resolveShortLink('https://b23.tv/gone001'), (e) => e.code === 'NOT_FOUND');
  const before = calls.length;
  await assert.rejects(bili.resolveShortLink('https://evil.example/abc'), (e) => e.code === 'BAD_INPUT');
  assert.equal(calls.length, before);
  assert.ok(calls.filter((c) => c.url.host === 'b23.tv').every((c) => c.opts.redirect === 'manual'));
});

test('视频详情、标签、热评、弹幕：字段整理好，评论人和弹幕哈希不留；用的是领来的 buvid', async () => {
  const { bili, calls } = fakeBili({
    '/x/web-interface/view': () => ok({
      bvid: 'BV1GJ411x7h7', aid: 80433022, cid: 137649199, title: '标题 &amp; 副标题', desc: '简介', pic: 'https://i0.hdslb.com/x.jpg',
      owner: { mid: 486906719, name: 'UP', face: 'f' }, tname: '', duration: 213, pubdate: 1577808000,
      stat: { view: 100, like: 5, danmaku: 7, reply: 8, coin: 1, favorite: 2, share: 3 },
      pages: [{ cid: 137649199, part: 'P1', duration: 213 }],
    }),
    '/x/tag/archive/tags': () => ok([{ tag_name: '音乐' }, { tag_name: '经典' }]),
    '/x/v2/reply': () => ok({ replies: [
      { content: { message: '第一' }, like: 10, ctime: 1600000000, member: { uname: '评论人', mid: '42' } },
      { content: { message: '第二' }, like: 5, ctime: 1600000001, member: { uname: '另一个', mid: '43' } },
    ] }),
    '/x/v1/dm/list.so': () => new Response(
      '<?xml version="1.0"?><i><d p="1.5,1,25,16777215,1600000000,0,abcd1234,1,10">哈哈哈哈哈</d><d p="3,1,25,1,1,0,ef567890,2,10">前方&amp;高能</d></i>',
      { status: 200, headers: { 'content-type': 'text/xml' } }),
  });
  const v = await bili.video({ bvid: 'BV1GJ411x7h7' });
  assert.equal(v.title, '标题 & 副标题');
  assert.equal(v.author, 'UP');
  assert.equal(v.authorMid, 486906719);
  assert.equal(v.region, null);
  assert.equal(v.durationSec, 213);
  assert.equal(v.cid, 137649199);
  assert.equal(v.cover, 'https://i0.hdslb.com/x.jpg');
  assert.deepEqual(v.pages, [{ cid: 137649199, part: 'P1', durationSec: 213 }]);
  assert.deepEqual(v.stats, { view: 100, like: 5, danmaku: 7, reply: 8, coin: 1, favorite: 2, share: 3 });
  assert.equal(v.publishedAt, 1577808000000);
  assert.deepEqual(await bili.tags({ bvid: v.bvid }), ['音乐', '经典']);
  const comments = await bili.hotComments({ aid: v.aid });
  assert.deepEqual(comments, [{ text: '第一', likes: 10, publishedAt: 1600000000000 }, { text: '第二', likes: 5, publishedAt: 1600000001000 }]);
  const dm = await bili.danmaku({ cid: v.cid });
  assert.deepEqual(dm, [{ text: '哈哈哈哈哈', atSec: 1.5 }, { text: '前方&高能', atSec: 3 }]);
  assert.ok(!JSON.stringify([comments, dm]).includes('评论人'));
  assert.ok(!JSON.stringify(dm).includes('abcd1234'));
  const apiCalls = calls.filter((c) => c.url.pathname !== '/x/frontend/finger/spi');
  assert.ok(apiCalls.every((c) => c.opts.headers.Cookie === 'buvid3=REAL-B3; buvid4=REAL-B4'));
  assert.equal(calls.filter((c) => c.url.pathname === '/x/frontend/finger/spi').length, 1);
});

test('出错：不存在的视频是 NOT_FOUND；评论区关了是 CLOSED；参数不对是 BAD_INPUT', async () => {
  const { bili } = fakeBili({
    '/x/web-interface/view': (u) => json({ code: u.searchParams.get('bvid') === 'BV1zzzzzzzzz' ? -400 : 62002, message: 'x' }),
    '/x/v2/reply': () => json({ code: 12002, message: '评论区已关闭' }),
  });
  await assert.rejects(bili.video({ bvid: 'BV1zzzzzzzzz' }), (e) => e instanceof BilibiliError && e.code === 'NOT_FOUND');
  await assert.rejects(bili.video({ bvid: 'BV1GJ411x7h7' }), (e) => e.code === 'NOT_FOUND' && e.apiCode === 62002);
  await assert.rejects(bili.hotComments({ aid: 1 }), (e) => e.code === 'CLOSED');
  await assert.rejects(bili.video({}), (e) => e.code === 'BAD_INPUT');
  await assert.rejects(bili.regionRanking('不存在的分区'), (e) => e.code === 'BAD_INPUT');
});

test('风控：412 以后停 10 分钟，这段时间不发请求，过了再发', async () => {
  let t = 1_000_000;
  let status = 412;
  const blocked = [];
  const calls = [];
  const bili = new BilibiliAdapter({
    now: () => t,
    onBlocked: (info) => blocked.push(info),
    fetch: async (url) => {
      calls.push(url);
      if (url.includes('/finger/spi')) return ok({ b_3: 'b3', b_4: 'b4' });
      return status === 412 ? new Response('<html>412</html>', { status: 412 }) : ok({ list: [] });
    },
  });
  await assert.rejects(bili.popular(), (e) => e.code === 'BLOCKED' && e.retryAt === 1_000_000 + 600_000);
  assert.equal(blocked.length, 1);
  const sent = calls.length;
  t += 9 * 60_000;
  await assert.rejects(bili.regionRanking('动画'), (e) => e.code === 'BLOCKED');
  assert.equal(calls.length, sent, '停着的时候不发请求');
  status = 200;
  t += 2 * 60_000;
  assert.deepEqual(await bili.popular(), []);
});

test('风控：返回 -352 也算', async () => {
  const { bili } = fakeBili({ '/x/web-interface/popular': () => json({ code: -352, message: '风控校验失败' }) });
  await assert.rejects(bili.popular(), (e) => e.code === 'BLOCKED');
  await assert.rejects(bili.search('猫'), (e) => e.code === 'BLOCKED');
});

test('同一时间最多 3 个请求', async () => {
  let active = 0;
  let peak = 0;
  const bili = new BilibiliAdapter({
    headers: { Cookie: 'buvid3=x' },
    fetch: async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return ok([]);
    },
  });
  await Promise.all(Array.from({ length: 8 }, () => bili.tags({ bvid: 'BV1GJ411x7h7' })));
  assert.equal(peak, 3);
});

test('取消：调用方取消是 ABORTED，超时是 TIMEOUT', async () => {
  // AbortSignal.timeout 的计时器不拖住进程，这里另挂一个，等到被取消
  const hang = (url, { signal }) => new Promise((_, reject) => {
    const keepAlive = setTimeout(() => {}, 10_000);
    signal.addEventListener('abort', () => { clearTimeout(keepAlive); reject(new Error('aborted')); });
  });
  const bili = new BilibiliAdapter({ headers: { Cookie: 'buvid3=x' }, fetch: hang, timeoutMs: 20 });
  await assert.rejects(bili.tags({ bvid: 'BV1GJ411x7h7' }), (e) => e.code === 'TIMEOUT');
  const controller = new AbortController();
  const slow = new BilibiliAdapter({ headers: { Cookie: 'buvid3=x' }, fetch: hang, timeoutMs: 5000 });
  const pending = slow.tags({ bvid: 'BV1GJ411x7h7', signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, (e) => e.code === 'ABORTED');
});

test('分区排行：分区名换成编号，截前几条；热门和排行都带 bvid、UP 的 mid、分区名、时长', async () => {
  const item = (n) => ({ bvid: `BV1GJ411x7h${n}`, aid: n, title: `t${n}`, owner: { mid: 100 + n, name: `up${n}` }, tname: '喵星人', duration: 60 + n, stat: { view: n }, pubdate: 1700000000 });
  const { bili, calls } = fakeBili({
    '/x/web-interface/ranking/v2': () => ok({ list: [item(1), item(2), item(3)] }),
    '/x/web-interface/popular': () => ok({ list: [item(4)] }),
  });
  const list = await bili.regionRanking('动物圈', { limit: 2 });
  assert.equal(list.length, 2);
  assert.equal(calls.find((c) => c.url.pathname === '/x/web-interface/ranking/v2').url.searchParams.get('rid'), String(REGIONS.动物圈));
  assert.deepEqual(
    [list[0].bvid, list[0].authorMid, list[0].region, list[0].durationSec, list[0].author],
    ['BV1GJ411x7h1', 101, '喵星人', 61, 'up1'],
  );
  const [hot] = await bili.popular();
  assert.deepEqual([hot.bvid, hot.authorMid, hot.region, hot.durationSec], ['BV1GJ411x7h4', 104, '喵星人', 64]);
});

test('搜索结果：时长“16:23”换成秒，分区名、mid 都有', () => {
  const v = normalizeVideo({ bvid: 'BV1F711ztESZ', aid: 5, title: '<em class="keyword">猫</em>', author: 'a', mid: 9, typename: '日常', duration: '1:16:23', play: 3 });
  assert.deepEqual([v.title, v.durationSec, v.region, v.authorMid, v.aid], ['猫', 4583, '日常', 9, 5]);
});

test('弹幕里出现最多的说法：归一、计数、至少 3 次、最多 5 个', () => {
  const list = [
    ...Array(5).fill('哈哈哈哈哈哈'), '哈哈哈', ' 哈哈哈哈 ',
    ...Array(3).fill('前方高能！！'), '前方高能',
    ...Array(3).fill('？？？'),
    'AWSL', 'awsl', 'Awsl。',
    '只出现一次',
  ].map((text) => ({ text, atSec: 0 }));
  assert.deepEqual(topDanmaku(list), [
    { text: '哈哈哈', count: 7 },
    { text: '前方高能', count: 4 },
    { text: '？？？', count: 3 },
    { text: 'awsl', count: 3 },
  ]);
  assert.equal(topDanmaku(list, { limit: 1 }).length, 1);
  assert.deepEqual(topDanmaku([]), []);
});

// ---------- AI 总结、字幕、登录（第 13 节） ----------

const FAKE_COOKIE = 'SESSDATA=fake-sess-value-for-tests'; // 假值
const WBI_IMG = { img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png', sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png' };
const SUMMARY = { code: 0, model_result: { result_type: 2, summary: '视频讲了猫怎么开门。', outline: [
  { title: '开头', timestamp: 0, part_outline: [{ timestamp: 5, content: '猫跳上门把手' }] },
  { title: '结尾', timestamp: 60, part_outline: [] },
] } };

function loginBili(routes, options = {}) {
  const calls = [];
  const logins = [];
  const fetch = async (url, opts = {}) => {
    const u = new URL(url);
    calls.push({ url: u, cookie: opts.headers?.Cookie ?? null });
    if (u.pathname === '/x/frontend/finger/spi') return ok({ b_3: 'REAL-B3', b_4: 'REAL-B4' });
    const route = routes[`${u.host}${u.pathname}`] ?? routes[u.pathname];
    if (!route) return json({ code: -404, message: 'no route' });
    return route(u, opts);
  };
  const bili = new BilibiliAdapter({ fetch, now: () => 1_000_000, loginCookie: FAKE_COOKIE, onLogin: (x) => logins.push(x.ok), ...options });
  return { bili, calls, logins };
}

test('wbi 签名：和公开文档里的例子一样', () => {
  const MIX = 'ea1db124af3c7062474693fa704f4ff8';
  assert.equal(wbiSign({ foo: '114', bar: '514', zab: 1919810 }, MIX, 1702204169000),
    'bar=514&foo=114&wts=1702204169&zab=1919810&w_rid=8f6f2b5b3d485fe1886cec6a0be8c5d4');
});

test('总结：要签名、只有它带登录 cookie；详情、标签和取密钥的 nav 都匿名；没总结、不支持返回 null', async () => {
  let conclusion = SUMMARY;
  const { bili, calls, logins } = loginBili({
    '/x/web-interface/nav': () => json({ code: -101, message: '账号未登录', data: { isLogin: false, wbi_img: WBI_IMG } }),
    '/x/web-interface/view/conclusion/get': () => ok(conclusion),
    '/x/tag/archive/tags': () => ok([{ tag_name: '猫' }]),
  });
  assert.equal(bili.hasLogin, true);
  assert.deepEqual(await bili.summary({ bvid: 'BV1GJ411x7h7', cid: 11, upMid: 22 }), {
    summary: '视频讲了猫怎么开门。',
    outline: [{ title: '开头', atSec: 0, points: [{ atSec: 5, text: '猫跳上门把手' }] }, { title: '结尾', atSec: 60, points: [] }],
  });
  await bili.tags({ bvid: 'BV1GJ411x7h7' });
  const sum = calls.find((c) => c.url.pathname.endsWith('/conclusion/get'));
  assert.ok(sum.url.searchParams.get('w_rid') && sum.url.searchParams.get('wts'), '签了名');
  assert.equal(sum.url.searchParams.get('up_mid'), '22');
  assert.ok(sum.cookie.includes(FAKE_COOKIE) && sum.cookie.includes('buvid3=REAL-B3'));
  for (const c of calls.filter((x) => x !== sum)) assert.ok(!String(c.cookie).includes('SESSDATA'), `${c.url.pathname} 不带登录 cookie`);
  assert.deepEqual(logins, [true]);

  conclusion = { code: 1, model_result: { result_type: 0, summary: '', outline: null } };
  assert.equal(await bili.summary({ bvid: 'BV1GJ411x7h7', cid: 11 }), null);
  conclusion = { code: -1, model_result: null };
  assert.equal(await bili.summary({ bvid: 'BV1GJ411x7h7', cid: 11 }), null);
  assert.equal(calls.filter((c) => c.url.pathname === '/x/web-interface/nav').length, 1, '密钥缓存着');
});

test('总结：签名被拒（-403）重取密钥再发一次；登录过期是 LOGIN，登录状态变了才通知；没配 cookie 不发请求', async () => {
  const answers = [json({ code: -403, message: '访问权限不足' }), ok(SUMMARY), json({ code: -101, message: '账号未登录' }), json({ code: -101, message: '账号未登录' }), ok(SUMMARY)];
  const { bili, calls, logins } = loginBili({
    '/x/web-interface/nav': () => json({ code: -101, data: { wbi_img: WBI_IMG } }),
    '/x/web-interface/view/conclusion/get': () => answers.shift(),
  });
  assert.ok(await bili.summary({ bvid: 'BV1GJ411x7h7', cid: 11 }));
  assert.equal(calls.filter((c) => c.url.pathname === '/x/web-interface/nav').length, 2, '重取了一次密钥');
  for (let i = 0; i < 2; i += 1) {
    await assert.rejects(bili.summary({ bvid: 'BV1GJ411x7h7', cid: 11 }), (e) => e.code === 'LOGIN' && !e.message.includes('fake-sess'));
  }
  assert.ok(await bili.summary({ bvid: 'BV1GJ411x7h7', cid: 11 }));
  assert.deepEqual(logins, [true, false, true], '失效只通知一次，好了再通知');

  const anon = new BilibiliAdapter({ fetch: async () => { throw new Error('不该发请求'); } });
  assert.equal(anon.hasLogin, false);
  assert.equal(await anon.summary({ bvid: 'BV1GJ411x7h7', cid: 11 }), null);
  assert.equal(await anon.subtitle({ bvid: 'BV1GJ411x7h7', cid: 11 }), null);
  assert.equal(await anon.checkLogin(), false);
});

test('签名请求回 -352 两次：照旧算风控', async () => {
  const { bili } = loginBili({
    '/x/web-interface/nav': () => json({ code: -101, data: { wbi_img: WBI_IMG } }),
    '/x/web-interface/view/conclusion/get': () => json({ code: -352, message: '风控' }),
  });
  await assert.rejects(bili.summary({ bvid: 'BV1GJ411x7h7', cid: 11 }), (e) => e.code === 'BLOCKED');
});

test('字幕：优先人工中文，其次 AI 中文；正文从 hdslb 取、不带任何 cookie；没有字幕返回 null；“要登录才给”算 LOGIN', async () => {
  let player = { need_login_subtitle: false, subtitle: { subtitles: [
    { lan: 'ai-en', subtitle_url: '//aisubtitle.hdslb.com/en.json' },
    { lan: 'ai-zh', subtitle_url: '//aisubtitle.hdslb.com/ai-zh.json' },
    { lan: 'zh-CN', subtitle_url: '//aisubtitle.hdslb.com/zh.json' },
  ] } };
  const { bili, calls, logins } = loginBili({
    '/x/web-interface/nav': () => json({ code: -101, data: { wbi_img: WBI_IMG } }),
    '/x/player/wbi/v2': () => ok(player),
    'aisubtitle.hdslb.com/zh.json': () => json({ body: [{ content: '大家好' }, { content: ' ' }, { content: '今天做饭' }] }),
  });
  assert.equal(await bili.subtitle({ bvid: 'BV1GJ411x7h7', cid: 11 }), '大家好\n今天做饭');
  const body = calls.find((c) => c.url.host === 'aisubtitle.hdslb.com');
  assert.equal(body.url.pathname, '/zh.json');
  assert.equal(body.cookie, null);
  assert.ok(calls.find((c) => c.url.pathname === '/x/player/wbi/v2').cookie.includes(FAKE_COOKIE));

  player = { need_login_subtitle: false, subtitle: { subtitles: [] } };
  assert.equal(await bili.subtitle({ bvid: 'BV1GJ411x7h7', cid: 11 }), null);
  player = { need_login_subtitle: false, subtitle: { subtitles: [{ lan: 'zh-CN', subtitle_url: 'https://evil.example/x.json' }] } };
  assert.equal(await bili.subtitle({ bvid: 'BV1GJ411x7h7', cid: 11 }), null, '不认识的地方不去取');
  player = { need_login_subtitle: true, subtitle: { subtitles: [] } };
  await assert.rejects(bili.subtitle({ bvid: 'BV1GJ411x7h7', cid: 11 }), (e) => e.code === 'LOGIN');
  assert.deepEqual(logins, [true, false]);
});

test('查登录：nav 带登录 cookie；有效 true、过期 false', async () => {
  let nav = { code: 0, data: { isLogin: true, wbi_img: WBI_IMG } };
  const { bili, calls, logins } = loginBili({ '/x/web-interface/nav': () => json(nav) });
  assert.equal(await bili.checkLogin(), true);
  assert.ok(calls.at(-1).cookie.includes(FAKE_COOKIE));
  nav = { code: -101, data: { isLogin: false, wbi_img: WBI_IMG } };
  assert.equal(await bili.checkLogin(), false);
  assert.deepEqual(logins, [true, false]);
});

test('BILIBILI_COOKIE：去掉引号和空白；有换行的拒绝，报错里不带值；没填是空', () => {
  assert.equal(loginCookieFrom(` "${FAKE_COOKIE}" `), FAKE_COOKIE);
  assert.equal(loginCookieFrom(`'${FAKE_COOKIE}'`), FAKE_COOKIE);
  assert.equal(loginCookieFrom(undefined), '');
  assert.equal(loginCookieFrom('""'), '');
  for (const bad of [`${FAKE_COOKIE}\nX=1`, 'fake-sess-value-without-equals']) {
    assert.throws(() => loginCookieFrom(bad), (e) => e.code === 'BAD_INPUT' && !e.message.includes('fake-sess'));
  }
  assert.throws(() => new BilibiliAdapter({ loginCookie: `${FAKE_COOKIE}\r\nX: 1` }), (e) => !e.message.includes('fake-sess'));
});
