-- 009：B 站小号登录失效的时间（见 docs/bilibili-links-design.md 13.4 节）。
-- 奶蛙发现登录过期时写上（从什么时候开始），好了写回空；提醒服务读它，失效了提醒换 BILIBILI_COOKIE。
ALTER TABLE bot_status ADD COLUMN bilibili_login_failed_since timestamptz;
