# game-text：AI 自动玩 G123 网页游戏

一个看截图、用鼠标键盘操作的 AI agent：每一步把游戏截图交给 Claude，Claude 描述画面并给出下一个动作，
程序用 Playwright 执行，循环直到达成目标。和游戏引擎无关，不往游戏里注入任何代码；
只旁听平台上报（`/reports`）来判断等级等进度。

当前进展：新账号自动升到 2 级已稳定跑通。有回放脚本后正式运行不调用 AI（约 1.3 分钟、0 次 AI 调用）；没有回放脚本时约 2 分钟、9 次 AI 调用。
设计、实测记录和后续计划见 [AGENT_PLAN.md](AGENT_PLAN.md)。

## 准备

- Node.js 22+、本机安装的 Google Chrome
- 已登录的 Claude Code（`claude` 命令）：默认通过 `claude -p` 调用，走订阅额度，不需要 API Key
- stg 环境的 Basic 认证：复制 `.env.example` 为 `.env` 并填写（不会被提交）

```bash
npm install
```

## 配置

每款游戏一份 `games/<appId>.yaml`（文件名就是 appId）：

- 游戏设置：网址、模型、视口、付费拦截关键词
- 提示词 `hints`：这款游戏特有的玩法说明，所有目标共用
- 目标 `goals`：key 是 goalId，每个目标有名字、给 AI 的描述、成功条件、上限，也可以有只属于它的 `hints`

现在有 `games/arifure.yaml`，目标只有 `levelup`（升到 2 级）。

## 两个命令

```bash
npm run knowledge -- arifure levelup     # 本地：清空这个目标的 runs/ → 跑 3 局 → 生成跨局知识
npm run knowledge -- arifure --no-play   # 本地：不跑局，用所有目标现有的局重新生成（调整生成逻辑时用）
npm run knowledge -- arifure --replay-only  # 本地：只重新生成回放脚本（不调用 AI，其他知识不变）
npm start -- arifure levelup             # 线上：自动玩，跨局知识只读
```

目录按 appId → goalId 分：

- 跨局知识：`knowledge/<appId>/` 下是游戏本身的知识（界面库、跳转图、经验），所有目标共用；
  `knowledge/<appId>/<goalId>/` 下是这个目标自己的：通关路线 `route.json`、回放脚本 `replay.json`、生成知识用的局 `runs/`
- 正式运行的局：`sessions/<appId>/<goalId>/`（不提交，也不用于生成知识）

### npm start：自动玩

每次开一个新账号，直到达成目标、超出步数 / 花费 / 时间上限，或卡住且自救无效。
跨局知识**只读**，不会被修改；只用当前目标的通关路线。

有这个目标的回放脚本时，先按脚本走，不调用 AI：画面指纹对上脚本的当前步（或往后 2 步，或重试刚做过的上一步）就执行；
对不上就等画面变过来（第一步前最多 60 秒，之后每步最多 15 秒），等不到才交给 AI 看截图决定；AI 做完画面回到脚本里，就接着回放。
所以正常情况下 AI 调用是 0 次，一旦调用了 AI，就说明这一局和以前的成功局不一样了。

参数：`--max-steps N`、`--max-cost USD` 覆盖配置里的上限；`--no-knowledge` 不用跨局知识（做对比用）；`--no-replay` 不回放，每步都问 AI；
`--profile <目录>` 继续同一个账号；`--keep` 结束后不关浏览器。按 Ctrl+C 会在当前这一步做完后停止，并照常写总结。

每局的产物：

| 文件 | 内容 |
|---|---|
| `NNNN.png` | 送给模型的截图 |
| `NNNN.mark.png` | 标注图：蓝点是模型认出的元素，红圈是执行的动作 |
| `NNNN.json` | 这一步的完整上下文、决策、执行结果、画面指纹 |
| `run.json` | 总结：appId、goalId、用途、知识版本、回放脚本、步数、AI 调用次数、回放步数、花费、停止原因、平台上报 |
| `memory.json` | 本局记忆：每步记录、子目标、阶段总结 |

### npm run knowledge：生成跨局知识

1. 清空 `knowledge/<appId>/<goalId>/runs/`，用当前知识跑这个目标 3 局（每局新账号，逐局跑）存进去
2. 用**所有目标** `runs/` 里成功的局汇总（不调用 AI）：画面指纹、AI 当时的决策和经验 → 界面库、跳转图、经验
3. AI 整理（一次纯文字调用，约 10 秒）：合并同义界面、合并重复经验、给每个有成功局的目标总结通关路线；程序校验后才采用
4. 打印和当前版本的差异，写入 `knowledge/<appId>/`（共用部分、`manifest.json` 记版本号和每个目标的来源局）和各目标的 `route.json`
5. 回放脚本（不调用 AI）：把每个目标的成功局对齐成固定步骤，写到各目标的 `replay.json`

生成知识用的局不回放，每步都问 AI，这样知识和回放脚本都来自 AI 的判断。

每个目标的 `runs/` 里始终是这个目标最近一批的局，不和更早的局累加；跑一个目标不会动其他目标的局。
加 `--no-play` 跳过第 1 步，直接用现有的局重新生成，调整生成逻辑时不用重跑。
这次跑的目标一局都没成功时不生成知识，现有知识不变。
跑局约 7 分钟、$1.3；`--no-play` 约 20 秒、$0.05。写入后提交到 git 就是发布，不满意用 git 撤销。

## 其他

| 命令 | 用途 |
|---|---|
| `npx tsx src/compare.ts <appId> <goalId> <局的目录>` | 用别的模型回放一局，逐帧对比决策、速度和用量 |
| `npm run typecheck` | 类型检查 |

## 目录

```
AGENT_PLAN.md          方案、实测记录、里程碑
games/<appId>.yaml     每款游戏一份配置：设置、提示词、目标
knowledge/<appId>/     跨局知识，跑局时只读
  manifest.json        版本、每个目标的来源局
  screens.json         界面库（所有目标共用）
  transitions.json     跳转图（所有目标共用）
  facts.json           经验（所有目标共用）
  <goalId>/
    route.json         这个目标的通关路线
    runs/              生成知识用的最近一批局
sessions/<appId>/<goalId>/   正式运行的局（不提交）
src/
  main.ts              主循环
  config.ts            读游戏配置，按 goalId 展开
  brain.ts             提示词、调用 Claude、把输出换成动作
  schema.ts            模型每一步的输出结构
  browser.ts           打开游戏、执行动作
  frames.ts            等画面稳定、帧差、标注图
  macro.ts             连续点击（剧情对话、战斗）
  guard.ts             硬规则守卫：付费拦截、坐标越界
  signals.ts           旁听平台上报（等级、金币、钻石）
  stuck.ts             卡住检测和逐级自救
  hash.ts              画面指纹（dHash）
  memory/run.ts        本局记忆
  memory/knowledge.ts  跨局知识（读取、生成用的操作）
  build-knowledge.ts   生成跨局知识（本地运行）
```
