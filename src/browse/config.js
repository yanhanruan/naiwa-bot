// 奶蛙逛 B 站的作息和口味：persona/bilibili.md（见 docs/bilibili-browse-design.md 第 2 节）。
// 和心情的口癖一样，改文件、重启生效。缺了哪一段就用默认值；整个文件没有，全用默认值。
import { existsSync, readFileSync } from 'node:fs';
import { REGIONS } from '../adapters/bilibili.js';

export const BROWSE_DEFAULTS = {
  slots: [
    { start: '12:00', end: '13:30', count: 3 },
    { start: '18:00', end: '19:30', count: 3 },
    { start: '22:00', end: '23:30', count: 3 },
  ],
  regions: ['动物圈', '美食', '鬼畜', '知识'], // 只能写读取层 REGIONS 里有的（B 站排行没有“资讯”）
  taste: '喜欢小动物、抽象鬼畜、做饭翻车和离谱的二创，也关心时事和新出的资讯，想跟上大家在聊什么；不爱看说教、营销号和带货。',
  avoid: ['军事', '灾难', '事故', '带货'],
};

const SLOT_LINE = /^(\d{1,2}):(\d{2})\s*[-–~～到]\s*(\d{1,2}):(\d{2})(?:\s*看\s*(\d+)\s*条)?$/;
const clock = (h, m) => `${String(h).padStart(2, '0')}:${m}`;
const minutesOf = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));

// 按“## 标题”切成几段：{ 标题: 正文 }。
function sections(text) {
  const out = {};
  let current = null;
  for (const line of String(text).split('\n')) {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading) {
      current = heading[1];
      out[current] = [];
    } else if (current) {
      out[current].push(line);
    }
  }
  return out;
}

const listItems = (lines) => lines.map((l) => /^\s*[-*]\s+(.+?)\s*$/.exec(l)?.[1]).filter(Boolean);

/**
 * 读懂 persona/bilibili.md 的内容。写错的行跳过，warnings 里说是哪一行。
 * @returns {{slots: Array<{start: string, end: string, count: number}>, regions: string[], taste: string, avoid: string[], warnings: string[]}}
 */
export function parseBrowseConfig(text) {
  const parts = sections(text);
  const warnings = [];
  const config = { ...BROWSE_DEFAULTS, warnings };
  if (parts['作息']) {
    const slots = [];
    for (const item of listItems(parts['作息'])) {
      const m = SLOT_LINE.exec(item);
      const slot = m && { start: clock(m[1], m[2]), end: clock(m[3], m[4]), count: m[5] ? Number(m[5]) : 3 };
      // 结束要晚于开始；不跨早上 5 点换天（23:00-01:00 这种可以，04:30-05:30 不行）。
      const ok = slot && Number(m[1]) < 24 && Number(m[3]) < 24 && slot.count >= 1 && slot.count <= 10
        && dayMinute(slot.end) > dayMinute(slot.start);
      if (ok) slots.push(slot);
      else warnings.push(`作息这一行看不懂，跳过：${item}`);
    }
    config.slots = slots;
  }
  if (parts['爱看的分区']) {
    config.regions = listItems(parts['爱看的分区']).filter((name) => {
      if (Object.hasOwn(REGIONS, name)) return true;
      warnings.push(`爱看的分区里“${name}”读不了（B 站排行只有这些：${Object.keys(REGIONS).join('、')}），跳过`);
      return false;
    });
  }
  if (parts['口味']) config.taste = parts['口味'].join('\n').trim();
  if (parts['不看']) config.avoid = parts['不看'].join(' ').split(/[\s,，、]+/).filter(Boolean);
  return config;
}

export function loadBrowseConfig(path) {
  if (!existsSync(path)) return { ...BROWSE_DEFAULTS, warnings: [] };
  return parseBrowseConfig(readFileSync(path, 'utf8'));
}

// 从早上 5 点（换天）算起的第几分钟：凌晨 0–5 点排在当天最后。
export function dayMinute(hhmm, dayStartHour = 5) {
  return (minutesOf(hhmm) - dayStartHour * 60 + 24 * 60) % (24 * 60);
}
