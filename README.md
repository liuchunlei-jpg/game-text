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

## 运行

```bash
cd agent
npm run play                                   # 按 goals/arifure-mvp.yaml 自动玩，新账号
npx tsx src/main.ts goals/arifure-mvp.yaml --max-steps 15 --max-cost 1   # 测试时限制步数和花费
```

常用参数：`--profile <目录>` 继续同一个账号；`--keep` 结束后不关浏览器；`--no-knowledge` 不用跨局知识（做对比用）。
按 Ctrl+C 会在当前这一步做完后停止，并照常写总结。

每局的产物在 `agent/sessions/<时间>-run/`：

| 文件 | 内容 |
|---|---|
| `NNNN.png` | 送给模型的截图 |
| `NNNN.mark.png` | 标注图：蓝点是模型认出的元素，红圈是执行的动作 |
| `NNNN.json` | 这一步的完整上下文、决策、执行结果 |
| `run.json` | 总结：步数、AI 调用次数、花费、停止原因、平台上报 |
| `memory.json` | 本局记忆：每步记录、子目标、阶段总结 |

## 其他工具

| 命令 | 用途 |
|---|---|
| `npm run manual` | 手动操作游戏（点击、长按、拖动），也可以让 AI 看当前画面给建议，用来调试 |
| `npx tsx src/think.ts <goal.yaml> 截图.png...` | 对已有截图离线问一次 AI，不操作游戏 |
| `npx tsx src/compare.ts <goal.yaml> sessions/<局>` | 用别的模型回放一局，逐帧对比决策、速度和用量 |
| `npx tsx src/seed-knowledge.ts <goal.yaml>` | 用历史存档重建跨局知识 |
| `npm run shot` | 打开游戏、截图、记录页面布局 |
| `npm run typecheck` | 类型检查 |

## 目录

```
AGENT_PLAN.md            方案、实测记录、里程碑
agent/
  goals/*.yaml           每个游戏 / 目标一份配置：网址、目标、上限、模型、视口、付费关键词、提示
  knowledge/<game>/      跨局知识（界面库、跳转图、经验），普通 JSON，可以手动改或删掉重来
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
    memory/knowledge.ts  跨局知识
```
