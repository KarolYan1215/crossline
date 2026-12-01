# 文档索引

仓库里的文档分三类：现行的（和代码一起维护）、给开发者的约定、已归档的历史记录。

## 现行文档

| 文档 | 回答什么 |
|---|---|
| [../README.md](../README.md) | 这是什么、整体闭环、各页面做什么、AI 能力和它们的确定性校验、安全边界、发布闸门 |
| [getting-started.md](getting-started.md) | 从 `git clone` 到被采访、批准里程碑、验收第一件事的完整走查（含配置与启动） |
| [user-guide.md](user-guide.md) | 账号与登录、Tailscale 私网、离线与冲突、Codex 令牌、日历、备份恢复，采访 / 转写 / 屏幕活动 / 用量的机制与隐私承诺，以及主线、计划、设置与个人偏好的用法 |
| [i18n.md](i18n.md) | 中英双语界面：决定、写法、英文风格、术语表与守卫测试 |
| [copy-style.md](copy-style.md) | 界面与 prompt 的固定术语、文案规范和每阶段的审查标准（A 摩擦与可用 · B 阅读负担 · C 语言 · D 视觉） |
| [one-input.md](one-input.md) | 首页一个输入框：对话、命令、理解卡、动作注册表、主动气泡与精力模型（设计稿，待审） |
| [flywheel-and-views.md](flywheel-and-views.md) | 跨主线飞轮（产物优先的联合规划）、今日页图谱与左侧面板、计划页统计、原子化身份定语（已审定） |
| [review-2026-10-10.md](review-2026-10-10.md) | 系统评审：真实账本两周数据、临时账号走查、竞品对标，问题清单（P0/P1/P2）与已修复项、八个重点问题的回答 |
| [review-2026-10-13.md](review-2026-10-13.md) | 系统评审：10-10 修复后真实账本三天零回流、后台开销反增、待决 85 项；逐条复核 10-10 问题；竞品与大厂对标；第一性原理方案 R1–R7（参与度三档、决定预算、回归流程、及时准备）；自带 Codex 与多模型接口设计；云端未验证项的本机结果 |
| [personal-agent.md](personal-agent.md) | 个人代理（已实现，2026-10-19）：任何模型下的工具型助手（读写整理文件、本人的文件/任务/日历、网页、邮箱、收件箱）；IMAP 只读邮箱与新邮件整理；一句话建成的自动化（定时、每隔几小时、新邮件、网页变化、新文件、任务完成或到期触发），可按话修改、可从重复杂事长出来 |
| [domain-lines.md](domain-lines.md) | 极简版：主线可带领域（健康 / 财富），开场先问版本、每个领域一条；健康与财富按固定清单访谈；记账与健康记录（一张表）及其自动录入来源（邮件、手机通知、钱包、截图、健康数据、完成确认）与取舍（2026-10-19 定稿） |
| [mail-bookkeeping.md](mail-bookkeeping.md) | 邮件记账与总账（2026-10-28，已实现）：只记「钱已经动了」的邮件（事件表与否决词）、一笔交易一条记录多份证据（Message-ID 折叠、订单号与金额打分合并、硬约束、可能重复卡）、预授权/退款/作废/自转账的生命周期、迁移与修复、总账页（累计曲线、分类、12 个月收支、日历热力、周期扣费）与周报月报、27 个测试用例；附 Meta Muse、Plaid、Paper-Trail、Copilot/Monarch 调研 |
| [ledger-wealth.md](ledger-wealth.md) | 记账本的资产与负债（2026-11-10，已实现）：账户类别、按月手填余额、券商持仓按长桥只读行情估值（代码核对每个价格）、加密按 CoinGecko、本位币与欧洲央行汇率（按每笔当天折算、离线用缓存）、月度与分类预算、每月 1 号「更新余额」卡、小帮手代记；附随手记、鲨鱼记账、钱迹、YNAB、Monarch、Copilot、Lunch Money、Empower、Kubera 调研与对手填、过期、估值、隐私、不接银行的批判分析 |
| [skills-library.md](skills-library.md) | Skill 库（已实现）：本人每条主线一个由本人的话整理的 skill，验收闸门按它判「是否符合打法」；助手用 Codex 自带的 skill-creator 把重复的琐事长成工作流（可定时执行或提醒，发出与发布始终由本人完成）；公开 skills 的检索、扫描、AI 审查与 30 天清理 |
| [skills-picks-2026-10-20.md](skills-picks-2026-10-20.md) | 2026-10-20 的公开 skill 选单：本人常做的 12 类事各选 1–3 个（含星标、安装数、许可证、本机预检结果），以及看过但不选的和原因；清单在 `scripts/skills-picks.json` |
| [loop-and-scout.md](loop-and-scout.md) | 闭环与机会侦察：排期自动生效与锁定、后台最优排程、完成确认、日历整理（工作 + 生活邮箱）、上手提速、画像海报与定制形象、名人库、机会侦察（已定稿 2026-10-12）；实施计划在 [plans/](plans/)（P-A 闭环、P-B 上手、P-C 海报、P-D 形象、P-E 名人库、P-F 侦察） |
| [opportunity-agent.md](opportunity-agent.md) | 机会代理：从长期目标推出信息差、核实资格、问是否报名、在本人电脑的可见浏览器里代填到报名（定稿 2026-11-01；取代 loop-and-scout §6 与 P-F） |
| [beta-launch.md](beta-launch.md) | 公开测评（32 题 + 漫画形象海报 + 关系与双人卡）和托管内测（香港 / 东京服务器、邀请码、国产模型与 ¥30 上限、本人迁移）的定稿方案与文案草稿（五轮问答，2026-10-14，待审） |
| [hosted-hardening.md](hosted-hardening.md) | 托管版加固（2026-11-05）：仓库公开后的日志加密与历史清理、访客不在服务器上登录 ChatGPT、小红书只在本人节点读取，以及待确认过载、访谈、节点、内存的待办设计 |
| [energy-and-ecosystem.md](energy-and-ecosystem.md) | 竞品尽调（Tiimo、Pikko、RISE、Visible、Muse、Manus 等）后的精力模型 v2（睡眠债、睡眠惯性、当日容量）、效率系数学习、手机接入与 Siri 收集、拆分提速、测评传播与分期（已定稿 2026-10-14） |
| [assess-deploy.md](assess-deploy.md) | 公开速测 `apps/assess`（32 题类型、类型海报、双人卡）：接口与规则、数据与保留期、邮件、Docker 构建、部署到香港/东京 VPS（未部署） |
| [assess-redesign.md](assess-redesign.md) | 公开速测重设计提案（2026-10-17，待拍板）：四条对立轴的问题、调研来源、方案 A/B/C 对比、推荐方案 B（八个倾向单极测量、双极呈现）的新题草稿与迁移清单 |
| [local-installer.md](local-installer.md) | 本机安装版（给内测者，不 clone 代码、用自己的 ChatGPT 额度）：目录结构、启动器与托盘、Codex 登录、使用记录回传与诊断快照、更新、已知限制与工作包 |
| [walkthrough-ledger.md](walkthrough-ledger.md) | 内测走查账本：以内测用户身份走查线上站点时已走过哪些路径、还有哪些没走、每次的发现与修复状态（走查前先读，只走没走过或改过的） |
| [onboarding-agent-session.md](onboarding-agent-session.md) | 访谈重构设计（2026-11-14，D1–D7 已拍板，P0 起分步实施）：现有机制逐项盘点与去向、竞品与 harness 调研、一个项目会话 + 工具出卡 + worker 编排的子代理、共享账本与状态头、规则登记表、分步迁移与待决定的取舍 |
| [onboarding-validation-audit.md](onboarding-validation-audit.md) | 访谈的代码校验逐条核验（2026-11-14）：用户视角下的误判、每条留／回／交模型／删的判定、之后每一步的验收规矩 |
| [onboarding-v3.md](onboarding-v3.md) | 登录页与访谈页 v3：安装版走查的审查发现，三栏访谈、引导开场、语气选择、混合节奏、iCal 订阅与授权文件夹，各阶段进展（2026-10-14） |
| [profile-and-agent-kit.md](profile-and-agent-kit.md) | 用户画像模块与 agent 工具包（设计，2026-10-31，待审）：调研后的采用与不采用、对话卡片与文字折算、报告结构与结论条目、隐私三级、下载包、远程 MCP 与外部 agent 写入的三档门槛、公开仓库与分期 |
| [voice-input.md](voice-input.md) | 所有文字框的语音输入：浏览器识别优先、SenseVoice 兜底（托管走转写容器，本机按需下载）、先原文后纠错、个人用词、设置与隐私边界，调研与本人的决定（2026-11-02） |
| [phone-recording.md](phone-recording.md) | 手机全天录音自动进 Crossline：iPhone（Just Press Record → iCloud Drive）与安卓（录音 App → Syncthing-Fork）的一次性设置、本机转写与语音活动检测、去重与降速、电量与隐私提醒 |
| [recordings-iphone.md](recordings-iphone.md) | iPhone 录音转写一步一步教程：生成上传令牌、建「传到 Crossline」快捷指令、语音备忘录分享上传、网页多段上传、转写稿在哪里看、怎样到本地版 |
| [calendar-write-setup.md](calendar-write-setup.md) | Crossline 日历的写入授权（只写名为 Crossline 的日历），以及分享到 Google 日历 |
| [setup-google-oauth.md](setup-google-oauth.md) | 开启「用 Google 账号登录」的一次性配置 |
| [setup-siwc.md](setup-siwc.md) | Sign in with ChatGPT：能做什么、怎样打开、订阅额度共享还差什么 |
| [competitors.md](competitors.md) | 竞品与证据（2026-10-06）：各产品的机制、借鉴点与可信度，以及设计所依据的研究 |
| [model-scheduling.md](model-scheduling.md) | 模型调度（已实现，2026-10-19）：每账号两个并行、账号轮流、短活先跑与等久升级、有人在等内存够即开始、开发者模型的限流与被拒换模型、简单活用快模型、低价时段、缓存命中与测量 |
| [model-providers.md](model-providers.md) | 接入本人自己的 Codex 与其他 API 模型：现有耦合清单、接口设计、分阶段与风险（设计稿，待审） |
| [assistant-agent.md](assistant-agent.md) | 带 shell 的助手：设计、守卫、信任与审阅流程 |
| [task-preparation.md](task-preparation.md) | 任务卡的准备流程（2026-10-21）：不备 / 按步骤 / 完整教程三级的规则，教程的开工前 3 天、只查需要的步骤、复用已查资料、一本教程一个撰写对话，改前改后的 token 实测与估算 |
| [context-selection.md](context-selection.md) | 只把当前任务需要的信息放进上下文：文件段落的全文索引、候选与模型自选的两个查阅工具、各处预算、实测 |
| [rituals.md](rituals.md) | 每周承诺（保 / 推 / 砍，一次撤销）、晚间收工（替换逐块确认推送）、待确认「全部按推荐」、风险周报与计数统一（2026-10-28 定，已实现） |
| [structured-output.md](structured-output.md) | 模型的结构化输出怎么约束、怎么校验、怎么修正，出问题怎么查，现有的实测数据 |
| [codex-fork-runtime.md](codex-fork-runtime.md) | 固定在 `vendor/codex` 的 Codex 运行时：来源、补丁、构建、哈希校验、升级方式、supervisor 令牌 |
| [codex-upgrade-0.172.md](codex-upgrade-0.172.md) | 0.163.0 → 0.172.0：gpt-6.2-sol 要求客户端 0.166.0、同族模型优先、协议差异、构建与待换的二进制 |
| [codex-upgrade-0.163.md](codex-upgrade-0.163.md) | 0.155.0 → 0.163.0：协议差异、显式压缩、自动化续跑、没采用的上游新能力、待换的二进制 |
| [private-network-deployment.md](private-network-deployment.md) | 通过 Tailscale Serve 跨设备访问（`CROSSLINE_DEPLOYMENT_MODE=private`） |
| [external-deployment.md](external-deployment.md) | 真正的公网暴露为什么还被禁止，以及解禁前要满足的清单 |

## 开发者约定

- [../CLAUDE.md](../CLAUDE.md)：命令、安全边界和每个会话都要守的规则，外加各领域文档的索引。它每个会话都会整份加载，只写全仓通用的规则，不写实现记录。
- [claude/](claude/)：从 CLAUDE.md 拆出来的各领域说明（架构、采访闭环、界面与模型路由、Skill 库、机会代理等），以及每条规则背后的「当时踩了什么坑」。改动代码时同步更新对应的文件，而不是另写文档。
- 动手写「让模型做某事的脚本」之前，先看 CLAUDE.md 末尾「What is deliberately not ours to build」：Codex 已经提供的不要重写，必须自己做的是确定性校验。

## 归档（`archive/`）

2026-09 到 10 月初的设计与验收记录。思想和决策背景仍有价值，但页面、路径、数字以现行文档和代码为准。

| 文档 | 内容 |
|---|---|
| [archive/crossline-mvp-implementation-plan.md](archive/crossline-mvp-implementation-plan.md) | v1 个人 MVP 执行计划（与 v2 冲突的部分已作废） |
| [archive/crossline-plan-critical-review.md](archive/crossline-plan-critical-review.md) | 对最早改进计划的批判性评审 |
| [archive/crossline-redesign-v2.md](archive/crossline-redesign-v2.md) | v2 重构设计与 14 条裁决（「数学只作用于可测量的量」等原则仍有效） |
| [archive/implementation-todo.md](archive/implementation-todo.md) | 实现清单与实现期发现并修掉的缺陷记录 |
| [archive/acceptance-protocol.md](archive/acceptance-protocol.md) | 「这条路通不通」的验收协议 |
| [archive/codex-test-plan.md](archive/codex-test-plan.md) | 交给 Codex 自动跑的测试方案，含证伪设计赌注的红队层 |
| [archive/codex-browser-drill.md](archive/codex-browser-drill.md) | 两项浏览器实测脚本 |
| [archive/ux-review-2026-10-01.md](archive/ux-review-2026-10-01.md) | 2026-10-01 的用户视角测评 |
| [archive/onboarding-prompts.md](archive/onboarding-prompts.md) | 2026-10-20 的访谈三段提示词审查（已被 onboarding-agent-session.md 取代） |
- [ledger-sync.md](ledger-sync.md)：本机与服务器账本的整本同步（2026-10-22 起停用，只用于一次性搬迁）。
- [device-mode.md](device-mode.md)：托管站是唯一主账本，本机作为设备只发本机读到的屏幕活动、文件夹与录音转写。
- [mcp-server.md](mcp-server.md)：Crossline 作为 MCP server：外部 AI（Claude Code、Codex 用令牌，claude.ai、ChatGPT 用 OAuth 登录）读今天的安排、回答待决、记一句、记录完成；以及「往里接」的计划。
- [compute-node.md](compute-node.md)：算力节点（2026-10-23，P0 连接与 P1 本人账号的远程运行时已实现，其余为设计）：本人电脑作为算力节点，经一条出站连接替托管站跑 Codex 运行时、浏览器与转写；账本仍只在托管站，节点不在时回落到服务器；只给本人（A）或经各账号同意也给其他账号（B）。「发布」一节是公开发布安装包的命令。
- [node-install-guide.md](node-install-guide.md)：给本人看的「Crossline 节点」安装教程（下载、SmartScreen、配对、登录、执行命令开关、卸载），`scripts/node-guide-pdf.ts` 印成 PDF 随安装包发布。
- [review-2026-10-20.md](review-2026-10-20.md)：2026-10-20 全系统走查与调研（Muse、Codex/Claude Code、可穿戴、公域用户）。
