# 新增游戏：脚本优先的接入流程

2026-12-11　状态：方案已定；`train` 已实现（默认手动，一轮一停），`author` 已写完还没真跑过

## 背景

### 现在实际怎么走

从 12-11 起，每个目标的自动操作改由 Claude 读录像写的游戏脚本（`knowledge/<app>/<goal>/script.ts`）来做。实际接入一个目标（以 hotd levelup 为例）是六步：

| # | 谁来做 | 命令 | 产出 |
|---|---|---|---|
| 1. 配置 | 程序 + AI 联网查资料 | `new hotd` | `games/hotd.yaml`、hints（标「未验证」） |
| 2. 演示 | **人** | `demo hotd levelup` | 人从新号玩到目标的一局 |
| 3. 从演示学 | AI | `learn hotd levelup` | 补标注、hints、初版知识 |
| 4. 多跑几局 | AI | `train` / `play --runs N` | 看每局有哪些不一样；顺带生成 replay.json |
| 5. 写脚本 | **Claude（人在对话里驱动）** | 没有命令，用 `template crop/scan/dry` | `templates/`、`script.ts` |
| 6. 真跑到稳定 | 程序 + Claude + 人 | `play --runs 4` | 稳定后 `--publish` 出 `verify.json` |

每一局跑的时候，每一步按这个顺序决定怎么走：**有 script.ts 就按脚本 → 没有就按 replay.json 回放 → 都对不上再问 AI**。

### 问题

1. **文档和管理页面跟不上实际流程。** `docs/add-game.md`、`src/steps.ts` 和管理页面都还是旧的五步（new → demo → learn → train → play），没有"写脚本"这一步；管理页面也不检查 script.ts 和模板。
2. **两套知识重复。** 有了 script.ts 的步骤不会用 replay.json，可 train 每轮还在重新生成它。
3. **train 的作用变了。** 原来是把每一步练到"能回放"、给每一步打标签（status.json）；现在实际作用只是多跑几局给写脚本当素材。
4. **learn 作用很小。** 它的产出（补标注、hints、初版知识）都是给"问 AI"那条路用的，写脚本时 Claude 要逐帧看截图截模板，补标注帮不上多少。实际数据：hotd 20 帧花了约 $1（Claude），shinchan 44 帧花了约 $0.1（DeepSeek）；每款游戏新增 5 条 hints，关键的内容最后都写进了脚本规则。
5. **人要参与四处。** 演示、在对话里驱动 Claude 写脚本、决定什么时候训练、验收。目标是只留验收。

## 已定的决定

- **replay.json 不留**（2026-12-11）。回放、画面规则、步骤标签（status.json）相关的代码都删掉。arifure 现在靠 replay.json 跑，删掉后会全程问 AI，直到给它写好脚本。
- **learn 不再作为单独一步。** 它的工作分给 author 的"读局"和 train。代码先保留，作为可选命令，用在还没写脚本、要全程靠 AI 跑的目标上。
- **自动写脚本拆成 author 和 train 两个命令。** author 从零写出初版脚本，train 在真实跑局里修补脚本。
- **"知识"这个概念不再适用，改成"自动脚本"**（2026-12-11），见下一节。

## 概念：自动脚本代替知识

原来每款游戏积累的是**知识**（`knowledge/<app>/`）：程序从跑过的局里提炼出界面库、跳转图、经验、通关路线、回放脚本，跑局时 AI 拿它们当背景，回放拿它们直接点。现在每个目标靠**自动脚本**走，AI 只在脚本认不出画面时兜底，那些知识已经没有地方用了：脚本不看界面库，回放已经删了，路线就写在脚本里。

**自动脚本**指一个目标能自动跑完所需的全部东西：

| 内容 | 位置 | 谁写 |
|---|---|---|
| 读局整理出的流程 | `<goal>/plan.md`（给人看）、`<goal>/plan.json`（给程序检查用） | author |
| 规则表 | `<goal>/script.ts` | author 写，train 修 |
| 画面模板 | `templates/`（这款游戏所有目标共用） | author 截，train 补 |
| 引导标识（手指、✓） | `guides/`（所有目标共用） | 人工放，或 author / train 截 |
| 上线证据 | `<goal>/verify.json` | `play --publish` |

不再需要的：
- 界面库 `screens.json`、跳转图 `transitions.json`、经验 `facts.json`、版本 `manifest.json`、通关路线 `route.json`
- 生成它们的 `knowledge` 命令（`src/build-knowledge.ts`）
- AI 提示词里的"像以前见过的哪个界面""在这个界面上做过什么""经验""路线"。AI 兜底时只看截图、最近几步和 hints（`games/<app>.hints.md`）

目录相应改名：`knowledge/<app>/` 改成 `autoscripts/<app>/`（和"自动脚本"这个概念对应；不用 `autoscripts/`，免得和开发工具脚本、`src/script/` 引擎、package.json 的 `scripts` 混淆），`--no-knowledge` 改成 `--no-script`（不用自动脚本，全程问 AI，用来对比）。三类存储变成：人写的 `games/`、模型写的 `autoscripts/`（这两类提交）、原始局 `runs/`（不提交）。

## 新流程

```
new → demo / AI 探路 → author → train → play --publish → 人验收
```

| # | 步骤 | 命令 | 谁来做 | 产出 |
|---|---|---|---|---|
| 1 | 配置 | `new <app>` | 程序 + AI | yaml、hints |
| 2 | 演示 | `demo <app> <goal>`，以后可以先试 AI 探路 | 人（以后改成 AI 探路，探不通再请人演示） | 一局走到目标的录像 |
| 3 | 写脚本 | `author <app> <goal>` | 模型 | plan.md、plan.json、templates/、script.ts |
| 4 | 训练 | `train <app> <goal>` | 程序跑局 + 模型修规则 | 改好的 script.ts、templates/、hints |
| 5 | 验证 | `play <app> <goal> --runs 3 --publish` | 程序 | verify.json |
| 6 | 验收 | 看 git diff 和报告 | 人 | 提交 |

## author：从零写出初版脚本

程序先整理演示，然后分三段，每段是一次新的模型调用，段与段之间用文件交接，每段都有程序能检查的验收标准：

| 段 | 做什么 | 输入 → 输出 | 验收 |
|---|---|---|---|
| 0. 整理（程序） | 每帧一行的时间线、每张 12 帧的缩略图拼图（标帧号和点击位置） | 录像 → `<局>/author/timeline.md`、`sheet-NN.png`（`template prepare`） | — |
| 1. 读局 | 看拼图和时间线（需要时看原图），理出有哪些画面、什么顺序、哪里循环或有条件、每个画面点哪里、哪些帧是人多做的 | → `autoscripts/<app>/<goal>/plan.md`、`plan.json` | 每个有动作的帧都归到了画面或"人多做的"；人可以看一眼 plan.md |
| 2. 截模板 | 按 plan 里的画面逐个截模板（`template grid` 读坐标、`crop` 截）、标定阈值 | plan + 截图 → `templates/` | `template scan --expect plan.json`：没有漏认、错认 |
| 3. 写规则 | 按 plan 写规则表 | plan + 模板 → `script.ts` | `template dry`（自动按 plan.json 判）对上率达标（暂定 ≥ 90%） |

### plan.json

```jsonc
{
  "demos": ["runs/hotd/levelup/demos/20261211-140412-run"],   // 依据的局
  "screens": [
    {
      "name": "スキル選択",
      "frames": [4, 5, 6, 9],             // 属于这个画面的帧（数字指 demos[0]；别的局写 "<局目录名>/NNNN"）
      "templates": ["skill-select"],      // 这个画面每一帧都看得到的模板：应该认出，别的画面的帧上不应该认出
      "maybe": ["pause-dim"],             // 有时看得到：认没认出都不算错
      "what": "顶部「スキル選択」，三张技能卡",
      "do": "点哪张卡都行",
      "tapAreas": [[0, 450, 750, 450]],   // 点这些区域（截图像素 x,y,w,h）都算对；不写就和人实际点的位置比
      "wait": false                       // true：这个画面等着就行，脚本没点也算对
    }
  ],
  "optional": [{ "frames": [7, 8], "why": "人暂停看了一眼伤害统计又关掉" }]   // 人多做的操作，脚本不用跟
}
```

为什么要 `tapAreas`、`wait`、`optional`：hotd 手写的脚本真跑能升级，但只和人点的位置比，20 帧只对上 7 帧。差的都是等价选择（技能卡点哪张都行、对话框点哪里都行）和人多做的操作（中途暂停看统计、点倍速）。写上这三样后是 16/16。样例：`autoscripts/hotd/levelup/plan.json`。

### 空跑怎么换帧

录像里每一帧都是人做动作的那一刻。`template dry` 把帧按顺序喂给脚本：

- 脚本做了一个动作（或交给 AI），就记到当前帧、换下一帧。同一条规则里连着点几下，就依次对应后面几帧
- 脚本看过当前帧没动手又来看（`g.look`：等待、认不出），当前帧记"脚本没点"、换下一帧
- 轮询（`g.peek`、`g.waitFor`）不换帧。时间用虚拟时钟，`g.sleep` 往前拨，等到超时就是"这一帧上没等到"

- 不开浏览器，只在录像上检查。
- 每个目标跑一次；游戏大改版时重写。
- 模板由模型看截图手工框选，不按点击位置自动截（这个试过，很多不对，已经删了）。

### 实现（src/author/）

| 文件 | 内容 |
|---|---|
| `author.ts` | 命令：选演示、整理、按段调用模型、验收、写会话记录（`runs/<app>/<goal>/author/<时间>/`：每段一份对话 JSON、`summary.json`） |
| `prompts.ts` | 三段的系统提示词：游戏和目标（yaml、hints）、做法、plan.json 格式、规则表写法（`src/script/rules.ts` 全文）、别的游戏的例子 |
| `tools.ts` | 给模型的工具：`view`（原图 / 拼图 / 模板，可加网格）、`write_plan`；`list_templates`、`crop_template`、`set_template`、`remove_template`、`find`、`set_screen_templates`、`scan_expect`；`read_file`、`write_script`（写完做类型检查和加载）、`dry` |
| | 截模板不用模型自己调阈值：`crop_template` 带上 `screens`，程序截完就在演示的所有帧上量一遍、按 plan 定阈值、写进 plan，分不开才让模型重截；`find` 只给模板名时是"这个模板在所有帧上认出了哪些"（train 的 `crop_template`、`find`、`set_template` 同理，量的是这一轮的局加演示） |
| `checks.ts` | 每段的验收：帧都归好了；每个画面有模板、没有漏认错认；类型检查通过、空跑对上率 ≥ `--pass` |
| `src/llm/` | Messages API 的工具循环：流式、工具输入用 zod 校验、验收不过追加结果接着改（最多 3 次）、轮数和花费上限、Anthropic 后端开缓存和 `fallbacks: "default"`。照顾弱一点的模型（deepseek）：开头告诉它总轮数，还剩 8、3 轮时提醒收尾；一模一样的工具调用结果没变时提醒别重复查 |
| `split.ts` | 截模板按画面拆开（默认；`--whole` 整段一个对话）：每个画面一个小对话（最多 12 轮，开头就给这个画面的图），`--parallel` 个同时跑（默认 6）；工具排队执行，模板记着是哪个对话截的、别的对话不能改不能删；最后整体检查，没过再开一个看得到全局的对话收尾 |
| | 改脚本用 `edit_script`（把一段文字换成另一段），不整份重写；train 修洞已有脚本时只给 `edit_script`，验收时数改动：原脚本被改、被删的行超过 25%（至少 40 行）或者原有规则少了 2 条以上，不通过 |
| | train 修洞先诊断再动手：一开始只有 `diagnose` 和 `view`，模型说出原因是哪一类（没有规则 / 被认错 / 点歪 / 时序 / 认得慢 / 期望有误 / 其他）之后，程序才按类别给修它要用的工具和步骤（`src/train/prompts.ts` 的 `CAUSE_TOOLS`、`CAUSE_STEPS`）；最多换 2 次类别 |
| | train 并行多试（`src/train/attempts.ts`）：一条漏洞没通过验收时，同时开 `--attempts` 份（默认 3）独立的副本各修各的（`temp/train-attempts/`，子进程从副本的 `src/` 跑），谁先通过就把它的 `autoscripts/<app>/` 和 hints 搬回来，其余的停掉；`--race` 一上来就并行 |
| `src/script/candidates.ts` | 候选框：程序先算出画面上适合当模板的几块（这个画面的几帧上都一样、有内容、别的画面同一位置长得不一样，按"像不像独立的东西"排、分区散开），画上编号给模型；`crop_template` 写 `candidate` 编号就行，不用自己读坐标。author 按画面拆开时每个对话开头给；train 诊断成"没有规则 / 被认错"时给。要点的位置可以写 `clickAt`（绝对坐标，程序换算） |
| | 上下文瘦身（`src/llm/loop.ts`，只对 DeepSeek）：每隔 4 轮把 3 轮之前的图片换成一句话、过时的工具结果（`latestOnly` 的工具后来又调过）省掉；发出去的是瘦身后的副本，会话记录里还是全的。旧的 thinking 块不用管：实测 DeepSeek 不计它们的 token |
| | 模板参数合不合理（`templateProblems`）：阈值 < 3 或 > 60、搜索范围比模板还小，author 和 train 的验收都不通过（防止把模板"废掉"来过检查）；工具入参也限了阈值范围 |
| | train 修洞的检查点：文件每变一次程序悄悄验收一次，通过就存一份并告诉模型可以收尾；最后的改动没过验收时退回这一份，而不是整份还原 |

- 第 1 段开头就把时间线和全部拼图发给模型。给模型的图都转成 JPEG（每张 PNG 截图上 MB，整段对话每轮都要重发）
- 每段的工具不同：读局只能写 plan；截模板只能改模板和 plan 里各画面的 `templates` / `maybe`，不能动画面、帧、`tapAreas`；写规则只能写 script.ts，不能截模板、不能改 plan。这样后一段改不了前一段的验收标准
- 已有 plan.json / script.ts 时默认不覆盖（`--force`）；`--from` / `--to` 只跑其中几段，比如人改过 plan.md 后 `--from templates`
- 例子只取别的游戏的 script.ts、plan.json，免得照抄答案

## train：在真实跑局里修补脚本

初版脚本只在演示那一局上空跑通过。换到真实的新账号，会遇到演示里没有的情况：随机弹窗、活动公告、加载时间不同、按钮位置有偏移。train 就是去跑真实的局，把这些漏洞一个个补上，直到不再需要 AI。

每一轮：

```
① 跑局：用当前脚本并行跑几局新号（和 play 一样，脚本认不出就交给 AI 走一步）
② 找漏洞（程序，不调用模型）：从 run.json 和每帧记录里找出
     - 交给了 AI 的帧，以及 AI 在那里点了什么
     - 命中了但画面没变的规则（点歪了、阈值太松）
     - 一次都没用上的规则
     - 脚本是怎么结束的（走完、卡住、出错）
③ 修（模型）：每个漏洞调用一次模型，只给它相关的规则或脚本片段、那几帧截图、AI 当时的操作
     → 补模板、加规则、调阈值或规则顺序；发现的游戏规律顺手写进 hints
④ 检查（程序）：template scan / dry 在已有的局上没有退步，才进下一轮
```

- **默认手动**：一调用跑一轮、修完就停，人看过报告再 `--continue` 接着练；`--rounds N` 才自动连跑 N 轮。
  这样每一轮改了什么、报告里长什么样，人都有机会看。
- **用例**：跑局里 AI 动手后画面确实变了的帧存到 `autoscripts/<app>/<goal>/cases/`（截图 + `cases.json` 期望）。修之前先用例复查，脚本已经接得住就跳过；修完要求这个洞的用例通过、以前通过的用例不退步。这比只看演示空跑更接近“修好了”。
  只收 AI 确实起了作用的帧：前后画面都在动的不收；下一步还是 AI 时，要它判断这一步达到预期（`prevExpectMet: yes`）才收。
  修洞的模型在第一条消息里看得到这个洞的用例和期望区域，可以用 `check_cases` 随时跑；确认 AI 当时点错了，用 `dispute_case` 把用例标成有争议（`cases.json` 里的 `disputed`），验收不再看它，人确认后删掉这条用例或去掉标记。
  每一步都把当时的脚本状态（规则表的 `s`）记进帧里，用例带着它，复查时从那个状态开跑，靠 `when` 的规则也判得对。
  “用例已通过就跳过”只在脚本比这些局新的时候用（这一轮前面改过脚本，或 `--from` 分析以前的局）；局就是现在的脚本跑的，洞还是出现了，说明单帧测不出（时序、点的位置），照常修。
  期望“等着”要有规则认出这一帧才算过：脚本认不出、什么都没做的不算（真跑时画面不动 6 秒就交给 AI）。「点了没反应」的帧也存成用例，期望“别点这里”（点别处、或认出画面后等着都行），不然这种洞的验收和真正点不动的帧无关，怎么改都“通过”。
  同一个洞以前轮“修好了”（验收通过、用例已通过跳过、模型没改动），这一轮又出现，算一次没修好；和验收没通过一起累计 2 次就交给人，保证 train 会停（2026-12-14 shinchan 实测：没有这两条时「建造面板点了没反应」连修 4 轮、加载画面连跳 2 轮，5 轮没收敛；加上后 2 轮练好）。
- **停止条件**：连续 `--ok` 局（默认 3）都成功、都不调用 AI，就算练好了。轮数或花费到上限还没练好，就停下交给人，报告里列出哪些画面还在交给 AI、AI 当时做了什么。
- 同一个洞累计失败 2 次标成“修不好”交给人；没跑起来的局重跑一次；点不动只算同规则 3 次以上；没用上的规则只报告。
- 修改前把 `autoscripts/<app>/` 和 hints 快照到 `temp/`；第 ④ 步退步就整份还原，不留下改坏的脚本。
- 跑局、找漏洞、决定要不要再修，这个循环由**程序**控制，模型只负责"看这几帧，改这条规则"。这样不会有 agent 在里面等浏览器，模型的上下文也小。
- 不再从局里提炼界面库、经验。AI 兜底时走过的步，正是 train 要补成规则的地方。
- 上线后游戏更新了、脚本接不住，也用 train 来修：`--from` 可以直接分析已有的 play 局，不重新跑浏览器。
- 实现见 `src/train/`：`control.ts`（循环、命令）、`holes.ts`（找漏洞）、`fix.ts`（修和验收）、`prompts.ts`。

## author、train、play 的区别

| | author | train | play |
|---|---|---|---|
| 起点 | 没有脚本，从零写 | 已有脚本，修补 | 已有脚本，只跑 |
| 看什么 | 一整局演示，从头看到尾 | 真实跑局里出问题的那几帧 | 不看，只出报告 |
| 一次改多少 | 整份：plan、全套模板、全部规则 | 一两条规则、一张模板 | 不改自动脚本（`--publish` 只写 verify.json） |
| 开不开浏览器 | 不开 | 开 | 开 |
| 验收标准 | 空跑时和人点的位置对得上 | 连续 N 局不调用 AI | 人看报告 |
| 跑几次 | 每个目标一次 | 反复跑到稳定；上线后也用来修 | 验收、上线后回归 |

分成两个命令，是因为它们失败的原因不同：author 失败是对整个流程理解错了，要人看 plan.md；train 失败是个别画面没接住，要人看那几帧。

## 调用模型的方式

以后要改造成**线上服务**（2026-12-11 定），所以 author、train 不用 `claude -p`（它依赖本机登录的 Claude Code 和订阅），也不用 Agent SDK（它底层还是起一个 Claude Code 进程，自带 Bash 和任意读写文件，线上要另做隔离，偏重）。

做法：**用 `@anthropic-ai/sdk` 直接调 Messages API，工具循环由我们的程序跑**（`src/llm/`）。

- 工具是我们定义的函数，没有 shell，模型碰不到别的文件：看拼图 / 原图 / 网格图、`crop`、`scan --expect`、`find`、`dry`、写 plan、写 script。所有写入只落在 `autoscripts/<app>/`（和 `games/<app>.hints.md`）。这些工具复用 `src/script/check.ts`、`src/author/prepare.ts` 的函数，命令行版本保留
- 每段一个循环：系统提示词 + 工具 + 最多轮数 + 花费上限；验收不过就在同一段对话里追加失败输出，让模型接着改，最多重来 2 次
- 会话记录、用量、花费存到 `runs/<app>/<goal>/author/<时间>/`
- 并行、取消、按花费停下都在程序里控制

后端用环境变量切换：Anthropic API，或者 DeepSeek 的 Anthropic 兼容接口（同一个 SDK，`baseURL` 指到 `https://api.deepseek.com/anthropic`，key 用 `DEEPSEEK_API_KEY`）。DeepSeek 的限制（来自 `api-docs.deepseek.com/guides/anthropic_api`，2026-12-11 读取）：

- **只能用 `deepseek-flash`。** author 和 train 都要看截图。flash 支持图片，图片放在用户消息里或工具返回结果里都行。`deepseek-v4-pro` 不处理图片，会把图片换成文字 `[Unsupported Image]`
- **缓存不起作用**（`cache_control` 被忽略），每一轮都按完整输入计费；不过单价低，总花费预计还是比 Claude 低
- 工具调用和 thinking 都支持
- **效果还没验证**

两种后端在 hotd levelup 上各跑一次，比较能不能跑通、改了几轮、花了多少钱，再决定默认用哪个。

线上服务还要注意（这次不做）：

- 模型写的 `script.ts` 会在服务器上执行（空跑、跑局），要放进隔离环境，不能和服务同一个进程
- 现在还在用 `claude -p` 的地方以后都要迁走：跑局时用 Claude 兜底的 `cliBackend`（`new` 的联网查资料已默认迁到 DeepSeek，`--research-backend cli` 只作备选）
- 跑局的 DeepSeek 现在走 OpenAI 格式接口（`/chat/completions`），可以统一到 Anthropic 格式，和 author 共用 `src/llm/`

## 以后：AI 探路代替人工演示

AI 跑的局和演示存档格式一样，AI 从新号跑到目标的那一局可以直接当演示交给 author。简单目标 AI 能自己找到路（之前纯 AI 用 16 步跑到过 2 级）。

```
new → AI 探路（不用脚本，限步数 / 时间）
       ├─ 到达目标 → 这一局当演示 → author
       └─ 卡住或超限 → 提示"请人演示 <app> <goal>" → demo → author
```

不直接删掉演示的原因：AI 探路慢、贵、可能走错；入口藏得深的目标（切服在"头像 → 个人信息"里、支付被守卫挡住）AI 很难自己找到；AI 的局里有走错又退回来的步骤，author 读局时要先挑出来。

## 要改的代码

### 删掉回放

- `src/replay.ts` 整个删掉。
- `src/main.ts`：删回放器、回放等待、回放走完后等上报、`--no-replay`、`--replay-steps`，以及 run.json 里的 `replay`、`replaySteps`。引导标识保留，但它现在借用了回放的记录格式（`auto: "replay"`、`replay.guide`），改成自己的 `auto: "guide"`。
- `src/train/verify.ts`：删回放统计和步骤标签（status.json）。上线证据的检查改成"有脚本的步骤调用了 AI，就提示游戏可能更新了"。
- `src/report.ts`、`src/memory/run.ts`、`src/demo.ts`、`src/paths.ts`：删回放相关的类型和字段。旧局的报告不用再兼容。

### 知识改成自动脚本

- 删 `src/build-knowledge.ts`（`knowledge` 命令）、`src/memory/knowledge.ts`，以及只为它们服务的代码（`src/compare.ts`、`src/guide-build.ts` 等要逐个确认有没有别处在用）。
- `src/main.ts`：AI 提示词里去掉界面库候选、跳转、经验、路线；"已知加载画面不问 AI"改由脚本里的模板来认；记录里的界面名不再查界面库。`--no-knowledge` 改成 `--no-script`。
- `src/script/game.ts`：去掉 `g.isLoading()`、`g.screen()` 对界面库的依赖（现有脚本都没用到）。
- `src/learn-demo.ts`：去掉"生成初版知识"这一段。
- 目录 `knowledge/` 改名 `autoscripts/`；`src/paths.ts` 跟着改。删掉每款游戏的 `screens.json`、`transitions.json`、`facts.json`、`manifest.json`、`<goal>/route.json`、`<goal>/replay.json`、`<goal>/status.json`。

### 新增或重写

- `author`：新命令，三段的提示词和检查。检查和整理已做（`src/script/check.ts`、`src/author/prepare.ts`，见下面实施顺序 3a）。
- `train`：已实现（`src/train/control.ts`、`holes.ts`、`fix.ts`、`prompts.ts`），默认手动一轮一停。
- `src/llm/`：Messages API 的工具循环，后端可切换 Anthropic / DeepSeek。

### 跟着改

- `src/steps.ts`、管理页面（`src/admin/`）：按新流程改步骤和列；新增 plan.md、模板、script.ts 的检查；删掉界面库/跳转图/经验、通关路线、回放脚本、步骤标签这几列。
- `docs/add-game.md`、`README.md`：按新流程重写。`docs/pretrain-verify.md` 标为"已被本文取代"。
- `learn`：从步骤表里拿掉，保留为可选命令。

## 实施顺序

1. **删回放和知识**：main.ts、build-knowledge、verify、report 等，`knowledge/` 改名 `autoscripts/`。删完 shinchan、hotd 照样按脚本跑，arifure 改成全程问 AI。
2. **改文档、步骤表、管理页面**：先写现在实际在走的流程（手工写脚本），留出 author 和 train 的位置。
3. **author**
   - a. **检查和整理（已做，2026-12-11）**：`template prepare`（时间线、拼图）、`template grid`（网格图）、`template dry` 按 plan.json 比对、`template scan --expect`；hotd 手写 plan.json 作样例。不调用模型
   - b. **`src/llm/` 工具循环和 author 三段（已写，2026-12-11，还没真跑过）**：`npm run g -- author <app> <goal>`。
     先用 hotd levelup 现有的演示试（给 shinchan 的脚本当例子），再 shinchan（给 hotd 的当例子），最后 arifure
4. **train（已实现，2026-12-11）**：在 hotd levelup 上实际练到连续几局不调用 AI，再看 shinchan、arifure；按结果调提示词和默认值。
5. **DeepSeek 后端对比。**
6. **AI 探路代替演示。**

## 待定

- 去掉界面库、经验以后，AI 兜底的效果会不会明显变差：先看 arifure（没有脚本、全程问 AI）跑起来怎么样。
- train 的停止条件：连续几局不调用 AI；最多几轮、花费上限多少。
- author 和 train 默认用哪个后端（Anthropic API / DeepSeek）：等 hotd 实测。
- `template dry` 对上率的合格线：暂定 90%，等 author 实测再定。
- AI 探路的步数 / 时间上限，以及怎么判断"卡住了"。
