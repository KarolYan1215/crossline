# Token 经济：把额度花在核心功能上（2026-10-21）

本人要求：分析系统每个调用模型的环节，尽量减少 token、提高缓存命中，把 token 优先花在核心功能上；三轮对话确认了下面的方案。教程准备的分级与流程见 `task-preparation.md`，模型闸门与调度见 `model-scheduling.md`。

## 1. 测量（托管站 10-17 至 10-22，全部账号，954 次记录在案的运行）

- 输入 30.3M，其中缓存 72%；输出 2.9M，其中推理 2.1M（72%）。
- 计价：ChatGPT 订阅额度下缓存输入按 1/10 扣（Codex 定价页），输出远贵于输入（估算按 8 倍，未证实）。**真正的花费是输出（尤其推理）和未缓存输入。**
- 按加权（未缓存 + 0.1×缓存 + 8×输出）算 ChatGPT 额度：访谈 21%、拆步骤 16%、教程撰写 13%、validation-reviewer 12%（主要是公开 skill 候选审查，缓存只有 24%）、教程检索 10%、访谈整理 7%、倒推 5%。
- **没记账的大头：Codex 记忆。** 结构化后台 Skill 在账号自己的 Codex 上开着 `memories.generate_memories/use_memories`。每个线程闲置 6 小时后，Codex 用 `gpt-5.6-luna`（low）读整份裁剪后的记录写一条摘要（stage-1），每 6 小时用 `gpt-5.6-terra`（medium）合并（phase-2），都扣同一个账号的额度，`model_usage` 不记。10-20 起 510 次 stage-1，**usage_count 全为 0**：结构化 Skill 没有 shell 读不了 MEMORY.md，输出被 JSON 限定从不引用。几个账号的记忆还混在机主运行时的同一份记忆里。
- 已有问题：
  - 前缀被打乱：Codex 路径上 SKILL.md 正文被插在每次都变的 JSON 之后；拆步骤、撰写、助手把逐任务内容拼进开发者指令，固定的 STYLE 被推到变化内容后面；JSON 把 `today` 放最前。新线程的命中常只有 15–40%。
  - repair 让模型整份重写 JSON；倒推 36 次里 12 次 repair，邮件分拣（Qwen）57 次里 16 次。
  - SiliconFlow 上 Qwen 零缓存，V4.1-Flash 缓存只收 2%。
  - 非核心后台（公开 skill 搜寻与审查、主线技能编译、调研、飞轮、画像重写、原型策展）没有总量上限；公开 skill 搜寻加审查约占 ChatGPT 额度 14%。
  - `insight-compiler` 76 次 `MINE_SKILL_BLOCKED` 循环（已由 W-114 修）。

## 2. 决定（本人，2026-10-21）

1. **关 Codex 记忆**：结构化后台 Skill 关闭生成与使用。已累积的记忆先备份，按 `model_usage.thread_id` 找回所属账号，把其中「失败与改进」「偏好信号」按规则迁入各账号的经验教训表，再删掉记忆文件。
2. **账本吸取 Codex 记忆的设计**（都不新增每线程一次的模型调用）：
   - 经验教训表（主线 × 任务类型）：由规则从已有事件抽取——助手结果的退回备注、验收「部分」的违背项、超出保守估时的步骤、重复的错误码；最多 5 条进拆步骤和助手的输入。
   - 使用计数：偏好与事实记被用次数和最近使用；结果被采纳时累加；进上下文时按使用挑选。
   - 索引加按需读取：拆步骤和收集分析只拿一行一条的事实索引，用 `read_ledger` 读全文；不能调工具的模型仍给全文。
   - 自动过期与增量编译：30 天未用的估时、重要性、推迟类偏好失效（本人确认过的不动）；主线技能编译用稳定的材料 id，只传变化的材料加上一版规则。
3. **非核心后台每周最多占额度 20%**，只在额度宽裕或夜间跑，超了暂停到下周。设置 → 后台任务只给一个「节省额度」开关（默认开），不展示数字；加权成本只在后台记账，用来判断暂停。
4. **公开 skill**：只在主线设立时（访谈完成或新增主线）为这条线搜一轮；之后每月补充一次；本人要求时可再搜。不再「覆盖全部需求」地连续多轮。
5. **前缀重排**：只改顺序不改内容——固定指令、风格、Skill 正文、画像与偏好在前，`today` 和逐次变化的数据在后。目标：新线程命中 ≥ 70%。
6. **开发者模型上的简单 Skill** 按实测加权成本挑模型：缓存价和 repair 都计入每次运行的成本。
7. **推理强度先对比再定**：在真实任务上比较拆步骤、倒推、教程撰写降一档前后的质量和 token，结果出来再逐个决定；开发者模型的规划类先把思考封顶 2048。

## 3. 实施（2026-10-22）

- 记忆：结构化 Skill 与助手线程都关掉 Codex 记忆；worker 启动时一次性把已累积的「失败与改进」「偏好信号」按 `model_usage.thread_id` 迁入各账号的经验教训，记忆文件移到 `<data>/backups/codex-memories-<日期>/`，不删除。
- 前缀：10 个 Skill 按 `stableKeys` 排序输入、逐次说明放进 `runNote`，同一 Skill 的开发者指令逐字节相同（测试数据上拆步骤的共同前缀 8% → 96%）。限制：Codex 路径上 SKILL.md 总在本次输入之后（`turn.rs`），且 `prompt_cache_key` 是线程 id，新线程不保证命中；命中率以上线后的 `skill.run` 日志为准。
- 经验教训表（迁移 20）、使用计数与过期、事实索引加 `read_ledger`、主线技能增量编译、「节省额度」（迁移 21 的 `model_usage.purpose`）、公开 skill 设立一轮加每月补充加 Skill 库「再检索一轮」、开发者模型简单 Skill 按 `skillYuanPerRun` 选：见 CLAUDE.md「Token economy」。
- 托管账本副本实测：拆步骤事实 15.6k → 12.0k 字，收集分析上下文 87.1k → 74.1k 字，研究线主线技能重编 12k → 1.2k 字。
- 未做：推理强度对比（第 7 条，待在真实任务上跑）；Codex 路径的技能目录（`skills.include_instructions`）仍开着，它随并发开关的 skill 变化，关掉会改提示内容，留待决定。
- 2026-10-22 上线托管站（d879758f71）。

## 4. 访谈整理（2026-11-13，第六次回放之后）

测量：第六次回放 16 轮，整理 35 次，输出 139k token，其中推理 106k（76%）；输入 2.2M，缓存 89%。服务器上的思考对比（`sponsor-eval/<model>.effort.jsonl`，DeepSeek-V4.1-Flash，同一份整理样例）如下：

| 思考设置 | 输出 | 其中推理 | 用时 |
|---|---|---|---|
| 不限 | 5830 | 4469 | 62 秒 |
| 封顶 2048 | 3509 | 2048 | 39 秒 |
| 关闭 | 1172 | 0 | 11 秒 |

做了两件事，都要在下一次回放里核对质量：

- **思考封顶**：整理的三条通道在开发者模型上都封顶 2048（`EXTRACT_THINKING_BUDGET`，`SkillRunOptions.thinkingBudget`）。模型名写成 `<model>@think:2048`，网关把它转成服务商的 `thinking_budget`。只对开发者模型生效，账号自己的 ChatGPT 不变。
- **画像通道批量读**：访谈进行中，画像各节和推断两条通道等到有 3 条新回答（`PORTRAIT_BATCH`），或最早一条已等 10 分钟（`PORTRAIT_WAIT_MS`），才运行一次。每次运行都会重读整份画像、从头推理，按每条回答各跑一次，大部分输出都花在一句话上。账本通道仍然每条回答都跑，因为开始标准和下一轮的问题都要等它。访谈结束后立刻全部读完。

账目按通道分开记（`purpose: interview:<lane>`），回放的 `bySkill` 显示为 `crossline-onboarding-extract:<lane>`。

第七次回放（19 轮）核对后，整理输出从 139k 降到 60k，每轮成本约降 27%。两处调整：

- 画像两条通道在 2048 下 7 次里有 3 次要修复，改为封顶 4096（`PORTRAIT_THINKING_BUDGET`）；账本通道仍是 2048，没有修复。
- 推断通道一开始就批量读，整场只跑了 3 次，日志里没有可出卡的候选。现在只有日志里已有至少两条候选时它才等批；不够时每条回答都跑。

**2026-11-17 起访谈阶段不再设限**（本人：「访谈阶段不对用户的 token 数或者上下文做限制……至少应该和原有的 harness 框架（如 Codex）一样好用，自由度一样高」；每月 ¥30 的赞助上限不变）。上面这些为省钱加的限制都撤了：

- 整理三条通道不再封顶思考（`EXTRACT_THINKING_BUDGET` 2048、`PORTRAIT_THINKING_BUDGET` 4096 和当天先提的推断通道 8192 都删了），开发者模型按服务商默认想。
- 画像两条通道不再等批：`PORTRAIT_BATCH` 由 3 改 1，每条回答到了就读；一次运行读它运行期间攒下的全部回答。`CROSSLINE_PORTRAIT_BATCH` 仍可设回批量。
- 整理和研究线程从 `mid` 升到 `top`；对话、整理、研究、画像撰写四个 Skill 进 `NEVER_DOWNGRADED`，额度紧时也不降档（`model-policy.ts`）。
- 访谈对话和研究线程空闲一小时才释放（其他对话仍是 `THREAD_KEEP_MS` 10 分钟），过 0.75 窗口或约 12 万 token（先到者，2026-11-27 本人决定，`INTERVIEW_COMPACT_TOKENS`）就在两轮之间压缩（其他仍是 `COMPACT_AT` 0.6；运行时自己 0.8）（`threadKeepMs`、`INTERVIEW_COMPACT_AT`，`skill-runner.ts`）。

花费会上去，用下一次回放量。留着的：每次读的回答数和文件字数（`REPLIES_PER_RUN`、`TEXT_TOTAL` 等）只是分段，没读完的下一次接着读，不丢内容；确定性校验、安全规则和访谈的交互设计（每轮题数、卡数）不动。

第八次回放（17 轮）发现画像各节通道整场没读过一条回答。没跑过的画像通道从账本通道的水位起读，可这个水位每条回答都在往前走，所以永远凑不齐 3 条待读，访谈结束时又算作“已读完”，结果说过的要点是 0 条。现在账本通道第一次往前走时，先把没跑过的画像通道的起点钉在原来的水位（`pinned`，`readLaneState`）。

## 5. 画像撰写的长 JSON（2026-11-14，第九次回放之后）

画像撰写一次写完整份报告，约 1.2 万 token 的单个 JSON。在开发者模型上，大约每 9 次尝试有 1 次解析不出来；第八次回放连续 3 次失败，报告没写成。每次修复都要把整份报告从头重写（输入约 8.5 万，输出约 2.5 万）。用第九次回放的账本单独重跑撰写 15 次，开着 `CROSSLINE_RECORD_DIR` 记录原始回答（录音只留在服务器上）：2 次失败，两次都是内容完整、只有括号错了。一次是 `insights` 数组闭合后多出一个 `}`，把根对象提前关了，后面的字段接着写；另一次是少一个 `}`。都不是截断：被截断的回答在 Codex 里会让这一轮失败（`SKILL_TURN_FAILED`），不会报 `SKILL_SCHEMA_INVALID`。

现在解析失败时，先按输出 schema 修括号（`packages/codex/src/json-repair.ts`，`repairJsonBrackets`），只删、补括号，字符串、数字和键原样保留：
- 没有东西可关、或者会在回答没写完时就关掉根对象的闭合符，删掉。
- 遇到当前对象没有、外层对象有的键，说明中间的对象没关，替它们补上。
- 结尾最多再补一层，前提是回答以闭合符结束。

字符串没写完、结尾停在值或逗号上、还开着两层以上，或者要改超过 4 处，都不修，仍按原来的方式让模型重写。修好的回答照常过校验；日志记一条 `skill.json_mended`（只有长度）。两份录音都修好了，结构与 schema 一致。录音里有本人的话，不进仓库；测试用的是同样形状的假数据（`json-repair.test.ts`）。

第十六次回放（2026-11-16）画像又一次三连失败：三份回答都完整（每份约 9.4k 输出 token），括号修补救不回来，原始回答没留。之后：
- 文字里没转义的引号也修：一个 `"` 后面 JSON 接不下去（键后不是 `:`，值后不是 `,`、闭合符或结尾），就按文字转义，最多 24 处，另算预算。
- 解析不了时日志记 `skill.json_unparsed`：长度、出错位置、是否以闭合符结尾、是否在打转（结尾 80 字在前 6000 字里又出现两次），不记内容。退回说明写出错位置；在打转时直说。
- 画像三次都解析不了时，换一个新线程再写一次（`portrait.fresh_retry`），最多多花一次撰写的钱。
- 不改一个字的其他坏法也修（2026-11-17）：文字里直接打出来的换行、制表符（转义）；JSON 没有的反斜杠转义，如 `\'`、Windows 路径（把反斜杠转义）；闭合符前多出的逗号（删掉）；对象前后的说明文字，如「以下是报告：」、结尾的「希望有帮助」（删掉，前提是里面没有括号和引号，第二个对象绝不拼进来）。
- 第十七次回放（2026-11-17）：8 份回答没能直接解析，6 份修好（4 份 extract、2 份画像），`portrait.fresh_retry` 一次没用上，三个人设的画像都写出。另 2 份 extract 被拒：模型的推理后半段漏进了回答，开头的 `<think>` 不在文字里（`chat-bridge.ts` 因此认不出），以 `</think>` 结束，后面是完整的对象。之后解析失败时，回答里有 `</think>` 就丢掉最后一个 `</think>` 之前的部分，只在后面那段能单独解析或修好时才收（`skill-runner.ts`，日志的 `skill.json_mended` 带 `thinking`）。两份都脱敏成回放夹具（`extract-r17-thinking-before-*`）。`chat-bridge.ts` 也在完成的消息里去掉它（没见过开头的 `<think>` 时，只留最后一个 `</think>` 之后的部分），纯文字回答同样不露推理。
- 回放脚本（`scripts/persona-eval.ts`）默认设 `CROSSLINE_RECORD_DIR` 为输出目录下的 `answers/`：模拟的人不是真人，被拒收的原始回答都留下，下次解析失败能看到原文。线上不录。

## 6. 访谈额度不到一小时用完（2026-11-28）

本人的访谈从额度恢复到 `SKILL_USAGE_LIMIT` 约 22 轮。`model_usage` 记了 131 次运行、输入 7.7M、未缓存 1.8M，其中整理 57 次、对话 24 次。读运行时自己的 rollout（`codex-home/sessions`，每个请求的 `last_token_usage`），06:00–06:47Z 真实未缓存输入 4.03M：整理 2.84M（推断 1.14M、画像各节 1.10M、账本 0.60M），对话 0.85M。

原因有四：

1. **每轮三次是设计。** 三条通道每条回答各跑一次（`PORTRAIT_BATCH = 1`，本人 2026-11-17 决定）。没有重复重试。账本通道有一次挂了 38 分钟（06:07→06:46，`SKILL_SCHEMA_INVALID`），只是推迟了账本，不多花钱。
2. **账记少了一半。** 一轮里查一句原话（`evidenceTools`）就是两次请求，`thread/tokenUsage/updated` 的 `last` 只是最后一次，收集器却按轮取 `last`。rollout 里输入 15.2M，`model_usage` 只记了 7.7M。现在按轮取 `total` 的增量（这一轮的 `total` 减去它第一次读数之前的 `total`，`createUsageCollector`，`usage.test.ts`）；没有 `total` 时仍按 `last` 记。
3. **每次运行的第一次请求，约 1.4 万 token 之后全部没缓存。** 缓存按 Responses 的 session id 路由，也就是线程 id。每次运行一个新线程，就是一个新键，服务商把它送到没见过这段提示的机器上。一次输入与一分钟前那次 65k 字里有 60k 字相同的整理，命中的只有开头共用的 1.4 万 token。另外运行时把用户消息记在注入的 `<skill>` 块之前（vendor/codex `core/src/session/turn.rs`），所以 SKILL.md（25k 字）总在变化的输入之后，这一点我们改不了。
   - 修法：`SkillRunOptions.cacheGroup`。一组里第一次运行照常开线程，它的线程和第一轮就是锚点。之后每次运行改用 `thread/fork {threadId: 锚点, beforeTurnId: 第一轮, ephemeral: true, excludeTurns: true}`。临时 fork 沿用父线程的 session id 作缓存键（`session.rs` `fork_cache_key`），也带着父线程的工具。
   - fork 拿到新线程会拿到的全部设置：沙箱、审批、开发者指令、`config`。返回后照样核对 `untrusted`、`readOnly` 和空的 `instructionSources`。
   - 开发者指令、工具或模型与锚点不同（`anchorKey`），就开新线程，由它当新锚点。fork 失败（rollout 没了）就记 `skill.anchor_lost`，开新线程。
   - 算力节点只放行 `ALLOWED_METHODS`，不含 `thread/fork`。被拒一次后，这个运行时就不再 fork（没有放宽节点的边界）。
   - 锚点只在内存里，每个运行时一份；重启后重新开始。整理每个工作区每条通道一组。不用于另一服务商、续接线程和保留线程的对话。
4. **画像的要点每次都在原地改。** 同一通道 22 次运行、21 对相邻输入：facts 一次没变；画像要点（39k 字）有 16 对变了，变的是旧要点的 `text`、`quotes`、`log`。facts 原来排在画像之后，所以每次都跟着丢。
   - 现在 `stableKeys` 里 facts 在 `profile` 之前。用 rollout 重放，相邻两次共享的输入前缀：11-28 由 42.5% 升到 63.7%（画像各节、推断都是），11-27 由 20.0% 升到 23.0%，账本通道没有画像，不变。
   - 试过把要点按最后修改排序，只多 1%：改了的旧要点仍在它原来的位置打断前缀。所以没做。

**画像两条通道合成一条（本人 2026-11-28 决定）。** 画像各节和推断两条通道每条回答都各自重读整份画像（约 6 万字），合成一条 `portrait` 通道（`EXTRACT_LANE_KEYS.portrait`），一次运行写两组字段：每条回答的整理由三次变两次，约少三分之一次运行。
- 输入、模型、思考都不变：两组字段原来就读同一份画像、同样的原话和评分。`profileTask` 原来只给画像各节通道，现在给合成的通道。
- 等批的规则合在一起：日志里可出卡的假设不到两条，或本人有更正还没读，就每条都读；否则按 `PORTRAIT_BATCH`。
- 进行中的访谈：合成通道没跑过时，从旧的 `#sections`、`#insights` 两个水位里较早的那个接着读，`readAt` 取推断通道的，回答一条不漏。旧水位不删，只是不再写。
- 用量记作 `interview:portrait`；Skill 的 `lane` 说明改成两条。

**画像通道恢复批量读（本人 2026-11-28 决定，改了 11-17 的「每条都读」）。** `PORTRAIT_BATCH` 由 1 改 5：访谈进行中，画像通道攒够 5 条新回答，或最早一条等满 10 分钟（`PORTRAIT_WAIT_MS`），才跑一次。
- 本人给了两个选择：5 条一读，或一个阶段一读。本人那场访谈回答间隔中位数 1.6 分钟，5 条约 8 分钟，在 10 分钟之内；各阶段的回答数是 3、6、6、3、35，按阶段读会让画像落后最多 35 条，而且 10 分钟的上限会先到，实际等于每 10 分钟一读。所以用 5 条。
- 不变的：账本通道每条都读（开始标准和下一轮问题等它）；日志里可出卡的假设不到两条、或本人有更正没读时，画像通道每条都读；访谈结束后立刻读完；`CROSSLINE_PORTRAIT_BATCH` 仍可改。
- 估算：画像通道的次数约为每条都读时的五分之一（加上候选不足和有更正时的那几次）。要下一次回放核对「准」的占比和花费。

`profile.points` 里与顶层 `points` 行重复的对象保留（本人 2026-11-28 决定）：其中的原话（13.6k 字）、修改记录（11.2k 字）和完整正文是模型修订要点的依据。

fork 是否真把命中率提上来，要等额度恢复后在临时实例上实测：对照 rollout 里同一通道第二次起的 `cached_input_tokens`。

## 7. 访谈对话的账本快照一段上下文只发一次（2026-11-28，本人决定）

本人：「不要自动每一轮都把所有内容都带进去，在一个长段的上下文里开头一提就可以了，超出上下文了可以再附上一遍账本。」原来对话线程每轮开头都带一份完整的账本快照（清单、最多 120 道已问题目、本人写过的日期），线程把每一份都留着，直到压缩。

- 现在完整快照只在一段上下文的开头发：新线程的第一轮、这个 worker 进程还没给这条线程发过快照（重启后）、或线程压缩过（`threadCompactions`：应用自己压的，或运行时在一轮里压的 `contextCompaction`；排队等着的压缩先算上，等在它后面的那一轮拿到完整快照）。
- 其余轮次发 `renderSnapshotDelta`：上次之后新增或改动的行，已经不在快照里的项；披露那一条每轮都发（安全规则）。
- Skill 写明账本是「最近一次完整快照加之后的各次增量」，拿不准时用 `read_interview_state` 读全文。
- 没有工具的备用路线仍每轮发全部状态（那种模型读不了状态）。
- 省多少要等下一次回放：对照同一场访谈每轮对话请求的输入 token。

## 8. 材料按 Codex 读仓库的方式读：输入只放索引，其余按需读（2026-11-29，本人决定）

本人：模型读材料要像 Codex 读仓库——输入里给目录，读和查用工具，既不把所有东西都贴进去，也不给本人交来的东西设上限、丢掉一部分。画像（`documentIndex`）之后，这几处也改了；每处不能调函数的备用路线仍收到原来的全文。

- 访谈新线程和重建线程（`startThread`）：`facts` 用 `factIndex` 的短行（每条前 120 字），`sources` 是文件目录（id、名字、`chars`、开头，短文件全文），`history` 只带最近 12 轮原话（`RECENT_ROUNDS`），更早的由 `historyEarlier` 说明，用 `read_ledger` 新增的 `conversation` 一节按页读原话（披露的回复照样是占位）；`profile` 的假设是短索引、要点只给条数。`read_ledger` facts 改为全文，`read_file` 也认 `src-N`。
- 访谈的调研线程：接着的轮次只发本人在上一轮之后说的话（`ResearchThread.sent` 记已发到第几条），新线程或运行时丢了线程时才发全部消息。
- 里程碑设计和尽调：事实值只给前 120 字（「…」表示截断），挂 `read_ledger(ids)` 按 id 读全文，不设读取预算（`factsByIndex`）。
- 录音整理：超过 40,000 字的转写给分段目录（`transcriptSegments`：每 40 句一段的句号范围、起始时间、开头），用 `search_evidence` / `read_sentences` 读句子，不再从中间截掉；只有备用路线还截，摘要照旧写明没读的分钟数。
- 小帮手：保留的线程一段上下文只收一次完整快照，之后收 `snapshotDelta`（新增或改动的行带所属列表的标题、已不在的行）；新线程、worker 重启或线程压缩过后再发完整的。

## 少一轮修正（2026-11-30）

- 本账号 Codex 路线上 JSON 格式失败为零（outputSchema 严格解码）；修正轮来自我们自己的语义校验。形状、风格类校验改为代码里归一（截断、去重、合并、夹到区间）并记一行 `console.info`，不再花一整轮模型：分析的估时、看不懂的契约条目、步骤问题的 `assume`/`neededBy`、定语候选、收藏主题、经验规则重复、飞轮关系缺解释或证伪、调研里把已知事实说成未知。访谈一轮里没过核对的问题、卡片不再让模型重写整条回复，只去掉那一项、下一轮告诉它。
- 步骤计划的步数写进 schema（`minItems: 1`、`maxItems: 40`），由严格解码保证；剩下的 `STEP_PLAN_SCHEMA_INVALID` 带上原因。
- 访谈和小帮手不再附带看板文风（`OWN_VOICE_SKILLS`），每次运行的开发者说明少了约二十行。

## 9. Codex 自带的 `exec` 和 `update_plan` 用在结构化 Skill 上（2026-11-30，试验后不开）

本人要试 Codex 的 code mode 和计划工具。按 Skill 开关放在 `SKILL_RUNTIME_TOOLS`（`packages/codex/src/model-policy.ts`，键和 `SKILL_TIERS` 一样；读者是 `startIsolatedThread`），只在本账号 Codex 上生效，code mode 还要有函数可调、运行时旁边有 code-mode host。没有新增设置项。

**它们在运行时里做什么（vendor/codex rust-v0.172.0）。** code mode 给线程加一个 freeform 工具 `exec`（和 `wait`）：模型写 JavaScript，在 V8 隔离环境里跑，没有文件、网络和进程，只能调这次运行自己的函数（`tools.search_material(...)`），可以并行。固定开销是 `exec` 的说明（约 1k token），每个函数的说明还附一段 TypeScript 声明。计划工具 `update_plan` 的定义约 100 token；打开它，运行时还会把模型基础说明里被删掉的 Planning 一节放回来（默认说明里约 3KB）；每调一次是一次额外的模型请求。

**候选和理由。** 步骤计划（`crossline-task-planner:steps`：先查本人材料再写几步，最像「多步骤、用工具」）、里程碑设计（`crossline-milestone-architect:design`：按需读事实、排一条带日期的链）、尽调（`crossline-research:diligence`：多次 `web_research` 加读事实）。画像报告、`task-planner:manual`、`line-method:research`、`research:needs` 也是多步，但单次贵（top 档）或要整套访谈数据，这次没测，所以不开。小帮手不在候选：本人在等，`update_plan` 每调一次就多一个来回。

**试验。** `scripts/pass-k.ts --runtime-tools off|on`（新加：把该 suite 主 Skill 的开关设成这一臂，记每次运行主 Skill 的 token、修正、秒数，全部运行的 token，以及线程 rollout 里 `exec` / `update_plan` 的调用数；新加 `milestone`、`diligence` 两个 suite，一条研究线，公开题目，无个人数据）。本机 release 运行时 0.172.0，开发者自己的 ChatGPT 登录，开跑前额度 5 小时窗 1%、周窗 68%。均值：

| Skill（每臂次数） | 臂 | 通过 | 修正 | 主 Skill 输入 / 缓存 / 输出 | 全部 token | 秒 | `exec` | `update_plan` |
|---|---|---|---|---|---|---|---|---|
| 步骤计划（2 例 × 2） | off | 4/4 | 0 | 69,876 / 39,328 / 864 | 70,740 | 26.0 | 1 | — |
| | on | 4/4 | 0 | 70,124 / 48,224 / 922 | 71,046 | 25.8 | 1 | 0 |
| 里程碑设计（1 例 × 3） | off | 3/3 | 0 | 26,434 / 0 / 2,108 | 28,542 | 45.0 | 0 | — |
| | on | 3/3 | 0 | 26,555 / 0 / 2,293 | 28,848 | 49.7 | 0 | 0 |
| 尽调（1 例 × 3） | off | 3/3 | 0 | 86,946 / 59,904 / 1,358 | 166,240 | 66.0 | 2 | — |
| | on | 3/3 | 0 | 132,862 / 104,405 / 1,441 | 305,751 | 93.7 | 3 | 0 |

质量：步骤计划两臂的步骤一样（「汇集第 1 至第 6 讲的考试材料 / 完成…期中准备」，作业 1–2 步、最后一步对外）。里程碑三条链都按导师 12/15 初稿、DATE 1/15 倒推，on 有一次多出「收到导师反馈并形成修订稿（1/08）」，算持平。尽调 off 的结论 3/4/4 条、核实掉 1/1/1 个来源，on 是 3/3/3 条、掉 1/2/1 个，off 更多直接回答「漂移和读噪声」的结论；on 多搜了两轮，全部 token 约 1.8 倍。

**结论。**
- `update_plan`：十次 on 运行一次都没调，只多了输入 token（每个请求约 120–250），尽调还更慢更贵（多出的搜索是模型自己决定的，n=3 分不清是不是放回的 Planning 一节带来的）。不开，表留空。
- code mode：**两臂都在用 `exec`**。本账号的模型目录（`models_cache.json`）给当前每个模型（gpt-6.x、5.6）都写了 `tool_mode: "code_mode_only"`，运行时以模型目录为准（vendor/codex `core/src/tools/mod.rs` `requested_tool_mode`），`features.code_mode = false` 不起作用：凡是带函数的结构化运行，函数本来就只能通过 `exec` 调（步骤计划每次 1 次，并行两条 `search_material`；尽调 2–4 次）。所以没有「关」的一臂可比，`codeMode` 开关在这些模型上什么也不改，表里不写；只有走其他供应方时才是 `Direct`。
- 顺带看到：同样因为模型目录（`multi_agent_version: v2`），结构化运行的工具里也有 `spawn_agent`、`send_message`、`wait_agent` 等，`features.multi_agent*` 关不掉。真调了会是 `collabAgentToolCall`，运行器按禁止的工具结束运行；代价是这些说明占输入 token。已改（2026-11-30，本人「精简正确处理」）：每次运行发 `agents.enabled = false`，这是运行时唯一压过模型目录的开关（`multi_agent_version_override`），结构化运行和小帮手都不再看到这些工具；计算节点只放行它为 false。

## 10. 每天的固定开销：只砍浪费（2026-12-01，本人「每日 token 消耗降下来，不伤功能」）

**做法。** 只读代码和本文前几节的测量，不读本人的账本、不连服务器。逐个看后台按节拍跑的模型运行：多久跑一次、输入里有什么、有没有缓存组（`cacheGroup`）、Skill 正文是不是在输入之后注入（`skillBody` 缺省时整份 SKILL.md 排在输入后面，输入一变就整份不进缓存，见 §6）。下表的「每天」是按代码里的触发条件估的量级（一个有电脑记录、有邮箱、两三条线在跑的工作日），不是测量；Skill 字节数是仓库里文件的实数。档位单价沿用 §1：top 50、mid 25、low 2.5 积分 / 百万输入 token。

**每日花费排名（估计，改前）。**

| # | 运行 | 档位 | 触发 | 浪费在哪 |
|---|---|---|---|---|
| 1 | J1 完成核对（`gates/completion.ts` → `crossline-evidence-judge:completion`） | mid | 每次 tick 只要有新 commit、发出的邮件或判过的文件就增量跑一次，双判 | 每次重发全部 P1/对外任务和 14 天证据；21 KB 的 Skill 整份在输入后面，没有缓存组 |
| 2 | 步骤计划（`step-planner.ts` → `crossline-task-planner:steps`） | mid | 每个新任务、每次重排 | 49 KB 的合并 Skill（含 `manual`、`archetype` 两节）整份排在输入后面 |
| 3 | 交付物核对（`deliverable-check.ts`） | mid | 草稿每存一次（按内容哈希） | 草稿半小时存十次就判十次 |
| 4 | 捕获分析（`crossline-automation-stripper`） | mid | 每条捕获 | 20 KB Skill 在输入后面 |
| 5 | 教程调研（`manualbook.ts`、`need-check.ts`） | mid | 新任务 | 无缓存组 |
| 6 | 倒排（`goal-backplanner.ts` → `crossline-goal-backplanner:backplan`） | top | 每个批准的里程碑、每次重排 | 25 KB 合并 Skill 在输入后面 |
| 7 | 夜间飞轮（`flywheel.ts`） | top | 每晚，带网页 | 上下文没变也每晚跑 |
| 8 | 邮件分拣（`crossline-inbox-triage:mail`） | mid | 每批新邮件 | 20 KB 合并 Skill（含 `import` 一节）在输入后面；开发者说明里又重复 4 KB 规则 |
| 9 | 拟计时归属（`time-drafts.ts` → `crossline-line-filer:time`） | low | 每个 tick 只要多出一段未归属的屏幕时间就跑一次；失败了下个 tick 再跑 | 一段一跑、失败不退避 |
| 10 | J4 门前、J1a 优先级（`gates/run.ts` `runOnce`） | mid | 每天 / 每周 | 同 #1：Skill 在后、无缓存组 |
| — | 警告复核（`createWarningReviewer`） | mid | 每个带警告的计划 | 对重排过的计划，答案只能是「保留」（`redo` 会被改成 `dismiss`），模型白跑 |
| — | 机会监视（`runWatch`） | mid | 每个监视按固定 `everyDays`（迁移来的需求是每天） | 不管事情快慢都按天看；`web_search` 每次都让模型搜，搜回同一批网页也重开重读 |

**改了什么（这一版）。**

| 运行 | 改动 | 估计（改前 → 改后） |
|---|---|---|
| J1 完成核对 | 两次全量之间，增量最多一小时一次（`completionDue`）；`runOnce` 带 `withSkillBody`（只发 `completion` 一节 5.6 KB）和 `cacheGroup: gate:<gate>:<workspace>` | 忙的下午每 tick 一次（一小时最多 4 次 × 双判）→ 一小时最多 1 次；每次不进缓存的 Skill 字节 21 KB → 0（5.6 KB 进缓存）。约省 70% |
| J4、J1a、J2、J3、J6 等同一 `runOnce` 的门 | 同上：只发本模式一节、按门分缓存组 | 每次不进缓存的 Skill 7–12 KB → 0；第二次（顺序对调的）判定走同一缓存前缀 |
| 步骤计划 | `withSkillBody("crossline-task-planner", "steps")`（34 KB，不再带另两节 15 KB）+ `cacheGroup: task-planner:<workspace>` | 每次在输入之后的 49 KB → 0；本账号 11-30 测得同类运行 70k 输入里 39k 已缓存，这一改把余下约 10k token 的 Skill 也移进缓存前缀 |
| 倒排 | `withSkillBody(…, "backplan")`（21 KB）+ `cacheGroup: backplan:<workspace>` | 每次在输入之后的 25 KB → 0（top 档，单价最高） |
| 捕获分析 | `withSkillBody("crossline-automation-stripper")` + `cacheGroup: analysis:<workspace>` | 每条捕获在输入之后的 20 KB → 0 |
| 邮件分拣 | 开发者说明从 4 KB 规则缩成五句原则；只发 `mail` 一节（15 KB → 10 KB，`import` 一节不再发）；`cacheGroup: mail-triage:<workspace>` | 每批：约 24 KB 不进缓存 → 10 KB 进缓存；输出也少（多数邮件 `notice: log`，`why` 一短句） |
| 拟计时归属 | 等到 5 段未归属或最早一段已等 3 小时才问一次；失败后一小时内不再问（内存里，不进账本） | 有电脑记录的一天约 20–30 次 → 3–5 次，约省 80%；晚上看拟计时的人看到的归属不变 |
| 警告复核 | 重排过的计划不再调模型，直接记「保留当前版本」 | 每个重排后仍有警告的计划省一次 mid 运行 |
| 机会监视 | 节拍由模型按事定（`everyDays` 1–60 + `cadenceReason`，每次读完由 `next` 改），没有理由的旧监视至少一周一次；`web_search` 搜回的网址集合和上次一样时不再打开网页、不再重读，并告诉下次阅读（`lastResultsSame`）以便拉长节拍；事情结束（`concluded`）就永不再跑 | 迁移来的「每天」监视 → 至多每周，或模型给的间隔；一年一度、窗口没开的事 30–60 天一次 |

**第二批（本人 2026-12-01 「同意」，已上）。**

| 运行 | 改动 | 估计（改前 → 改后） |
|---|---|---|
| 交付物核对 | 草稿改完放着满 2 小时才判（`STABLE_MS`，`newFolderFiles`）；文件夹索引每个路径只记最新版本，所以中间存的版本永远不判；`withSkillBody(…, "deliverable")` + `cacheGroup: deliverable:<workspace>` | 一个下午存十次的草稿：十次 → 一次；Skill 进缓存 |
| 夜间飞轮 | 上下文（批准的里程碑、最近完成的任务）的哈希和上次真搜过的那晚一样，且那晚不到 7 天（`FLYWHEEL_UNCHANGED_DAYS`），当晚不搜；哈希和 `unchanged` 记在同一条 `job.ran` 上 | 计划不动的一周：7 晚 top 档带网页 → 1 晚 |
| 教程调研 | 设计（`crossline-task-planner` 只发 `manual` 一节）、资料检索（`crossline-research` 只发 `purpose: "material"` 一节，`modeSection` 认 `purpose:`）、需求核对（同一节）各加缓存组 `manual-design:` / `material-search:` / `need-check:<workspace>` | 每次在输入之后的 Skill：设计 49 KB → 0，检索与需求核对 34 KB → 0 |
| 机会监视的搜索 | 配了博查 / Tavily（`webSearchFromEnv`）时，`web_search` 目标先用它搜一次：只发查询本身，且先过 `webQueryProblem`（本人的身份信息、私人原文、两条以上个人细节、未知网址都不发；读不到私密清单就什么都不发）；网址集合和模型上次搜时一样，就整次不调模型（`preSearchDigest`，`<watch>\|presearch:<query>`）。没配就和以前一样 | 节拍内没变化的搜索：一次 mid 带网页 → 一次搜索 API 调用 |

博查 / Tavily 收到的只有监视的查询词，这是本人 2026-12-01 同意的新外发路径（CLAUDE.md 安全边界）。

**没做的。**
- 需求核对试 low 档：没量过（`scripts/pass-k.ts`），不改档位。
- 小帮手（`concierge.ts`）属于另一组改动，只记建议：复核（review / corrected）现在和主回复同档（`ONE_TIER_BELOW` 在 `model-policy.ts` 里落成同一个 mid），要么复核用 top、要么去掉复核这一轮。
