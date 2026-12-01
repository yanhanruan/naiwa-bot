// 什么时候逛（docs/bilibili-browse-design.md 第 1 节）。
// - 和心情一样，北京时间早上 5 点换天。作息里每一段抽一分钟，种子用“租户 + 日期 + 第几段”：重启后同一天还是那个时间。
// - 每分钟看一眼：到了抽中的时间、这一段还没过完、今天这一段还没逛过，就逛。错过了整段就算了，不补。
// - 一段只逛一次：开逛前在 browse_trips 里占住这一段（见 BrowseStore.startTrip）。逛到一半重启，这一段也算逛过，不补。
// - 一次要逛十几、二十分钟（按真人的节奏，见 trip.js）。关机时 stop() 叫醒它、最多等几秒，不挡住关机。
import { createHash } from 'node:crypto';
import { silentLogger } from '../log.js';
import { MOOD_DEFAULTS, moodDay } from '../mood/mood.js';
import { dayMinute } from './config.js';

const MINUTE_MS = 60_000;

/**
 * 某一天每一段抽中的时间。
 * @param {string} day 'YYYY-MM-DD'（早上 5 点换天的那一天）
 * @returns {Array<{slot: number, at: Date, end: Date, count: number}>}
 */
export function slotTimes({ tenantId, day, slots, dayStartHour = MOOD_DEFAULTS.dayStartHour }) {
  // 这一天早上换天的那一刻（北京时间 = UTC+8）。
  const dayStart = Date.parse(`${day}T00:00:00Z`) + (dayStartHour - 8) * 3_600_000;
  return slots.map((s, slot) => {
    const from = dayMinute(s.start, dayStartHour);
    const to = dayMinute(s.end, dayStartHour);
    const seed = createHash('sha256').update(`${tenantId}\u001fbrowse\u001f${day}\u001f${slot}`).digest().readUInt32BE(0) / 2 ** 32;
    const pick = from + Math.floor(seed * (to - from));
    return { slot, at: new Date(dayStart + pick * MINUTE_MS), end: new Date(dayStart + to * MINUTE_MS), count: s.count };
  });
}

export class BrowseSchedule {
  /**
   * @param {object} opts
   * @param {import('./trip.js').BrowseTrip} opts.trip
   * @param {Array<{start: string, end: string, count: number}>} opts.slots 见 persona/bilibili.md 的“作息”
   */
  constructor({ trip, slots, tenantId = 'default', logger = silentLogger, now = () => new Date(), intervalMs = MINUTE_MS } = {}) {
    if (!trip || !slots) throw new Error('BrowseSchedule 需要 trip、slots');
    Object.assign(this, { trip, slots, tenantId, log: logger, now, intervalMs });
    this.timer = null;
    this.running = null;
  }

  start() {
    this.timer = setInterval(() => void this.tick(), this.intervalMs);
    this.timer.unref?.();
    return this;
  }

  // 停下定时器，叫正在逛的收工；最多等 timeoutMs（它可能正在等 flash 回话）。
  async stop(timeoutMs = 5_000) {
    clearInterval(this.timer);
    this.trip.stop?.();
    if (!this.running) return;
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); });
    await Promise.race([this.running, late]);
    clearTimeout(timer);
  }

  // 今天每一段几点逛。
  today() {
    return slotTimes({ tenantId: this.tenantId, day: moodDay(this.now().getTime()), slots: this.slots });
  }

  // 该逛的那一段（到了时间、还没过完）；没有就是 null。逛没逛过由 startTrip 判断。
  due() {
    const now = this.now().getTime();
    return this.today().find((s) => now >= s.at.getTime() && now < s.end.getTime()) ?? null;
  }

  async tick() {
    if (this.running) return null;
    const slot = this.due();
    if (!slot) return null;
    this.running = this.trip.run({ slot: slot.slot, count: slot.count }).catch((error) => {
      this.log.error('browse.tick_failed', { msg: '逛 B 站出错', error });
      return null;
    });
    try {
      return await this.running;
    } finally {
      this.running = null;
    }
  }
}
