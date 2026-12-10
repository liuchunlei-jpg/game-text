# 新增一款游戏

> 依据 hotd、kusuriya 的接入过程整理（2026-12-10）。命令和字段的完整说明见 [README.md](../README.md)。

新增游戏不改 `src/`，只新增三样东西：配置 `games/<appId>.yaml`、提示 `games/<appId>.hints.md`（人写），知识目录 `knowledge/<appId>/`（程序生成）。跑出来的原始局在 `runs/<appId>/`，不提交。下文以 appId = `foo` 为例。

下面的每一步都用命令行做，有命令的步骤统一是 `npm run g -- <命令>`（不带命令时列出所有步骤）。步骤、命令和管理页面总览的表头是同一张表（`src/steps.ts`）：

| 步骤 | 命令 | 管理页面里产出的列 |
|---|---|---|
| 2. 写配置 | `check` | 游戏、目标 |
| 4. 人示范 | `demo`（待实现） | 人类演示 |
| 5. 写提示 | 人来做 | 提示 |
| 6. 摸底 | `probe <app> <goal>` | 摸底 |
| 7. 训练 | `train <app> <goal>` | 训练、界面库/跳转图/经验、通关路线、回放脚本、步骤标签 |
| 9. 验证 | `verify <app> <goal>` | 验证 |
| 11. 线上回归 | `regress <app> <goal>` | 在跑 |

第 1、3、8、10 步不产出列。不属于某一步的命令：`run`（正式跑一局）、`knowledge`（不跑局，重新生成知识）。原来的 `npm run train`、`npm run verify` 等照常可用，`g` 只是转给它们。

管理页面（`npm run admin`）暂时只展示现状：每款游戏走到哪一步、还缺什么，以及各类报告；不能在页面上启动任务或改文件。

## 1. 准备（只做一次）

- Node.js 22+、本机安装的 Google Chrome、已登录的 Claude Code（`claude` 命令）
- 复制 `.env.example` 为 `.env`，填写 stg 的 Basic 认证（`G123_BASIC_USER` / `G123_BASIC_PASS`）
- 默认模型通过 Claude Code 订阅调用；如需 DeepSeek，在 `.env` 配置 `DEEPSEEK_API_KEY`，并在游戏 yaml 设置 `model.backend: deepseek`、`model.name: deepseek-flash`
- `npm install`

## 2. 写配置 `games/foo.yaml`

文件名必须等于 `appId`。最快的办法是复制 `games/hotd.yaml`，改下面几处：

```yaml
# yaml-language-server: $schema=./schema.json
appId: foo
url: https://h5.stg.g123.jp/game/foo

browser:
  # 截图放大 2 倍：引导手指、小字在 1 倍时看不清（arifure、hotd 都是这样）
  scale: 2
  # orientation: landscape   # 横屏游戏才写，默认竖屏 375×667

safety:
  blockKeywords: [購入, 課金, チャージ, ¥, 円, ショップ]


goals:
  levelup:
    name: 升级
    text: |
      尽量推进主线剧情和新手引导，把角色升到 2 级。
    success:
      levelGte: 2

  tracking:
    # 打点校验全流程：steps 照抄 hotd.yaml
    ...
```

写法约定：

- `text` 只写这个目标 / 这一步要达成什么；按引导走、领奖励、不付费这些通用规矩已经在 system 提示词里，不要重复
- 和默认值一样的字段不写。`limits` 先不写（默认 300 步、$15、60 分钟），等第 8 步按训练给出的建议收紧
- 注释只写这款游戏特有的原因

写完运行：

```bash
npm run g -- check
```

它会检查拼错的键、和默认值重复的字段，报错带行号。提示另外写在 `games/foo.hints.md`，第 5 步再写；现在可以先建一个只有标题的文件。

## 3. 先上网查攻略

先确认游戏的日文正式名称，再搜索官方介绍、官方指南和可信的玩家攻略。优先看官方来源；社区攻略可用来补充具体玩法。记录来源 URL 和查阅日期，重点整理：

- 主线、新手引导和升级的大致流程
- 战斗是否自动、是否需要手动点击或选择技能
- 升级、领奖励等目标可能涉及的界面和操作

把攻略里有用的信息记作待验证的 hints 候选，不要照抄攻略或把未经验证的内容当成事实；后续在实际摸底时核实。

## 4. 人示范一局

AI 第一次玩新游戏，常卡在人一眼就懂的地方。kusuriya 的两局都没升到 2 级，原因是：

- 点「募集」每次都弹了「成功」，但弹窗只占画面 5%，AI 以为没点中，重试了约 15 次
- 右侧「GM / key / 日志 / 地图 / 引导 / 性能 / id」是 stg 调试菜单，AI 把「地图」当成游戏地图点了 6 次；又把 G123 悬浮球当成引导光圈
- 引导结束后，AI 不知道玩家经验从哪来，在几个入口之间乱点

所以先由人用新账号玩一遍，从打开游戏一直玩到目标达成（`levelup` 就是升到 2 级），边玩边记下第 5 步要写的内容。一般 5～15 分钟。

**录制（待实现）**：计划新增 `npm run g -- demo foo levelup`。它打开浏览器让人玩，系统记录每次点击的位置、点之前的截图和平台上报，存到 `runs/foo/levelup/demos/<时间>-run/`，格式和 AI 跑的局相同。生成知识已经会读这个目录：示范局和训练的局一起生成界面库和回放脚本，示范局不会被删除。工具做好之前，直接用浏览器打开 `url` 玩，只记提示。

## 5. 人写提示 `games/foo.hints.md`

根据示范局，结合第 3 步查到的攻略，写这款游戏的玩法说明。每条一行 `- `，只写这款游戏特有的内容，写人能确认的事实。
放在 `## 通用`（所有目标）、`## levelup`（只对这个目标）或 `## tracking / switch-server`（只对这一步）小节下。重点是这几类：

| 类别 | 例子 |
|---|---|
| 画面上哪些不是游戏 | 右侧「GM / key / 日志…」是 stg 调试菜单，不要点 |
| 操作成功是什么样 | 点「募集」后中间弹出「成功」、银币减少，就是点中了；画面变化小不代表没点中 |
| 目标靠什么达成 | 玩家经验来自哪里、玩家等级显示在哪里（不要和设施、角色的等级混淆） |
| 引导结束后做什么 | 引导手指消失后，下一步从哪个入口继续 |
| 必须先做的事 | 某个入口要 Lv.2 才开放，不要提前去点 |

在小节里写明来源：人工示范确认的、攻略上写的但还没确认的，要分开写。不以「- 」开头的文字只给人看，不会交给 AI，例如：

```markdown
## 通用

来源：人工示范（2026-12-10）；攻略站 gamerch.com/hotd-zero。x1.5 的作用只在攻略里看到，还没实测

- 战斗是自动射击的塔防：敌人从上往下走，突破底部的护栏就输。
```

## 6. AI 跑一局摸底

```bash
npm run g -- probe foo levelup
```

目的是检查 AI 有了提示后能不能自己玩下去。打开 `runs/foo/levelup/sessions/<时间>-run/report.html` 看回放：

- AI 卡在哪个界面、靠什么脱困：卡住的原因人一看就懂的，补一条提示，再跑一局
- 有没有反复弹出的界面（比如战斗中的技能选择）
- 战斗是自动还是要手动操作
- 画面上的 Lv 是账号等级还是局内等级

AI 能稳定走到目标后，再进入训练。

## 7. 训练

```bash
npm run g -- train foo levelup     # 探索 → 提炼 → 自测，最多 3 轮，花费上限 $30，最后验证 3 局
npm run g -- train foo tracking    # 长流程，花费更高；可以先 --budget 调小
```

每一轮：探索 2 局（已掌握的步骤回放，其余问 AI）→ 用这些局生成知识和回放脚本 → 开着回放自测 2 局，每一步判定：

- **可回放**：自测每一局都成功、都没调用 AI，下一轮探索时直接回放
- **需要 AI**：3 轮后自测都成功，但离不开 AI（比如每局位置都不同的切服、取名）。验证时这一步调用 AI 不算异常
- **未掌握**：3 轮后自测仍有失败。回到第 5 步补提示（看训练报告里这一步的探索局、自测局），再训练

看 `runs/foo/<goalId>/train/<时间>/report.html`：每一轮的探索、提炼、自测结果和每一步的状态，都能点进每一局的回放。
产物在 `knowledge/foo/`：界面库、跳转图、经验，各目标的 `route.json`、`replay.json`、`status.json`（步骤标签）、`verify.json`，还有没掌握步骤时的配置修改建议。

再训练时默认沿用已掌握的步骤；游戏更新后用 `--fresh` 从头学。

## 8. 审核配置建议

```bash
diff games/foo.hints.md knowledge/foo/suggested.hints.md   # 补提示
diff games/foo.yaml knowledge/foo/suggested.yaml           # 收紧上限
```

没有这类建议时不生成对应的文件。每条建议的理由和依据（哪一局、哪一帧）在 `knowledge/foo/suggestions.md`。由人决定哪些合并回 `games/`。`text` 和 `success` 不在建议范围内。

改了 hints 就回到第 7 步重新训练。只想调整生成结果、不重跑局时：

```bash
npm run g -- knowledge foo                 # 用现有的局重新生成全部知识
npm run g -- knowledge foo --replay-only   # 只重新生成回放脚本
npm run g -- knowledge foo --suggest-only  # 只重新生成 yaml 建议
```

## 9. 验证

```bash
npm run g -- verify foo levelup --runs 3
```

训练最后已经验证过 3 局（`runs/foo/levelup/train/<时间>/verify/report.html`）；之后改了知识、或者想复验，单独跑。
看 `runs/foo/levelup/sessions/<时间>-verify/report.html`；汇总同时写到 `knowledge/foo/levelup/verify.json`，随知识一起提交，作为上线证据：

- 3/3 局完成才算通过
- 标成"可回放"的步骤，正常情况下 AI 调用是 0 次。调用了 AI，说明那一步回放不稳，或者游戏更新了，回到第 5、7 步

## 10. 提交

提交 `games/foo.yaml`、`games/foo.hints.md` 和 `knowledge/foo/`（含各目标的 `verify.json`），这就是发布。`runs/` 不提交。

## 11. 上线后：线上回归

上线不是终点。游戏会更新，回放脚本和知识可能随之失效，所以上线后还要持续在线上实际跑局，确认目标仍然能完成，这就是线上回归。管理页面总览的最后一列「在跑」代表的就是这个过程。

```bash
npm run g -- regress foo levelup --runs 3
```

- 结论和异常提示和第 9 步的验证一样：3/3 局完成才算通过，标成"可回放"的步骤调用了 AI 算异常
- 只留记录和报告，不改任何东西：局和报告在 `runs/foo/levelup/regress/<时间>/`，不写 `knowledge/`、不改 `games/`
- 总览「在跑」列显示最近一次回归的结果，下面是正在跑的任务；目标卡片里「线上回归」列出每一次，可以打开报告
- 跑过回归，目标的状态变成「线上正常」；失败或有异常时是「线上回归失败」「线上有异常」，回到第 5、7 步补提示、重新训练，再验证、提交，然后再回归一次

## 常见问题

- **支付步骤**：要放开 `blockKeywords`，而且 stg 怎么测试支付还没定，hotd、arifure 都先注释掉了。
- **每局位置都不同的步骤**（切服、取名）：回放很难稳定。训练会把它标成"需要 AI"，验证时调用 AI 不算异常，见 [pretrain-verify.md](pretrain-verify.md)。
- **想改 `src/` 来适配这款游戏**：先考虑改成对所有 G123 游戏通用的逻辑，或者新增 yaml 字段。游戏之间的差异只放在 yaml 和知识里。
- **改了 `src/config.ts` 的 schema**：运行 `npm run schema` 重新生成 `games/schema.json`。
