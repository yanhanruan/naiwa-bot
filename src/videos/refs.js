// 从 QQ 消息段里认出 B 站视频（docs/bilibili-links-design.md 3.2 节）。纯函数，不连网络。
// - 卡片（json，以后有 xml 也一样）：整段当文字找第一个 B 站链接，找到了才算 B 站卡片；顺手记下卡片上的标题，读不到时退回用。
//   不按卡片种类写死字段；卡片里分享人的 QQ 号、昵称一律不读；
// - 文字：视频网址、b23 短链、单独的 BV 号（见 adapters/bilibili.js 的 parseVideoRefs）。
import { parseVideoRefs } from '../adapters/bilibili.js';

const APP_NAMES = new Set(['哔哩哔哩', 'bilibili', '哔哩哔哩bilibili', 'b站', 'B站']);
const MAX_TITLE_CHARS = 60;

function cut(text, max) {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('')}…`;
}

// 卡片上的标题：小程序卡片的 title 是“哔哩哔哩”、视频标题在 desc；图文分享卡片的视频标题在 title。
function cardTitle(card) {
  const meta = card?.meta && typeof card.meta === 'object' ? Object.values(card.meta)[0] : null;
  if (!meta || typeof meta !== 'object') return null;
  const title = [meta.title, meta.desc].find((t) => typeof t === 'string' && t.trim() && !APP_NAMES.has(t.trim()));
  return title ? cut(title.replace(/\s+/g, ' ').trim(), MAX_TITLE_CHARS) : null;
}

/**
 * 一个卡片段（json/xml）是不是 B 站分享。
 * @param {{sourceType: string, data: object, invalid?: true}} segment 规范化后的 opaque 段
 * @returns {{ref: object, title: ?string} | null}
 */
export function cardVideo(segment) {
  if (segment?.type !== 'opaque' || segment.invalid || !['json', 'xml'].includes(segment.sourceType)) return null;
  const raw = typeof segment.data?.data === 'string' ? segment.data.data : '';
  let card = null;
  if (segment.sourceType === 'json') {
    try {
      card = JSON.parse(raw);
    } catch {
      // 解析不了就当文字找
    }
  }
  const [ref] = parseVideoRefs(card ? JSON.stringify(card) : raw);
  return ref ? { ref, title: cardTitle(card) } : null;
}

// B 站卡片显示成“[B站分享：标题]”（群里刚才在聊、引用原文里用）。card 是 cardVideo() 的结果。
export const shareText = (card) => (card.title ? `[B站分享：${card.title}]` : '[B站分享]');

/**
 * 一句话里的 B 站视频，按消息段的先后。
 * @param {Array} segments 规范化后的消息段
 * @returns {Array<{index: number, from: 'card'|'text', ref: object, title: ?string}>}
 */
export function videosIn(segments) {
  const out = [];
  for (const [index, segment] of (segments ?? []).entries()) {
    if (segment?.type === 'text') {
      for (const ref of parseVideoRefs(segment.text)) out.push({ index, from: 'text', ref, title: null });
      continue;
    }
    const card = cardVideo(segment);
    if (card) out.push({ index, from: 'card', ...card });
  }
  return out;
}

// 同一个视频（同一个短链、同一个 BV 号的同一 P）的 key。
export function refKey(ref) {
  const id = ref.bvid ?? (ref.aid !== undefined ? `av${ref.aid}` : ref.shortUrl);
  return `${id}#${ref.page ?? 1}`;
}
