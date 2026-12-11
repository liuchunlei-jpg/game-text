# game-text：AI 自动玩 G123 网页游戏

一个看截图、用鼠标键盘操作的 AI agent：每一步把游戏截图交给 Claude，Claude 描述画面并给出下一个动作，
程序用 Playwright 执行，循环直到达成目标。和游戏引擎无关，不往游戏里注入任何代码；
只旁听平台上报（`/reports`）来判断等级等进度。

当前进展：新账号自动升到 2 级已稳定跑通。有回放脚本后正式运行不调用 AI（约 1.3 分钟、0 次 AI 调用）；没有回放脚本时约 2 分钟、9 次 AI 调用。
设计、实测记录和后续计划见 [AGENT_PLAN.md](AGENT_PLAN.md)。新增一款游戏的步骤见 [docs/add-game.md](docs/add-game.md)。

## 准备

- Node.js 22+、本机安装的 Google Chrome
- 跑局的 AI 默认是 DeepSeek API 的 `deepseek-flash`（支持截图），需在 `.env` 配置 `DEEPSEEK_API_KEY`；也可在游戏配置中设 `model: { backend: cli, name: claude-opus-5-5 }`，通过已登录的 Claude Code（`claude -p`）调用，走订阅额度。新游戏配置查资料（联网）总是走 `claude -p`
- stg 环境的 Basic 认证：复制 `.env.example` 为 `.env` 并填写（不会被提交）

```bash
npm install
```

## 配置

每款游戏两个人写的文件（文件名就是 appId）：`games/<appId>.yaml` 管**测什么**，`games/<appId>.hints.md` 管**怎么玩**。

`games/<appId>.yaml`：

- 游戏设置：网址、模型、屏幕方向（`browser.orientation`，默认竖屏；不写视口时竖屏 375×667、横屏 667×375）、付费拦截关键词
- 模型默认 `deepseek-flash`（花费按峰时价格估算）；用 Claude：`model: { backend: cli, name: claude-opus-5-5 }`
- 目标 `goals`：key 是 goalId，每个目标有名字、给 AI 的描述、成功条件、上限；`act: false` 表示不调用 AI，只打开游戏等上报
- 分步目标：不写 `text` + `success`，改写 `steps`，一局里按顺序做完；每步有 `id`、`name`、`text`、`success`，可选 `act`、自己的 `limits`，以及开始前系统先做的 `start`：`reload`（刷新页面，同一账号再登录）或 `new-account`（关掉浏览器，用全新的浏览器换新号）

`games/<appId>.hints.md`：给 AI 的提示，按小节放：

```markdown
## 通用                       所有目标都用
- 一条提示                     只有「- 」开头的行（和下面缩进的续行）交给 AI
来源：人工示范 2026-12-10       其他文字、<!-- 注释 --> 只给人看
## levelup                    只对这个目标
## tracking / switch-server   只对这个目标的这一步
```

小节名写错（不是已有的目标或步骤）、提示写在小节外，`check-games` 都会报错。yaml 里写 `hints` 也会报错，提示改到 hints.md。

成功条件 `success` 只看浏览器发出的平台上报，写了的几项要同时满足（至少写 `levelGte`、`events`、`stepEvents`、`changed` 中的一项）：

| 字段 | 意思 | 从哪开始算 | 例 |
|---|---|---|---|
| `levelGte` | 上报的角色等级达到 | 当前账号 | `2` |
| `events` | 这些上报都出现过 | 当前账号 | `[g_milestone]` |
| `stepEvents` | 这些上报都出现过 | 这一步开始 | `[g_login]`（刷新后） |
| `changed` | 上报里这个字段出现过两个不同的值 | 当前账号 | `payload.game_server_id` |
| `forbid` | 出现就判失败并停止 | 这一步开始 | `[g_createrole]` |

### 写法约定

`npm run g -- check` 会检查这些；字段的完整说明在 `games/schema.json`（yaml 第一行的 `# yaml-language-server: $schema=./schema.json` 让 VS Code 的 YAML 插件补全、悬停说明、标红写错的键）。

- 不认识的键直接报错（拼错 `limits`、`viewport` 不会再被悄悄忽略），报错带行号
- goalId、步骤 id 用小写字母、数字，`-` 连接，比如 `switch-server`
- 和默认值一样的不写（`check-games` 会提示）
- 提示只写这款游戏的玩法，每条一行 `- `，注明来源（人工确认的、攻略上写的还没确认的分开）
- `text` 只写这一步 / 这个目标要达成什么；按引导走、领奖励、不付费这些通用规矩已经在 system 提示词里，不要重复
- 注释只写这款游戏、这一步特有的原因；字段是什么意思不在 yaml 里解释
- 改了 `src/config.ts` 里的 schema 要运行 `npm run schema` 重新生成 `games/schema.json`

`games/arifure.yaml` 有两个目标：`levelup`（升到 2 级），和 `tracking`（TestHub 打点校验全流程，8 步：创角 → 完成第一个任务 → 升级 → 刷新 → 切换服 → 换新号注册不创角 → 刷新 → 刷新后创角；支付那步先注释掉了）。

## 管理页面

```bash
npm run admin        # 打开 http://127.0.0.1:4123
```

本地常驻服务（只监听本机），每次刷新都现读 `games/`、`knowledge/`、`runs/`。**暂时只展示现状，不做任何写的动作**：不启动任务、不改文件；跑局、训练、验证、改配置都用下面的命令。

- 总览：每款游戏每个目标的状态、每一步的产物哪些有哪些缺。表头第一行是步骤（编号 + 子命令，如「6. 训练 · g train」），第二行是这一步产出的列，缺哪列就跑上面那个命令
- 总览最后一列「在跑」：代表上线后实际的线上回归过程。显示最近一次线上回归的结果（读 `runs/<appId>/<goalId>/regress/`）。倒数第二列「状态」由各列推出。跑过线上回归的目标，状态变成「线上正常」，失败或有异常时是「线上回归失败」「线上有异常」
- 详情：配置、hints（待确认的高亮）、每一步有没有走通过 / 有没有回放 / 标签 / 最近验证结果，训练、验证报告和各类局的链接

在终端里用 `npm run g -- train` 启动的训练，页面上看得到进度（读 `control.json`）；停止要回到那个终端按 Ctrl+C。

## 命令

接入一款游戏按步骤走，每一步一个子命令，统一入口是 `npm run g`（步骤表在 `src/steps.ts`，编号和 [docs/add-game.md](docs/add-game.md) 一致，管理页面总览的表头也按它分组）：

```bash
npm run g                                   # 列出所有步骤、命令和每一步产出的列
npm run g -- new foo                        # 1. 新游戏配置：打开游戏、联网查资料，生成初版 games/foo.yaml 和 hints.md
npm run g -- demo foo levelup               # 2. 演示：在录制页上玩一局，录下来
npm run g -- learn foo levelup              # 3. 从演示学习：补标注、核对补充 hints、生成初版知识
npm run g -- train foo levelup              # 4. 训练一轮：练习（开着回放）→ 提炼，给出调用 AI 的变化和下一步建议（练几轮由人决定）
npm run g -- play foo levelup               # 5. 拿知识跑一局，人看着验证；上线后反复跑就是线上回归
npm run g -- play foo levelup --runs 3 --publish   # 上线验证：结果写进 knowledge/…/verify.json
npm run g -- play foo levelup --runs 4 --no-guides   # 对比：不认引导手指（默认按 CPU 核数并行，--parallel N 改）
npm run g -- knowledge foo                  # 不跑局，重新生成知识（不属于某一步）
npm run g -- template scan foo <局的目录>    # 画面模板：在录像上标定阈值（写游戏脚本时用，见下面「游戏脚本」）
npm run g -- check                          # 检查所有游戏的配置（不属于某一步）
```

参数原样传给对应的脚本（`src/steps.ts` 里的 `run`），各命令的参数见下面各节。例如：

```bash
npm run g -- knowledge arifure --replay-only   # 只重新生成回放脚本（不调用 AI，其他知识不变）
npx tsx src/train/verify.ts --report <目录>      # 只重新生成 play / 验证的报告，不跑局
```

存储按生命周期分三处（见下面的「目录」和 `src/paths.ts`）：人写的 `games/`、程序生成的 `knowledge/`（这两处提交），原始局 `runs/`（截图大，不提交）。

- 跨局知识：`knowledge/<appId>/` 下是游戏本身的知识（界面库、跳转图、经验、引导标识），所有目标共用；
  `knowledge/<appId>/<goalId>/` 下是这个目标自己的：通关路线 `route.json`、回放脚本 `replay.json`、步骤标签 `status.json`、最近一次验证 `verify.json`
- 原始局：`runs/<appId>/<goalId>/` 下分 `demos/`（人类演示）、`train/<时间>/`（每次训练的控制、练习局、验证）、`play/<时间>/`（每次 play）、`sessions/`（`play --publish` 的验证，以及以前单独跑的局）、`regress/<时间>/`（以前的线上回归）

### 游戏脚本（knowledge/<appId>/<goalId>/script.ts）

回放脚本（replay.json）是程序从多局对齐出来的"第几步、哪个画面、点哪里"，表达不了循环、条件、等待（"∨ 一直点到对话框消失"、
"等字打完再点"、"盲盒先关对话再翻 5 个"）。**游戏脚本**是一段 TypeScript，由 Claude 读人类演示和训练的局写出来，每个游戏每个目标一份。
有游戏脚本的步骤按它走，不用回放脚本；脚本认不出的画面交给 AI 做一步，再回到脚本；脚本走完了成功条件还没满足，剩下的交给 AI。探索局不用。

- 脚本只拿到一个 `Game`（`src/script/game.ts`）：`look()` 看一眼画面，`find / findAll / has` 找画面模板，`guide()` 找引导标识，
  `tap()` 点击，`waitFor()` 等某个模板出现，`unknown()` 认不出时等画面（静止 6 秒交给 AI），`ai()` 交给 AI，`level` 上报的等级。
  拿不到 page，所以和回放一样只靠截图和鼠标。成功条件满足、手动停止、到上限时任何操作都会抛出 `ScriptStop`，脚本不用自己判断
- 脚本写成**规则表**（`src/script/rules.ts`）：每看一眼画面，从上往下找第一条对得上的规则做，都对不上就 `unknown()`。
  认出就点的用 `tap("go", { name, at, when, then })` 一行写完，引导标识用 `tapGuide()`，带状态的逻辑用 `rule(名字, 模板, async ({ g, v, s, hit }) => …)` 写代码，
  状态放 `state`（每次跑复制一份）。每条规则有名字：脚本点的每一步记下是哪条规则，跑完把每条规则用了几次（含"认不出"）写进 `run.json` 的 `script.steps[].rules` 和报告，
  用来看哪条规则没用上、哪些画面还在交给 AI。例子见 `knowledge/shinchan/levelup/script.ts`
- 画面模板在 `knowledge/<appId>/templates/`（所有目标共用）：从录像截图里截下的一小块（按钮、对话的 ∨、盲盒……），
  OpenCV 模板匹配，像素差不超过阈值算找到（和引导标识同一个度量）。`templates.json` 记阈值、搜索范围、点击位置、来源
- 写脚本的工具（`src/script/tool.ts`）：
  ```bash
  npm run g -- template crop foo go <截图.png> 300 1040 150 95 --note "GO 按钮"   # 截模板（截图像素）
  npm run g -- template scan foo <局的目录>...                                    # 每帧每个模板的像素差，汇总：认出的最大差、没认出的最小差 → 挑阈值
  npm run g -- template find foo <截图.png>                                       # 一张图上每个模板的所有位置
  npm run g -- template dry foo levelup <局的目录>                                # 空跑：把录像的帧按顺序喂给脚本，打印每一步打算点哪里
  ```
- 不想用脚本做对比时，`main.ts` 加 `--no-script`

### 每一局怎么跑（src/main.ts）

`play`、训练的练习、验证都是一局一局跑的，每局一个子进程。单独调试一局：`npx tsx src/main.ts <appId> <goalId> [参数]`。

每次开一个新账号，直到达成目标、超出步数 / 花费 / 时间上限，或卡住且自救无效。
跨局知识**只读**，不会被修改；只用当前目标的通关路线。

有这个目标的回放脚本时，先按脚本走，不调用 AI。脚本按 step 分段，每进入一个 step 换成它的那一段（没有这一段的 step 全程问 AI）：画面指纹对上脚本的当前步（或往后 2 步，或重试刚做过的上一步）就执行；
对不上就等画面变过来（第一步前最多 60 秒，之后每步最多 15 秒；画面 8 秒没动说明游戏在等操作，不再等），等不到才交给 AI 看截图决定；AI 做完画面回到脚本里，就接着回放。
脚本里还可以有**画面规则**，对付游戏里次数、顺序、时机随机的地方（掷几次骰子才触发事件、随机插进来的弹窗、反复弹出的「选一张技能卡」）。
满足下面任一条的界面不排进固定顺序，而是"看到这个界面就做这个动作"，整段回放里一直有效，固定步骤优先：
- **动作一致**：至少 2 局出现过，各局在这里做的动作基本一样（同一个动作占 80% 以上），比如「棋盘 → 点 GO」；少数不一样的动作仍然排进固定顺序
- **反复点**：每局都在这里来回点至少 3 次、都是单击，位置每局可以不同（点哪个都行，比如「选一张技能卡」），点各局位置的中位数。
  每个位置只点一次的（依次翻开几个盒子）是固定顺序，不算

- **段内规则**：同一个动作在脚本的一段里反复出现、各局次数又不一样（掷骰子一直按 GO，按几次才触发事件每局不同），
  就从固定顺序里拿掉，记成只在这一段里有效的规则（比如「第 6 步之后～第 15 步之前，看到棋盘就点 GO」）。
  阈值只和这一段里做别的事的画面比，所以前面点 GO、最后点「建築」的同一个棋盘也分得开；一局最多执行各局最多次数的 1.5 倍

固定步骤优先，然后段内规则，然后全局规则。
各局的界面名先换成知识库里的规范名（AI 每局起名不一样）；人类演示没有界面名，不参与规则。规则的界面常是盖在动态画面上的弹窗，
指纹差得比较大，所以每条规则自己学一个匹配阈值，并且要比"该做别的事的画面"近出一段余量，分不开就不建规则（比如只差一个引导手指的两个界面，
只能靠固定顺序区分）。一条规则连续 3 次做了没反应就停用这一条，交给 AI，别的规则照常。有规则时，等画面最多 60 秒。
引导标识：回放脚本对不上时，先在截图上找这款游戏的引导图标（`knowledge/<appId>/guides/`，比如新手引导的手指；OpenCV 模板匹配，
只比图标本身的像素；图标还转 ±15°、±30°、±45° 一起找，斜着指的手指也认得出，转了角度用更严的阈值 `rotatedThreshold`），
找到就点它指的位置（点击偏移跟着图标一起转），不问 AI；一个图标连续 2 次点了没反应就停用。探索时不用。
一段脚本走完了（也没有规则）、成功条件还没满足时，先等上报最多 10 秒（平台上报常比画面晚几秒），等不到才交给 AI。
所以正常情况下 AI 调用是 0 次，一旦调用了 AI，就说明这一局和以前的成功局不一样了。

参数：`--max-steps N`、`--max-cost USD` 覆盖配置里的上限；`--no-knowledge` 不用跨局知识（做对比用）；`--no-replay` 不回放，每步都问 AI；`--no-guides` 不认引导标识；
`--no-script` 不按游戏脚本走；`--profile <目录>` 继续同一个账号；`--keep` 结束后不关浏览器。按 Ctrl+C 会在当前这一步做完后停止，并照常写总结。

每局的产物：

| 文件 | 内容 |
|---|---|
| `NNNN.png` | 送给模型的截图 |
| `NNNN.mark.png` | 标注图：蓝点是模型认出的元素，红圈是执行的动作 |
| `NNNN.json` | 这一步的完整上下文、决策、执行结果、画面指纹 |
| `run.json` | 总结：appId、goalId、用途、知识版本、回放脚本、步数、AI 调用次数、回放步数、花费、停止原因、平台上报 |
| `memory.json` | 本局记忆：每步记录、子目标、阶段总结 |

### npm run g -- play：拿知识跑

用当前知识（只读）跑一个目标 N 局（`--runs`，默认 1），每局一个新账号，汇总成报告。产物在 `runs/<appId>/<goalId>/play/<时间>/`：
每一局的目录、`summary.json`（机器可读）、`report.html`（报告）。

报告从上到下：
- **结论**：完成 / 未完成（x/N 局完成），N 局全部完成才算完成
- **异常提示**：有回放脚本、标成"可回放"的步骤调用了 AI，说明画面和训练时不一样，游戏可能更新了，附上调用 AI 的那几帧截图
- **每一步**：每局通过没有、用的是回放还是 AI
- **每一局**：每一步的结果、用量、看到的平台上报

步骤标签来自 `knowledge/<appId>/<goalId>/status.json`（训练生成，见下面的 `npm run g -- train`）：标成"需要 AI"的步骤调用 AI 不算异常；没有这个文件时所有步骤都按"可回放"处理。

跑法、判定、报告都一样，区别只在结果记到哪：

- **上线验证** `--publish`：局在 `sessions/<时间>-verify/`，`summary.json` 另存一份到 `knowledge/<appId>/<goalId>/verify.json` 并提交：这是上线证据，换一台机器也看得到。
  它记着验证时用的知识版本，知识重新生成（包括只重新生成回放脚本）后版本变了，管理页面就会提示"需要重新验证"。上线要求至少 3 局全部完成、没有异常
- **不加 `--publish`**：只留记录和报告，不写 `knowledge/`、不改 `games/`。上线（发布了 `verify.json`）之后反复 `play` 就是线上回归，管理页面显示在「在跑」列

参数：`--max-steps`、`--max-cost` 传给每一局。按 Ctrl+C 当前这一局照常收尾，不再跑后面的局，照常写报告。

### npm run g -- train：训练

> 这里的"训练"不是微调：模型权重一个都不改，改的只是 `knowledge/` 下的文件（界面库、经验、路线、回放脚本、步骤标签），都能看、能审核、能用 git 撤销，换模型也照样能用。

训练的目标是把调用 AI 的帧学成不调用 AI（回放脚本、画面规则、引导图标）。默认每次只训练一轮"练习 → 提炼"就停，打印调用 AI 的变化、每一步的状态和下一步建议，什么时候再练由人决定（设计见 [docs/pretrain-verify.md](docs/pretrain-verify.md) §3）。每一轮：

1. **练习**：跑 `--practice` 局（默认 2），和正式运行一样开着回放和引导标识，对不上才问 AI。
   衡量每一步每局调用几次 AI、在哪些界面、回放为什么没接住（每个 AI 帧记在 `NNNN.json` 的 `why` 和 `run.json` 的 `aiFrames`）；
   按步骤判定：每一局都成功、都没调用 AI → **可回放**；否则下一轮接着学
2. **提炼**：用人类演示 + 训练的局重新生成知识（同 `npm run g -- knowledge`，不调用 AI）。练习局里回放做的步和 AI 补的步合起来是完整的动作序列，
   一起对齐：AI 补的步过半数局都有就插进回放脚本，位置、次数随机的学成画面规则，下一轮练习就少问几次 AI

练习衡量的是这一轮开始时的知识，这一轮提炼出来的东西下一轮才看得到效果。调用 AI 的变化记在 `status.json` 的 `history`（跨训练），
结束时打印成「50 → 12 → 3」；连着两轮没降，下一步建议会提示人去看还在问 AI 的帧。`--explore N` 每轮先跑 N 局不回放、每步都问 AI（默认 0），
回放脚本走歪了、想要全新的样本时用。

每一步学了几轮跨训练累计（`status.json` 的 `rounds`）。累计学满 3 轮还没掌握的：练习都成功但用了 AI → **需要 AI**，否则 → **未掌握**；没学满的继续是**学习中**。
不调用 AI 的步骤（`act: false`）不用学。`--rounds N` 连着练 N 轮；所有步骤都可回放、轮数跑完、花费到 `--budget`（默认 $30）、或收到停止，就结束。
训练完在 Claude Code 里让 Claude 读练习局整理经验、通关路线，补 hints、改上限（见下面）；`--verify N` 练完接着跑 N 局并发布（同 `play --publish`，默认 0）。

默认沿用上次训练已掌握的步骤（直接回放，不重学）；`--fresh` 所有步骤从头学、轮数从头算（游戏更新后用）。同一个目标同时只能有一个训练。
每轮更新 `knowledge/<appId>/<goalId>/status.json`（每一步的状态和判定依据）。数据在 `runs/<appId>/<goalId>/train/<时间>/`：
`control.json`（参数、进程、每一轮结果、每一步状态、花费，管理页面读它）、`round-<n>/practice/`（练习局和练习报告）、`round-<n>/explore/`（`--explore` 才有；以前的训练还有 `selftest/`）、`verify/`、`report.html`（训练报告）。
按 Ctrl+C 当前这一局照常收尾，不再跑后面的；`--report <训练目录>` 只重新生成训练报告。训练完确认无误后提交 `knowledge/` 就是发布。

### npm run g -- knowledge：生成跨局知识

不跑局、不调用 AI，用现有的局重新生成（训练每一轮的"提炼"也是这一步）：

1. 收集局：每个目标的人类演示（`runs/<appId>/<goalId>/demos/`，程序从不删除）+ 所有训练里每一轮的练习局、探索局（以前的训练还有自测局）；
   play、验证的局只在下面第 4、5 步学画面规则、生成引导图标时用
2. 用**所有目标**这些局里成功的步骤汇总：画面指纹、决策和经验 → 界面库、跳转图、经验
3. 打印和当前版本的差异，写入 `knowledge/<appId>/`（共用部分、`manifest.json` 记版本号、每个目标和每个 step 的来源局）
4. 回放脚本：每个目标按 step 切段，每段把这一步成功了的局对齐成固定步骤和画面规则，写到各目标的 `replay.json`。
   一局的动作序列是回放做的步加上 AI（或人）补的步：回放接不住、AI 补上的动作，过半数局都有就成了脚本里新的一步；回放做了、多数局里不再出现的步会掉出脚本。
   每一步只用最近一次有成功局的那次训练的局、这次训练之后 `play` 跑的局（加人类演示），旧训练的局可能是游戏更新前的；一局都没有的步骤沿用旧脚本里的那一段。
   画面规则还参考正式运行、验证的局里 **AI 做的步**（最近一次训练以后的）：回放接不住、每局都要问 AI 的画面
   （位置不固定的弹窗、对话框），AI 每局都这么处理，就学成规则，下次不用再问
5. 引导标识：AI 每步决策里会框出画面上的引导标识（`guide` 字段：手指、波纹圈……的外框）。程序按框用 OpenCV GrabCut 抠出标识，
   同种标识挑出能认出最多其他框的当图标（每种最多 3 个，覆盖动画的不同状态），在所有标注过的帧上搜一遍定阈值（比 AI 说"没有标识"的帧都像才算）
   和点击偏移（AI 实际点的位置），写到 `knowledge/<appId>/guides/`（自动图标 `auto-*.png`，每次重新生成；人工放的图标一直保留，和它重复的自动图标不要）

程序只汇总，不做需要判断的整理。合并重复经验、删掉错的经验、写通关路线（`route.json`）、补 `games/<appId>.hints.md`、按成功局的步数和时间改上限，
都是训练后在 Claude Code 里让 Claude 读练习局（`round-<n>/practice/` 下每一帧的 json）来做，人审核后提交。生成知识时 `route.json` 原样保留，不生成也不删除。

成功按步计算：失败的局里，已经成功的步骤也参与汇总和回放，只扔掉没成功的步骤。没写 `steps` 的目标只有一步，等于整局成功才算。

所有局一步都没成功时不生成知识，现有知识不变。
不调用 AI，不花钱。写入后提交 `knowledge/` 就是发布，不满意用 git 撤销。原始局不提交，所以只能在跑过这些局的机器上用。
游戏大改版、旧训练的局不想要了：删掉 `runs/<appId>/<goalId>/train/` 下旧的训练目录再生成。

## 其他

| 命令 | 用途 |
|---|---|
| `npx tsx src/compare.ts <appId> <goalId> <局的目录>` | 用别的模型回放一局，逐帧对比决策、速度和用量 |
| `npm run typecheck` | 类型检查 |
| `npm run g -- check` | 检查所有游戏配置，以及 `games/schema.json` 是不是最新的 |
| `npm run schema` | 重新生成 `games/schema.json` |

## 目录

```
AGENT_PLAN.md          方案、实测记录、里程碑
games/                 人写的（提交）
  <appId>.yaml         测什么：设置、目标、成功条件、上限
  <appId>.hints.md     怎么玩：给 AI 的提示，按小节放
  schema.json          yaml 的 JSON Schema（编辑器用，由 npm run schema 生成）
knowledge/<appId>/     程序生成的（提交），跑局时只读
  manifest.json        版本（完整生成或只重新生成回放脚本时都会更新）、每个目标的来源局
  screens.json         界面库（所有目标共用）
  transitions.json     跳转图（所有目标共用）
  facts.json           经验（所有目标共用）
  guides/              引导标识（所有目标共用）：guides.json（阈值、点击偏移、截图宽度、来源）+ 透明背景的图标 png
                       （auto-*.png 是程序自动生成的，每次生成知识时重新生成；其他是人工放的，一直保留）
  templates/           画面模板（所有目标共用，游戏脚本用）：templates.json（阈值、搜索范围、点击位置、来源）+ 截下来的 png
  <goalId>/
    route.json         这个目标的通关路线（人维护：让 Claude 读局整理；程序不生成也不删）
    replay.json        回放脚本（按 step 分段：固定步骤 + 画面规则）
    script.ts          游戏脚本（Claude 读局写的 TypeScript；有它的步骤不用回放脚本）
    status.json        步骤标签：每一步可回放 / 需要 AI / 未掌握（训练生成）
    verify.json        最近一次验证的汇总（上线证据）
runs/<appId>/<goalId>/ 原始局（截图大，不提交）
  demos/               人类演示（npm run g -- demo 录的），程序从不删除
  train/<时间>/        一次训练：control.json、round-<n>/explore/、round-<n>/selftest/、verify/、report.html
  sessions/            正式运行的局，单独跑的验证 <时间>-verify/
  regress/<时间>/      一次线上回归：每一局、summary.json、report.html（只留记录，不改任何东西）
src/
  cli.ts               统一命令入口 npm run g，按步骤转给各脚本
  steps.ts             接入步骤表：每一步的子命令、产出的列（命令、管理页面表头都按它）
  main.ts              主循环
  demo.ts、demo.html   录制人类演示：录制页显示游戏画面，把人的操作转发给游戏并录下来
  config.ts            游戏配置的 schema、读配置（报错带行号），按 goalId / 步骤展开
  check-games.ts       检查所有游戏配置、生成 games/schema.json
  brain.ts             提示词、调用 Claude、把输出换成动作
  schema.ts            模型每一步的输出结构
  browser.ts           打开游戏、执行动作
  frames.ts            等画面稳定、帧差、标注图
  macro.ts             连续点击（剧情对话、战斗）
  guard.ts             硬规则守卫：付费拦截、坐标越界
  signals.ts           旁听平台上报（等级、金币、钻石、成功条件要看的字段）
  success.ts           成功条件判定
  stuck.ts             卡住检测和逐级自救
  hash.ts              画面指纹（dHash）
  guide.ts             引导标识：运行时在截图上找图标（OpenCV 模板匹配，只比图标本身的像素）
  guide-build.ts       引导标识：生成知识时从 AI 框出的标识自动生成图标、阈值、点击偏移
  memory/run.ts        本局记忆
  memory/knowledge.ts  跨局知识（读取、生成用的操作）
  paths.ts             所有存储路径
  build-knowledge.ts   生成跨局知识（收集局、提炼；本地运行）
  replay.ts            回放脚本：生成（按 step 对齐成功局、找画面规则）、按脚本执行
  script/game.ts       游戏脚本能用的操作（Game）、跑局时由 main.ts 提供的能力（Host）
  script/templates.ts  画面模板：读取、在截图上找
  script/rules.ts      规则表：游戏脚本的写法（tap / tapGuide / rule / script）
  script/load.ts       读游戏脚本
  script/tool.ts       画面模板的工具：截、标定、空跑脚本
  train/control.ts     训练：轮数、预算、步骤状态、最终验证、训练报告
  train/iterate.ts     训练的一轮：练习（开着回放，衡量调用 AI）→ 提炼
  train/verify.ts      play 和练习：跑 N 局，汇总成报告；按练习判定每一步
  admin/               管理页面（server.ts 服务、status.ts 状态扫描、page.html 页面）
  report.ts            每局的 HTML 回放
```
