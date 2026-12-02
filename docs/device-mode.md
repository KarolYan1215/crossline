# 设备模式：托管站是唯一主账本，本机只做本机的事

2026-10-22，本人决定。

## 问题

本人的账号此前有两份：托管内测（app.crossline.lol）上的一份和这台 Windows 电脑上常驻版（127.0.0.1:3210）的一份，靠 `scripts/ledger-sync.ts` 每小时把「本人最后操作的那一边」整本复制到另一边。两边的 worker 各自跑同一套倒推、步骤规划、助手任务，用的是同一个 ChatGPT 额度；一边的结果随后被另一边覆盖。额度花了两遍，结果只留一遍。

## 决定

- **托管站是唯一的主账本。** 计划、任务、访谈、邮箱、日历、助手、所有模型工作只在托管站做。
- **本机降为这个账号的一台「设备」。** 只做必须在这台电脑上做的事，结果立即发给托管站；不再两向整本复制账本（2026-11-03 起托管站的账本单向镜像到本机，见「本机账本的镜像」）。
- 定时的整本同步停止：「Crossline Ledger Sync」计划任务已于 2026-10-22 停用。`scripts/ledger-sync.ts`、`pack-for-server.ts`、`migrate-workspace.ts` 保留，只用于一次性搬迁。

## 连接

1. 托管站 设置 → 通用 →「这台电脑」：点「生成设备令牌」。令牌只显示一次，托管账本只存它的 sha256（`device.token.sha256`，与健康、收集、记账、录音令牌同一种做法，`issueDeviceToken(ctx, "device")`）。再生成一次，旧令牌立即失效；「撤销」删除它，设备的下一次发送就被拒绝。
2. 本机打开 `http://127.0.0.1:3210/device`（设备模式下唯一留在本机的页面），填托管站地址和令牌，点「连接」。本机先用令牌请求一次 `GET /api/device/hello`，通过才保存：
   - 地址存在 `data/device/link.json`（不是机密，网页据此判断设备模式），连同令牌所属账号的邮箱（`email`，已连接的卡片上显示「网页版账号」）；
   - 令牌用 DPAPI 加密存在 `data/secrets/machine/device-token.bin`（`createDpapiSecretStore`，只有这个 Windows 用户能解开，不进账本、不进备份）。
   选择文件而不是环境变量：本人在页面上就能连上和断开，不用改启动脚本；令牌也不会出现在进程环境里。
   - **令牌属于哪个账号（2026-11-29）。** 那天本人在托管站登着自己的另一个账号生成了令牌，贴到本机后第一次镜像把本机整个账本换成了那个账号的，只留下当天的 `.mirror-<日期>.bak`，没有人问过。从此 `hello` 的答复带上令牌所属账号的邮箱（`principals.better_auth_user_id` → Better Auth 用户，`authUserEmail`；只给持有效设备令牌的一方，只是那个账号自己的）。本机的 `/api/device/link` 从本机会话取这台电脑自己账号的邮箱（不取页面提交的），交给 worker 比较（`createDeviceLinkService`）：
     - 两个邮箱相同：直接连接。
     - 不同，或任一方说不出邮箱（旧版托管站、本机没有会话）：不连接，答 `DEVICE_LINK_OTHER_ACCOUNT`（HTTP 200、`ok: false`，带两个邮箱和备份目录），卡片显示「这个令牌属于 xxx，这台电脑现在是 yyy 的。连接后本机内容会换成 xxx 的账本（本机账本先备份到 …）」和「备份本机账本并连接」按钮。检查在 worker 里，不只在页面上：没有 `confirm: true` 的请求一律这样答。
     - 本人确认后，worker 先用 SQLite 在线备份把本机账本复制成 `data/crossline.db.link-<时间>.bak`（`backupBeforeLink`，`apps/worker/src/device/mirror.ts`），成功才保存连接并重启，答复和卡片都给出这份备份的路径；备份失败答 `DEVICE_LINK_BACKUP_FAILED`，不连接。它有自己的名字：不会被当天已有的 `.mirror-<日期>.bak` 挡掉，也不随那三份一起轮换删除（事故当天，当天那份是本人原账本唯一的副本，再连一次不能把它换掉）。镜像自己每天第一次替换前的备份照旧。
3. 保存后 worker 自行退出，常驻的守护循环（`keep-running.ps1`）几秒后以设备模式重新启动它。断开（同一页面「断开」）同样重启回完整模式。

## 设备模式下本机做什么

只有这些，且都不调用模型：

| 本机的事 | 怎么做 | 发给托管站 |
| --- | --- | --- |
| 屏幕活动、作息（长时间空闲）、键鼠节律 | 原有的活动读取器写进本机暂存账本，规则不变 | `POST /api/device/activity`：每天合计、按小时合计、长空闲段、键鼠刻钟合计、按类别的时段，和各项同意的状态 |
| 授权文件夹 | 授权时已有的文件只列清单，先把清单（相对路径、大小、日期，不含内容）发 `POST /api/device/folder-screen` 由托管站的模型筛（最多留 200 个），只读入留下的；之后新写的文件照常读入。规则（排除、私密文件、凭据）不变，在本机代码里执行（D3，2026-11-22） | `POST /api/device/sources`：每个文件的文字、文件名、原文件 sha256、所属文件夹；排除后发删除 |
| 本机录音 | 本机 Whisper 转写 | `POST /api/device/recordings`：转写文字和录音的 sha256、时长 |
| Codex/Claude Code 使用记录 | 原有的时间汇总 | 随活动一起发（只有汇总） |
| Outlook 日历（只读，2026-11-29；托管站还没有这个微软账号的读取登录时才读） | 本机自己的微软登录读连接前在本机勾选的日历（见下文「Outlook 日历」） | `POST /api/device/calendar`：每个日历的键、名称和日程（id、标题、开始、结束、地点） |
| 授权的 git 仓库的提交（2026-11-24） | 本页「提交记录」列出的仓库（`git.repos`），`git log` 不经 shell，只取提交号、作者时间、提交说明首行、改动的文件名（每条最多 30 个）和是否在默认分支；不读 diff；文件名与说明先过 `maskPrivate` | `POST /api/device/commits`：每条提交一个 `git.commit_seen` 事件（键 `git.commit_seen:<仓库名>:<提交号>`） |

暂存账本就是本机原来的 `data/crossline.db`、原来那个工作区：同意开关、文件夹授权和排除规则都留在本机（文件夹路径只在这台电脑上有意义），在 `/device` 页面设置；发出去的只是结果。

### 录音：本机转写，只发文字

两条路比过：上传音频到托管站的收件箱，或本机转写后只发文字。选后者：

- 一小时录音的音频几十 MB，文字几十 KB；
- 托管站的转写容器只在夜里跑、750 MB 内存，本机的 CPU 闲着也是闲着，转写不花任何额度；
- 音频不离开这台电脑，比上传更少暴露。

托管站收到后照常写 `recording.transcribed` 事件（以录音 sha256 为键），所以同一段录音若又从手机上传，托管站认得出来，不会再转一次；之后的摘要（模型工作）由托管站做。

### 隐私

- 应用名永不离开本机。按类别的时段里，应用只以「本机随机盐 + 应用名」的哈希前 8 位表示，只用来数「切换了几次」，托管站不知道是什么应用。
- **窗口标题（2026-11-24 起，本人决定，docs/plans/execution-gates-1124.md 第 3、4 轮）：** 「应用与窗口」这一级同意开着时，时段带标题上传（第一次最近 8 天，之后最近 1 天），J3 由模型按标题归类。标题离开本机前在本机确定性打码（`maskPrivate`）：提到「仅本地」文件夹（完整路径，或四个字以上的文件夹名）、或命中 PDK 关键词的，整条换成 `[仅本地]`。托管站按「工作区 + 开始时间 + 应用」覆盖写（`upsertDeviceActivitySegments`，重发不重复），并照本机的规矩：标题 14 天后清空，记录 90 天后删除。此前「标题永不离开本机」的规则到此为止。
- **「仅本地」文件夹与 PDK 关键词（同日）：** 授权文件夹可标「仅本地」（`sources.folders[].localOnly`，在本页或完整版的文件夹卡片上勾），路径或文件名命中 PDK 关键词（`privacy.pdkTerms`，默认工艺库与版图扩展名，本人可加）的文件同样处理：内容永不读取、不抽取、不转写、不列给模型，只记一条打码记录（`[仅本地]` + 扩展名、修改时间、大小）作为「有改动」的证据。标记之前已读入的内容在下一次读取时移除，托管站随之删掉。
- 本机暂存账本里的标题照旧 14 天后清空。
- 文件夹里被排除的、疑似私密的、含凭据的文件本机根本不读，也就不会发。
- 某项同意关掉时，托管站删掉这一项已收到的数据（与本机「关掉即删除」一致）。

### Outlook 日历：托管站读，电脑兜底（2026-11-29）

此前设备模式下谁都不读 UW Outlook：本机 worker 在设备模式下不跑日历同步（`calendar_sync` 属于托管站），托管站又没有微软登录，于是电脑一连上网页版，Outlook 的日程就不再进计划。当天先做了一版由电脑读（下文「电脑兜底」），它有两个限制：连着网页版时改不了读哪些日历，电脑关机时不更新。

本人的方向（2026-11-29）：网络读取在托管站跑；密钥只放在跑读取的那一边；选自由度更高的一边——电脑关机时照常、手机上能设置。所以 Microsoft Graph 改在托管站上按账号跑，读和写都是：

- **托管站有了微软应用。** 与安装版同一个公共客户端（`9acb99fe-…`，租户 `2ca68321-…`，设备码登录，没有客户端密钥），由 `deploy/server/ensure-env.sh`（新服务器由 `make-env.sh`）写进 `/srv/crossline/app.env` 的 `CROSSLINE_MS_CLIENT_ID`、`CROSSLINE_MS_TENANT_ID`；web 和 worker 都读这个文件，`graphConfigured()` 为真，日历卡片出现。
- **令牌缓存按账号分开。** 安装版照旧一台机器一份（DPAPI 文件，归一个工作区，`graphLoginOwner`）。托管站上每个工作区一份：worker 密钥库里的 `<工作区>/msal-graph-cache`（`graphCachePlugin` 的 `own`，`CROSSLINE_SECRET_KEY` 加密），读取和写入两个会话共用这一份（与安装版一样）；别的账号的会话读不到它（`graph-cache.test.ts`）。删除账号时整个工作区的密钥目录一起删。
- **网页上的读取登录。** 设置 → 日历与连接 →「读取的日历」卡片里「登录读取账号」：设备码，和写入账号的登录同一个流程（`createWriteLogin` 的 `subject: "calendar.read"`，`/api/calendar/read-login` → `/v1/calendar/read-login`，只在托管站有），授权 User.Read、Calendars.Read、Tasks.Read。登录后立即同步一次，卡片列出这个账号的日历，在网页上（手机上也行）勾选读哪几个（`calendar.sources`，托管站这个工作区自己的）。
- **托管 worker 读。** 每轮日历同步用这个工作区自己的会话读勾选的日历（`GraphReadSource`，只读），连同订阅日历和电脑还在读的日历（下一条）一起排进计划。第一次接手一个电脑在读的账号时，勾的是电脑在读的那几个日历（`seedNewAccounts` 的 `preferred`），不是默认日历，计划里的日程不会少；键与电脑读时相同（`<账号>:<日历>`），块接得上。
- **哪一边在读：`calendar.graph.read`。** 托管 worker 每轮记下这个工作区里能拿到读取令牌的微软账号（`[{id, username}]`，变了才写；只为写入登录、没有读取授权的账号不算）。账号设置（`ACCOUNT_SETTINGS`），所以经镜像到达电脑。读者：电脑的 `outlook_read`（不再读这些账号，全部由托管站读时不再发送）；托管站（`deviceCalendarSources` 忽略电脑发来的这些账号的日历，`applyDeviceCalendar` 不因电脑不再发它们而撤块，所以同一个日程不会出现两次，也不会被撤掉）；设置页（「Outlook 由网页版读取：<账号>」）。归属：细节。
- **写入。** 托管站的 Graph 写入器用这个工作区自己的写入会话，写这个账号的 Crossline 日历（`calendar.write.account`），规则一条不变：只写名为 `Crossline` 的日历，只改本应用建的、本人没改过的事件，只删未来的，预览和预排块从不写。写入账号仍在「日历」卡片上用「获取登录代码」登录。托管站自 2026-11-29 起自己写（本人「去掉，自动写日历」）：`ensure-env.sh` 删掉了 `make-env.sh` 最初写的 `CROSSLINE_AUTO_PUBLISH=off`，计划一变或每 10 分钟就写，不必再点「发布」。
- **连着网页版的电脑。** `calendar/write-login`、`calendar/read-login` 不再留在本机（`REPLICA_LOCAL_ROUTES`），读和写都转给托管站（`REPLICA_FORWARDED_READS` 管状态的 GET），所以这台电脑的页面和手机上的卡片做的是同一件事。`calendar.write.account`、`calendar.publish.failure`、`calendar.sync.failure` 一并改为账号设置：电脑页面上的「日历」卡片和待确认显示的是托管站的状态，不再是连接前本机留下的「写入未完成」。

#### 电脑兜底：只在托管站还没有这个账号的读取登录时

- **本机：** 设备 worker 每一轮（与文件夹同一个间隔，默认 15 分钟）用本机的读取登录（`createGraphAuthSession` `access: "read"`，同一份 DPAPI 缓存，`apps/worker/src/device/outlook.ts`）读 `calendar.sources` 里勾选的日历（这几个设置是本机的，镜像不覆盖；`Crossline · …` 自己的日历不读），跳过 `calendar.graph.read` 里托管站自己读的账号；一个都不剩时这一轮不读也不发。每个日历从头读一遍窗口（过去 7 天到未来 63 天，`calendarView/delta` 读到最后一页），去掉删除和取消的。只读：`GraphReadSource` 没有写的方法，`outlook.test.ts` 检查这个文件不碰 Graph 写入器。本机这个工作区不是这台电脑微软登录的主人（`mayUseGraphLogin`）时不读。
- **发什么：** 每个日历的键（`<账号>:<日历>`，与连接前本机读时同一个，所以以前的日程块接得上）、名称，和每个日程的 id、iCalUid、标题、开始、结束、地点；不发正文、参会人、组织者。经发件箱 `POST /api/device/calendar`，`cleanCalendarPayload` 只留这些字段（每次最多 10 个日历、每个 1000 个日程）。内容变了才发，没变每 6 小时发一次（托管站据此显示「最近读取」）；新的一份替换还没发出去的旧的。
- **读失败不发。** 任何一个日历这一轮读不到（登录过期、断网、限流），这一轮整个不发：少一个日历在托管站看来就是那个日历空了。托管站保留上一次收到的。
- **托管站：** 收到的一份存在 `device.calendar`（`device.` 开头，镜像不发回本机），替换上一份；托管 worker 的日历同步把其中每个日历当作一个来源（`deviceCalendarSources`，和订阅日历一样每次整份、对自己的块有权威），托管站自己读的账号除外。电脑关机时，最近一次读到的日程留在计划里。本机不再发的日历（在本机取消勾选、全部取消时发空列表），它的块立即从计划里移除，托管站自己读的账号的除外。
- **设置页：** 托管站 设置 → 日历与连接 的「Outlook 日历」卡片：由这台电脑读取、哪几个日历、多少日程、最近读取时间；只列托管站不读的账号的日历，没有就不显示。
- 设置键 `device.calendar`（读者：托管 worker 的日历同步 `deviceCalendarSources`、设置页 `outlookReadStatus`；归属：细节）；设备路由 `POST /api/device/calendar`；设备 worker 的一步 `outlook_read`。

**这次新增**（2026-11-29，接手到托管站）：设置键 `calendar.graph.read`（读者与归属见上）；路由 `/api/calendar/read-login`、supervisor `/v1/calendar/read-login`（读者：「读取的日历」卡片）；`person.decided` 的 subject `calendar.read`（本人授权托管站读取，审计）；托管站 env 填上原有的 `CROSSLINE_MS_CLIENT_ID`、`CROSSLINE_MS_TENANT_ID`。无新事件类型、ask 种类、环境变量名。对 Outlook 只读；Graph 写入只有原来的 Crossline 日历写入器。

**未核实：** 托管站上的第一次登录还没做过。同一个应用、同一个人，已在安装版同意过的权限不需要再同意；但学校租户的条件访问若按地点或设备拦截设备码登录的令牌（令牌在新加坡的服务器上兑换），第一次登录会报错，那时电脑兜底照常读。

## 不做的事

设备模式下本机 worker 不启动 Codex，不跑：收集分析、倒推、步骤规划、教程、验收关卡、访谈、邮箱、日历同步与写入（Outlook 的只读兜底读取除外，见上一节）、助手、自动化、夜间飞轮、通知推送。网页的后台循环（自动发布日历、待决快照、主动提醒）在设备模式下也停。

## 已知的损失

- **能在电脑上执行命令的助手**（`crossline-agent`，danger-full-access）只能在本机跑；设备模式下没有它，托管站用的是工具模式的助手。现在不做代理。
- **Crossline 日历写入（Microsoft Graph）**原来由本机的写入账号完成；设备模式下本机不再发布，由托管站用这个账号自己的写入登录写（2026-11-29 起，「Outlook 日历」一节）：在 设置 → 日历与连接 的「日历」卡片上用「获取登录代码」登录一次，电脑上和手机上的卡片都转给托管站。
- **桌面通知**：本机不再弹 Windows 通知；提醒走托管站的网页推送（手机、浏览器）。
- **文件夹自动归线**是模型工作，本机不做；文件到托管站后按文件名归项目（规则，不用模型）。本人在 `/device` 页面给文件夹选的线会随文件夹信息一起发过去。
- 小红书收藏读取等「读本人登录」的工作流以后再接到设备上，这次不做。

## 发送：本地发件箱

- 每件要发的东西先写成 `data/device/outbox/` 下的一个文件，再发送；发送成功才删。断网、托管站重启都不丢。
- 每件带一个幂等键（请求头 `Idempotency-Key`）：活动是内容哈希，文件是原文件 sha256，录音是音频 sha256。托管站记住最近收到过的键，重复的直接回 `duplicate: true`，内容层面也按 sha256 去重，重试不会产生第二份。
- 同类的新快照替换还没发出去的旧快照（活动只需要最新的）。
- 失败按 30 秒、1 分、2 分……最多 1 小时退避；401/403（令牌被撤销）停止发送并在 `/device` 页面说明；400/413 之类的永久错误移到 `outbox/dead/`，不再重试。
- 活动每 2 分钟看一次有没有变化；文件夹和录音在本机读完、转写完立即发。

## 本机账本的镜像：服务器 → 本机，单向

2026-11-03，本人要求「本机账本和服务器账本始终同步，不管是谁的账号」。此前设备的本机账本停在连接那天，越来越旧；断开设备模式后回到完整模式，看到的也是那天的账本。

- **方向只有一个：服务器到本机。** 设备不经这条路往上写任何东西（往上只有发件箱），所以没有冲突要合并，模型工作也不会跑两遍。任何账号连上的设备都这样，不只本人的。
- **多久一次：** 设备 worker 启动时取一次整份；托管站有改动流时（2026-11-28 起，docs/plans/realtime-sync-1128.md §2.1）之后一直跟着改动流走，手机上的改动约一秒到本机；托管站还没有改动流（旧版本，`/api/device/changes` 回 404）时仍每 10 分钟取一次整份（`apps/worker/src/device/mirror.ts` `mirrorPass`、`nextMirrorDelay`）。
- **改动流：** 托管站（只在 `CROSSLINE_PUBLIC_BETA=1` 时）打开账本时按表结构给每张带 `workspace_id` 且有主键的表装 `AFTER INSERT/UPDATE/DELETE` 触发器（`installChangeFeed`，`rc_<表>_i/u/d`；身份表、`model_usage`、`beta_invites` 和本机自己的表 `DEVICE_LOCAL_TABLES`（`activity_segments`、文件夹索引 `folder_index`/`folder_trees`）不装，见 `CHANGE_FEED_SKIPPED_TABLES`），把改动的主键写进 `row_changes`（迁移 29，派生表，不导出），保留 7 天（`pruneChanges`）。
  - `GET /api/device/changes?since=<seq>&wait=<秒>`：设备令牌；有改动立刻返回，没有就最多挂 25 秒，每半秒看一次。每个主键只给一次、给现在的整行（已删的只给主键，`op: "d"`），过滤与整份镜像相同（`mirrorChanges`）；一批最多 500 行，`more: true` 时接着取。`since` 比改动流现有的还早（剪掉了）或比现在还新（账本被换过）时回 `reset: true`，本机重新取整份。
  - 整份镜像带上取它那一刻的 `seq`（ETag 不算它），本机从这个数接着取改动流；同一行在两者之间改了会再发一遍，按主键再写一次无害。
  - 本机在一个事务里按主键写入或删除（`applyMirrorChanges` → `applyRows`，INSERT OR REPLACE），保留本机自己的行、改写工作区 id 和本人 id、记住同一文件的孪生 id（`twins`，存在 `state.json`），表或列不认识时与整份镜像一样报「需要更新这台电脑上的 Crossline」。
- **托管站：** `GET /api/device/snapshot`，设备令牌（与其他 `/api/device/*` 同一个 `deviceAccess`），返回该账号工作区的镜像（格式同 `mirrorSnapshot`，`packages/db/src/mirror.ts`）gzip 压缩，`content-type: application/gzip`。边读边发（2026-11-29：每次轮询都把整本账读进内存、`JSON.stringify` 两遍再 `gzipSync`，托管站 550 MB 的 web 容器二十分钟里内存溢出 18 次）：一次只读一张表（`mirrorTables` → `store.exportTable`），每 200 行序列化一次直接写进 `createGzip`，等对方读走再写下一段。
  - 不发：身份表（principals、workspaces、成员、设备租约、Tailscale 绑定、审计）；机器专属设置 `MACHINE_SETTINGS`（与 `migrate-workspace.ts --keep-settings` 同一份，现在从 `@crossline/db` 导出），但其中属于账号的 `ACCOUNT_SETTINGS`（订阅日历 `calendar.subscriptions`、发布记录 `calendar.published*`、邮箱 `mail.*`、月预算 `model.budget.monthly`）照发（本人 2026-11-29：「改成账号级，两边同步」；整本账搬家时仍留目标自己的，因为它们的密钥在运行它们的那台服务器的密钥库里，本机连上后由托管 worker 读日历和邮件）；所有 `*.token.sha256`；托管站自己的 `device.*`、`node.*` 记账。
  - ETag 不读任何一行（2026-11-29 起，原来是返回内容的哈希，要先把整份造出来）：安装版本（`CROSSLINE_APP_VERSION`）、迁移级别和这个账号最后一条会发给设备的改动的编号（`mirrorVersion` → `lastTravellingSeq`），带 `If-None-Match` 且没变时回 304。这次请求自己写的 `device.recent`、机器专属设置、别的账号的改动都不发给设备，所以不动它；改动流不装的表（`model_usage`、`beta_invites`）的改动也不动它，改动流本来也不带。没有改动流的账本（托管内测以外）退回 `changeToken()`：每次写入都变，从不回 304，但也不会回一个过时的 304。
  - 先看 304，再看每个工作区每分钟最多一次完整内容（多了回 429），都在读表之前；304 不受限。
- **本机：** 拿到 200 就在一个事务里清掉本机这个工作区（`runtimeOwner` 指的那个，也就是 `/device` 页面所属的工作区）的行，再导入镜像（`replaceWorkspaceFrom`）。工作区 id 和本人 id 换成本机的；由 SQLite 编号的 id 重新编号。同一个文件里的其他工作区不动。
- **本机保留自己的：**
  - 设置：`MACHINE_SETTINGS` 那份（屏幕活动与作息的同意和数据、文件夹授权与索引、运行时机主标记……），加上 Codex/Claude Code 使用记录、录音自动转写的同意和模型提示时间（`mirrorLocalSetting`）；
  - 屏幕活动片段（`activity_segments` 整张不动：窗口标题只在本机，导出会抹掉标题，所以不能导出再导回）；
  - 授权文件夹的索引和目录哈希（`folder_index`、`folder_trees`，迁移 30 前是设置 `sources.folder.index:`/`sources.folder.tree:`）整张不动；托管站的整份镜像也不发这几张表（`DEVICE_LOCAL_TABLES`）；
  - 每天的活动合计（`local-activity:*`）；
  - 本机文件夹读进来的文件和本机转写的录音文字，以及它们的事件（`recording.transcribed/silent`、`sources.folder_*`）。
  - 镜像里与保留的行在主键或唯一索引上冲突的行让位。托管站那份「来自电脑」的同一文件（同一 sha256）让位给本机的，本机的文件接过它的 `src-N` 编号，镜像里其他地方对它 id 的引用改成本机 id；还没发上去的本机文件排在托管站最大编号之后。
  - 托管站自己转写的录音（手机上传）进本机账本后记为「已发送」，设备不会把它当成本机的再发上去。
  - 发件箱、设备状态文件、令牌本来就在账本之外，不受影响。
- **不复制文件。** 镜像的是账本；托管站的 `materials`、`sources`、画像文件不随镜像下载，账本里指向服务器路径的 `uri` 在本机打不开。页面在本机渲染（实时副本）时，这些文件在页面要时才取（下文「文件」）。
- **备份：** 每天第一次替换前，用 SQLite 在线备份把整个账本复制成 `crossline.db.mirror-<日期>.bak`，留最近 3 份。
- **状态：** 记在设备状态文件（`data/device/state.json` 的 `mirror`：上次同步、上次检查、ETag、错误、改动流的 `seq` 和 `twins`、`site`、取自哪条连接的 `from`），不在账本里，因为账本会被替换。`/device` 页面「本机账本」一行显示「本机账本已与服务器同步：<时间>」，失败时显示错误代码；跟着改动流时一分钟后再试，否则十分钟；失败后下一次不带 ETag，重新取整份。
- **换了账号或网页版地址，从头取整份（2026-11-30）。** 11-29 08:05Z 本机连上一个测试账号，第一次镜像取了那个账号的整本账；08:38Z 改连本人账号，`state.json` 里的 `seq`、`etag`、`twins` 原样留着，本机从测试账号的改动号接着跟本人账号的新改动，没有再取整份，也没有删掉测试账号的行，本机副本里测试账号的访谈和画像与本人的混在一起。现在：
  - `mirror.from` 记下这份副本是经哪条连接取的：网页版地址和令牌所属账号的邮箱（`link.json` 的 `url`、`email`）。每次镜像（`mirrorPass`，连接、重连、换账号、worker 启动都经过这里）先比较：地址或邮箱不同，就丢掉 `seq`、`etag`、`twins`、`site`，像第一次连接那样下一次取整份。同一账号重新连接（新令牌、同一地址、同一邮箱）保留 `seq`，接着跟改动流。
  - 改动流答复自己带工作区和本人 id：与 `mirror.site` 不同（同一地址上令牌换了账号，而旧连接没有记邮箱）时，这一批不写入，立即从状态里去掉 `seq`、`site`，改取整份。
  - 取整份就是第一次连接的做法（`replaceWorkspaceFrom`）：在一个事务里清掉本机这个工作区所有镜像来的行，再导入新账号的；本机自己的东西照旧保留（上文「本机保留自己的」：机器专属设置、屏幕活动片段、本机文件夹的文件和录音文字及其事件、每天的活动合计）。账本之外的令牌、密钥库、浏览器资料、文件夹、发件箱本来就不受影响。整份取失败时 `seq` 已经不在，页面不按实时副本渲染这份旧内容（`replicaLive` 为假，照旧重定向到网页版），下一轮再取。
  - **已经混在一起的副本怎么修：** 不用动 SQLite。更新本机 Crossline 后 worker 第一次启动时，`state.json` 里的 `mirror` 没有 `from`（这个字段是这次才有的），所以第一次镜像就丢掉旧的 `seq`、`etag`、`twins`，取本人账号的整份，替换掉测试账号留下的行；替换前照例做当天的 `crossline.db.mirror-<日期>.bak`（当天已有就不再做）。之后 `/device` 页面「本机账本已与服务器同步」的时间更新、`state.json` 的 `mirror.from` 出现，就是修好了。每台已连接的电脑升级后都会这样多取一次整份，只此一次。
- **两边代码版本要接近。** 托管站比本机多出的表或列，导入会拒绝（`RESTORE_UNKNOWN_TABLE` / `RESTORE_UNKNOWN_COLUMN`），页面上显示这个错误；更新本机的 Crossline 即可。本机更新、服务器旧没有问题。

## 实时副本：页面在本机渲染，写入转给托管站

2026-11-28 本人决定（docs/plans/realtime-sync-1128.md §2.2，决定 2、3）。只在本机已经跟着改动流走时生效（`replicaLive`：`state.json` 的 `mirror.seq` 是数字，且没有 `DEVICE_INSTALL_OUTDATED`）；之前和托管站还没有改动流时，页面照旧重定向到托管站。

- **页面：** 在本机渲染，读本机副本（`apps/web/proxy.ts`）。
- **写入：** 每条 API 路由都先调 `resolveAccessContext`；在已连接的本机上，过了本机自己的跨站检查和会话之后，它把 POST/PUT/PATCH/DELETE 原样交给设备 worker（`POST /v1/device/forward`，能力令牌签名），由 worker 带设备令牌和 `x-crossline-replica: 1` 发给托管站同一路由，托管站的答复原样作为这条路由的答复（`apps/web/lib/replica.ts` `forwardToPrimary`）。不带 cookie、Origin、本机能力令牌；只带 `content-type`、`accept`、`accept-language`、`if-match`、`if-none-match` 和应用自己的 `x-crossline-*`。JSON 请求和答复里的工作区 id、本人 id、孪生文件 id 在两份之间互换（`apps/worker/src/device/forward.ts`）。
- **留在本机的写入**（`REPLICA_LOCAL_ROUTES`，前缀按路径段匹配）：`/device` 一族、登录与账号、本机 Codex 登录和模型连接、语言 cookie、节点配对、推送订阅、语音模型与转写、屏幕活动/作息/编程助手时间/摄像头与输入节奏/自启/设备位置/录音/遥测的开关、文件夹授权与排除和「仅本地」与 PDK 词、git 仓库、填表的网站登录和敏感资料、本机浏览器与屏幕、令牌（MCP、健康）、恢复与诊断。其余写入一律转发，新路由默认归托管站，不会被下一批改动流覆盖。`replica.test.ts` 检查每个前缀都是真路由，且先读请求体再取会话的路由（`locale`、`node/pair`）都留在本机。
- **转发的读取**（`REPLICA_FORWARDED_READS`）：只有托管 worker 能答的读取（代理、自动化、邮件、导入、日历来源与订阅、表单、研究、模型列表、公共技能安装）。其余读取在本机副本上。
- **托管站：** 只在托管 beta 上（`CROSSLINE_PUBLIC_BETA=1`）认 `x-crossline-replica`；设备令牌有效时当作本人的请求，`authMethod: "replica"`，走同一套路由和校验（`replicaAccess`）。账号、登录、设备令牌、MCP 令牌、健康令牌、节点配对、邀请（`REPLICA_REFUSED_ROUTES`）一律 403 `REPLICA_ROUTE_REFUSED`——本人保留给已登录浏览器的三件事。安装版的账本里没有设备令牌哈希（镜像不发），也不认这个头。
- **读己之写：** 托管站答复写入成功后，worker 问 `GET /api/device/seq`（本账号最后一条会发给设备的改动号，托管站自己的 `device.*` 记账跳过，`lastTravellingSeq`），等本机镜像追到这个号再把答复交给页面，最多 5 秒（答复里 `synced`）。读取和被拒的写入不等。
- **只有机主的写入转发：** worker 只转发本机镜像的那个工作区（`runtimeOwner`）的请求，别的本机账号答 `REPLICA_OTHER_ACCOUNT`。

### 文件：页面要时下载，列表要的后台先取（P1 遗留，2026-11-29）

账本走改动流，文件留在托管站的磁盘上，本机页面第一次要时才取（docs/plans/realtime-sync-1128.md §2.1）。只有五类，都是页面显示的东西：

| 类 | 托管站的位置 | 本机放的位置 | 谁的 | 本机读它的地方 |
| --- | --- | --- | --- | --- |
| `portrait` | `data/portrait/<工作区>/<形象文件名>`（只认 `FIGURE_FILE` 的名字，如 `u1-character.png`） | 同一位置（本机工作区 id） | 令牌账号自己的画像文件夹 | `/api/portrait/image/character`（小帮手头像、画像页） |
| `sources` | `data/sources/<sha256>.<扩展名>`（所有账号共用一个文件夹） | 同一位置 | 该账号的某份文件（`source_documents.uri`）正指着它 | `/api/source-documents/<id>/file` |
| `materials` | `data/materials/<任务 id>/…`（教程、流程、留下的原文）；没有时再找代码目录里搬家前的 `.crossline-materials/<任务 id>/…` | `data/materials/<任务 id>/…` | 第一段是该账号自己的任务 | `/api/work-orders/<id>/materials`、`/api/work-orders/<id>/manualbook`、`/workbench/<id>/material` |
| `attachments` | 代码目录的 `.crossline-attachments/<记一下 id>/<uuid>.<扩展名>`（所有账号共用） | `data/attachments/<记一下 id>/…` | 该账号的某条附件（`capture_attachments.uri`）正指着它；路径正好两段 | `/api/captures/<id>/attachments`（工作台「记一下」的附件） |
| `outputs` | 助手产出目录（`CROSSLINE_AI_OUTPUT_DIR`，托管站是 `/data/ai-output`）下的 `<运行 id>/…`（所有账号共用） | `data/outputs/<运行 id>/…`：只放托管站的运行，与本机自己的产出目录分开，不会和本机做的运行混在一起 | 该账号自己的一次运行，且账本记的文件夹正是这个 `<运行 id>`；`realpath` 不出这次运行的文件夹；`isSecretPath`（`.env`、密钥等）不给 | `/api/outputs`（产出文件夹与打包下载）、`/api/agent/tasks/<id>/file`、待确认里的助手成果、任务详情的「助手产出」 |

- **托管站：** `GET /api/device/file?kind=<类>&path=<相对路径>`，只认设备令牌（`deviceAccess`，与 `/api/device/changes` 同一套，计入每小时 3600 次），只答令牌账号的文件。路径只能是普通的相对段（`deviceFilePath`：没有 `..`、盘符、反斜杠、控制字符），解析后（`realpath` 也一样）必须还在这一类的文件夹里；`secrets`、`auth`、`codex-home`、`browser-profiles`、`telemetry` 等不在任何一类里，问不到。最大 64 MB，从磁盘边读边发（`createReadStream`，带 `content-length`；2026-11-29 前整个读进内存）。GET，不在 CSRF 发现式测试的范围里。
- **本机 worker：** `POST /v1/device/file`（能力令牌，只有机主的工作区，`apps/worker/src/device/files.ts` `fetchDeviceFile`）带设备令牌去取，写到本机数据目录的同一位置（先写 `.part` 再改名，页面读不到半个文件）；同一文件同时被要两次只取一次。令牌只在 worker 手里；出站只到已连接的托管站，与改动流同一个地址。
- **工作区 id：** 托管站按令牌找自己的工作区，请求里不带 id；画像文件夹在本机按本机的工作区 id 命名。文件和任务的 id 两边相同（孪生文件本来就在本机）。账本里的 `uri` 是托管站的路径，本机按 `sources/`、`materials/`（或 `.crossline-materials/`）、`.crossline-attachments/` 之后的部分找（`deviceFileRelative`）；助手产出按运行 id 找。
- **本机网页：** 已连接时（`replicaLinked`：有 `device/link.json` 且不是托管 beta），这几个读取在本机没有这个文件时请 worker 取一次再读（`apps/web/lib/replica-files.ts` `replicaFile`）；托管站没有的文件 5 分钟内不再问，托管站或 worker 连不上时 30 秒。小帮手选的形象（`portrait.figure`）在已连接的本机上不因为文件还没到就作废（`chosenFigure`），头像请求到达时才取。教程每次重建整个文件夹重写，所以 `materials` 比最近一次 `manualbook_built` 旧的本机副本会再取一次，取不到时用旧的。
- **助手产出（`outputs`）：** 读取（`readTaskFile`、`runFilesHere`、`loadTaskAudit`，`apps/web/lib/agent.ts`）仍是同步的：账本记的文件夹在本机就用它，否则用 `data/outputs/<运行 id>`。要用到一次运行的地方先异步取（`fetchRunFiles`，先 `audit.json`，有了才取别的文件）：`/api/outputs` 取每次交付的运行的 `audit.json`，于是这些运行列出来而不是算作「在别处」；`/api/agent/tasks/<id>/file` 取要打开的那个文件（`?view=outputs` 取文字文件好认出文件名）；待确认展开一条助手成果时取预览、文件名所需的文字文件和工作流清单（`fetchResultAhead`）；任务详情（`/api/work-orders/<id>/detail`、`/workbench/<id>`）取这项任务各次运行的 `audit.json`；打包下载在开始流式输出前把包里的文件都取下来，最多 `ZIP_MAX_FILES`（400）个。每个文件是一次请求，计入设备令牌每小时 3600 次，所以一次取 6 次运行、文件逐个取；取到的不再取。
- **列表页读的，worker 在后台先取（2026-11-29）：** 今天和工作台的任务卡（`runFilesHere`）、待确认的助手成果、报告（`listReports`，读本机副本里的 Markdown）、产出文件夹在渲染时同步读，不发请求；它们要的文件由设备 worker 先取好（`apps/worker/src/device/run-files.ts` `createRunPrefetch`），不必先打开一次。只在实时副本上（`mirror.seq` 是数字）、联网时。每次镜像同步之后和每分钟各试一次，两次之间至少隔一分钟。取的是：账本里有文件夹、文件夹不在本机、自检没有记成文件已丢（`filesGone`）的运行里，最近 30 天完成的最新 60 次，加上所有等待审阅的成果（不论多久以前，待确认要列全），每次的 `audit.json`，新的先取；等待审阅的成果和报告运行（`flow-`）再取它们不超过 256 KB 的文字文件（`.md`、`.csv`、`.txt`、`workflow.json`、`落地.json`），每次运行最多 24 个，在 `audit.json` 到了之后。每分钟最多 10 个请求、同时 3 个（每小时最多 600 次，只在还缺文件时），用的是同一个 `fetchDeviceFile`，放在同一个 `data/outputs/<运行 id>/`；本机已有的不再取。托管站没有的（404，或超过 64 MB）5 分钟后再问，之后每次加倍，最长一天（记在内存里，worker 重启后各再问一次）；托管站连不上、令牌不能用或被限流时这一分钟就停。大文件（文档、图片、下载）和更早的、不在待确认上的运行仍在页面要时才取。
- **不取的：** 表单截图（`forms` 的读取本来就转发托管站）；提交证据的附件（`.crossline-evidence`：没有页面把它发给浏览器，只由托管站的验收和填表草稿在服务器上读）；小帮手附件（`assistant_attachments` 表现在没有写入方，也没有页面读）；导入和录音的收件箱（只在写入的一侧用）。画像页的形象列表（`listFigures`）只列本机已经有的文件。

### 执行端：副本模式下本机还能做什么（P3，2026-11-28）

模型工作只在托管 worker 排（决定 5）；本机的执行能力经算力节点（docs/compute-node.md，「作为算力节点」开着时）用上。逐项核对的结果：

| 能力 | 副本模式下 | 说明 |
| --- | --- | --- |
| 本人的模型运行 | 节点 | 托管站把本人的运行派到本机 Codex（本机在线且有空位时优先）；本机 Codex 的登录在 `/device` 页面（ChatGPT 或 API key）。 |
| 浏览器读取（收藏等） | 节点 | `createNodeBrowsers`，本机可见的 Chrome/Edge，节点自己的配置目录。 |
| shell 助手、剪辑 | 节点 | 节点的 shell 开关（`nodeShell`）开着时。 |
| 填表 | 节点 | 填表引擎在节点上，敏感资料只在本机的 `NodeVault`（`node-vault`）。本机页面上的「网站登录」路由（`apply-logins`）答 `DEVICE_MODE`：网站登录仍只在完整模式的机主电脑上（安全边界不放宽）。「代填隐私卡」（`apply-profile`、`apply-kit`，2026-12-01）从本机页面转发到托管站：普通项和文件是托管账本的，经镜像回到本机；敏感项由托管站的 worker 交给本机的 `NodeVault`，和在托管站页面上设一样。 |
| 手机远程控制 | 节点 | `/v1/device/remote` 现在交给设备服务（此前落到 `DEVICE_MODE`，`/device` 页面的远程控制设置打不开）。 |
| 本机登录（`/login`） | 本机 Codex | 设备服务答安装版登录页用的几个操作（`apps/worker/src/device/codex-account.ts`，2026-11-29）：`GET /v1/codex/account`、`POST /v1/codex/login`（只 ChatGPT）、`POST /v1/codex/login/cancel`，以及只给登录前引导（空 workspace）的 `POST /v1/codex/logout`，答法与完整 supervisor 相同。每次用一个短命的本机 Codex 运行时（`withControl`），账号读数缓存 30 秒；一次 ChatGPT 登录的运行时留到浏览器完成、取消或 15 分钟，完成时读到的账号也更新 `/device` 页面显示的节点账号。此前这些落到 `DEVICE_MODE`，本机登录页一直停在「正在启动 Codex · N 秒」。 |
| 额度 | 托管站 | 设置页和访谈的额度读托管站（`/api/runtime/quota`、`/api/onboarding/quota` 转发）：花额度的是托管 worker。此前设置页显示「模型未连接」。 |
| 浏览器里选的文件夹先筛名字 | 托管站 | `onboarding/sources/screen` 转发，由托管站的模型筛（只有名字、大小、日期，与在托管站上传一样）。此前留在本机，答「筛选不可用」。 |
| 排程求解（HiGHS） | 托管站 | 排程是托管站的工作（`PRIMARY_ONLY_PASSES`），本机不需要求解器。 |

**已知的损失（副本模式）：**

- **桌面通知与推送订阅**：本机页面是 `http://127.0.0.1`，推送订阅要求 https 来源（`PUSH_ORIGIN_NOT_HTTPS`），本机页面订阅不了；提醒走托管站的网页推送，在手机或托管站页面上订阅。
- **Crossline 自己的语音引擎**：`/v1/voice/*` 设备服务不答（语音服务带模型校正，接进设备 worker 等于开一条模型路径）；本机页面用浏览器的引擎。
- **本机的模型连接**（`model/provider`，以及 `codex/login` 的 API key 和设备码两种方式）答 `DEVICE_MODE`：API key 在 `/device` 填，其他模型供应商在托管站设置。
- **本机浏览器与屏幕的查看页**（`remote-browser`、`computer`、`forms/browser-use`）答 `DEVICE_MODE`：这些是给手机看这台电脑用的，走节点的远程控制。

### 离线（P4，2026-11-28，决定 4）

`apps/worker/src/device/offline.ts`，托管站一侧 `apps/web/lib/commands.ts`、`apps/web/lib/replica-conflicts.ts`。

- **判断离线：** 转发或改动流连续失败 30 秒且其间没有一次成功（`createReachability`）。离线时每个页面顶部一行「离线：显示的是 HH:MM 的内容」，说明哪些照常可用和「N 条待发送」（`runtimeStatus` → `replica_offline`）。
- **白名单**（`offlinePayload`）：`/api/commands` 的信封（记一下等）、`/api/work-orders/<id>/execution` 的 `start`/`pause`/`resume`/`stop_at`/`complete`、`/api/confirm/<id>`（不带文件）、`/api/asks/snooze`、`/api/conversation/turn`（只有文字）。离线时这些写成 `/api/commands` 的信封（`clientCommandId` 即幂等键、`basis` 是本机当时的改动号、`createdAt` 是设备时间）放进 `data/device/outbox-commands/`（与上传同一种文件发件箱），答页面 202 `queued`，不写进本地副本。其余写入立即答 503 `REPLICA_OFFLINE`「离线，联网后再改」。离线不做模型工作。
- **重放：** 改动流或转发一恢复，发件箱清掉退避、按先后顺序发；托管站不可达就停在原处，下次接着发。
- **托管站：** `/api/commands` 对副本（`authMethod: "replica"`）按 `command:<clientCommandId>` 记在 `device.seen`：已执行过的回 `duplicate: true`，不再执行；409（东西已经变了，例如离线时完成、同时在手机上丢弃）记进 `replica.conflicts`，成为待确认上的一张 `replica_conflict` 卡片：原样说离线时做了什么、托管站现在是什么状态，「再试一次」按现在的状态再做一次，「不要了」丢掉。不静默覆盖，不静默丢弃。400/404 进本机 `outbox-commands/dead/`。
- 新增：ask 种类 `replica_conflict`（读者：待确认 `collectAsks`；归属：待确认，只有本人能定的事；省下的注意力：离线操作被悄悄丢掉或悄悄覆盖之后再去查）；设置键 `replica.conflicts`（读者：`replicaConflictAsks`、`answerReplicaConflict`；只由 `/api/commands` 对副本命令写）；命令种类 `work_order.stop_at`、`block.confirm`、`ask.snooze`、`conversation.note`（读者：`runCommand`）。无新事件类型、环境变量；发件箱的日志只进 JSONL。
## 接口

托管站（全部先过 `isCrossSiteWrite`，CSRF 发现式测试覆盖）：

- `GET/POST/DELETE /api/device/token`：会话登录，查看、生成、撤销设备令牌。
- `GET /api/device/hello`：设备令牌，确认连接，答令牌所属账号的邮箱（`{ ok, email }`，见「连接」）。
- `GET /api/device/snapshot`：设备令牌，本账号账本的镜像（见上一节）。GET，不在 CSRF 发现式测试的范围里。
- `GET /api/device/changes`：设备令牌，改动流的长轮询（见上一节）。GET，不在 CSRF 发现式测试的范围里。
- `GET /api/device/file`：设备令牌，本机页面要的一个文件（「文件」一节）。GET，不在 CSRF 发现式测试的范围里。
- `POST /api/device/activity`、`/api/device/sources`、`/api/device/recordings`：设备令牌，只接受上面说的形状，未知字段一律忽略；每小时最多 3600 次（按分钟计数）。
- `POST /api/device/calendar`：设备令牌，本机读到的 Outlook 日历（「Outlook 日历」一节），替换上一份。
- `POST /api/device/folder-screen`：设备令牌，只收文件清单（路径、大小、日期），转给托管 worker 的文件夹筛选，答要留的路径；没有模型答复时答 `FOLDER_SCREEN_UNAVAILABLE`，设备改留最近改过的文件。

本机：

- `GET/POST/DELETE /api/device/link`：会话登录，转给 worker 的 `/v1/device/link`（完整模式和设备模式都有）。
- 设备模式下除 `/device`、登录页和静态资源外，本机每个页面都重定向到托管站（`apps/web/proxy.ts`）——本机成为实时副本之后不再重定向（上一节）。
- `POST /v1/device/forward`（worker，能力令牌）：把本机页面的一条写入发给托管站（上一节）。
- `POST /v1/device/file`（worker，能力令牌）：从托管站取本机页面要的一个文件，放进本机数据目录（「文件」一节）。

托管站另有 `GET /api/device/seq`：设备令牌，读己之写用的改动号。GET，不在 CSRF 发现式测试的范围里。

### 设置页的归属与对外链接（2026-11-29）

- 本机设置页「通用」里有「这台电脑」卡片，点「连接网页版」/「打开设备页」进 `/device`，不用在浏览器里输入本机地址；教程（`DEVICE_LINK_GUIDE`）也改成这条路。
- 只对这台电脑生效的卡片带「这台电脑」标记（`MachineTag`：开机自启、屏幕活动记录级别、Codex 与 Claude Code 使用记录、使用记录回传、录音自动转写、授权文件夹、本机的「这台电脑」）；没有标记的设置属于账号，网页版和本机一样。
- 给人带走的链接（订阅日历、邀请、画像邮件）都用 `publicBaseUrl()`（`apps/web/lib/public-url.ts`）：连上网页版时是托管站地址，否则是本机的公开地址。没连上的本地版的订阅链接只有本机回环地址，卡片上说明它只在这台电脑上能打开。

## 给本人的步骤

1. 托管站 设置 → 通用 →「这台电脑」→「生成设备令牌」，复制令牌。
2. 本机浏览器打开 `http://127.0.0.1:3210/device`，地址填 `https://app.crossline.lol`，粘贴令牌，点「连接」。
3. 等几秒，页面显示「已连接，设备模式」。worker 已自行重启；不需要手动重启网页。若没有守护循环（手动 `pnpm worker` 启动的），重新运行 `scripts/start-crossline.ps1`。
4. 在 `/device` 页面确认屏幕活动、作息、键鼠节律、录音转写、文件夹的开关与以前一致（它们本来就存在本机，连接不会改）。
5. 托管站「这台电脑」卡片会显示最后一次收到设备数据的时间。
6. Outlook 日历：本机原来的微软登录和勾选的日历先照用（电脑兜底），十几分钟内托管站 设置 → 日历与连接 出现「Outlook 日历 · 由这台电脑读取」。要电脑关机时也更新，在「读取的日历」里「登录读取账号」，用同一个微软账号登录一次；之后由托管站读，电脑停止读取。
- 2026-10-22 设备模式上线（cb29ab7c04）。
