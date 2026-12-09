# 新增一款游戏

> 依据 hotd 的接入过程整理（2026-12-09）。命令和字段的完整说明见 [README.md](../README.md)。

新增游戏不改 `src/`，只新增两样东西：配置 `games/<appId>.yaml` 和知识目录 `knowledge/<appId>/`。下文以 appId = `foo` 为例。

## 1. 准备（只做一次）

- Node.js 22+、本机安装的 Google Chrome、已登录的 Claude Code（`claude` 命令）
- 复制 `.env.example` 为 `.env`，填写 stg 的 Basic 认证（`G123_BASIC_USER` / `G123_BASIC_PASS`）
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

# hints 第一次可以不写，第 4 步再补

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
- 和默认值一样的字段不写。`limits` 先不写（默认 300 步、$15、60 分钟），等第 6 步按预训练的建议收紧
- 注释只写这款游戏特有的原因

写完运行：

```bash
npm run check-games
```

它会检查拼错的键、和默认值重复的字段，报错带行号。

## 3. 跑一局摸底

```bash
npm start -- foo levelup --no-replay
```

打开 `sessions/foo/levelup/<时间>/report.html` 看回放，记下这款游戏特有的地方：

- 卡在哪个界面、靠什么脱困
- 有没有反复弹出的界面（比如战斗中的技能选择）
- 战斗是自动还是要手动操作
- 画面上的 Lv 是账号等级还是局内等级

## 4. 补 `hints`

根据摸底局的截图写玩法说明，可以参考攻略站。每条一行 `- `，只写这款游戏特有的。

在 yaml 注释里写明来源和还没验证的点，例如 hotd：

```yaml
# 来源：第一局（20261209-155627）的截图、攻略站 gamerch.com/hotd-zero；x1.5 的作用还没实测
```

## 5. 生成跨局知识（预训练）

```bash
npm run knowledge -- foo levelup     # 跑 3 局 → 生成知识和回放脚本，约 7 分钟、$1.3
npm run knowledge -- foo tracking    # 长流程，花费更高
```

产物在 `knowledge/foo/`：界面库、跳转图、经验，各目标的 `route.json`、`replay.json`，以及 yaml 修改建议。

## 6. 审核 yaml 建议

```bash
diff games/foo.yaml knowledge/foo/suggested.yaml
```

每条建议的理由和依据（哪一局、哪一帧）在 `knowledge/foo/suggestions.md`。由人决定哪些合并回 `games/foo.yaml`，通常是补 hints、收紧 limits。`text` 和 `success` 不在建议范围内。

改了 hints 就回到第 5 步重新生成。只想调整生成结果、不重跑局时：

```bash
npm run knowledge -- foo --no-play       # 用现有的局重新生成全部知识
npm run knowledge -- foo --replay-only   # 只重新生成回放脚本
npm run knowledge -- foo --suggest-only  # 只重新生成 yaml 建议
```

## 7. 验证

```bash
npm run verify -- foo levelup --runs 3
```

看 `sessions/foo/levelup/<时间>-verify/report.html`：

- 3/3 局完成才算通过
- 有回放脚本时，正常情况下 AI 调用是 0 次。某一步调用了 AI，说明那一步回放不稳，或者游戏更新了，回到第 4、5 步

## 8. 提交

提交 `games/foo.yaml` 和 `knowledge/foo/`，这就是发布。`sessions/` 不提交。

## 常见问题

- **支付步骤**：要放开 `blockKeywords`，而且 stg 怎么测试支付还没定，hotd、arifure 都先注释掉了。
- **每局位置都不同的步骤**（切服、取名）：回放很难稳定。预训练方案里的"需要 AI"标签还没实现，见 [pretrain-verify.md](pretrain-verify.md)。
- **想改 `src/` 来适配这款游戏**：先考虑改成对所有 G123 游戏通用的逻辑，或者新增 yaml 字段。游戏之间的差异只放在 yaml 和知识里。
- **改了 `src/config.ts` 的 schema**：运行 `npm run schema` 重新生成 `games/schema.json`。
