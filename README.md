# game-text：AI 自动玩 G123 网页游戏

一个看截图、用鼠标键盘操作的 AI agent：每一步把游戏截图交给 Claude，Claude 描述画面并给出下一个动作，
程序用 Playwright 执行，循环直到达成目标。和游戏引擎无关，不往游戏里注入任何代码；
只旁听平台上报（`/reports`）来判断等级等进度。

当前进展：新账号自动升到 2 级已稳定跑通（约 2 分钟、9 次 AI 调用）。
设计、实测记录和后续计划见 [AGENT_PLAN.md](AGENT_PLAN.md)。

## 准备

- Node.js 22+、本机安装的 Google Chrome
- 已登录的 Claude Code（`claude` 命令）：默认通过 `claude -p` 调用，走订阅额度，不需要 API Key
- stg 环境的 Basic 认证：复制 `agent/.env.example` 为 `agent/.env` 并填写（不会被提交）

```bash
cd agent
npm install
```

## 两个命令

```bash
cd agent
npm run knowledge                 # 本地：用已经跑过的知识局生成跨局知识
npm run knowledge -- --play 3     # 本地：先跑 3 局知识局，再和已有的知识局一起生成
npm run knowledge -- --play 3 --fresh   # 本地：游戏更新后，只用新跑的 3 局生成（旧局留着不用）
npm run knowledge -- --play 3 --reset   # 本地：删掉旧局，重新跑 3 局，只用新局生成
npm start                         # 线上：自动玩，跨局知识只读
```

两个命令目前都用 `goals/arifure-mvp.yaml`；其他游戏用 `npx tsx src/main.ts goals/<配置>.yaml` 和 `npx tsx src/build-knowledge.ts goals/<配置>.yaml`。
参数加在 `--` 后面，比如 `npm start -- --max-steps 15 --max-cost 1`、`npm run knowledge -- --dry-run`。

两种局分开存，都按 appId（默认取 url 里 `/game/<appId>` 那段，也可以在配置里写 `appId`）：

| | 谁跑的 | 存在哪 | 用来生成知识 | 进 git |
|---|---|---|---|---|
| 正式运行的局 | `npm start` | `agent/sessions/<appId>/<时间>-run/` | 不用 | 不进 |
| 知识局 | `npm run knowledge -- --play N` | `agent/knowledge/<appId>/runs/<时间>-run/` | 只用这些 | json 进，截图不进 |

### npm start：自动玩

每次开一个新账号，AI 看截图决定动作，直到达成目标、超出步数 / 花费 / 时间上限，或卡住且自救无效。
跨局知识**只读**，不会被修改。

参数：`--max-steps N`、`--max-cost USD` 覆盖配置里的上限；`--no-knowledge` 不用跨局知识（做对比用）；
`--profile <目录>` 继续同一个账号；`--keep` 结束后不关浏览器。按 Ctrl+C 会在当前这一步做完后停止，并照常写总结。

每局的产物：

| 文件 | 内容 |
|---|---|
| `NNNN.png` | 送给模型的截图 |
| `NNNN.mark.png` | 标注图：蓝点是模型认出的元素，红圈是执行的动作 |
| `NNNN.json` | 这一步的完整上下文、决策、执行结果、画面指纹 |
| `run.json` | 总结：appId、用途、知识版本、步数、AI 调用次数、花费、停止原因、平台上报 |
| `memory.json` | 本局记忆：每步记录、子目标、阶段总结 |

### npm run knowledge：生成跨局知识

写到 `agent/knowledge/<appId>/`。加 `--play N` 会先用当前知识跑 N 局知识局（每局新账号，逐局跑；`--max-steps`、`--max-cost` 传给每一局），再生成。
新局追加到 `runs/`，**不会清空**旧局，默认新旧一起用。旧局过时的时候（游戏更新、改了画面指纹算法）：

- `--fresh`：只用这次新跑的局，旧局留在 `runs/` 里不用，验证没问题后可以再删
- `--reset`：先跑新局，**至少有一局成功才删掉所有旧局**，再只用新局生成；新局全失败就什么都不删、不生成，现有知识不变。删掉的 json 在 git 历史里还能找回，本机截图删了就没了

1. 选局：`knowledge/<appId>/runs/` 下成功的局（`--include-failed` 也用失败的局，`--since YYYYMMDD` 只用某天之后的）
2. 程序汇总（不调用 AI）：画面指纹、AI 当时的决策和经验 → 界面库、跳转图、经验
3. AI 整理（一次纯文字调用，约 15 秒）：合并同义界面、合并重复经验、总结通关路线；程序校验后才采用（`--no-ai` 跳过）
4. 打印和当前版本的差异，写入文件；`manifest.json` 记版本号和来源局（`--dry-run` 只打印差异、不写文件）

每次都从选中的局重新生成，不在旧知识上累加。知识局的 json 里有画面指纹，所以只用仓库就能重新生成同一版知识，不需要截图。
确认差异没问题后提交到 git 就是发布，有问题用 git 回退。

## 其他

| 命令 | 用途 |
|---|---|
| `npx tsx src/compare.ts <goal.yaml> <局的目录>` | 用别的模型回放一局，逐帧对比决策、速度和用量 |
| `npm run typecheck` | 类型检查 |

## 目录

```
AGENT_PLAN.md            方案、实测记录、里程碑
agent/
  goals/*.yaml           每个游戏 / 目标一份配置：网址、目标、上限、模型、视口、付费关键词、提示
  knowledge/<appId>/     跨局知识（版本、界面库、跳转图、经验、通关路线），跑局时只读
    runs/                知识局（生成知识只用这些）
  sessions/<appId>/      正式运行的局（不提交）
  src/
    main.ts              主循环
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
