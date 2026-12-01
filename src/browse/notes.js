// 见闻和逛过的记录（表 browse_notes、browse_trips，迁移 010；docs/bilibili-browse-design.md 第 3、4 节）。
// 两张表都不含群友的数据，读写都走连接池。日志里不写见闻内容。

const DAY_MS = 86_400_000;
const COLUMNS = `id, video_key, url, title, up_name, source, what, feel, mood, mood_counted,
  to_char(day, 'YYYY-MM-DD') AS day, seen_at, expires_at, mentioned_in`;

export const NOTES_DEFAULTS = {
  keepDays: 7, // 见闻刷到后存几天
  tripKeepDays: 30, // 逛过的记录存几天
  seenDays: 7, // 多少天内看过的视频不再看
  perRound: 3, // 每轮最多给模型几条
  followUpMs: 30 * 60_000, // 在一个地方提过以后，这么久内还给（标“刚提过”），方便追问
};

function noteOf(row) {
  return {
    id: Number(row.id),
    videoKey: row.video_key,
    url: row.url,
    title: row.title,
    upName: row.up_name,
    source: row.source,
    what: row.what,
    feel: row.feel,
    mood: row.mood,
    moodCounted: row.mood_counted,
    day: row.day,
    seenAt: row.seen_at,
    expiresAt: row.expires_at,
    mentionedIn: row.mentioned_in ?? {},
  };
}

/**
 * 每轮交给模型哪几条（第 4.1 节）：这个地方 30 分钟内刚提过的排前面（标 followUp），再加这个地方没提过的最新几条；一共最多 limit 条。
 * @param {Array<ReturnType<typeof noteOf>>} notes 没到期的见闻，新的在前
 */
export function pickNotes(notes, { placeKey, now = new Date(), limit = NOTES_DEFAULTS.perRound, followUpMs = NOTES_DEFAULTS.followUpMs }) {
  const followUps = [];
  const fresh = [];
  for (const note of notes) {
    const at = note.mentionedIn[placeKey];
    if (!at) fresh.push(note);
    else if (now.getTime() - Date.parse(at) < followUpMs) followUps.push({ ...note, followUp: true });
  }
  return [...followUps, ...fresh].slice(0, limit);
}

export class BrowseStore {
  constructor({ db, tenantId = 'default', now = () => new Date(), ...options } = {}) {
    if (!db) throw new Error('BrowseStore 需要 db（见 src/storage 的 openStorage）');
    this.db = db;
    this.tenantId = tenantId;
    this.now = now;
    const given = Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined));
    this.options = { ...NOTES_DEFAULTS, ...given };
  }

  // —— 见闻 ——

  async write({ videoKey, url, title, upName = null, source, what, feel, mood, day, seenAt = this.now() }) {
    const expiresAt = new Date(seenAt.getTime() + this.options.keepDays * DAY_MS);
    const { rows } = await this.db.query(
      `INSERT INTO browse_notes (tenant_id, video_key, url, title, up_name, source, what, feel, mood, day, seen_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING ${COLUMNS}`,
      [this.tenantId, videoKey, url, String(title).slice(0, 80), upName, source, what, feel, mood, day, seenAt, expiresAt],
    );
    return noteOf(rows[0]);
  }

  // 没到期的见闻，新的在前。
  async alive({ limit = 100 } = {}) {
    const { rows } = await this.db.query(
      `SELECT ${COLUMNS} FROM browse_notes
        WHERE tenant_id = $1 AND expires_at > $2 ORDER BY seen_at DESC, id DESC LIMIT $3`,
      [this.tenantId, this.now(), limit],
    );
    return rows.map(noteOf);
  }

  // 这一轮交给模型的见闻（见 pickNotes）。
  async forPlace(placeKey) {
    return pickNotes(await this.alive(), { placeKey, now: this.now(), limit: this.options.perRound, followUpMs: this.options.followUpMs });
  }

  // 这几条在这个地方提过了。
  async markMentioned(ids, placeKey) {
    if (!ids.length) return;
    await this.db.query(
      `UPDATE browse_notes SET mentioned_in = mentioned_in || jsonb_build_object($3::text, $4::text)
        WHERE tenant_id = $1 AND id = ANY($2::bigint[])`,
      [this.tenantId, ids, placeKey, this.now().toISOString()],
    );
  }

  async markMoodCounted(id) {
    await this.db.query('UPDATE browse_notes SET mood_counted = true WHERE tenant_id = $1 AND id = $2', [this.tenantId, id]);
  }

  // 这一天（早上 5 点换天）有没有见闻已经挪过心情。
  async moodCountedOn(day) {
    const { rows } = await this.db.query(
      'SELECT 1 FROM browse_notes WHERE tenant_id = $1 AND day = $2 AND mood_counted LIMIT 1', [this.tenantId, day],
    );
    return rows.length > 0;
  }

  async forget(id) {
    const { rowCount } = await this.db.query('DELETE FROM browse_notes WHERE tenant_id = $1 AND id = $2', [this.tenantId, id]);
    return rowCount > 0;
  }

  // 到期的见闻、30 天前的逛过记录，每天清理一次。
  async prune() {
    const now = this.now();
    const notes = await this.db.query('DELETE FROM browse_notes WHERE tenant_id = $1 AND expires_at <= $2', [this.tenantId, now]);
    const trips = await this.db.query('DELETE FROM browse_trips WHERE tenant_id = $1 AND started_at < $2',
      [this.tenantId, new Date(now.getTime() - this.options.tripKeepDays * DAY_MS)]);
    return { notes: notes.rowCount, trips: trips.rowCount };
  }

  // —— 逛过的记录 ——

  /**
   * 开逛前占住这一段：同一天同一段已经有了就返回 null（逛过了，或者另一个进程正在逛）。slot 为 null 是手动逛，不占段。
   * @returns {Promise<number|null>} 这一次的编号
   */
  async startTrip(day, slot = null) {
    const { rows } = await this.db.query(
      `INSERT INTO browse_trips (tenant_id, day, slot, started_at) VALUES ($1, $2, $3, $4)
       ON CONFLICT DO NOTHING RETURNING id`,
      [this.tenantId, day, slot, this.now()],
    );
    return rows.length ? Number(rows[0].id) : null;
  }

  async finishTrip(id, { outcome, looked = [], written = 0 }) {
    await this.db.query(
      'UPDATE browse_trips SET finished_at = $3, outcome = $4, looked = $5, written = $6 WHERE tenant_id = $1 AND id = $2',
      [this.tenantId, id, this.now(), outcome, looked, written],
    );
  }

  // 7 天内看过的视频（包括 flash 说不记的）。
  async seenVideos() {
    const { rows } = await this.db.query(
      `SELECT DISTINCT unnest(looked) AS key FROM browse_trips WHERE tenant_id = $1 AND started_at > $2`,
      [this.tenantId, new Date(this.now().getTime() - this.options.seenDays * DAY_MS)],
    );
    return new Set(rows.map((r) => r.key));
  }

  async tripsOn(day) {
    const { rows } = await this.db.query(
      `SELECT id, slot, started_at, finished_at, outcome, cardinality(looked) AS looked, written FROM browse_trips
        WHERE tenant_id = $1 AND day = $2 ORDER BY started_at`,
      [this.tenantId, day],
    );
    return rows.map((r) => ({
      id: Number(r.id), slot: r.slot, startedAt: r.started_at, finishedAt: r.finished_at, outcome: r.outcome,
      looked: Number(r.looked), written: Number(r.written),
    }));
  }
}
