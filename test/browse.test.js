import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { parseBrowseConfig, BROWSE_DEFAULTS } from '../src/browse/config.js';
import { slotTimes, BrowseSchedule } from '../src/browse/schedule.js';
import { BrowseStore, pickNotes } from '../src/browse/notes.js';
import { BrowseTrip, BROWSE_CONVERSATION } from '../src/browse/trip.js';
import { checkNote, buildMaterial, extractNoteTags, notesSection } from '../src/browse/prompt.js';
import { Mood } from '../src/mood/mood.js';
import { ModelError } from '../src/model/errors.js';
import { testDb, closeTestDb, captureLogger } from './helpers.js';

after(closeTestDb);

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
// 2026-11-30 18:00 北京时间
const T0 = Date.parse('2026-11-30T10:00:00Z');

const biliError = (code) => Object.assign(new Error(code), { name: 'BilibiliError', code });
const item = (bvid, extra = {}) => ({
  id: `bilibili:video:${bvid}`, bvid, title: `标题${bvid}`, author: 'UP', region: '动物圈', url: `https://www.bilibili.com/video/${bvid}`, ...extra,
});

// 假的读取层（返回的样子同 src/adapters/bilibili.js）：按 bvid 记调用；failures 里写的那一项抛对应的错。
// summaries、subtitles：按 bvid 给 AI 总结、字幕；没给就是没有（null），和没配 cookie 一样。
function fakeBili({ popular = [], region = [], tags = {}, failures = {}, summaries = {}, subtitles = {} } = {}) {
  const calls = [];
  const maybeFail = (key) => { if (failures[key]) throw failures[key]; };
  return {
    calls,
    async popular() { calls.push('popular'); maybeFail('popular'); return popular; },
    async regionRanking(name) { calls.push(`region:${name}`); maybeFail('region'); return region; },
    async video({ bvid }) {
      calls.push(`video:${bvid}`);
      maybeFail(bvid);
      return {
        id: `bilibili:video:${bvid}`, bvid, aid: 1, cid: 2, title: `标题${bvid}`, desc: '一只猫', author: '某 UP', authorMid: 7,
        region: '动物圈', durationSec: null, url: `https://www.bilibili.com/video/${bvid}`, pages: [],
      };
    },
    async tags({ bvid }) { maybeFail('tags'); return tags[bvid] ?? ['猫']; },
    async hotComments() { maybeFail('comments'); return [{ text: '这猫被抓包了还在装睡太会了', likes: 9 }]; },
    async danmaku() { return Array.from({ length: 5 }, () => ({ text: '哈哈哈', atSec: 1 })); },
    async summary({ bvid, cid, upMid }) { calls.push(`summary:${bvid}:${cid}:${upMid}`); maybeFail('summary'); return summaries[bvid] ?? null; },
    async subtitle({ bvid }) { calls.push(`subtitle:${bvid}`); maybeFail('subtitle'); return subtitles[bvid] ?? null; },
  };
}
// 打乱时不换顺序（Fisher-Yates 每次都换到自己），测试好断言。
const KEEP_ORDER = () => 0.999;

// 假的 flash：默认每条都记，mood 由 moodOf 决定。
function fakeFlash({ reply } = {}) {
  const calls = [];
  return {
    calls,
    async chat(messages, opts) {
      calls.push({ messages, opts });
      if (reply) return reply(messages, calls.length);
      return JSON.stringify({ skip: false, what: '一只猫偷吃被拍到了', feel: '挺会装的', mood: '无' });
    },
  };
}

// 假时钟：等多久就把钟拨快多久，记下每次等了多久。
async function setup({ bili = fakeBili(), flash = fakeFlash(), config = {}, mood = false, ledger = null, budget = 0, sleep } = {}) {
  const clock = { t: T0 };
  const waits = [];
  const db = await testDb();
  const tenantId = `browse-${randomUUID()}`;
  const now = () => new Date(clock.t);
  const store = new BrowseStore({ db, tenantId, now });
  const logs = captureLogger();
  const moodObj = mood ? new Mood({ db, tenantId, now: () => clock.t }) : null;
  const trip = new BrowseTrip({
    adapter: bili, brain: flash, store, config: { ...BROWSE_DEFAULTS, regions: ['动物圈'], ...config }, mood: moodObj,
    ledger, dailyBudgetCny: budget, logger: logs.logger, now, random: KEEP_ORDER,
    sleep: sleep ?? (async (ms) => { waits.push(ms); clock.t += ms; }),
  });
  return { clock, waits, db, tenantId, store, trip, bili, flash, logs, mood: moodObj };
}

// —— 作息 ——

test('persona/bilibili.md：按段读；缺的段用默认值；看不懂的作息行跳过并提醒', () => {
  const c = parseBrowseConfig(`# 奶蛙逛 B 站
## 作息
- 12:00-13:30 看 2 条
- 23:00-00:30
- 25:00-26:00 看 3 条
## 爱看的分区
- 美食
- 资讯
## 不看
政治、带货 灾难
`);
  assert.deepEqual(c.slots, [{ start: '12:00', end: '13:30', count: 2 }, { start: '23:00', end: '00:30', count: 3 }]);
  assert.deepEqual(c.regions, ['美食']);
  assert.deepEqual(c.avoid, ['政治', '带货', '灾难']);
  assert.equal(c.taste, BROWSE_DEFAULTS.taste);
  assert.equal(c.warnings.length, 2);
  assert.ok(c.warnings[1].includes('资讯') && c.warnings[1].includes('动物圈'), 'B 站排行没有的分区跳过，提醒能写哪些');
  assert.deepEqual(parseBrowseConfig('').slots, BROWSE_DEFAULTS.slots);
});

test('作息：每段抽的时间同一天固定、落在这一段里；跨零点的段算在前一天', () => {
  const slots = [{ start: '12:00', end: '13:30', count: 3 }, { start: '23:30', end: '00:30', count: 3 }];
  const a = slotTimes({ tenantId: 't', day: '2026-11-30', slots });
  assert.deepEqual(a, slotTimes({ tenantId: 't', day: '2026-11-30', slots }));
  assert.ok(a[0].at >= new Date('2026-11-30T04:00:00Z') && a[0].at < new Date('2026-11-30T05:30:00Z'));
  assert.equal(a[0].end.toISOString(), '2026-11-30T05:30:00.000Z');
  assert.ok(a[1].at >= new Date('2026-11-30T15:30:00Z') && a[1].at < new Date('2026-11-30T16:30:00Z'), '北京 23:30 到第二天 00:30');
  const days = new Set(Array.from({ length: 10 }, (_, i) => slotTimes({ tenantId: 't', day: `2026-12-${String(i + 1).padStart(2, '0')}`, slots })[0].at.getUTCMinutes()));
  assert.ok(days.size > 1, '每天不一样');
});

test('作息：到点逛一次，同一段不再逛，重启后也不重复；错过了整段不补', async () => {
  const h = await setup({ bili: fakeBili({ popular: [item('BV1'), item('BV2'), item('BV3'), item('BV4')] }) });
  const slots = [{ start: '18:00', end: '19:30', count: 1 }];
  const schedule = new BrowseSchedule({ trip: h.trip, slots, tenantId: h.tenantId, now: () => new Date(h.clock.t) });
  h.clock.t = schedule.today()[0].at.getTime() - MINUTE;
  assert.equal(await schedule.tick(), null, '还没到');
  h.clock.t += MINUTE;
  assert.equal((await schedule.tick()).outcome, 'ok');
  assert.equal((await schedule.tick()).outcome, 'taken');
  const restarted = new BrowseSchedule({ trip: h.trip, slots, tenantId: h.tenantId, now: () => new Date(h.clock.t) });
  assert.equal((await restarted.tick()).outcome, 'taken', '重启后不重复逛');
  assert.equal((await h.store.alive()).length, 1);

  // 第二天整段都停着：过了这一段再起来，不补。
  h.clock.t = restarted.today()[0].end.getTime() + 24 * HOUR;
  assert.equal(await restarted.tick(), null);
});

// —— 逛一次 ——

test('逛一次：分区和热门轮流取，看够条数；见闻带出处，记账用 browse:bilibili，资料里有热评和弹幕', async () => {
  const bili = fakeBili({ region: [item('BVr1'), item('BVr2')], popular: [item('BVp1'), item('BVp2')] });
  const h = await setup({ bili });
  const r = await h.trip.run({ count: 3 });
  assert.deepEqual([r.outcome, r.looked, r.written], ['ok', 3, 3]);
  assert.deepEqual(bili.calls.filter((c) => c.startsWith('video:')), ['video:BVr1', 'video:BVp1', 'video:BVr2']);
  assert.ok(bili.calls.includes('region:动物圈'));
  const notes = await h.store.alive();
  assert.deepEqual(notes.map((n) => n.source).sort(), ['popular', 'region:动物圈', 'region:动物圈']);
  assert.deepEqual([notes[0].upName, notes[0].day, notes[0].what], ['某 UP', '2026-11-30', '一只猫偷吃被拍到了']);
  assert.equal(notes[0].expiresAt.getTime() - notes[0].seenAt.getTime(), 7 * 24 * HOUR);
  const call = h.flash.calls[0];
  assert.equal(call.opts.conversationKey, BROWSE_CONVERSATION);
  assert.equal(call.opts.webSearch, false);
  assert.ok(call.messages[0].content.includes(BROWSE_DEFAULTS.taste), '口味交给 flash');
  assert.ok(call.messages[1].content.includes('热评：\n- 这猫被抓包了还在装睡太会了'));
  assert.ok(call.messages[1].content.includes('弹幕里刷得多的：哈哈哈（5）'));
  const trips = await h.store.tripsOn('2026-11-30');
  assert.deepEqual([trips[0].slot, trips[0].outcome, trips[0].looked, trips[0].written], [null, 'ok', 3, 3]);
});

test('逛一次：有 AI 总结就放总结、不读字幕；没有总结才读字幕，截到 1200 字；都没有照旧', async () => {
  const bili = fakeBili({
    popular: [item('BV1'), item('BV2'), item('BV3')],
    summaries: { BV1: { summary: '视频讲了一只橘猫偷吃冻干', outline: [{ title: '开头' }, { title: '被抓包' }] } },
    subtitles: { BV1: '不该读到', BV2: `大家好${'喵'.repeat(2000)}` },
  });
  const h = await setup({ bili, config: { regions: [] } });
  const r = await h.trip.run({ count: 3 });
  assert.deepEqual([r.looked, r.summaries, r.subtitles], [3, 1, 1]);
  assert.ok(bili.calls.includes('summary:BV1:2:7'), '带 cid 和 UP 的 mid');
  assert.ok(!bili.calls.includes('subtitle:BV1'), '有总结就不读字幕');
  const [one, two, three] = h.flash.calls.map((c) => c.messages[1].content);
  assert.ok(one.includes('B 站的 AI 总结：视频讲了一只橘猫偷吃冻干') && one.includes('总结的小标题：开头；被抓包') && !one.includes('字幕'));
  const sub = /字幕节选：(.*)/.exec(two)[1];
  assert.ok(sub.startsWith('大家好喵') && sub.length === 1201 && sub.endsWith('…'), '字幕截到 1200 字');
  assert.ok(!three.includes('总结') && !three.includes('字幕'));
  assert.ok(h.flash.calls[0].messages[0].content.includes('不表政治立场'));

  // 总结、字幕读失败（比如登录过期）只少这一项；风控照样收工。
  const failing = await setup({ bili: fakeBili({ popular: [item('BV1')], failures: { summary: biliError('LOGIN'), subtitle: biliError('LOGIN') } }) });
  assert.deepEqual([(await failing.trip.run({ count: 1 })).written], [1]);
  const blocked = await setup({ bili: fakeBili({ popular: [item('BV1')], failures: { summary: biliError('BLOCKED') } }) });
  assert.equal((await blocked.trip.run({ count: 1 })).outcome, 'blocked');
});

test('逛一次：看过的不再看（包括 flash 不记的）；“不看”词在标题、分区、标签里都算', async () => {
  const bili = fakeBili({
    popular: [item('BV1'), item('BV2', { title: '今日带货清单' }), item('BV3', { region: '军事' }), item('BV4'), item('BV5')],
    tags: { BV4: ['灾难'] },
  });
  const flash = fakeFlash({ reply: (_, n) => (n === 1 ? '{"skip": true}' : '{"what":"一只猫偷吃被拍到了","feel":"挺会装的","mood":"无"}') });
  const h = await setup({ bili, flash, config: { regions: [] } });
  const first = await h.trip.run({ count: 2 });
  assert.deepEqual([first.looked, first.written, first.dropped], [2, 0, { skip: 1, avoid: 1 }], 'BV1 不记，BV4 标签碰到“不看”');
  assert.ok(!bili.calls.includes('video:BV2') && !bili.calls.includes('video:BV3'));
  const second = await h.trip.run({ count: 2 });
  assert.deepEqual([second.looked, second.written], [1, 1]);
  assert.deepEqual(bili.calls.filter((c) => c.startsWith('video:')), ['video:BV1', 'video:BV4', 'video:BV5']);
});

test('逛一次：被风控就收工；视频看不了换下一条；标签、热评拿不到照常看；分区读不出来只逛热门', async () => {
  const blockedRun = await setup({ bili: fakeBili({ popular: [item('BV1'), item('BV2')], failures: { BV1: biliError('BLOCKED') } }) });
  const blocked = await blockedRun.trip.run({ count: 2 });
  assert.equal(blocked.outcome, 'blocked');
  assert.ok(!blockedRun.bili.calls.includes('video:BV2'));
  assert.equal((await blockedRun.store.tripsOn('2026-11-30'))[0].outcome, 'blocked');

  const listBlocked = await setup({ bili: fakeBili({ failures: { popular: biliError('BLOCKED') } }) });
  assert.equal((await listBlocked.trip.run()).outcome, 'blocked');

  const h = await setup({
    bili: fakeBili({
      popular: [item('BV1'), item('BV2'), item('BV3')],
      failures: { region: biliError('NOT_FOUND'), BV1: biliError('NOT_FOUND'), tags: biliError('NETWORK'), comments: biliError('CLOSED') },
    }),
  });
  const r = await h.trip.run({ count: 2 });
  assert.deepEqual([r.outcome, r.looked, r.written], ['ok', 2, 2]);
  assert.ok(!h.flash.calls[0].messages[1].content.includes('热评'));
  assert.equal(h.logs.entries.filter((e) => e.event === 'browse.list_failed').length, 1);
});

test('花费：今天过了上限的 80% 不逛；逛到一半碰上上限收工', async () => {
  const ledger = { day: async () => ({ costCny: 16 }) };
  const near = await setup({ bili: fakeBili({ popular: [item('BV1')] }), ledger, budget: 20 });
  assert.equal((await near.trip.run()).outcome, 'budget');
  assert.deepEqual(near.bili.calls, [], '一个请求都不发');

  const flash = fakeFlash({ reply: () => { throw new ModelError('BUDGET_EXCEEDED'); } });
  const h = await setup({ bili: fakeBili({ popular: [item('BV1'), item('BV2')] }), flash, ledger: { day: async () => ({ costCny: 1 }) }, budget: 20 });
  const r = await h.trip.run({ count: 2 });
  assert.deepEqual([r.outcome, flash.calls.length], ['budget', 1]);
});

test('节奏：先划一会儿列表；点开一条大约看它的时长（打折、最少 15 秒、最多 10 分钟）再点下一条；看完最后一条不再等', async () => {
  const bili = fakeBili({ popular: [item('BV1', { durationSec: 120 }), item('BV2', { durationSec: 3 * 3600 }), item('BV3', { durationSec: 300 })] });
  const h = await setup({ bili, config: { regions: [] } });
  const r = await h.trip.run({ count: 3 });
  assert.deepEqual([r.outcome, r.looked], ['ok', 3]);
  // KEEP_ORDER 的随机数是 0.999：停 3–40 秒取到快 40 秒，看时长的 0.3–1 成取到快 1 成。
  const pick = 3_000 + 0.999 * 37_000;
  const share = 0.3 + 0.999 * 0.7;
  assert.deepEqual(h.waits, [pick, pick, 120_000 * share + pick, 600_000 + pick].map(Math.round), '列表、点 BV1 前、BV1 看完、BV2 封顶 10 分钟');
  assert.ok(h.clock.t - T0 > 10 * MINUTE, '逛 3 条要十几分钟');

  // 太短的、不知道时长的：都按 15 秒。
  const short = await setup({ bili: fakeBili({ popular: [item('BV1', { durationSec: 5 }), item('BV2'), item('BV3')] }), config: { regions: [] } });
  await short.trip.run({ count: 3 });
  assert.deepEqual(short.waits.slice(2), [15_000 + pick, 15_000 + pick].map(Math.round));
});

test('节奏：逛到一半关机就停下，记成 stopped，这一段不补；默认的等待一叫就醒，不挡住关机', async () => {
  const bili = fakeBili({ popular: [item('BV1'), item('BV2'), item('BV3')] });
  let h;
  const sleep = async () => { if (h.waits.push(1) === 3) h.trip.stop(); }; // 看完第一条、等着点第二条时关机
  h = await setup({ bili, sleep, config: { regions: [] } });
  const r = await h.trip.run({ count: 3 });
  assert.deepEqual([r.outcome, r.looked, r.written], ['stopped', 1, 1]);
  assert.deepEqual(bili.calls.filter((c) => c.startsWith('video:')), ['video:BV1']);
  assert.equal((await h.store.tripsOn('2026-11-30'))[0].outcome, 'stopped');

  // 真的计时器：要停 1 分钟，叫停后马上回来。
  const real = await setup({ bili: fakeBili({ popular: [item('BV1')] }) });
  const slow = new BrowseTrip({
    adapter: real.bili, brain: real.flash, store: real.store, config: BROWSE_DEFAULTS, now: () => new Date(real.clock.t), pickPauseMs: [MINUTE, MINUTE],
  });
  const started = Date.now();
  const running = slow.run({ count: 1 });
  setImmediate(() => slow.stop());
  assert.equal((await running).outcome, 'stopped');
  assert.ok(Date.now() - started < 5_000);
});

test('作息：stop() 叫正在逛的收工，最多等几秒', async () => {
  let stopped = false;
  const trip = { run: () => new Promise(() => {}), stop: () => { stopped = true; } }; // 一直不回来（比如卡在 flash）
  const schedule = new BrowseSchedule({ trip, slots: [{ start: '18:00', end: '19:30', count: 3 }], tenantId: 't', now: () => new Date(T0) });
  const at = schedule.today()[0].at;
  schedule.now = () => at;
  void schedule.tick();
  const started = Date.now();
  await schedule.stop(50);
  assert.ok(stopped && Date.now() - started < 1_000);
});

test('心情：好笑或讨厌的垫一下，一天最多一次，重启后也一样', async () => {
  const funny = fakeFlash({ reply: () => '{"what":"一只猫偷吃被拍到了","feel":"笑死","mood":"好笑"}' });
  const h = await setup({ bili: fakeBili({ popular: [item('BV1'), item('BV2'), item('BV3')] }), flash: funny, mood: true });
  await h.mood.set('平常');
  await h.trip.run({ count: 2 });
  assert.equal((await h.mood.current()).ripple.toFixed(2), '0.25');
  assert.equal((await h.store.alive()).filter((n) => n.moodCounted).length, 1);
  // 两小时后又刷到好笑的（同一天，新的 Mood 对象相当于重启）：不再挪。
  h.clock.t += 2 * HOUR;
  const restarted = new BrowseTrip({
    adapter: h.bili, brain: funny, store: h.store, config: BROWSE_DEFAULTS, now: () => new Date(h.clock.t), random: KEEP_ORDER,
    sleep: async () => {}, mood: new Mood({ db: h.db, tenantId: h.tenantId, now: () => h.clock.t }),
  });
  const before = (await h.mood.current()).ripple;
  await restarted.run({ count: 1 });
  assert.equal((await h.mood.current()).ripple, before);
});

test('审核 flash 的回答：不记、格式不对、太长、带网址、照抄评论的都丢', () => {
  const ok = '```json\n{"skip":false,"what":"橘猫半夜偷吃冻干被拍到","feel":"被抓包还装睡","mood":"好笑"}\n```';
  assert.deepEqual(checkNote(ok), { ok: true, note: { what: '橘猫半夜偷吃冻干被拍到', feel: '被抓包还装睡', mood: '好笑' } });
  assert.equal(checkNote('{"skip":true}').reason, 'skip');
  assert.equal(checkNote('不想看').reason, 'bad_output');
  assert.equal(checkNote('{"what":"橘猫偷吃","feel":"好","mood":"开心"}').reason, 'bad_output');
  assert.equal(checkNote(`{"what":"${'猫'.repeat(41)}","feel":"好笑","mood":"无"}`).reason, 'length');
  assert.equal(checkNote('{"what":"去 bilibili.com 看猫","feel":"好笑","mood":"无"}').reason, 'url_or_number');
  assert.equal(checkNote('{"what":"一只猫偷吃","feel":"被抓包了还在装睡太会了","mood":"无"}', ['这猫被抓包了还在装睡太会了']).reason, 'copied');
});

test('交给 flash 的资料：简介截短、空简介不放，热评最多 3 条', () => {
  const text = buildMaterial({ title: '猫', author: 'UP', region: '动物圈', desc: '-' },
    { tags: ['猫'], comments: [1, 2, 3, 4].map((n) => ({ text: `评论${n}` })) });
  assert.ok(!text.includes('简介'));
  assert.ok(text.includes('- 评论3') && !text.includes('评论4'));
  assert.ok(buildMaterial({ title: '猫', desc: '长'.repeat(300) }).includes(`${'长'.repeat(150)}…`));
});

// —— 聊天时给哪几条 ——

test('挑见闻：这个地方没提过的最新 3 条；30 分钟内刚提过的排前面；别的地方不受影响', () => {
  const now = new Date(T0);
  const note = (id, mentionedIn = {}) => ({ id, mentionedIn });
  const notes = [note(5), note(4, { g1: new Date(T0 - 10 * MINUTE).toISOString() }), note(3, { g1: new Date(T0 - 2 * HOUR).toISOString() }), note(2), note(1)];
  assert.deepEqual(pickNotes(notes, { placeKey: 'g1', now }).map((n) => [n.id, Boolean(n.followUp)]), [[4, true], [5, false], [2, false]]);
  assert.deepEqual(pickNotes(notes, { placeKey: 'g2', now }).map((n) => n.id), [5, 4, 3]);
});

test('见闻表：记“提过”按地方；到期的不给、每天清理；逛过的记录 30 天后删', async () => {
  const h = await setup();
  const base = { url: 'u', title: 't', source: 'popular', what: '一只猫偷吃', feel: '好笑', mood: '无', day: '2026-11-30' };
  const old = await h.store.write({ ...base, videoKey: 'v1', seenAt: new Date(T0 - 8 * 24 * HOUR) });
  const fresh = await h.store.write({ ...base, videoKey: 'v2' });
  await h.store.markMentioned([fresh.id], 'qq:group:200');
  assert.deepEqual((await h.store.forPlace('qq:group:200')).map((n) => [n.id, n.followUp]), [[fresh.id, true]]);
  assert.deepEqual((await h.store.forPlace('qq:group:201')).map((n) => n.id), [fresh.id], '到期的不给');
  await h.store.startTrip('2026-10-01');
  await h.db.query('UPDATE browse_trips SET started_at = $2 WHERE tenant_id = $1', [h.tenantId, new Date(T0 - 31 * 24 * HOUR)]);
  assert.deepEqual(await h.store.prune(), { notes: 1, trips: 1 });
  assert.equal(await h.store.forget(old.id), false);
  assert.equal(await h.store.forget(fresh.id), true);
});

test('见闻那一行：单独一行、写在句子里、全角括号都拿掉；没有就原样返回', () => {
  assert.deepEqual(extractNoteTags('[回 u1]\n我刚刷到一只猫\n[见闻 2]'), { text: '[回 u1]\n我刚刷到一只猫', used: [2] });
  assert.deepEqual(extractNoteTags('刷到一只猫【见闻1】【见闻 1】'), { text: '刷到一只猫', used: [1] });
  assert.deepEqual(extractNoteTags('[见闻 1]'), { text: '', used: [1] });
  assert.deepEqual(extractNoteTags('普通的话'), { text: '普通的话', used: [] });
});

test('给模型看的一段：没有见闻时是空的；编号从 1 开始，写刷到的时间', () => {
  assert.equal(notesSection([]), '');
  const text = notesSection([
    { seenAt: new Date('2026-11-30T04:30:00Z'), what: '猫偷吃', feel: '好笑', upName: 'UP', url: 'https://b/1', followUp: true },
    { seenAt: new Date('2026-11-27T14:00:00Z'), what: '做饭翻车', feel: '离谱', url: 'https://b/2' },
  ], { now: new Date(T0) });
  assert.ok(text.includes('- 见闻 1（今天中午，你刚在这里提过'));
  assert.ok(text.includes('- 见闻 2（3 天前晚上）讲的是：做饭翻车｜你当时觉得：离谱｜https://b/2'));
});
