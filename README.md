# game-text：AI 自动玩 G123 网页游戏

一个看截图、用鼠标键盘操作的 agent，用来测试 G123 网页游戏。按目标分两种跑法：目标有**自动脚本**（`script.ts`）就只按脚本跑，脚本认画面模板、点按钮，不调用 AI，接不住就停下；没有脚本的目标按配置每一步把截图交给 AI，AI 描述画面、给出下一个动作，程序用 Playwright 执行，循环直到达成目标。
和游戏引擎无关，不往游戏里注入任何代码；只旁听平台上报（`/reports`）来判断等级等进度。

当前进展：hotd、shinchan 新账号升到 2 级有自动脚本，正常情况下几乎不调用 AI（shinchan 实测 48 步里 46 步按脚本，约 5 分钟）；没有脚本的目标全程靠 AI。
接入流程正在改成"脚本优先"：`author` 自动写脚本（已写好，还没真跑过）、`train` 在真实跑局里修脚本（已实现，默认手动一轮一停）。方案见 [docs/auto-onboarding.md](docs/auto-onboarding.md)；
新增一款游戏的步骤见 [docs/add-game.md](docs/add-game.md)；设计、实测记录和历史见 [AGENT_PLAN.md](AGENT_PLAN.md)。

## 准备

- Node.js 22+、本机安装的 Google Chrome
- 认不出画面时交给 AI，默认是 DeepSeek API 的 `deepseek-flash`（支持截图），需在 `.env` 配置 `DEEPSEEK_API_KEY`；也可在游戏配置中设 `model: { backend: cli, name: claude-opus-5-5 }`，通过已登录的 Claude Code（`claude -p`）调用，走订阅额度。新游戏配置查资料（联网）默认也走 DeepSeek（服务端联网搜索/读网页），`--research-backend cli` 可改回 Claude Code
- stg 环境的 Basic 认证：复制 `.env.example` 为 `.env` 并填写（不会被提交）

```bash
npm install
```

## 配置

每款游戏两个人写的文件（文件名就是 appId）：`games/<appId>.yaml` 管**测什么**，`games/<appId>.hints.md` 管**AI 兜底时怎么玩**。

`games/<appId>.yaml`：

- 游戏设置：网址、模型、屏幕方向（`browser.orientation`，默认竖屏；不写视口时竖屏 375×667、横屏 667×375）
- 模型默认 `deepseek-flash`（花费按峰时价格估算）；用 Claude：`model: { backend: cli, name: claude-opus-5-5 }`
- 目标 `goals`：key 是 goalId，每个目标有名字、给 AI 的描述、成功条件、上限；`act: false` 表示不操作，只打开游戏等上报
- 分步目标：不写 `text` + `success`，改写 `steps`，一局里按顺序做完；每步有 `id`、`name`、`text`、`success`，可选 `act`、自己的 `limits`、`optional: true`（这一步要用的功能这款游戏可能没有，比如切换服：AI 找过确认没有，或到了这一步自己的上限，就记为跳过、写明原因，接着做下一步，不算失败；打点校验报告里这一行标「跳过」和原因）、`allowPay: true`（这一步要做测试支付，提示词里允许点购买、支付按钮），以及开始前系统先做的 `start`：`reload`（刷新页面，同一账号再登录）或 `new-account`（关掉浏览器，用全新的浏览器换新号）

`games/<appId>.hints.md`：给 AI 的提示，按小节放：

```markdown
## 通用                       所有目标都用
- 一条提示                     只有「- 」开头的行（和下面缩进的续行）交给 AI
来源：人工示范 2026-12-10       其他文字、<!-- 注释 --> 只给人看
## levelup                    只对这个目标
## tracking / switch-server   只对这个目标的这一步
```

小节名写错（不是已有的目标或步骤）、提示写在小节外，`check` 都会报错。yaml 里写 `hints` 也会报错，提示改到 hints.md。

成功条件 `success` 只看浏览器发出的平台上报，写了的几项要同时满足（至少写 `levelGte`、`events`、`stepEvents`、`changed` 中的一项）：

| 字段 | 意思 | 从哪开始算 | 例 |
|---|---|---|---|
| `levelGte` | 上报的角色等级达到 | 当前账号 | `2` |
| `events` | 这些上报都出现过 | 当前账号 | `[g_milestone]` |
| `stepEvents` | 这些上报都出现过 | 这一步开始 | `[g_login]`（刷新后） |
| `changed` | 上报里这个字段出现过两个不同的值 | 当前账号 | `payload.game_server_id` |
| `forbid` | 出现就判失败并停止 | 这一步开始 | `[g_createrole]` |

目标上的 `tracking: 1 | 2`：这个目标是打点校验的哪个阶段，写了才录打点、出打点校验报告（见「打点校验报告」）。

### 写法约定

`npm run g -- check` 会检查这些；字段的完整说明在 `games/schema.json`（yaml 第一行的 `# yaml-language-server: $schema=./schema.json` 让 VS Code 的 YAML 插件补全、悬停说明、标红写错的键）。

- 不认识的键直接报错（拼错 `limits`、`viewport` 不会再被悄悄忽略），报错带行号
- goalId、步骤 id 用小写字母、数字，`-` 连接，比如 `switch-server`
- 和默认值一样的不写（`check` 会提示）
- 提示只写这款游戏的玩法，每条一行 `- `，注明来源（人工确认的、攻略上写的还没确认的分开）
- `text` 只写这一步 / 这个目标要达成什么；按引导走、领奖励、不付费这些通用规矩已经在 system 提示词里，不要重复
- 注释只写这款游戏、这一步特有的原因；字段是什么意思不在 yaml 里解释
- 改了 `src/config.ts` 里的 schema 要运行 `npm run schema` 重新生成 `games/schema.json`

`games/arifure.yaml` 有两个目标：`levelup`（升到 2 级），和 `tracking`（TestHub 打点校验全流程，8 步：创角 → 完成第一个任务 → 升级 → 刷新 → 切换服 → 换新号注册不创角 → 刷新 → 刷新后创角；支付那步先注释掉了）。

## 管理页面

```bash
npm run admin        # 打开 http://127.0.0.1:4123
```

本地常驻服务（只监听本机），每次刷新都现读 `games/`、`autoscripts/`、`runs/`。**只展示现状，不做任何写的动作**：不启动任务、不改文件；跑局、验证、改配置都用下面的命令。

- 总览：每款游戏每个目标的状态、每一步的产物哪些有哪些缺。表头第一行是步骤（编号 + 子命令），第二行是这一步产出的列，缺哪列就做上面那一步
- 总览最后一列「在跑」：上线后的线上回归。显示发布 `verify.json` 之后最近一次 `play` 的结果。倒数第二列「状态」由各列推出：待演示 → 待写脚本 → 待验证 → 可上线 → 线上正常；失败或有异常时是「线上回归失败」「线上有异常」，脚本改过、验证结果旧了是「待复验」
- 详情：配置、hints（待确认的高亮）、自动脚本（模板、引导标识的个数）、每个目标有没有脚本、最近验证结果，以及演示、跑局、验证报告的链接

## 命令

接入一款游戏按步骤走，每一步一个子命令，统一入口是 `npm run g`（步骤表在 `src/steps.ts`，编号和 [docs/add-game.md](docs/add-game.md) 一致，管理页面总览的表头也按它分组）：

```bash
npm run g                                   # 列出所有步骤、命令和每一步产出的列
npm run g -- new foo                        # 1. 新游戏配置：打开游戏、联网查资料，生成初版 games/foo.yaml 和 hints.md
npm run g -- demo foo levelup               # 2. 演示：在录制页上玩一局，录下来
npm run g -- author foo levelup             # 3. 写脚本：模型照演示写 plan → 模板 → 规则表，每段程序验收（见下面「author」；还没真跑过）
npm run g -- train foo levelup              # 4. 训练：跑一轮，程序找漏洞、模型只修那几条，检查没退步才留下；默认跑完就停
npm run g -- train foo levelup --continue   #    看过报告，接着练下一轮
npm run g -- play foo levelup               # 5. 跑一局，人看着验证；上线后反复跑就是线上回归
npm run g -- play foo levelup --runs 3 --publish   # 上线验证：结果写进 autoscripts/foo/levelup/verify.json
npm run g -- template scan foo <局的目录>    # 画面模板工具（写脚本用，见下面「自动脚本」）
npm run g -- learn foo levelup              # 从演示提炼 hints（不在主流程里，给全程靠 AI 的目标用）
npm run g -- check                          # 检查所有游戏的配置
npm run g -- tracking-report <局的目录>      # 重新生成一局的打点校验报告（打点校验的局结束时会自动生成）
```

参数原样传给对应的脚本（`src/steps.ts` 里的 `run`），各命令的参数见下面各节。

存储按生命周期分三处（见下面的「目录」和 `src/paths.ts`）：人写的 `games/`、自动脚本 `autoscripts/`（这两处提交），原始局 `runs/`（截图大，不提交）。

- 自动脚本：`autoscripts/<appId>/` 下是这款游戏所有目标共用的画面模板 `templates/`、引导标识 `guides/`；
  `autoscripts/<appId>/<goalId>/` 下是这个目标的规则表 `script.ts` 和最近一次上线验证 `verify.json`
- 原始局：`runs/<appId>/<goalId>/` 下分 `demos/`（人类演示）、`train/<时间>/`（训练：每轮的局、报告、漏洞）、`play/<时间>/`（每次 play）、`sessions/`（`play --publish` 的验证，以及以前单独跑的局）；
  以前的线上回归 `regress/<时间>/` 留着，管理页面还读

### 自动脚本（autoscripts/<appId>/<goalId>/script.ts）

自动脚本是一段 TypeScript，由 Claude 读人类演示和跑过的局写出来，每个游戏每个目标一份。能表达循环、条件、等待（"∨ 一直点到对话框消失"、"等字打完再点"、"盲盒先关对话再翻 5 个"）。
目标有 `script.ts` 就交给运行器（`src/runner.ts`，见下面「运行器」），只按它跑，不调用 AI：认不出画面、脚本走完了成功条件还没满足、某一步没写脚本，都记下那一帧（`run.json` 的 `missFrames`）停下，这一局算没成功。
只有 train 的训练局例外：认不出的画面交给 AI 做一步再回到脚本，train 靠这些帧找漏洞。没有 `script.ts` 的目标每一步都问 AI。探索局不用脚本。

- **不写 import，加载时按白名单检查**（`src/script/source.ts`）：运行器拿到的是脚本的文本，先解析、检查，再执行。
  脚本里能用的只有内置函数 `script`、`tap`、`tapGuide`、`rule`，内置对象 `Math`，规则里拿到的 `g` / `v` / `s` / `hit`，以及文件里自己用 `const` 声明的常量和箭头函数。
  `import`、`function`、`class`、`new`、`this`、`while` / `for`、`try` / `throw`、正则，以及别的全局（`Date`、`console`、`process`、`fetch`……）都会被拒绝并指出行号；
  取下标 `a[i]` 时 `i` 在运行时必须是整数。这是检查不是沙箱：防的是模型无意中写出死循环、读文件、发请求，不保证挡得住存心绕过的代码。
  `npm run g -- check` 会检查所有 `script.ts`；编辑器里的类型来自 `autoscripts/env.d.ts`
- 脚本只拿到一个 `Game`（`src/script/game.ts`）：`look()` 看一眼画面，`find / findAll / has` 找画面模板，`guide()` 找引导标识，
  `tap()` 点击，`waitFor()` 等某个模板出现，`unknown()` 认不出时等画面（静止 6 秒交给 AI），`ai()` 交给 AI，`level` 上报的等级，`sleep()` 等一会儿。
  拿不到 page，只靠截图和鼠标。成功条件满足、手动停止、到上限时任何操作都会抛出 `ScriptStop`，脚本不用自己判断
- 脚本写成**规则表**（`src/script/rules.ts`）：每看一眼画面，从上往下找第一条对得上的规则做，都对不上就 `unknown()`。
  认出就点的用 `tap("go", { name, at, when, then })` 一行写完，引导标识用 `tapGuide()`，带状态的逻辑用 `rule(名字, 模板, async ({ g, v, s, hit }) => …)` 写代码，
  状态放 `state`（每次跑复制一份）。每条规则有名字：脚本点的每一步记下是哪条规则，跑完把每条规则用了几次（含"认不出"）写进 `run.json` 的 `script.steps[].rules` 和报告，
  用来看哪条规则没用上、哪些画面还在交给 AI。例子见 `autoscripts/shinchan/levelup/script.ts`、`autoscripts/hotd/levelup/script.ts`
- 画面模板在 `autoscripts/<appId>/templates/`（所有目标共用）：从录像截图里截下的一小块（按钮、对话的 ∨、盲盒……），由 Claude 看图手工框，
  OpenCV 模板匹配，像素差不超过阈值算找到（和引导标识同一个度量）。`templates.json` 记阈值、搜索范围、点击位置、来源
- 写脚本的工具（`src/script/tool.ts`）：
  ```bash
  npm run g -- template prepare <局的目录>                                       # 整理录像：<局>/author/ 下每帧一行的 timeline.md、缩略图拼图 sheet-NN.png
  npm run g -- template grid <截图.png>                                          # 截图加坐标网格（<局>/author/grid-NNNN.png），读坐标用
  npm run g -- template crop foo go <截图.png> 300 1040 150 95 --note "GO 按钮"   # 截模板（截图像素）
  npm run g -- template scan foo <局的目录>...                                    # 每帧每个模板的像素差，汇总：认出的最大差、没认出的最小差 → 挑阈值
  npm run g -- template scan foo --expect autoscripts/foo/levelup/plan.json      # 按 plan 检查：每个模板漏认、错认了哪些帧，阈值能取多少
  npm run g -- template find foo <截图.png>                                       # 一张图上每个模板的所有位置
  npm run g -- template dry foo levelup <局的目录>                                # 空跑：逐帧和录像里实际的动作比，给出对上率
  ```
- `plan.json`（`autoscripts/<appId>/<goalId>/`）：读局整理出的每个画面有哪些帧、看得到哪些模板、点哪片区域都算对、哪些帧是人多做的。
  `dry` 有它时按它判（不然只和人点的位置比，"技能卡点哪张都行"这种等价选择会被算错），`scan --expect` 按它查模板。格式见 [docs/auto-onboarding.md](docs/auto-onboarding.md)，样例是 `autoscripts/hotd/levelup/plan.json`
- 不想用脚本做对比时，加 `--no-script`

### 运行器（src/runner.ts）

只按自动脚本跑一局、不调用模型的入口，压测时在机器上多副本运行的就是它（一个副本一个进程）：

```bash
npm run g -- run foo levelup                    # 新账号，按 autoscripts/foo/levelup/script.ts 跑到成功、上限或接不住为止
npm run g -- run foo levelup --max-minutes 10   # 覆盖时间上限；还有 --max-steps、--profile、--keep、--no-guides、--out / --run-dir、--slot
```

- 目标有 `script.ts` 时，`play`（以及直接跑 `src/main.ts`）起的就是运行器；训练局（train）、探索局、`--no-script` 还是 `main.ts`
- 它和它引用到的代码不带任何模型相关的部分（`brain.ts`、`llm/`、`guard.ts`、`stuck.ts`、`@anthropic-ai/sdk`），不需要 key；
  只依赖 playwright、sharp、opencv-js、yaml、zod、acorn（解析脚本）。改引用时别把模型代码带进来
- 脚本接不住（认不出画面、点了一直没反应、脚本走完了成功条件还没满足、这一步没写脚本）就记下那一帧停下，这一局算没成功
- 产物和 `main.ts` 的一局同一种格式：`NNNN.png`、`NNNN.json`、`run.json`（`runner: true`、`llmCalls: 0`、接不住的帧在 `goalSteps[].missFrames`）、`report.html`

现在运行器还是从仓库里读 `games/<app>.yaml` 和 `autoscripts/<app>/`；脚本包的格式、怎么带到别的机器上还没定。

### AI 跑局和训练局（src/main.ts）

`play` 是一局一局跑的，每局一个子进程。没有脚本的目标单独调试一局：`npx tsx src/main.ts <appId> <goalId> [参数]`。

每次开一个新账号，直到达成目标、超出步数 / 花费 / 时间上限，或卡住且自救无效。自动脚本**只读**，跑局不会修改它。

目标有 `script.ts`：按规则表走，认出画面就点，不调用 AI，接不住就停下（见上面「自动脚本」）。

目标没有 `script.ts`（以及训练局里脚本没接住的帧），每一帧按这个顺序决定谁来做：

1. **自动脚本**：只在训练局，有脚本的步骤先按规则表走
2. **引导标识**：先在截图上找这款游戏的引导图标（`autoscripts/<appId>/guides/`，比如新手引导的手指；OpenCV 模板匹配，
   只比图标本身的像素；图标还转 ±15°、±30°、±45° 一起找，斜着指的手指也认得出，转了角度用更严的阈值 `rotatedThreshold`），
   找到就点它指的位置（点击偏移跟着图标一起转），不问 AI；一个图标连续 2 次点了没反应就停用。探索时不用
3. **问 AI**：把截图、最近几步、hints 交给 AI，AI 给出下一个动作。每个 AI 帧记下为什么要问 AI（`NNNN.json` 的 `why`、`run.json` 的 `aiFrames`）：
   脚本认不出、脚本走完了 / 停下了 / 出错了、这一步没有脚本。以后 train 按它找该补哪条规则

所以有脚本的目标，`play` 的 AI 调用一定是 0 次；停在「脚本接不住」就说明脚本漏了画面，或者游戏更新了，用 train 修。

参数：`--max-steps N`、`--max-cost USD` 覆盖配置里的上限；`--no-script` 不按自动脚本走；`--no-guides` 不认引导标识（这两个做对比用）；
`--profile <目录>` 继续同一个账号；`--keep` 结束后不关浏览器。按 Ctrl+C 会在当前这一步做完后停止，并照常写总结。

每局的产物：

| 文件 | 内容 |
|---|---|
| `NNNN.png` | 这一步的截图 |
| `NNNN.mark.png` | 标注图：蓝点是模型认出的元素，红圈是执行的动作 |
| `NNNN.json` | 这一步的完整上下文、谁做的（脚本的哪条规则 / 引导标识 / AI 和原因）、执行结果、画面指纹 |
| `run.json` | 总结：appId、goalId、用途、步数、AI 调用次数、脚本 / 引导做的步数、每条规则用了几次、花费、停止原因、平台上报 |
| `memory.json` | 本局记忆：每步记录、子目标、阶段总结 |
| `report.html` | 逐步回看 |
| `tracking.json`、`tracking/` | 只有打点校验的局（目标写了 `tracking`）：平台上报的内容、每条上报发出时的截图、它属于哪一步 |
| `tracking-report/` | 打点校验报告，见下面「打点校验报告」 |

### 打点校验报告

目标写了 `tracking: 1`（一般校验）或 `tracking: 2`（异常检测校验，新号）的局，结束时自动出一份报告，版式照 H5 Helper 导出的报告：
`<局目录>/tracking-report/index.html`（双击打开）和机器可读的 `data.json`。

- 三页：**一般校验**、**异常检测校验**（yaml 里的每一步一行：规则、通过 / 失败 / 未检测到、截图）、**事件时间轴**（录到的每条上报、内容、当时的截图，按步骤和刷新分段）
- 规则就是 yaml 里这一步的成功条件（`success`）拆开的每一条，判断和跑局时一样（`src/success.ts`）：全满足算通过；做到了这一步但没满足算失败；没做到算未检测到
- 只旁听平台上报，不连任何外部服务
- 阶段 1 的目标里 `start: new-account` 那一步起算阶段 2
- 两个阶段分成两个目标跑的游戏（比如 hotd 的 `tracking`、`tracking-anomaly`）：阶段 2 的局出报告时自动找这款游戏最近一次阶段 1 的局合成一份
- **上报细则**：前两页的步骤表下面各有一张表，一行是一种事件（`g_init`、`g_register`……），按规则文件 `games/tracking-rules.json` 逐条查：字段（少字段、类型不对）、时间和顺序、重复、缺失、不该出现、几条上报之间字段一致；时间轴里每条上报也标出它自己的结果。规则文件所有游戏共用，是从 hh 导出一次存下来的，运行时只读这个文件、不连 hh；删掉它就没有这张表。细则只写进报告，不影响这一局算不算成功。`p_paysucceed` 是服务端发的，浏览器里看不到，不校验
- 重新生成：`npm run g -- tracking-report <局目录> [--stage1 <阶段 1 的局目录>]`

### npm run g -- play：跑局

用当前的自动脚本跑一个目标 N 局（`--runs`，默认 1，默认按 CPU 核数并行，`--parallel N` 改），每局一个新账号，汇总成报告。产物在 `runs/<appId>/<goalId>/play/<时间>/`：
每一局的目录、`summary.json`（机器可读）、`report.html`（报告）。

报告从上到下：
- **结论**：完成 / 未完成（x/N 局完成），N 局全部完成才算完成
- **异常提示**：有脚本的步骤调用了 AI，说明脚本漏了画面或游戏更新了，要修脚本，附上调用 AI 的那几帧截图。没有脚本的步骤调用 AI 不算异常
- **每一步**：每局通过没有、脚本做了几步、AI 做了几步
- **每一局**：每一步的结果、用量、看到的平台上报

跑法、判定、报告都一样，区别只在结果记到哪：

- **上线验证** `--publish`：局在 `sessions/<时间>-verify/`，`summary.json` 另存一份到 `autoscripts/<appId>/<goalId>/verify.json` 并提交：这是上线证据，换一台机器也看得到。上线要求至少 3 局全部完成、没有异常
- **不加 `--publish`**：只留记录和报告，不写 `autoscripts/`、不改 `games/`。上线（发布了 `verify.json`）之后反复 `play` 就是线上回归，管理页面显示在「在跑」列

参数：`--max-steps`、`--max-cost`、`--no-guides` 传给每一局。按 Ctrl+C 当前这一局照常收尾，不再跑后面的局，照常写报告。
只重新生成报告、不跑局：`npx tsx src/train/verify.ts --report <目录>`。

### npm run g -- author：写脚本

模型照一局演示写出初版自动脚本，分三段，每段一次新的对话、由程序验收（详见 [docs/auto-onboarding.md](docs/auto-onboarding.md)）：

1. 读局 → `plan.md`、`plan.json`：每个有动作的帧都归到画面或"人多做的"
2. 截模板 → `templates/`：`scan --expect` 没有漏认、错认
3. 写规则 → `script.ts`：类型检查通过，`dry` 对上率 ≥ 90%（`--pass`）

调用 Messages API（`src/llm/`），不用 `claude -p`：环境变量 `LLM_BACKEND=anthropic`（默认，`ANTHROPIC_API_KEY`，模型 `claude-opus-5-5`）或 `deepseek`（`DEEPSEEK_API_KEY`，`deepseek-flash`），
`LLM_MODEL`、`LLM_EFFORT` 可改。参数：`--demo <局>`（默认最新的演示）、`--from` / `--to plan|templates|rules`、`--force`（覆盖已有的 plan / script）、
`--max-cost 5`、`--max-turns 60`（每段）。会话记录和花费在 `runs/<appId>/<goalId>/author/<时间>/`。写完看 `git diff autoscripts/`，再 `play` 真跑。

### 训练（train）

```bash
npm run g -- train foo levelup                    # 跑一轮：3 局，找漏洞、修、检查，然后停下
npm run g -- train foo levelup --continue         # 看过报告，接着练下一轮
```

程序用当前脚本并行跑几局新号（训练局里脚本认不出的画面交给 AI；play 不会），从局里找漏洞：交给 AI 的帧和 AI 当时的操作、
点了没反应的规则、没用上的规则、脚本提前结束或整局失败。然后每个漏洞一次新的对话，只给它相关的脚本、那几帧截图和 AI 的动作，
让它补模板、加规则、调阈值或顺序；发现的游戏规律写进 hints。

改完由程序验收：类型检查、加载、`dry` 在演示上对上的帧数不能比修改前少、`scan --expect` 的漏认错认不能变多；跑局里 AI 动手后画面确实变了的帧存成用例（`cases/`），这个洞的用例要过、以前过的用例不能退步。
退步就自动整份还原（脚本、模板、hints）。修之前先用例复查，脚本已经接得住就跳过；同一个洞失败 2 次标成“修不好”交给人。

**默认手动**：一条命令跑一轮就停，人看过报告再 `--continue`；`--rounds 3` 才自动连跑三轮。
连续 `--ok 3` 局成功且 0 次 AI 算练好。产物在 `runs/<appId>/<goalId>/train/<时间>/`：
`round-N/`（局和 play 一样的报告）、`fixes/`（每个漏洞的对话）、`summary.json`、`holes.md`。
参数（`--runs`、`--ok`、`--rounds`、`--max-cost`、`--max-fixes` 等）见 [docs/add-game.md](docs/add-game.md#4-训练)。
`--from <play 的目录>` 可以直接分析已有的局，不跑浏览器；加 `--no-fix` 只看漏洞、不改文件。

## 其他

| 命令 | 用途 |
|---|---|
| `npx tsx src/compare.ts <appId> <goalId> <局的目录>` | 用别的模型重放一局的截图，逐帧对比决策、速度和用量 |
| `npm run typecheck` | 类型检查（包括 `autoscripts/` 里的脚本） |
| `npm run g -- check` | 检查所有游戏配置，以及 `games/schema.json` 是不是最新的 |
| `npm run schema` | 重新生成 `games/schema.json` |

## 目录

```
AGENT_PLAN.md          方案、实测记录、里程碑
docs/                  接入流程（add-game.md）、脚本优先的方案（auto-onboarding.md）等
games/                 人写的（提交）
  _template.yaml       新游戏配置的模板（new 用）
  <appId>.yaml         测什么：设置、目标、成功条件、上限
  <appId>.hints.md     AI 兜底时怎么玩：给 AI 的提示，按小节放
  schema.json          yaml 的 JSON Schema（编辑器用，由 npm run schema 生成）
autoscripts/<appId>/   自动脚本（提交），跑局时只读
  templates/           画面模板（所有目标共用）：templates.json（阈值、搜索范围、点击位置、来源）+ 截下来的 png
  guides/              引导标识（所有目标共用）：guides.json（阈值、点击偏移、截图宽度、来源）+ 透明背景的图标 png
  <goalId>/
    plan.json          读局整理出的画面和帧（dry、scan --expect 按它检查）
    script.ts          规则表（Claude 读局写的 TypeScript）
    verify.json        最近一次上线验证的汇总（上线证据）
runs/<appId>/          原始局（截图大，不提交）
  new/<时间>/          新游戏配置的过程记录（截图、查到的资料）
  <goalId>/
    demos/             人类演示（npm run g -- demo 录的），程序从不删除；author/ 下是 template prepare / grid 整理出的材料
    author/<时间>/     一次 author：每段的对话记录、summary.json（花费、验收结果）
    train/<时间>/      一次训练（可能分几次调用）：round-N/（局和报告）、fixes/（每个漏洞的对话）、summary.json、holes.md
    play/<时间>/       一次 play：每一局、summary.json、report.html
    sessions/          上线验证 <时间>-verify/，以及以前单独跑的局
    regress/           以前的线上回归（旧流程留下的，只读）
src/
  cli.ts               统一命令入口 npm run g，按步骤转给各脚本
  steps.ts             接入步骤表：每一步的子命令、产出的列（命令、管理页面表头都按它）
  new-game.ts          新游戏配置：打开游戏、查资料、生成 yaml 和 hints
  demo.ts、demo.html   录制人类演示：录制页显示游戏画面，把人的操作转发给游戏并录下来
  learn-demo.ts        从演示提炼 hints（不在主流程里）
  annotate.ts          给演示帧补标注（learn 用）
  runner.ts            运行器：只按自动脚本跑一局，不调用模型（压测多副本跑的入口）
  run-util.ts          runner.ts 和 main.ts 共用的小工具
  main.ts              AI 跑局、训练局的主循环：脚本 → 引导标识 → AI；有脚本的目标转交给运行器
  config.ts            游戏配置的 schema、读配置（报错带行号），按 goalId / 步骤展开
  check-games.ts       检查所有游戏配置、生成 games/schema.json
  brain.ts             提示词、调用模型、把输出换成动作
  schema.ts            模型每一步的输出结构
  browser.ts           打开游戏、执行动作
  frames.ts            等画面稳定、帧差、标注图
  macro.ts             连续点击（剧情对话、战斗）
  guard.ts             硬规则守卫：坐标越界
  signals.ts           旁听平台上报（等级、金币、钻石、成功条件要看的字段）
  success.ts           成功条件判定
  tracking/            打点校验报告：recorder.ts 录上报和截图，report.ts 按 yaml 的成功条件出报告，detail.ts + validate.ts 按 games/tracking-rules.json 查上报细则
  stuck.ts             卡住检测和逐级自救
  hash.ts              画面指纹（dHash）
  guide.ts             引导标识：在截图上找图标（OpenCV 模板匹配，只比图标本身的像素）
  memory/run.ts        本局记忆
  paths.ts             所有存储路径
  script/source.ts     游戏脚本的源码检查和执行：不写 import，按白名单检查后注入内置函数执行
  script/game.ts       自动脚本能用的操作（Game）、跑局时由 runner.ts / main.ts 提供的能力（Host）
  script/templates.ts  画面模板：读取、在截图上找
  script/rules.ts      规则表的写法（tap / tapGuide / rule / script）
  script/load.ts       读自动脚本
  script/check.ts      空跑比对（dry）、按 plan.json 检查模板（scanExpect）
  script/tool.ts       写脚本的工具（template 命令）：截、标定、找、空跑、整理录像、网格图
  author/author.ts     author 命令：按段调用模型、验收、会话记录
  author/prompts.ts    三段的提示词
  author/tools.ts      给模型的工具（看图、截模板、写 plan / script、空跑……）
  author/checks.ts     每段的验收
  author/prepare.ts    整理录像给模型读：时间线、缩略图拼图、网格图
  llm/client.ts        调用模型的客户端：Anthropic API 或 DeepSeek 的 Anthropic 兼容接口
  llm/loop.ts          工具循环（流式、校验工具输入、验收不过接着改、轮数和花费上限）
  script/edit.ts       改画面模板：截、改参数、删、找
  train/verify.ts      play：跑 N 局，汇总成报告；--publish 写 verify.json
  train/control.ts     train：跑一轮 → 找漏洞 → 模型修 → 程序验收；默认手动一轮一停
  train/holes.ts       从跑过的局里找漏洞（交给 AI 的帧、点了没反应的规则、没用上的规则、脚本提前结束）
  train/fix.ts         每个漏洞一次对话、验收退步就还原
  train/prompts.ts     修漏洞的提示词
  admin/               管理页面（server.ts 服务、status.ts 状态扫描、page.html 页面）
  report.ts            每局的 HTML 回放
  compare.ts           换模型对比
```
