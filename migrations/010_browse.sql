-- 010：奶蛙自己逛 B 站（见 docs/bilibili-browse-design.md）。
-- 两张表都不含群友的数据：见闻是奶蛙自己的，逛过的记录只有视频编号和数量。写入走连接池。

-- 1. 见闻：一条视频压成“讲了什么 + 它的感想”，带出处，刷到后 7 天删除。
--    day：哪一天刷到的（北京时间早上 5 点换天，同心情）；mood_counted：这条有没有真的挪过心情（一天最多一次）；
--    mentioned_in：在哪些地方提过，{"地方 key": "最后一次提的时间"}。
CREATE TABLE browse_notes (
  id           bigserial   PRIMARY KEY,
  tenant_id    text        NOT NULL,
  video_key    text        NOT NULL,
  url          text        NOT NULL,
  title        text        NOT NULL,
  up_name      text,
  source       text        NOT NULL,
  what         text        NOT NULL,
  feel         text        NOT NULL,
  mood         text        NOT NULL CHECK (mood IN ('好笑', '讨厌', '无')),
  mood_counted boolean     NOT NULL DEFAULT false,
  day          date        NOT NULL,
  seen_at      timestamptz NOT NULL,
  expires_at   timestamptz NOT NULL,
  mentioned_in jsonb       NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX browse_notes_recent ON browse_notes (tenant_id, seen_at DESC);

-- 2. 逛过的记录：一次一行。slot 是今天第几段（从 0 开始）；手动逛（naiwa browse now）没有段。
--    同一天同一段只能有一行：开逛前先插这一行占住，重启后不会重复逛。
--    looked：这次看过的视频（包括 flash 说不记的），用来判断“看过没有”；30 天后删除。
CREATE TABLE browse_trips (
  id          bigserial   PRIMARY KEY,
  tenant_id   text        NOT NULL,
  day         date        NOT NULL,
  slot        smallint,
  started_at  timestamptz NOT NULL,
  finished_at timestamptz,
  outcome     text        CHECK (outcome IN ('ok', 'budget', 'blocked', 'stopped', 'failed')),
  looked      text[]      NOT NULL DEFAULT '{}',
  written     integer     NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX browse_trips_slot ON browse_trips (tenant_id, day, slot) WHERE slot IS NOT NULL;
CREATE INDEX browse_trips_recent ON browse_trips (tenant_id, started_at DESC);
