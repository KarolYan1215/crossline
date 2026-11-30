# 算力节点：本人的电脑替托管站跑模型运行时和浏览器

2026-10-23 设计。本人要求方案 A（只给本人的账号用）和方案 B（所有账号都可以用）一起设计。同日实现了 P0 连接和 P1 远程运行时（只给本人的账号，见「已实现」）。2026-11-03 本人决定节点安装包公开发布：「剪辑、工作流生长、外部任务，执行外部任务（不包括发送，报名和支付的最后一步），都需要放到节点安装包上，让所有下载节点安装包的用户都可以用」，于是实现了方案 C 和 P3（见「方案 C 与 P3：已实现」）。方案 B 没有做。

## 起因

- 托管站只有 3.5 GB 内存、2 个 CPU，worker 容器的上限是 1350 MB。2026-10-23 读收藏时，Chromium 两次被内核按内存上限杀掉：当时 4 个空闲的访客 Codex 运行时占了约 800 MB。
- 本人的 Windows 电脑长期空闲，内存、CPU 和显卡都比服务器强。
- 设备模式（docs/device-mode.md）已经定下两件事：**托管站是唯一主账本**；本机连上托管账号以后只发本机读到的东西。这份设计不改这两条。电脑多出的一个角色，是替托管站跑**运行时**。

## 已实现（P0 + P1，2026-10-23）

代码在 `apps/worker/src/node/`：`protocol.ts`（帧、方法白名单、路径改写）、`hub.ts`（服务器端）、`agent.ts`（电脑端）；`scripts/node-check.ts` 在本机真实 Codex 上跑一遍（临时 CODEX_HOME，不调用模型）。

**和上面设计的不同（做时简化）：**

- **不另发令牌。** 节点用设备模式的 `device` 令牌登录，另加两个开关：托管站「这台电脑」卡片的「作为算力节点」（`node.compute`，只有服务器运行时的主人账号能开，即方案 A），和电脑设备页 `/device` 的同名开关（`<data>/device/node.json`）。两边都开着，服务器才接受。网页版关掉后，15 秒内的下一次心跳就断开节点。
- **帧更简单。** `{t: "hello" | "welcome" | "rpc" | "files" | "files-answer" | "image" | "image-answer" | "gw" | "gw-head" | "gw-data" | "gw-end"}`，没有按工作区分路：一条连接只服务一个工作区。
- **每条连接起一个新的 app-server。** 电脑在连接建立时启动 `codex app-server`（本机默认的 CODEX_HOME，即本人已登录的 ChatGPT），用自己的 id 初始化，断开就停掉。这样新连接的请求 id 不会和上一条连接的回复撞上；断开前的线程按 `SKILL_THREAD_LOST` 在下一轮重建。
- **服务器怎么挑：协同（2026-10-23 改）。** 本人的意思是：设备模式的电脑算力更强，但不留账本，只作计算节点，帮服务器一起算。所以不是「有节点就全交给节点」，而是按次分配：
  - `startCodexSupervisor` 的 `ownerNodes` 给出本账号在线的节点，本人账号的客户端变成一个池子（`packages/codex/src/runtime-pool.ts` `createRuntimePool`）：服务器自己的运行时加上所有就绪的节点。
  - 每次运行拿到闸门名额时（`runGated` 里的 `bindForRun`）才挑一台，整次运行都用它：先挑有空位的节点，设备模式排在独立节点前面（`ROLE_PRIORITY` 2 对 1），同类里挑负载比例低的；节点都满了或一台都没有，就在服务器上跑。`skill.run` 日志里的 `runtime` 字段记着跑在哪台节点上。
  - 对话的后续回合回到开线程的那台（池子记着节点开的线程）；那台不在了，就落到别处，按 `SKILL_THREAD_LOST` 重建。
  - 池子之外的请求（登录、额度读取、状态）和 shell 助手（`codexSupervisor.client`）始终在服务器。服务器自己的运行时在池子里就是原来那个客户端对象，配置锁、线程保持等按客户端记的状态和 shell 助手共用。
- **闸门把节点算进去。** 节点的容量（每台在 `hello` 里报，默认每个逻辑核一路、每 GB 内存至多一路，4–16 路，`nodeCapacity`；本人的电脑 16 核 32 GB 即 16 路；`CROSSLINE_NODE_CAPACITY` 可直接指定。本人：「每个节点默认远强于服务器，可以支持多个线程」）加到本账号的份额和后台总名额上（`extraCapacity`）；节点有空位时，本账号的下一次运行不受服务器内存高水位限制（`nodeRoom`，看池子的 `load`），因为它不会在服务器上跑。
- **就绪前先装插件。** 节点连上后，服务器经节点的运行时装 Crossline 插件（`installLocalPlugin`），插件目录先镜像到电脑（`files`），必需的 Skill 都在才算就绪。
- **版本必须相同。** 节点和服务器的 Codex 版本（`userAgent` 里的版本号）不同就拒绝（4009）。2026-10-23 两边都是 0.163.0，2026-11-28 起一起换成 0.172.0（docs/codex-upgrade-0.172.md）。
- **图片。** 回合交给模型的图片（输入框截图、收藏笔记的图）是服务器上的路径，节点先按 `image` 帧取过来再交给本机运行时；只给服务器临时图片目录和数据目录里的 png/jpg/gif/webp，单张不超过 20 MB。
- **一个账号可以同时有几台节点。** 每台按「种类:主机名」认（`device:PC`、`standalone:PC`）：同一台电脑重连（休眠醒来、重启）替换它自己原来的连接，不碰别的节点。设备模式的电脑和独立节点同时在线就一起干活；网页版卡片逐台列出主机、种类、同时几路和状态。（同日先做过「先在线的保留、后来的待命」，随后按本人「协同」的要求改成现在这样。）
- **电脑端拒绝的东西。** 白名单外的方法（`command/exec`、`account/logout`……）、`danger-full-access`/`workspace-write`、shell 工具、权限档案，一律回错误给服务器，不交给本机运行时。

**实测（`scripts/node-check.ts`，本机 0.163.0，临时 CODEX_HOME）：** 1.9 秒连上，经镜像装好插件、找到全部 45 个 Skill，0.1 秒开出线程（工作目录映射到节点自己的目录），完全访问被拒。

**本人开启的步骤：**

1. 托管站 设置 → 通用 →「这台电脑」：生成设备令牌，在电脑的 `http://127.0.0.1:3210/device` 连接（设备模式，docs/device-mode.md）。
2. 同一张卡片上「作为算力节点」选「开启」。
3. 电脑的设备页上「作为算力节点」选「开启」。后台服务重启后几秒内连上；卡片显示「已连接」。

电脑关机、休眠或断网时，节点 45 秒没有回音（每 15 秒问一次，所以最多约 60 秒）就被判离线，本人的模型工作回到服务器，什么都不用做。

**还没做（2026-10-23 时）：** P2（收藏读取的浏览器、媒体下载和转写交给节点）、P3（shell 助手）、P4（方案 B：其他账号）和方案 C；闸门里节点的独立容量池（现在节点的运行仍按服务器闸门排队）。P2 的浏览器读取、P3 和方案 C 之后已做，见下面各节。

## 独立安装包「Crossline 节点」（2026-10-23，本人账号）

本人要求做成一个 exe：电脑上不用装 Codex、不用装 Crossline 完整版，也不拿到源码。

**包里有什么（`scripts/package-node.ts` → `dist/node-installer/Crossline-Node-Setup-<版本>.exe`，`installer/crossline-node.iss`）：**

- `main.mjs`：`apps/worker/src/node/standalone.ts` 连同中继（`agent.ts`、`protocol.ts`）和 `ws` 打包、压缩成一个文件（2026-10-28 起 84 KB：多了启动器的更新与验签两个文件，见「托盘与桌宠」）。打包脚本按 esbuild 的输入清单检查，Crossline 自己的文件只能是这三个，多一个就失败（`NODE_BUNDLE_TOO_WIDE`）。Skill、提示词、计划和校验都不在包里：节点连上后由服务器经镜像装插件。
- `node.exe`（打包时运行的那个 Node）。
- `codex\codex.exe`、`codex\codex-code-mode-host.exe`：从 `vendor/codex`（rust-v0.172.0，带 Windows 迁移校验和修复与 ~/.codex 隔离）编译的 release 版（2026-11-28 起；之前是 0.163.0）。
- `ffmpeg\ffmpeg.exe`、`ffmpeg\ffprobe.exe` 与 GPLv3 许可（2026-11-03，shell 助手在本人电脑上剪辑视频用）：Gyan 的 essentials 静态构建 9.0.2，取自 GitHub `GyanD/codexffmpeg` 的 release，打包脚本里固定版本和 zip 的 SHA-256（`FFMPEG`），先核对再解压；下载缓存在仓库外的 `%LOCALAPPDATA%\crossline-build-cache`（`CROSSLINE_BUILD_CACHE` 可改）。节点程序启动时把 `app\ffmpeg` 放到 `PATH` 最前，它启动的 Codex 和 Codex 执行的命令都直接找得到 `ffmpeg`。
- 用到 VC++ 运行库的模块旁边放运行库（dumpbin 检查）；许可证；托盘 `CrosslineNode.exe` 与 WebView2 SDK 的三个 DLL（见下「托盘与桌宠」）；`start.vbs` 只为旧安装的开机项保留，现在启动托盘。
- 每用户安装到 `%LOCALAPPDATA%\Crossline Node\app`，不要管理员权限；默认勾选「登录 Windows 时自动运行」（`HKCU\...\Run`，启动托盘并带 `--background`，托盘再以 `--autostart` 启动节点）。

**程序做什么（`standalone.ts`）：**

1. **配对。** 没有令牌时向网页版 `POST /api/node/pair` 要配对码（不需要账号），在本机页面上显示 `XXXX-XXXX`，每 3 秒用拿到的秘密 id `GET /api/node/pair?id=` 问一次。本人在网页版「这台电脑」的「独立节点」填入配对码（`POST /api/node/pair/approve`）。填入后先只显示那台电脑自报的名称、系统和节点版本（程序要码时一起发来），以及配对后它会收到什么（这个账号的全部模型运行、助手输入的副本、shell 开关打开时的命令执行），并提醒只配对自己的电脑；本人点「确认配对」（`confirm: true`）才绑定。一个账号一小时输错 10 次配对码就停一小时（2026-11-03 审查：防钓鱼和猜码）。网页版为这台电脑单独生成节点令牌（`node.token.sha256`，不会替换设备令牌），并打开「作为算力节点」。程序取走令牌，令牌只交出一次。配对码 10 分钟有效，过期自动换新；同一地址一小时最多要 12 个码。待批的配对只存在网页进程里，网页重启就作废，程序会重新要。
2. **令牌保存。** 用 Windows 自带的数据保护（DPAPI，经 PowerShell）加密存到 `token.bin`，只有当前 Windows 用户能解开；启动时读一次放在内存里。
3. **登录。** 程序有自己的 Codex 目录（`%LOCALAPPDATA%\Crossline Node\codex-home`）。本机页面上点「登录 ChatGPT」走 Codex 本来的浏览器登录，花的是这个账号自己的额度；也可以填 OpenAI 的 API key（本人 2026-10-23：「节点也要支持 api key」，`node/control.ts` `loginNodeWithApiKey`），按用量计到这个 key 上。key 只交给本机 Codex 存在它自己的目录里，不发到网页版、不写日志、不回显；只接受 `sk-` 开头的形状。Codex 在真正跑模型之前不检查 key，填错会在第一次运行时报错。页面上可以「退出登录 / 换账号」。设备模式的电脑在设备页「节点的 Codex 登录」同样可以填 API key（`POST /api/device/node {apiKey}` → `/v1/device/node`）。
4. **中继。** 配对且登录后启动 `startNodeAgent`，用的是包里的 `codex.exe` 和自己的 Codex 目录。网页版解除配对或换了令牌，下一次心跳（15 秒内）断开（4004 `NODE_TOKEN_REVOKED`），程序删掉令牌、回到配对。
5. **本机页面。** `http://127.0.0.1:47391/`（被占用就换一个端口，写在 `node.lock` 里）：配对码、登录、运行状态、退出。只认 `127.0.0.1:<端口>` 这个主机名（防 DNS 重绑定），POST 必须带页面自己加的请求头（别的网站无法驱动它）。同时只运行一份：再点快捷方式只会打开已运行那份的页面。

**实测（`scripts/node-standalone-check.ts`，本机 Codex 0.163.0、临时目录、替身网站，不调用模型）：** 源码版和打包压缩后的 `main.mjs` 都通过：配对码配对成功；全新 Codex 目录读作未登录，中继不启动；页面正常；不带请求头的 POST 和别的主机名被拒；ChatGPT 登录能发起（拿到 `auth.openai.com` 地址，不打开窗口、不真的登录）；重启后从 DPAPI 读回令牌，不再要新码；磁盘上的令牌不是明文。

## 托盘与桌宠（2026-10-28，本人决定）

节点安装包加了托盘程序 `CrosslineNode.exe`（`installer/node-tray/CrosslineNode.cs`），安装后的开始菜单、桌面快捷方式和开机启动都指向它；它再以 `--tray` 启动 `main.mjs`。完整本机版的托盘（`installer/tray/Crossline.cs`）不受影响。

**托盘菜单：** 显示小帮手（全局热键 Ctrl+Alt+H，`RegisterHotKey`；热键被别的程序占用时弹一次气泡说明，只能从托盘唤出）、打开 Crossline 网页、节点状态（等待配对 / 等待登录 / 已接入 / 已暂停……）、暂停算力（中继停下，模型工作回到服务器，点「继续提供算力」或下次启动恢复；配对和登录保留）、节点设置与登录（打开本机页面）、检查更新、开机时启动（默认开，与安装包写的 Run 值 `Crossline Node` 是同一个）、退出。左键单击托盘图标也是显示 / 隐藏小帮手。

**托盘与节点程序的通信**沿用启动器的行协议：托盘写 stdin（`open`、`pause`、`resume`、`check-update`、`install-update`、`quit`），节点每行输出一个 JSON（`ready`：本机页面、站点、`/helper?pet=1` 的地址；`status`：变化时发一次；`update-available`、`update-none`、`update-failed`、`update-ready`、`update-discontinued`）。节点放在 kill-on-close 作业对象里，托盘被结束时节点和 Codex 一起结束（实测）。

**小帮手窗口**是 WebView2（Windows 11 自带运行时；没有时弹气泡并打开微软的下载页）：
- 加载 `<站点>/helper?pet=1`，站点取自节点的 `node.json`（`--site` 可以覆盖，只接受 https，或本机地址上的 http）。用户数据目录是 `%LOCALAPPDATA%\Crossline Node\webview2`，首次要在这个窗口里登录一次网站。
- 是小帮手页面时：无边框、置顶、不进任务栏和 Alt+Tab，按页面报告的矩形（`{type:"shape", rects}`，`shapeRects`）裁成窗口区域，其余部分不属于窗口，不画也不挡点击。先试过颜色键透明（TransparencyKey）：形状对，但 WebView2 经 DirectComposition 绘制，系统眼里整窗都是键色，点击全部穿透到后面的窗口，所以改成窗口区域。每块四周留 4 px 纸色边，呼吸和跳动不被裁掉；因此页面里的动作只沿坐标轴移动，不旋转。
- 拖动：页面在按住形象移动超过 6 px 后发 `{type:"drag"}`，托盘跟随光标移动窗口直到松开。`WM_NCLBUTTONDOWN` 的做法实测不起作用（鼠标被 WebView2 另一个进程的窗口捕获）。位置和是否显示存在 `pet.json`，显示器拔掉后回到主屏右下角。
- 其他页面（登录）显示为普通窗口；登录后网站落在今日页，托盘把登录后的第一个页面送回小帮手一次。离开站点的链接、新窗口在本人的浏览器里打开；小帮手模式下不在窗口里加载别的网站。
- 托盘每 120 ms 把光标在屏幕上的位置（换算成窗口内 CSS 像素）、每 15 秒一档把整台电脑的无操作时长（`GetLastInputInfo`）发给页面。
- 每显示器 DPI：窗口按 `GetDpiForWindow` 缩放（.NET Framework 的 `DeviceDpi` 不加 app.config 时一直是 96）。
- 睡眠唤醒与解锁（2026-11-23）：电脑从睡眠（modern standby）醒来后，WebView2 仍在跑页面、窗口区域也还在，但不再出图，屏幕上只剩两块白色纸色（气泡和形象原来的位置），一直遮着后面。托盘在 `PowerModes.Resume` 与 `SessionUnlock` 后 1.5 秒把 WebView2 控件隐藏再显示一次，让它重新出图。实测：出现白块时用 Ctrl+Alt+H 藏起再唤出即恢复，自动重显用的是同一做法；没有实测一次真正的睡眠唤醒。

**桌宠页面**（`apps/web/app/helper-desk.tsx`）：形象是 `currentFigure` 的全身图（不生成新图），带墨色边框的卡片——图有自己的背景色，硬边才不会在窗口边缘留脏边。呼吸、眨眼、看向光标；想（思考气泡三点）、助手在做事（左右小幅忙碌）、有新消息（两下小跳 + 红点）、休眠（夜里或整台电脑 10 分钟无操作：下沉、慢呼吸、飘「z」）、后台停了（灰色、下沉、「!」）各不相同。气泡说每一条还没回答的系统消息（包括提醒：桌宠没有铃铛；下一块开始前、计时超时都是这类消息），说一次；关掉或点开即算看过。点形象展开今天的输入框（`Conversation variant="inline"`）；右键或长按出快捷动作：开始下一项计时（`GET /api/helper/next` 读今日面板同一个「下一项」，锁定时间块后走任务的开始计时）、记一下（打开输入框并提示）、打开今日（在浏览器里）、先藏起来。只在本人在电脑前时报告在场，所以本人离开后消息照常发到手机。不做积分、等级、成就。`prefers-reduced-motion` 时全部静止。

**更新：** 节点程序打包了启动器的 `apps/launcher/src/update.ts` 与 `release-signature.ts`（打包白名单因此多这两个文件），清单的产品名是 `crossline-node`，地址写在 `release.json` 的 `updateFeed`（默认公开发布仓库的 `latest/download/node-latest.json`）。下载后大小、SHA-256 与签名清单一致，节点才告诉托盘安装包路径；托盘停掉节点，以 `/VERYSILENT` 运行安装包，安装包结束时带 `--background` 启动新托盘。签名见 docs/local-installer.md「更新」。

**实测（2026-10-28，本机，临时节点目录，本机开发服务器 `localhost:3361` 上的测试账号）：** 托盘编译运行；小帮手窗口先显示登录窗口，填测试邮箱和验证码登录后切成桌宠，背后的窗口内容透过空白处可见；悬停形象出提示（点击不再穿透）；拖动后 `pet.json` 位置更新；右键出快捷菜单（含「先藏起来」）；点形象展开输入框；Ctrl+Alt+H 隐藏再显示；结束托盘后节点进程随之结束；`main.mjs --tray` 的 `ready`、`status`（含暂停）与 `update-failed` 行都按协议输出。没有实测：安装包从零安装与升级、WebView2 运行时缺失的提示、Windows 10、多显示器、与完整本机版托盘同时运行时的热键冲突提示。

**方案 C 已做（2026-11-03）：** 见「方案 C 与 P3：已实现」。

## 发布（公开仓库 `KarolYan1215/crossline-releases`）

安装包公开放在 GitHub release 上。打包脚本写出四个文件到 `dist\node-installer\`：`Crossline-Node-Setup-<版本>.exe`、同一个文件的固定名副本 `Crossline-Node-Setup.exe`（`releases/latest/download/Crossline-Node-Setup.exe` 因此总指向最新版）、`node-latest.json`（更新清单，`url` 指向 tag `node-v<版本>` 下的带版本号文件）；`scripts/node-guide-pdf.ts` 把给本人看的安装教程 `docs/node-install-guide.md` 印成 `Crossline-节点安装教程.pdf` 和 ASCII 名副本 `Crossline-Node-Guide.pdf`（GitHub 会改掉资产名里的中文）。`dist\` 不进仓库。

第一次发布前（只做一次）：

```powershell
# 1. 生成签名密钥。私钥路径必须在仓库外，脚本在仓库内或文件已存在时拒绝；屏幕上打印公钥。私钥离线备份。
pnpm exec tsx scripts/release-sign.ts keygen --out D:\keys\crossline-release.pem
# 2. 把打印的公钥填进 apps/launcher/src/release-signature.ts 的 RELEASE_PUBLIC_KEYS，提交。
#    在此之前装的节点内置空公钥表，拒绝任何更新：它们要手动下载安装一次新版。
# 3. 建公开仓库（带一个 README 提交，空仓库建不了 release）。
gh repo create KarolYan1215/crossline-releases --public --add-readme --description "Crossline 节点安装包"
```

每次发布（`<版本>` 形如 `1.2.0`，大于已发布的版本）：

```powershell
$env:CROSSLINE_RELEASE_KEY = 'D:\keys\crossline-release.pem'
# WebView2 SDK：nuget install Microsoft.Web.WebView2 -Version 1.0.2365.46，或把 nuget.org 的 .nupkg（zip）解压到任一目录
pnpm exec tsx scripts/package-node.ts --version <版本> `
  --codex-dir C:\Users\karol\Documents\ChatGPT\Multi-ID\vendor\codex\codex-rs\target\release `
  --webview2-dir <解压后的 Microsoft.Web.WebView2 目录>
pnpm exec tsx scripts/node-guide-pdf.ts
gh release create node-v<版本> -R KarolYan1215/crossline-releases --latest --title "Crossline 节点 <版本>" `
  --notes "安装教程见 Crossline-Node-Guide.pdf。" `
  dist\node-installer\Crossline-Node-Setup-<版本>.exe dist\node-installer\Crossline-Node-Setup.exe `
  dist\node-installer\node-latest.json dist\node-installer\Crossline-Node-Guide.pdf
# 核对：固定链接跳到新版本，清单带签名
curl.exe -sI https://github.com/KarolYan1215/crossline-releases/releases/latest/download/Crossline-Node-Setup.exe
curl.exe -sL https://github.com/KarolYan1215/crossline-releases/releases/latest/download/node-latest.json
```

- 打包脚本在 `CROSSLINE_RELEASE_KEY` 存在时自己签 `node-latest.json`；没设时写出未签名的清单并警告，节点会拒绝它，不能发布。
- tag 必须是 `node-v<版本>`：清单里的 `url` 按它写，签名覆盖 `url`。
- 节点的更新地址是 `releases/latest/download/node-latest.json`，所以节点的 release 必须是仓库的 latest（`--latest`）。如果完整本机版的最后一版或它的停发清单 `latest.json` 也放在这个仓库（docs/local-installer.md「停发」），旧启动器读的是 `latest/download/latest.json`：每个节点 release 都要附上同一份签名的 `latest.json`，否则旧启动器会读不到。
- 安装包没有 Authenticode 签名，SmartScreen 会拦，教程里写了「更多信息 → 仍要运行」。买代码签名证书后再在打包脚本里加签名。
- 随包的 FFmpeg 是 GPLv3 构建：许可文件随包，`licenses\README.txt` 写了源码地址。公开分发前由本人确认这样是否满足 GPLv3 的源码提供义务（更稳妥的做法是把对应版本的源码包也放进同一个 release）。

## 浏览器读取放到节点（2026-10-24，P2 的第一块）

起因：收藏在服务器上读到约 1360 条时，worker 容器的内存满了（上限 1350 MB，其中 5 个 Codex 运行时各约 200 MB）。而本人的电脑一直空着。本人问：「为什么现在的工作流程没有在我自己的电脑上运行」。

现在节点也能跑读取用的浏览器（`apps/worker/src/node/browser.ts`）：
- 节点在 `hello` 里报 `browser: true`，前提是本机有 Chrome 或 Edge（`findBrowser`；`CROSSLINE_NODE_BROWSER` 可指定别的浏览器）。
- 服务器的 `browserFor` 选出这样的节点。本人账号读收藏时（`startFavouritesRun` 的 `onNode`），读取的每一步都通过节点连接发过去执行：打开、翻屏、取文字、取接口回答、下载图片视频。图片和视频按 8 MB 分块传回（`browser-chunk`）。
- 浏览器是本人电脑上可见的 Chrome 或 Edge 窗口，用节点自己的配置目录（`<节点目录>/browser-profiles/<网站>`）。服务器不占内存，网站看到的是本人家里的网络。
- 第一次在节点上读时如果没登录，会请本人在那个窗口里登录（`loginOnNode`）。中途要验证时，窗口自动提到最前（`front`），图片恢复加载，小帮手在网页上弹出「已在电脑上完成」。本人在窗口里完成后点它，读取接着往下（`waitForNodeDone`/`nodeDone`，走 `login_done`）。15 分钟内没完成就照旧停下。
- 节点端浏览器的每个请求都只能去公网 https 域名（`publicHttpsOnly`：不允许 IP、localhost、内网地址或非 443 端口），服务器发来的页面碰不到本人的内网和这台电脑本身。
- 读取逻辑（翻屏、判断验证、记账）仍在服务器上，节点只执行浏览器操作。`driveContext` 由服务器和节点共用，所以两边读到的东西一样。
- 独立节点安装包 1.1.0 起附带 playwright-core（`node_modules/playwright-core`），不附带浏览器，用本机已装的 Chrome 或 Edge。设备模式直接用仓库里的 playwright-core。
- **读到一半也换过去**（2026-10-24，本人：「当本地电脑可用时应该自动切换，优先使用本地电脑」）。按话题读笔记（`targets`）时，一轮开始那一刻节点还没就绪（刚连上差几秒，或还没开机），这一轮会先在服务器上读。每篇笔记开始前问一次 `collector.nodeBrowser`，节点浏览器就绪就在两篇之间停下（`CollectResult.state: "handover"`，账本里已有每篇读过的笔记，什么也不丢），关掉服务器的浏览器、释放它占的内存，用节点的浏览器接着读没读的，结果合并成一轮（`collect.handover` 事件记下去了哪台、已读几篇；一轮最多换 `HANDOVERS_PER_RUN` 3 次）。只列标题（`listOnly`）和翻列表的读取不换：列表要从头翻一屏一屏，中途换会重翻，且更容易再被 461；这类读取靠下一轮开始时选节点。反方向不换：节点中途断开按原有的失败处理，不自己退回服务器。

## 没有节点时

托管站必须能独立运行，这是前提：节点是加速，不是依赖。**例外（2026-11-05，docs/hosted-hardening.md §3、§4）：**小红书的登录和读取在托管版上只在本人节点进行，没有节点就不读（`NEEDS_OWN_COMPUTER`）。（访客的 ChatGPT 订阅 11-05 起不在服务器上登录，2026-11-06 撤回，见 §3。）下面写的服务器内存限额仍适用于本地副本和其余工作。2026-10-23 先给服务器自身加了内存限额（docs/skills-library.md「内存限额」）：

- 收藏读取的浏览器开之前先等出 700 MB 空间，运行期间这部分空间留给它，用量到上限的 90% 就自己停，不再被内核杀掉；
- 模型闸门把这份空间算进后台工作的高水位；
- 访客运行时会先于本人的运行时和 worker 被内核选中。

四个容器的硬上限加起来是 3.1 GB，主机 3.5 GB，容器不用 swap。代价是收藏列表长到服务器装不下时，只能读到上限处（具体条数看 `collect.list_progress` 的实测），这正是节点要解决的事。

## 核心决定

1. **账本、计划、校验都留在托管站。** 电脑不持有任何账本文件，也不写账本。两份账本互相覆盖、额度花两遍，是设备模式刚刚退役的问题，这里不再出现。
2. **电脑只做「远程的 Codex 运行时」。** 托管站的 worker 照常拼上下文、发 `thread/start`/`turn/start`、回答动态工具、校验答案、写账本。区别只在于这条 JSON-RPC 流的另一端是电脑上的 `codex app-server`，不是服务器上的子进程。`JsonLineRpcClient` 本来就只要一个 `writeLine`，`RuntimeSidecar` 本来就只要 `client/stop/onExit`，所以换成远程的不用改任何 Skill 的运行器。
3. **由电脑去连服务器，不反过来。** 电脑主动连到 `wss://app.crossline.lol/node`，所有流量都走这一条连接。家里不开端口，不暴露 IP，DNS 不动。用户永远只访问 crossline.lol。
4. **电脑不在就回落到服务器。** 运行时注册表每次挑运行时都先看电脑在不在：不在，就用服务器上的运行时，和今天一样。跑到一半断线，按 `SKILL_THREAD_LOST` 处理：调用方在服务器上重建线程，这条路已经存在。
5. **方案 A 和 B 是同一套机制，只差白名单。** 电脑端有一份允许的工作区名单，默认只有本人；B 是往名单里加人，并且分级（见下）。

## 已核实：开发者模型走的是 Codex 框架

2026-10-23 在代码和托管站账本上核实。开发者模型（SiliconFlow）**不是**光杆调用 API，和 ChatGPT 走的是同一套：

- **入口相同。** `runRouted`（`packages/codex/src/skill-runner.ts`）里 `decideRoute` 选中 provider 后，同样调用 `startIsolatedThread`/`startAgentThread`，在 Codex app-server 上开线程。
- **只换模型来源。** 线程参数里带 `modelProvider: "sponsor"` 和 `model_providers.sponsor`，其 `base_url` 是 worker 本机的模型网关（`model-gateway.ts`）。网关按请求加上服务器的 key，再转给 SiliconFlow；`chat-bridge.ts` 负责 Responses 与 Chat Completions 之间的翻译。
- **框架的其余部分完全一样：**
  - Skill 注入（`$crossline:<skill>`）
  - `outputSchema` 结构化输出
  - 动态工具（`read_ledger`、`search_material`、`web_search`）
  - 修复回合（同一线程上把校验意见发回去）
  - 停滞检测
  - 线程压缩
  - `thread/tokenUsage/updated` 用量统计
- **实跑记录。** 托管站账本最近 14 天，`model_usage` 里 DeepSeek-V4.1-Flash 共 362 次运行，其中 361 次带 Codex 的 `thread_id`；Qwen3.5 两个型号的 58 次、GLM-5.3-Flash 的 4 次，全部带线程 id。用量来自 Codex 自己发的 `thread/tokenUsage/updated`，只有在 Codex 线程里跑才会有这条记录。
- **provider 线程上少了哪些能力（`capabilityGap`）：** OpenAI 托管的网页搜索（用 Crossline 自己的 `web_search`/`web_fetch` 代替）、图片、shell 助手、ChatGPT 连接器、记忆，还有 code mode（provider 上还没测过 `exec`）。

## 架构

```
用户浏览器 ──https──> app.crossline.lol（Caddy）
                          ├─ web 容器（页面、API，不变）
                          └─ /node ──> worker 容器：节点网关（新）
                                         ▲  一条 wss 连接，多路复用
                                         │
                       本人电脑：设备模式 worker + 节点进程（新）
                          ├─ codex app-server × N（每个工作区一个 CODEX_HOME）
                          ├─ 模型网关中继（loopback，转回托管站的模型网关）
                          ├─ Chromium（收藏读取，仅本人）
                          └─ 转写（SenseVoice/Whisper，可用 GPU）
```

### 连接与鉴权

- **令牌。** 实现时改为直接用 `device` 令牌加两边的开关（见「已实现」）。原设计是另发一个 `node` 范围的令牌，撤销其中一个不影响另一个。
- **入口。** Caddy 把 `app.crossline.lol/node` 转给 worker 容器的节点网关（新端口，只在 docker 网络内）。连接时先验令牌，再验节点声明的机器 id。同一账号同时只认一个节点。
- **复用。** 一条 wss 上分多路，每帧带 `{ch, kind, data}`：
  - `rpc:<workspace>`：某个工作区运行时的 JSON-RPC 行，原样转发；
  - `gw:<id>`：模型网关请求的中继（见下）；
  - `job:<id>`：非模型的任务（浏览器、转写），和文件分块上传；
  - `ctl`：心跳（15 s）、容量声明、开关运行时、清理指令。
- **断线。** 心跳 45 s 没回音就当节点离线：该节点上所有正在跑的线程按 `SKILL_THREAD_LOST` 结束，租出去的任务收回给服务器跑。

### 运行时注册表怎么挑

`createRuntimeRegistry` 增加「节点池」。`client(workspaceId)`/`handle(workspaceId)` 的选择顺序：

1. 该工作区在节点的白名单上，节点在线、有空位、没被本人暂停 → 节点上的运行时（`RemoteSidecar`：`client` 是一个把行写进 `rpc:<ws>` 通道的 `JsonLineRpcClient`）；
2. 否则 → 服务器上的运行时，规则和今天一样。

**线程不跨机器。** 一条线程在哪里开，就一直在哪里跑。保留的会话线程（访谈、输入框）记录它在哪台机器上（`threadHost`）；那台机器不在了，就当作 `SKILL_THREAD_LOST`，从消息重建。现有的 `threadRoutes`（路由变了就重建）照此推广到「机器变了就重建」。

### 模型闸门与内存

- 节点的运行不占服务器的内存，也不受 `CROSSLINE_MEMORY_HIGH_WATER` 约束。闸门（`model-gate.ts`）给节点单独一个池子，容量由节点在 `ctl` 里声明，例如「运行时 8 个、同时 6 次运行」。
- 每账号 2 个后台位、交互优先、等久了升级，这些规则两边共用，按账号计数，不按机器分开算。
- 节点优先给本人用。白名单上的其他账号只用剩下的空位，见方案 B。

### 模型网关：key 不离开服务器

provider 线程的 `base_url` 现在是 `http://127.0.0.1:<port>/<HMAC 路由>`，指向服务器 worker 的回环地址，在电脑上没有意义。改法：

- **节点端中继。** 节点在本机回环上起一个中继，和服务器网关同一种路径形状。线程定义里的 `base_url` 换成节点中继的地址：服务器开线程时就知道线程在节点上，所以 `urlFor` 按运行时所在的机器给地址。
- **转发。** 中继把整个 HTTP 请求包成 `gw:<id>` 帧发回服务器，服务器网关加上 key 转给上游，把流式回复原样传回去。
- **结果。** 开发者模型的 key、访客自己的 API key 都只留在服务器，永远不到电脑上。代价是每个模型请求多一次「电脑到服务器」的往返，比起模型自己的耗时可以忽略。
- **ChatGPT 线路不经过中继。** 节点上的 Codex 直接用本机的 ChatGPT 登录去连 OpenAI。

### 节点端必须自己守的规矩

服务器一旦被攻破，节点就是一条进入本人电脑的路。所以节点不全信服务器发来的东西，在转给本机 app-server 之前逐条过滤：

- 只放行运行器用到的 JSON-RPC 方法，其他一律拒绝：`thread/start|resume|fork|revert|unsubscribe|compact/start|inject_items|loaded/list`、`turn/start|steer|interrupt`、`config/read`、`skills/list`、`plugin/*` 安装、`model/list`、`account/*`、`app/installed|read`、`mcpServer/tool/call`。
- **2026-11-29 加了三个方法，规矩不放宽：**
  - `thread/fork`：同一 `cacheGroup` 的运行接在第一个运行的线程上，共用提示缓存（`skill-runner.ts` 的 `forkRefused`）；以前节点拒绝它，节点上跑的抽取每次都开新线程，缓存用不上。它和 `thread/start`/`thread/resume` 走同一套检查（配置只过 `CONFIG_ALLOWED`、沙箱、审批、路径、shell 规则），另外必须写明沙箱（只读，或按 shell 规则的完全访问）——不写就会沿用父线程的；按 rollout 路径分叉（`path`）一律拒绝，`thread/resume` 的 `path` 同样拒绝（会读本机运行时里服务器指定的文件）。顶层 `permissions`（权限档案）在三者上都拒绝。
  - `turn/steer`：访谈的「插入本轮」（`steerTurn`）；以前在节点上静默失败，只能排到下一轮。只能带 `threadId`、`expectedTurnId` 和纯文本的 `input`（`type: "text"`，`text`，`text_elements`），别的字段或图片一律拒绝（`NODE_STEER_REFUSED`）：它只往正在跑的那一轮里加一句话，改不了线程的任何设置。
  - `thread/revert`：只带 `threadId` 和 `beforeTurnId`（`NODE_REVERT_REFUSED`），只截掉这条线程某一轮及以后的历史，不动设置，也不回退文件；给回滚用。
- **`danger-full-access` 和 `features.shell_tool` 只在本人在节点上打开「允许在这台电脑上执行命令（shell 助手）」之后放行**（默认关，存在节点本机，服务器改不了），而且线程的 `cwd` 必须是节点任务根下的一个任务文件夹（`<节点目录>/tasks/<名字>`），审批策略必须是 `untrusted`（审批者为空或 `user`）。没打开时这两项一律拒绝（`NODE_SHELL_REFUSED`）。
- 配置里的 `sandbox_mode`、`approval_policy`、`sandbox_workspace_write`、`approvals_reviewer` 一律拒绝；`turn/start` 不能改 `cwd`、审批、沙箱、权限和工作区根，`environments` 只能为空：一个以只读开始的线程，不能靠后面的轮次放宽。
- 其他线程的 `cwd` 改写到节点自己的工作目录，服务器给的路径不用；任务文件夹的路径按原样保留。
- 节点只服务令牌绑定的那一个工作区，不能自己声明工作区。

### 技能文件

运行时要在本机装上 `crossline` 插件（仓库里的 `skills/marketplace`），和每个工作区的 `crossline-mine`/`grown`/`public` 库插件。

- **仓库插件：** 节点安装包自带，版本和服务器一起发布。版本不一致时节点拒绝上线，服务器照常自己跑。
- **库插件：** 由账本派生，服务器经 `job` 通道下发文件和哈希，节点写进 `node\<ws>\skill-library\` 再安装，和服务器的 `installLibraryPlugin` 同一套逻辑（哈希没变就不重装）。

### 运行时版本与合格记录

provider 的合格记录绑定「运行时二进制哈希」，换了哈希记录就过期。节点上是 Windows 版 `codex.exe`，服务器上是 Linux 版，二进制哈希必然不同。处理办法：

- 节点和服务器必须是同一个上游版本（`codex-baseline.json` 里的提交）；版本不同，节点不能上线。
- 合格记录改为按「上游版本 + 平台」判断是否过期，并记下测量时的平台。

开发者模型的测量照旧在服务器上跑，节点不参加测量。

## 方案 C 与 P3：已实现（2026-11-03）

**配对（方案 C）。** 任何账号都可以在 设置 → 通用「这台电脑」配对自己的电脑（独立节点安装包，下载地址 `NODE_INSTALLER_URL`，在 `packages/core/src/device.ts` 定义一处），节点令牌绑定该工作区，节点只给这个账号跑。别人的节点不受信任：网关请求只放行本工作区 HMAC 路由下的 `POST responses` 与 `GET models`；用量由服务器从网关流里的 `response.completed` 自己数，不信节点自报；节点交回的答案照常由服务器校验后才写账本。

**shell 助手（P3）。**
- 节点设置「在这台电脑上执行命令」三档（2026-11-22 起，docs/plans/remote-control-1122.md §7.1），默认「关」，存在节点本机：独立节点在自己的页面（`127.0.0.1:47391`）第 4 节，设备模式在 `/device` 的节点卡片（`<data>/device/node.json` 的 `level`；旧的 `shell: true` 读作「无人值守」）。只有「无人值守」给 P3：节点在 `hello` 里报告 `shell`、任务根和家目录，hub 记下（`NodeEntry.shell`），`shellFor(workspaceId)` 给出这台电脑。「只从手机遥控」不给 P3，只开从手机签名遥控的会话（`remote*` 帧、`hub.remoteFor`，见那份设计第 11 节）。
- 账号有就绪的、允许 shell 的节点时，`assistantMode` 为 `shell`（`nodeShellHost`），worker 的 `modeFor` 选 `node`：助手在这台电脑上用本人自己的 Codex 登录跑 `danger-full-access` + `untrusted` 线程。工作流生长（`skill-creator`）、`media_edit`（剪辑、转码）和「建成自动化」建议跟着打开（`shellAssistant`）。剪辑用节点上的 FFmpeg：另一条分支已把 FFmpeg 打进节点安装包（提交 abe0ce2a3a，独立 worktree），这里不重复。
- **输入与产出**（`apps/worker/src/node/task-sync.ts`、节点端 `task-files.ts`）：任务的输入以副本分块（8 MB 一块）发到节点的 `<任务>.inputs/<n>/<名字>`，原件不离开服务器；助手只在 `<任务>` 里工作。校验答案之前和运行结束后，节点上的结果按哈希拷回服务器的任务目录（`audit.json`、`progress.json` 由服务器自己写，节点上的同名文件不会覆盖），所以产出物核对、哈希、助手产出和待确认读的是服务器上的同一批文件。上限：每次 400 个文件、300 MB，超出部分留在节点上并告诉助手。名字只能是一段普通名字，相对路径不能向上走，两个方向都不跟随链接。副本被改动的，记为原件被改。
- **审批**：每条命令的审批请求从节点的运行时回到服务器的同一套守卫（`createAgentAnswerer`），守卫用节点的家目录和任务目录判断；节点自己的令牌、Codex home 和浏览器配置列为机密路径。Codex 0.163 在 `untrusted` 下没有免审的「安全命令」清单（只有显式的 prefix_rule 放行，守卫只回一次性的 accept，不写规则），所以每条命令都会回到守卫。节点还自己先挡一层（审查 2026-11-03，`namesNodeSecret`）：命令里出现节点自己的目录、`codex-home` 或 `CODEX_HOME` 就在节点上直接拒绝，不问服务器；节点启动的 Codex 让命令看不到 `CODEX_HOME`、`CROSSLINE_*` 和名字像 key/secret/token/password 的环境变量（`NODE_RUNTIME_FLAGS`）；独立节点的登录存进 Windows 凭据（`cli_auth_credentials_store="keyring"`：加密文件，密钥在凭据管理器里），没有明文 `auth.json`。这仍是文字检查加一层加密，专门写脚本绕开的命令挡不住；升级前的独立节点需要重新登录一次。发送、报名和付款的最后一步仍是本人的（守卫的发送/发布/付款规则不变）。
- 节点断开：运行记为 `AGENT_RUN_LOST`，按丢失运行重试；运行开始前节点已不在，同样记为丢失。

**外部任务。** 机会代理（发现、截止、报名表）和报名表填写对已配对节点的账号开放（`nodeComputeOn`；`opportunityAgentOn`、网页的 `opportunityOwner`、报名资料卡）。这类账号的报名表只在本人那台电脑的浏览器里打开，不用服务器所在机器的屏幕；节点不在线时表单排队等待。**最后一步永远是本人点**：即使是免费活动，表单填好、核对后停在「等本人提交」（`personSubmits`，原因「最后一步由本人点击」）；机器主人自己账号的免费活动自动提交规则不变。收藏读取同样优先用这个账号自己节点的浏览器。浏览器的边界照旧（docs/skills-library.md）：可见窗口、本人自己的登录、不伪装指纹、不伪造签名、不过验证码。

**测试**：`apps/worker/src/node/shell.test.ts`（协议过滤、任务文件、输入输出同步、`nodeShellHost`、守卫的机密路径）、`node.test.ts`（hub 的 `shellFor`、开关关闭时没有任务目录）、`agent-task.test.ts`（节点模式的一次完整运行、节点不在时记为丢失）、`form-service.test.ts`（别的账号只在配对后、只在自己节点的浏览器里填表，免费活动也停在等本人提交）；伪节点在 `apps/worker/src/testing/fake-node.ts`。

**没有实测：** 托管站上真正的节点 shell 运行（测试里的节点和运行时都在同一进程，路径和平台相同；Linux 服务器对 Windows 节点的路径换算只在单元测试里覆盖）、大文件分块在真实网络上的耗时、节点上 FFmpeg 剪辑的一轮完整运行、别的账号在节点浏览器里的一次真实报名。

**还没做：** 方案 B（本人的电脑给别人跑）没有做；节点上的本地守卫（独立节点包不带 `@crossline/core`，所以命令审批完全依赖服务器，一个被攻破的服务器可以批准命令，节点能守的只有任务文件夹、审批策略和开关）；产出超过上限时的续传；`nodeShellHost` 读的是 worker 最后写下的节点状态，worker 重启后的几秒里可能过时（只影响设置页的提示）。

## 方案 A：只给本人的账号用

白名单只有本人工作区。分四步：

| 步骤 | 搬到电脑上的东西 | 说明 |
| --- | --- | --- |
| A1 | 本人的 Codex 运行时：所有结构化 Skill、输入框、访谈、工具型助手 | 本人在电脑上用 ChatGPT 登录一次节点的 CODEX_HOME。服务器上的登录保留，用作回落；两边各自登录，refresh token 互不影响（**不要**把服务器的 `auth.json` 拷到电脑上，同一个 refresh token 在两处轮换会让一边失效）。 |
| A2 | 收藏读取（Chromium）、笔记媒体下载、视频转写 | 作为 `job` 交给节点。节点用本机的 Crossline 浏览器配置，在本人的电脑、本人的网络环境里读，读到的笔记 md、图片、视频分块传回服务器的输出目录。图片描述仍是 Skill，走 A1 的运行时。服务器 Xvfb 上的登录配置留作回落。 |
| A3 | shell 助手（`crossline-agent`） | 任务目录在节点上；输入文件由服务器下发，产出物（含 `progress.json`、`audit.json` 和哈希）跑完后传回，服务器照常核对产出物。需要本人在节点设置里打开。 |
| A4 | 录音转写、整理时间段 | 手机上传的录音转发给节点，在 GPU 上转写，只把文字传回；节点离线就回到服务器夜间的 SenseVoice。 |

A 的收益：服务器 worker 不再跑本人的运行时和 Chromium，最近两次崩溃的原因就没有了；本人的工作不用和访客抢服务器内存。

## 方案 B：其他账号也用这台电脑

同一套机制，白名单上加人。但电脑上会经过别人的数据，所以分两级，每一级都要**那个人自己同意**，不是本人替他们打开：

| 级别 | 电脑上跑什么 | 电脑上会有什么 | 前提 |
| --- | --- | --- | --- |
| B1 | 只跑走 provider 的线程：开发者模型、该账号自己的 API | 线程内容：上下文、对话、回答，以及 Codex 的 rollout 文件；**没有任何凭据**，key 留在服务器 | 该账号在 设置 → 模型连接 里同意「在开发者的电脑上运行」；隐私页写明 |
| B2 | 该账号自己的 ChatGPT 运行时 | 除 B1 的内容外，还有该账号的 `auth.json`（ChatGPT 登录） | B1 的前提加上单独同意；登录在节点的运行时上完成（设备码），`auth.json` 只存在节点上该账号的 CODEX_HOME 里 |

**B 不做的事：** 不替其他账号跑浏览器读取（收藏等），也不跑 shell 助手。用本人家里的 IP 替别人读小红书，等于给别人当住宅代理，正是「不用代理」那条边界禁止的，也会把本人的 IP 和账号一起拖进风险。

**B 在电脑上的数据保留：**

- **rollout 隔离与清理。** 非本人工作区的 CODEX_HOME 放在单独的目录里，Codex 的 rollout（`sessions/`）在线程释放后 24 小时内删除。会话线程（访谈）因此可能找不到，按 `SKILL_THREAD_LOST` 重建，本来就支持。
- **删除跟着走。** 账号在托管站删除或取消同意时，服务器经 `ctl` 让节点删除该工作区的整个目录；节点离线时排队，下次上线先执行删除，再接新任务。
- **不进备份。** 节点目录不进任何备份。

**B 的容量和优先级：**

- 本人的工作永远排在前面。
- 本人在用电脑时（屏幕活动读取器显示有输入），节点只保留本人的运行，不再接其他账号的新运行，和录音转写的 `recordingPace` 同一个思路。
- 其他账号用节点，只是比在服务器上更快、更不容易排队；节点不在时照常用服务器，功能不变。

**服务条款：** B2 是用本人的设备承载别人的 ChatGPT 登录，和用服务器承载访客运行时是同一个风险（做托管内测时已向本人指出），换到这台电脑上不会消失。B1 不涉及 ChatGPT 登录。

## 方案 C：每个人用自己的电脑给自己的账号跑

本人 2026-10-23 提出：让别人通过网页授权，把自己的电脑也设为节点。可以，但**只给自己的账号跑**，等于把方案 A 推广到每个账号。

### 怎么接

1. 在托管站 设置 →「这台电脑」点「把这台电脑设为算力节点」，下载安装包。复用现有的 Inno Setup 安装包、托盘和启动器（docs/local-installer.md），加一个节点模式；只装节点模式时，本地不起网页和账本。
2. 节点第一次启动时向托管站要一个配对码，显示在托盘窗口里；本人在网页上输入配对码并确认。服务器随后发一个 `node` 令牌，只对这个工作区有效。流程和 Codex 的设备码登录同一种，不用手动复制令牌。
3. 本人在节点上用自己的 ChatGPT 登录。`auth.json` 只存在本人的电脑上。

只开网页不够：浏览器里起不了 `codex app-server`，一定要装本地程序。目前只有 Windows 安装包，Mac 版要另做（上游有 Mac 版构建）。

### 好处

- **ChatGPT 登录待在本人自己的电脑上，自己的额度给自己用。** 服务器不再替访客保存 `auth.json`。托管站替访客承载 ChatGPT 登录的服务条款问题，在这一级大部分消除。
- **shell 助手可以开给每个人。** 现在只有本人能用，因为它在本人的电脑上执行命令。到了各自的电脑上，就是本人自己的选择，节点设置里的开关默认关。
- **服务器内存压力按人数分出去。**

### 代价

- **笔记本会合盖、休眠。** 有开发者模型或服务器端登录的账号，离线时回落到服务器。只用 ChatGPT 登录的账号，可以在设置里选「只用我的电脑」：节点离线时后台工作等待；本人在页面上发起的操作，明确提示「你的电脑不在线」。
- **节点上的 Codex 必须和服务器是同一个上游版本**，否则不让上线（见「运行时版本与合格记录」）。

### 别人的节点不受信任

- **用量由服务器的模型网关自己数。** 开发者模型和 provider 的请求从节点中继回服务器网关，再由网关加 key；token 由网关从上游回复里统计，月度上限按网关的数字算。节点报的 `thread/tokenUsage/updated` 只用来显示，不用来计费。否则一个改过的节点可以少报，或者借中继任意调用开发者的 key。
- **中继只转发这个工作区自己的 HMAC 路由**，而且只转发 provider 的对话接口。
- **节点交回的答案照常由服务器校验后才写账本**；动态工具只回答这个工作区的数据。一个改过的节点最多弄坏它自己的账号。
- 节点不能自己声明工作区，只能用令牌里绑定的那一个。

### 不做：别人的电脑给第三人跑

即「志愿者算力池」：A 的电脑给 B 的账号跑。不做，原因有三：

- B 的对话、文件和画像会落到一个陌生人能读的地方，包括 rollout 文件、内存和调试工具，删除也无从保证。
- 答案可以被有意改坏。校验只挡格式，挡不住内容，比如写歪的计划、夹带指令的教程。
- 凭据或开发者的 key 迟早会经过别人的手。

方案 B 能成立，是因为本人本来就是运营者：用户把数据交给服务器，也就是交给本人。陌生人的电脑没有这个前提。

## 显卡

现在模型都在云端，显卡只在这几处有用：

- **转写：** SenseVoice/Whisper 用 onnxruntime 的 CUDA 执行器。A4 用得上，录音在白天也能马上转完，不必等夜里。
- **本地模型（可选）：** 在节点上跑 Ollama 等，作为开发者模型的一个候选。它必须和其他候选一样，过一遍合格测量和真实工作对比（`scripts/sponsor-compare.ts`）才能用。2026-10-13 测过 qwen3:8b，19 个 Skill 合格，但质量低于现在的主模型。这一项单独决定，不在 A/B 范围内。

## 实现步骤

1. **P0 连接**
   - 托管站：`node` 令牌、Caddy 的 `/node` 路由、worker 的节点网关（多路复用、心跳、容量）、节点状态卡片。
   - 节点：在设备模式 worker 里加节点进程（连接、重连、退避）。
2. **P1（A1）远程运行时**
   - `RemoteSidecar`、注册表的节点池、线程所在机器的记录与重建、闸门的节点池。
   - 节点中继和 `urlFor` 按机器给地址。
   - 节点端过滤、技能文件下发、版本检查。
3. **P2（A2、A4）任务通道**
   - `job` 帧与文件分块上传。
   - 收藏读取的 `CollectDriver` 在节点上实现，媒体和转写跟着搬。
4. **P3（A3）shell 助手**
   - 任务目录的下发与回传，产出物核对。
5. **P4（B1、B2）**
   - 白名单与各级同意、隐私页、rollout 清理、删除同步、本人在场时节流、节点上的设备码登录。

每一步都保留回落：关掉节点，或者节点不在，系统行为和今天一样。

## 测试

- **伪节点：** 测试里起一个只在内存里的节点，背后用 `apps/worker/src/testing/` 的 Codex 假实现，验证这些：
  - 注册表选到节点；
  - 断线后线程按丢失处理并在服务器上重建；
  - 闸门分池；
  - 网关中继不带 key；
  - 节点端过滤拒绝 shell 和越界的 `cwd`；
  - 白名单外的工作区被拒。
- **CSRF 与令牌：** `/node` 只认 `node` 令牌，不认会话 cookie；`device` 令牌和 `node` 令牌互不通用。
- **真机：** 本人电脑连托管站，跑一轮本人的步骤规划和一轮收藏读取，对照 `skill.run` 日志里的所在机器和耗时。

## 待本人决定

- B 先只开 B1，还是 B1、B2 一起开。
- 显卡跑本地模型要不要单独评估。
