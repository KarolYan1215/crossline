# 录制下来的模型回答

这里每个 `.txt` 都是一次 Skill 运行的 `finalText` 原样，回放时逐字节喂回给 worker。

**为什么需要它们。** 三轮验收协议里大部分阻塞级缺陷都源于真实模型输出，而在这之前，
仓库里每一个测试替身回答的都是人手敲的干净 JSON —— 所以 CI 一个都看不见。这些夹具让
退化过的回答第一次走完 `worker → 校验 → 落库` 的完整路径，而不是只在纯函数层被测到。

**怎么新增一个。** 跑真实流程时设上录制目录，结果（包括被拒的那些，那才是值得留的）
会落盘：

```powershell
$env:CROSSLINE_RECORD_DIR='C:\path\to\recordings'; pnpm worker:start
```

把有价值的那份挪进来，起个说明失败形态的名字。**每发现一个新缺陷就留一个夹具。**

## 当前这几份

| 文件 | 来源 |
|---|---|
| `analysis-clean` | 一次正常回答，供修复轮返回用 |
| `analysis-degenerate-scratch-leak` | 模型把 JSON 跟丢了，在字符串里接着写：`'}], Wait final invalid.` —— 片段逐字来自真实运行 |
| `analysis-degenerate-combining-mark-padding` | 一句完整的话后面挂着同一个组合符重复四十次，把字段填到上限 —— 逐字来自真实运行 |
| `analysis-degenerate-phrase-echo` | 理由字段在自己的尾巴上循环，碎句逐次衰减 —— 逐字来自真实运行 |
| `analysis-degenerate-truncated-description` | 描述一路写到上限因而被截断，末尾还带着 `wait too long` —— 片段逐字来自真实运行 |
| `analysis-real-clean-4-contract-items` | **完全真实的一份**：放宽上限并加上 `why` 之后，录制到的第一次运行。description 6–12 字、why 32–45 字、零退化、零重试 |

四份退化夹具的**退化文本是真的**，外层 JSON 信封是按测试所用的那条捕获重建的（真实运行
里那些回答对应的是别的捕获内容）。信封是脚手架，退化文本才是被测的东西。

2026-10-03 起另有 `analysis-degenerate-zero-width-padding`：理由字段在一句完整的话后面挂着交替的零宽字符（U+200B/200C/200D），夹一个马拉雅拉姆字母和一个泄漏的 `numerusform】【。` —— 退化文本逐字来自 `scripts/structured-output-check.ts` 对一条含糊捕获（「整理一下」）的真实运行，两次运行两次都出现。旧的「同一字符重复八次」裁剪认不出交替模式，所以它曾一路存进账本。

2026-11-10 起另有 `opportunity-mail-social-and-lines.json`（`apps/worker/src/opportunity-tags.test.ts`）：八封看起来真实的邮件候选与 reader 对每封的回答——舞会、coffee hour、mentor mixer、社交酒会、导师交流会（都不该推），创始人与天使投资人之夜（创业线的目标是结识投资人，该推），同时服务研究与创业的 Badger Hacks，以及一门瑜伽课（和哪条线都无关）。回答形状按 reader 的输出 schema 构造，不是录制的；它锁住的是旧规则的缺陷：邮件按标题词归线（「ball」让舞会进了研究线）、社交聚会照推。

2026-11-10 起另有 `step-plan-drill-form-from-identity`：步骤规划器按「学生」身份套出「做 2 套往年卷并订正」「整理错题本」，还问「错题本用纸质还是电子？」，本人从没说过这样做。**这一份不是逐字录制**，是按 Skill 旧示例（机主账本里出现过的订正类任务）重建的回答；它让 `drill-forms.ts` 的后检走完 worker → 校验 → 落库：没有依据时剪掉、删步、先问做事方法；本人记过这种做法时原样保留（`step-planner.test.ts`）。

2026-11-17 起另有 `extract-r17-*`（`apps/worker/src/onboarding-extract.test.ts`）：第十七次回放在服务器上录下的三份 extract 回答，都没能直接 `JSON.parse`、都被 `repairJsonBrackets` 修好——对象前面多一句「核对完成…」（`sentence-before-object`）、根对象少最后一个 `}`（`root-brace-missing`）、`profileSections` 之后多一个 `}` 把根对象提前关掉（`root-closed-early`）。人设是虚构的，但仓库公开：所有中文值换成「示例文字 N」、`refs` 换成 `[1]`，括号、键名、枚举值和对象前那句话的位置原样。测试锁住的是这三种坏法在同一轮被收下：不重问、不记失败、事实落库。

同日另有 `extract-r17-thinking-before-ledger`、`extract-r17-thinking-before-insights`：同一次回放里被拒收的两份 extract 回答（服务器日志 `skill.json_unparsed`），模型推理的后半段漏进回答、开头没有 `<think>`、以 `</think>` 结束，后面是完整的对象。对象部分照上面的办法脱敏，链接换成 `https://example.com/N`；推理部分是改写的（原文是人设的材料），形状照旧：从半句开始、带引号和「」、以 `</think>` 结束。没有 `skill-runner.ts` 里那段处理时两条都失败。

2026-11-30 起另有 `xhs-user-me-guest.json`（`apps/worker/src/favourites-reader.test.ts`）：浏览器没有登录小红书时，`/api/sns/web/v2/user/me` 仍回 `code: 0`，带一个访客 `user_id` 和 `data.guest: true`。2026-11-29 那次每周列表在本人电脑上一个从没登录过的新 profile 里跑，把访客 id 当成了本人，收藏页一条没列出，又被记成「疑似限流」挂住了站点。**不是逐字录制**：形状按小红书访客回答重建，id 是虚构的。测试锁住的是：访客回答算要登录，id 不留，不挂站点，也不问验证。
