# 新增游戏：脚本优先的接入流程

2026-12-11　状态：方案已定，还没开始改代码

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
| 读局整理出的流程 | `<goal>/plan.md` | author |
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
| 3 | 写脚本 | `author <app> <goal>` | 模型 | plan.md、templates/、script.ts |
| 4 | 训练 | `train <app> <goal>` | 程序跑局 + 模型修规则 | 改好的 script.ts、templates/、hints |
| 5 | 验证 | `play <app> <goal> --runs 3 --publish` | 程序 | verify.json |
| 6 | 验收 | 看 git diff 和报告 | 人 | 提交 |

## author：从零写出初版脚本

分三段，每段是一次新的模型调用，段与段之间用文件交接，每段都有程序能检查的验收标准：

| 段 | 做什么 | 输入 → 输出 | 验收 |
|---|---|---|---|
| 1. 读局 | 看演示（或探路局），理出有哪些画面、什么顺序、哪里循环或有条件、每个画面点哪里 | 录像截图 → `knowledge/<app>/<goal>/plan.md` | 人可以看一眼；后两段照着它做 |
| 2. 截模板 | 按 plan 里的画面逐个截模板、标定阈值 | plan + 截图 → `templates/` | `template scan`：该认出的帧都认出，不该认出的帧都认不出 |
| 3. 写规则 | 按 plan 写规则表 | plan + 模板 → `script.ts` | `template dry` 在演示上空跑：脚本每一步打算点的位置和人实际点的位置对得上 |

- 不开浏览器，只在录像上检查。
- 每个目标跑一次；游戏大改版时重写。
- 模板由模型看截图手工框选，不按点击位置自动截（这个试过，很多不对，已经删了）。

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

- **停止条件**：连续 N 局都成功、都不调用 AI，就算练好了。轮数或花费到上限还没练好，就停下交给人，报告里列出哪些画面还在交给 AI、AI 当时做了什么。
- 跑局、找漏洞、决定要不要再修，这个循环由**程序**控制，模型只负责"看这几帧，改这条规则"。这样不会有 agent 在里面等浏览器，模型的上下文也小。
- 不再从局里提炼界面库、经验。AI 兜底时走过的步，正是 train 要补成规则的地方。
- 上线后游戏更新了、脚本接不住，也用 train 来修。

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

### `claude -p` 或 Agent SDK

| | `claude -p`（无头模式） | Claude Agent SDK（`@anthropic-ai/claude-agent-sdk`） |
|---|---|---|
| 是什么 | Claude Code 命令行 | Claude Code 打包成的库，调用 `query({ prompt, options })` |
| 项目里 | 已在用：`src/brain.ts` 的 `cliBackend`、`src/new-game.ts` | 还没装 |
| 权限控制 | `--allowedTools`、`--permission-mode`，粒度粗 | 可以用 hooks 拦截，比如禁止写 `autoscripts/<app>/` 以外的文件；能设最多轮数、统计花费 |
| 认证 | 用已登录的 Claude 订阅，或者换成 DeepSeek | 用 Anthropic API Key，或者换成 DeepSeek |

先用 `claude -p`：扩展 `cliBackend`，加上 Read/Write/Edit/Bash 工具和工作目录限制。以后需要 hooks 或要在代码里控制花费，再换 Agent SDK，那时只改 `brain.ts` 一处。

权限：只允许写 `autoscripts/<app>/` 和 `games/<app>.hints.md`，不许改 `src/`；Bash 只放行 `npm run g -- *`。

### 换成 DeepSeek

DeepSeek 提供兼容 Anthropic 的接口，通过环境变量就能换，代码不用改。以下来自 DeepSeek 文档（`api-docs.deepseek.com/guides/anthropic_api` 和其中的 Claude Code 接入页，2026-12-11 读取）：

```bash
ANTHROPIC_BASE_URL=https://api.deepseek.com/anthropic
ANTHROPIC_AUTH_TOKEN=$DEEPSEEK_API_KEY
ANTHROPIC_MODEL=deepseek-flash[1m]
ANTHROPIC_DEFAULT_OPUS_MODEL=deepseek-flash[1m]
ANTHROPIC_DEFAULT_SONNET_MODEL=deepseek-flash[1m]
ANTHROPIC_DEFAULT_HAIKU_MODEL=deepseek-flash
CLAUDE_CODE_SUBAGENT_MODEL=deepseek-flash
```

- **只能用 `deepseek-flash`。** author 和 train 都要看截图。flash 支持图片，图片放在用户消息里或工具返回结果里都行。`deepseek-v4-pro` 不处理图片，会把图片换成文字 `[Unsupported Image]`。凡是以 `claude-opus` 开头的模型名都会被映射到 v4-pro，所以 OPUS 和子 agent 的模型也要显式指到 flash。
- **缓存不起作用**（`cache_control` 被忽略），每一轮都按完整输入计费；不过单价低，总花费预计还是比 Claude 低。
- 工具调用和 thinking 都支持；`mcp_servers` 会被忽略，我们用不到。
- **效果还没验证。**

后端做成可配置项（`cli` / `deepseek`）。author 的"读局""截模板"两段要大量看图，先用 Claude；"写规则"和 train 的修补以文字为主，可以试 DeepSeek。两种后端在 hotd levelup 上各跑一次，比较能不能跑通、改了几轮、花了多少钱，再决定默认用哪个。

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

- `author`：新命令，三段的提示词和检查。
- `train`：按上面的循环重写 `src/train/control.ts` 和 `iterate.ts`。
- `brain.ts`：给 `cliBackend` 加上工具、工作目录限制和 DeepSeek 环境变量。

### 跟着改

- `src/steps.ts`、管理页面（`src/admin/`）：按新流程改步骤和列；新增 plan.md、模板、script.ts 的检查；删掉界面库/跳转图/经验、通关路线、回放脚本、步骤标签这几列。
- `docs/add-game.md`、`README.md`：按新流程重写。`docs/pretrain-verify.md` 标为"已被本文取代"。
- `learn`：从步骤表里拿掉，保留为可选命令。

## 实施顺序

1. **删回放和知识**：main.ts、build-knowledge、verify、report 等，`knowledge/` 改名 `autoscripts/`。删完 shinchan、hotd 照样按脚本跑，arifure 改成全程问 AI。
2. **改文档、步骤表、管理页面**：先写现在实际在走的流程（手工写脚本），留出 author 和 train 的位置。
3. **author**：先用 hotd levelup 现有的演示试。
4. **train**：在 hotd levelup 上练到连续几局不调用 AI。
5. **DeepSeek 后端对比。**
6. **AI 探路代替演示。**

## 待定

- 去掉界面库、经验以后，AI 兜底的效果会不会明显变差：先看 arifure（没有脚本、全程问 AI）跑起来怎么样。
- train 的停止条件：连续几局不调用 AI；最多几轮、花费上限多少。
- author 和 train 默认用哪个后端：等 hotd 实测。
- AI 探路的步数 / 时间上限，以及怎么判断"卡住了"。
