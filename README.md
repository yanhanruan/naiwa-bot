# 奶蛙（naiwa-bot）

奶蛙是一个有个性的 QQ 群聊机器人，定位是**商业客服**：说话像群友，有正事时答得准、靠得住。以后还要接 B 站、微信群、抖音、小红书。

- 接 QQ：[SnowLuma](deploy/snowluma/)（OneBot v11）登录一个 QQ 小号，奶蛙通过 WebSocket 连它。
- 回复：DeepSeek（`deepseek-v4-pro` 写回复，`deepseek-flash` 看图、提炼记忆）。
- 数据：PostgreSQL。全部跑在 Docker 里。
- 代码：Node ≥ 22.4，纯 ESM。

人设在 [persona/naiwa.md](persona/naiwa.md)，聊天准则在 [persona/social-rules.md](persona/social-rules.md)，每一档心情的语气和口癖在 [persona/moods/](persona/moods/)。改这些文件不用改代码，重启奶蛙生效。

## 现在能做什么

10 个模块都已完成，详情和每一步的记录见 [路线图](docs/roadmap.md)。

| 能力 | 一句话 | 详见 |
| --- | --- | --- |
| 群里什么时候说话 | @、引用它一定回；开头叫名字、刚聊过的人说的话交给模型判断；连着发的几句一起看；只 @ 不说话时，1 分钟内说过话就接着聊，否则回“干嘛蛙” | [Module 7](docs/module-07-group-chat-design.md)、[7b](docs/module-07b-burst-merge-design.md) |
| 听懂上下文 | 群里刚才在聊什么、最近 20 条对话、引用带原文 | [调研](docs/naiwa-smartness-research.md) |
| 看懂图片 | 叫到它时看图、认小黄脸和商城表情 | [设计](docs/image-understanding-design.md) |
| 记得人和事 | 从聊天里提炼带出处的短事实；私聊的事不进群；到期自动删；可以按人删除 | [记忆 v2](docs/memory-v2-design.md) |
| 心情 | 每天一个基调，被夸、被骂会起伏，几小时回落；全局一份，不按人记情绪 | [Module 8](docs/module-08-mood-design.md) |
| 管理命令 | 花费上限、不理的号、每个群说不说话，改完不用重启 | [Module 9](docs/module-09-admin-design.md) |
| 部署和排查 | Docker 一条命令更新；崩了自己回来；每天备份并演练恢复；出问题 QQ 加手机提醒；一条命令查一句话卡在哪 | [Module 10](docs/module-10-deploy-design.md)、[部署与运维](docs/deploy.md) |

还没做：按知识库回答、转人工、多租户、其他平台。见路线图末尾“商业客服待规划项”。

## 部署

新机器从零开始，照 [部署与运维](docs/deploy.md) 第 1 节一步步来。平时只需要记住：

| 想做什么 | 敲什么 |
| --- | --- |
| 更新代码后重新部署 | `git pull`，然后 `npm run deploy` |
| 看谁在跑 | `docker compose ps` |
| 看奶蛙在输出什么 | `docker compose logs -f bot`（Ctrl-C 只是不看，奶蛙不停） |
| 停下 / 再开起来 / 重启 | `docker compose stop bot` / `start bot` / `restart bot` |
| 查一句话走到了哪一步 | `npm run trace`，例如 `npm run trace -- 私聊 <QQ 号>` |

`npm run deploy` 就是 `docker compose up -d --build`，外加把提交号记进镜像：按最新代码重新打包，只换掉变了的容器，数据库里的数据不受影响。

## 管理命令

都在本目录下敲，以 `npm run naiwa --` 开头：

| 想做什么 | 命令 |
| --- | --- |
| 奶蛙现在怎么样 | `npm run naiwa -- status` |
| 让某个群闭嘴 / 只回 @ / 正常说话 | `npm run naiwa -- group <群号> off`（`at`、`on`；`reset` 跟着默认） |
| 不理某个号（比如别的机器人） | `npm run naiwa -- ignore add <QQ 号>`（`remove` 去掉） |
| 看花费、改每天上限 | `npm run naiwa -- budget`、`npm run naiwa -- budget set 30` |
| 看 / 改今天的心情 | `npm run naiwa -- mood`、`npm run naiwa -- mood set 开心` |
| 看奶蛙记住的事、删一条 | `npm run naiwa -- facts <QQ 号或群号>`、`npm run naiwa -- fact-forget <编号>` |
| 删一个人的全部数据 | 先停奶蛙，`npm run naiwa -- forget-person qq:user:<QQ 号>`（先预览，加 `--yes` 才删） |

改设置不用重启：正在跑的奶蛙最多 10 秒读到，命令会告诉你什么时候生效。全部命令见 `npm run naiwa -- help`；其中 `act`、`approve`、`proactive-on` 是预留的，还没接上。

## 开发

```bash
npm ci
```

```bash
npm test
```

- `npm test` 不需要起任何服务：数据库用进程内的 PGlite，QQ 和 DeepSeek 用本地假服务端。
- 设了 `TEST_DATABASE_URL`（指向一个**专用的测试库**）时，还会在真实 PostgreSQL 上再跑一遍。
- 测某个分支：`docker compose stop bot`，在那个工作区里 `npm run bot`，测完 Ctrl-C，再 `docker compose start bot`。
- 效果评测要调真模型、会花钱：`npm run eval:participation`（群里说不说话、听没听懂）、`npm run eval:memory`（记忆提炼）、`npm run eval:images`（看图）、`npm run sim:group`（按真实时间模拟两个群友）。

配置在 `.env`，从 [.env.example](.env.example) 复制，里面每一项都有说明。

## 目录

```
persona/            人设、聊天准则、每一档心情的说法
src/qq-handler.js   QQ 消息处理：判断回不回、拼提示、调模型、发送、记录
src/runtime/        会话排队、攒“一轮”、群里什么时候说话、群里最近的聊天、去重
src/context/        全局代号、对话历史、对人的印象
src/memory/         记忆：提炼、取用、到期、按人删除
src/images/         看图：挑图、下载、交给 flash 写描述
src/mood/           心情：每日基调、日内起伏、给模型看的说法
src/model/          调 DeepSeek：时限重试、花费估算、每日上限、限速
src/adapters/       OneBot 客户端（重连、超时、节流）、B 站只读
src/admin/          设置和心跳（管理命令读写）
src/ops/            日志查询（trace）、提醒、备份检查
src/storage/        PostgreSQL 连接、迁移、运行锁
migrations/         数据库迁移（001…）
bin/                fish-bot.mjs 奶蛙本体，naiwa.mjs 管理命令
scripts/            备份恢复、trace、提醒、评测
docs/               路线图、各模块设计、部署与运维
```

整体怎么连起来的见 [架构](docs/architecture.md)。`src/` 里的 `fish.js`、`character.js`、`bridge.js`、`policy.js`、`scheduler.js` 和 `bin/fish-daemon.mjs` 是旧原型留下的，审批和主动做事预留着，还没接到真实动作上。
