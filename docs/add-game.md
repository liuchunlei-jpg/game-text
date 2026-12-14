# 新增一款游戏

> 2026-12-11 按"脚本优先"的流程重写。方案和以后要做的自动化见 [auto-onboarding.md](auto-onboarding.md)；命令和字段的完整说明见 [README.md](../README.md)。

新增游戏不改 `src/`，只新增这几样东西：

- 配置 `games/<appId>.yaml` 和提示 `games/<appId>.hints.md`：程序生成初版，人验收、修改
- 自动脚本 `autoscripts/<appId>/`：每个目标一份规则表 `script.ts`，加上画面模板、引导标识

跑出来的原始局在 `runs/<appId>/`，不提交。下文以 appId = `foo` 为例。

命令统一是 `npm run g -- <命令>`，不带命令时列出所有步骤。步骤、命令和管理页面总览的表头是同一张表（`src/steps.ts`）：

| 步骤 | 命令 | 谁来做 | 管理页面里产出的列 |
|---|---|---|---|
| 1. 新游戏配置 | `new <app>` | 程序 + AI（联网） | 游戏、目标、提示 |
| 2. 演示 | `demo <app> <goal>` | 人 | 人类演示 |
| 3. 写脚本 | `author <app> <goal>`（刚写好，还没真跑过） | 模型写，程序验收；也可以在 Claude Code 里手工写 | 自动脚本 |
| 4. 训练 | `train <app> <goal>`（默认跑一轮就停） | 程序跑局、找漏洞，模型只修那几条 | 训练 |
| 5. 跑局 | `play <app> <goal>` | 程序，人看 | 验证（`--publish`）、在跑（上线后） |

其他命令：`check`（改了 yaml、hints 之后检查配置）、`template`（写脚本用的画面模板工具）、`learn`（从演示提炼提示，不在主流程里，见文末）。

管理页面（`npm run admin`）只展示现状：每款游戏走到哪一步、还缺什么，以及各类报告。不能在页面上启动任务或改文件。

## 准备（只做一次）

- Node.js 22+、本机安装的 Google Chrome；只有用 `model.backend: cli`（Claude Code 兜底）或 `new --research-backend cli` 时才需要已登录的 Claude Code（`claude` 命令）
- 复制 `.env.example` 为 `.env`，填写 stg 的 Basic 认证（`G123_BASIC_USER` / `G123_BASIC_PASS`）
- 脚本认不出画面时交给 AI 兜底，默认用 DeepSeek（`deepseek-flash`），在 `.env` 配置 `DEEPSEEK_API_KEY`；要用 Claude Code 订阅，在游戏 yaml 设置 `model: { backend: cli, name: claude-opus-5-5 }`
- `npm install`

## 1. 新游戏配置

```bash
npm run g -- new foo
```

只要给游戏 ID，一般两三分钟：

1. **打开游戏**（不调用 AI）：按模板用新账号打开 `https://h5.stg.g123.jp/game/foo`，读页面标题（游戏名），按游戏画布的尺寸判断横竖屏，截一张图
2. **查资料**（一次 AI 调用，联网）：默认 DeepSeek（`deepseek-flash` + 服务端 `deepseek_web_search` / `deepseek_read_url`，需要 `DEEPSEEK_API_KEY`）；`--research-backend cli` 改走 Claude Code 订阅的 WebSearch、WebFetch。确认日文正式名称，查官网、G123 介绍、攻略，整理玩法类型和提示候选，每条带出处
3. **生成配置**：
   - `games/foo.yaml` 按 [games/_template.yaml](../games/_template.yaml) 生成：目标（`levelup`、`tracking`）、安全守卫、`scale: 2` 各游戏都一样；横屏时加 `orientation: landscape`。顶部注释写正式名称和玩法类型
   - `games/foo.hints.md`：查到的提示都标「（未验证）」，资料列表写在小节开头，每条的出处写在下一行的 `<!-- 出处 [n] -->`（只给人看）
4. **校验**：和 `check` 一样，有错误就不写 `games/`，生成的文件留在过程记录里

过程记录（截图 `probe.png`、AI 查到的原始结果 `research.json`）在 `runs/foo/new/<时间>/`，不提交。

- 已有 `games/foo.yaml` 时不覆盖；要重新生成加 `--force`
- `--no-probe` 不打开游戏，`--no-research` 不查资料（hints 只有标题），`--research-backend cli` 查资料改走 Claude Code 订阅
- 所有新游戏共用的目标、守卫要改，改 `games/_template.yaml`；只影响以后新建的游戏

生成后看一眼：横竖屏对不对（测不出来时会提示确认）；提示里有没有明显不对的。

人改配置时的约定：

- `text` 只写这个目标 / 这一步要达成什么；按引导走、领奖励、不付费这些通用规矩已经在 system 提示词里，不要重复
- 和默认值一样的字段不写（`check` 会提示）。`limits` 先不写（默认 300 步、$15、60 分钟），等跑过几局再按实际步数、时间收紧
- 注释只写这款游戏特有的原因

## 2. 演示

由人用新账号玩一遍，从打开游戏一直玩到目标达成（`levelup` 就是升到 2 级）。这局录像是写脚本的主要依据：有哪些画面、按什么顺序、每个画面点哪里。一般 5～15 分钟。

```bash
npm run g -- demo foo levelup
```

它用新账号打开游戏，再在你的默认浏览器里打开一个录制页（`http://127.0.0.1:8130/`），录制页实时显示游戏画面。

- **在录制页上玩，不要直接点游戏窗口**：录制页上的点击、拖动、长按（按住超过 0.5 秒）、按键会转发给游戏并录下来；直接点游戏窗口录不到。转发约有 0.1 秒延迟，剧情、引导、菜单不受影响。
- 成功条件和跑局一样，只看平台上报。分步目标一步达成就自动进入下一步，下一步要刷新、换新号的由系统来做（录制页会提示稍等）；全部达成后默认**再录 5 秒**（`--grace 0` 关掉），可以把升级、奖励等弹窗点掉，这几秒的动作也会写进演示。
- 中途不想录了，点录制页的「结束录制」或在终端按 Ctrl+C；已经达成的步骤照样能用。
- 日文输入法打字（比如取名）还不支持，只转发普通按键；取名可以用游戏里的随机按钮。

每个动作存一帧，格式和 AI 跑的局一样，存到 `runs/foo/levelup/demos/<时间>-run/`：

- 按下那一刻看到的画面 `NNNN.png`，`NNNN.mark.png` 上标出了点的位置
- 动作（同一位置连点存成 `repeat`）、按下前停了多久、之后的画面变化、期间的上报
- `report.html` 可以逐步回看

程序从不删除演示局。

## 3. 写脚本

```bash
npm run g -- author foo levelup        # 模型照最新的演示写：读局 → 截模板 → 写规则，每段程序验收
```

需要 `ANTHROPIC_API_KEY`（或 `LLM_BACKEND=deepseek` + `DEEPSEEK_API_KEY`），每段默认上限 $5。没完成时产出留在 `autoscripts/foo/`，人看过（比如改了 plan.md、plan.json）后 `--from templates` 或 `--from rules` 接着做。
命令和实现见 [README.md](../README.md) 和 [auto-onboarding.md](auto-onboarding.md)。下面是手工写（在 Claude Code 里让 Claude 写）的做法，author 做的是同样的事。产出都在 `autoscripts/foo/`：

- `templates/`：画面模板，所有目标共用。从录像截图里截下的一小块（按钮、对话的 ∨、弹窗标题……）；`templates.json` 记阈值、搜索范围、点击位置、来源
- `levelup/script.ts`：规则表。每看一眼画面，从上往下找第一条对得上的规则做，都对不上就等一会儿，再交给 AI

做法：

1. **读局**：先 `npm run g -- template prepare runs/foo/levelup/demos/<时间>-run` 整理出时间线和缩略图拼图（在这一局的 `author/` 下），看拼图过一遍，需要时看原图。
   理出有哪些画面、什么顺序、哪里有循环或条件（"∨ 一直点到对话框消失"、"盲盒先关对话再翻 5 个"）、每个画面点哪里、哪些是人多做的操作，
   写成 `autoscripts/foo/levelup/plan.json`（格式见 [auto-onboarding.md](auto-onboarding.md)，样例 `autoscripts/hotd/levelup/plan.json`）
2. **截模板**：只框关键元素（按钮、标题），必要时用遮罩、多帧、多尺度。模板由 Claude 看图手工框，不按点击位置自动截（试过，很多不对）
   ```bash
   npm run g -- template grid <截图.png>                                          # 加坐标网格，读坐标
   npm run g -- template crop foo go <截图.png> 300 1040 150 95 --note "GO 按钮"   # 截模板（截图像素）
   npm run g -- template scan foo --expect autoscripts/foo/levelup/plan.json      # 按 plan 查漏认、错认，给出阈值能取的范围
   npm run g -- template find foo <截图.png>                                       # 一张图上每个模板的所有位置
   ```
   挑阈值的标准：该认出的帧都认出，不该认出的帧都认不出
3. **写规则**：认出就点的用 `tap("go", { name, at, when, then })` 一行写完；引导标识用 `tapGuide()`；带状态的逻辑用 `rule(名字, 模板, async ({ g, v, s, hit }) => …)`。加载画面要等，就写一条认加载模板、`g.sleep()` 的规则。写法见 `src/script/rules.ts`，例子见 `autoscripts/shinchan/levelup/script.ts`
4. **空跑**：把演示的帧按顺序喂给脚本，逐帧和人实际做的比（有 plan.json 就按它判：等价的点击区域、人多做的帧），对上率达标为止（暂定 90%）
   ```bash
   npm run g -- template dry foo levelup runs/foo/levelup/demos/<时间>-run
   ```

空跑时画面不会因为脚本的动作而变，所以只能看"每个画面认成什么、打算点哪里"，证明不了真能走通。真能不能走通要靠第 4 步。

## 4. 训练

```bash
npm run g -- train foo levelup                    # 跑一轮：3 局，找漏洞、修、检查，然后停下
npm run g -- train foo levelup --continue         # 看过报告，接着练下一轮
```

train 用当前的脚本并行跑几局新号（和 play 不同，训练局里脚本认不出的画面交给 AI 走一步），程序从局里找漏洞：

- 交给了 AI 的帧，以及 AI 在那里点了什么
- 命中了规则、画面几乎没变的（点歪了、阈值太松）
- 认得慢：模板最后认出来了，但前面几帧同一个画面上差一点没认出（呼吸的光环这类动画），那几帧被别的规则接住、点了没反应
- 一次都没用上的规则
- 脚本提前结束（走完了但没成功、出错）和整局失败

然后**每个漏洞一次新的对话**，只给它相关的脚本、那几帧截图、AI 当时的动作和这类漏洞的修法，让它补模板、加规则、调阈值或顺序；发现的游戏规律顺手写进 `games/foo.hints.md`。它不能改 plan、不能删共用模板。同一个洞上次没修好，会把上次改了什么、验收怎么说的一起给它。

认得慢的洞先由程序修：把漏认帧上最像的一块加成模板的 alts（最多 3 张），验收通过就不调用模型；没通过才还原、交给模型（它有 `add_alt` 工具）。漏认的帧也会存成用例（期望点在模板的框里）。

改完由程序验收：类型检查、能加载、`template dry` 在演示上对上的帧数**不能比修改前少**、有 `plan.json` 时 `template scan --expect` 的漏认错认**不能变多**。另外跑局里 AI 动手后画面确实变了的帧会存成用例（`cases/` + `cases.json`，期望是点击区域或“等着”）：修之前先用例复查，脚本已经接得住就跳过；修完要求**这个洞的用例通过、以前通过的用例不退步**。退步就自动整份还原（脚本、模板、hints），不会留下改坏的东西；没有任何脚本用到的模板会被清掉。

同一个洞累计失败 2 次就标成“修不好”交给人；没跑起来的局（没有 `run.json` / 0 步）会自动重跑一次，不算漏洞；“点了没反应”只统计同一条规则 3 次以上不动的；没用上的规则只写进报告、不修。

**默认手动**：一条命令跑一轮、修完就停。看 `runs/foo/levelup/train/<时间>/` 里的 `round-N/report.html`（和 play 一样的报告）、`holes.md`（这一轮找到的漏洞）、`fixes/`（每个漏洞的对话），觉得可以就 `--continue` 接着练。`--rounds 3` 才会自动连跑三轮。

参数：

| 参数 | 默认 | 作用 |
|---|---|---|
| `--runs 3` | 3 | 每轮跑几局（并行，最多 CPU 核数） |
| `--ok 3` | 3 | 连续几局成功且 0 次 AI 算练好 |
| `--rounds 1` | 1 | 这次调用连着跑几轮；默认一轮一停 |
| `--continue` | — | 接着这个目标最近一次训练，保留连续干净局数和花费 |
| `--session <目录>` | — | 接着指定的训练目录 |
| `--from <局目录>` | — | 不跑浏览器，直接分析已有的 `play/<时间>/` 或一局 `*-run` |
| `--no-fix` | — | 只找漏洞、不改文件（配合 `--from` 用来看现状） |
| `--max-cost 5` | 5 | 这次调用最多花多少（跑局 + 修） |
| `--max-fix-cost 2` | 2 | 修一条漏洞最多花多少 |
| `--max-fixes 5` | 5 | 每轮最多修几条漏洞；按 `AI 次数 ×3 + 点不动次数` 排序，同类画面自动合并（其余下一轮还会被找出来） |
| `--max-turns 30` | 30 | 修一条漏洞最多几轮对话；超时就停，验收过就留、不过就还原（避免一个洞吃 40 轮、占掉整轮时间）；连续 6 轮没有改动会提前停 |
| `--attempts 3` | 3 | 修一条漏洞没通过验收时，同时开几份独立的副本再修，谁先通过用谁的；1 就是不并行 |
| `--race` | 关 | 一上来就并行 `--attempts` 份，不先单独修一次（快，花费是几倍） |

练到连续 3 局不调用 AI，就可以进入第 5 步。还想手动看看：`npm run g -- play foo levelup`。

上线后游戏更新、脚本接不住，也可以用 `train --from` 直接分析最近一次 play 的局，不重新跑浏览器。

## 5. 跑局

```bash
npm run g -- play foo levelup                       # 跑 1 局，人看着验证
npm run g -- play foo levelup --runs 3 --publish    # 上线验证：结果写进 autoscripts/，作为上线证据
```

用自动脚本跑 N 局（默认 1，默认按 CPU 核数并行，`--parallel N` 改）：有脚本的目标不调用 AI，脚本接不住就停下、这一局算没成功（回去 train）；没有脚本的目标每一步问 AI。浏览器窗口开着，人看着走得对不对。每次都出汇总报告（结论 → 异常提示 → 每一步 → 每一局），局和报告在 `runs/foo/levelup/play/<时间>/`：

- N 局全部完成才算完成
- 有脚本的步骤，正常情况下 AI 调用是 0 次。调用了 AI，说明脚本漏了画面，或者游戏更新了，回到第 4 步修脚本
- 没有脚本的步骤全程用 AI，调用 AI 不算异常

跑法、判定、报告都一样，区别只在结果记到哪：

| 什么时候 | 怎么跑 | 结果记到哪 |
|---|---|---|
| 训练中、想看看 | `play` | 只留记录（`play/<时间>/`） |
| 上线前 | `play --runs 3 --publish` | 汇总另存到 `autoscripts/foo/levelup/verify.json`，随脚本提交，作为上线证据；局在 `sessions/<时间>-verify/`。上线要求 3/3 完成、没有异常 |
| 上线后 | 反复 `play` | 只留记录，不改 `autoscripts/`、`games/`。这就是线上回归：游戏会更新，脚本可能随之失效 |

通过后提交 `games/foo.yaml`、`games/foo.hints.md` 和 `autoscripts/foo/`（含各目标的 `verify.json`），这就是发布。`runs/` 不提交。

管理页面：「验证」列读提交的 `verify.json`；发布之后跑的 `play` 算线上回归，显示在「在跑」列，目标状态变成「线上正常」，失败或有异常时是「线上回归失败」「线上有异常」，回到第 4 步修脚本，再 `play --publish`、提交。

## 不在主流程里：从演示提炼提示

```bash
npm run g -- learn foo levelup
```

还没写脚本、要全程靠 AI 跑的目标（比如步骤很多的 `tracking`），可以先从演示里提炼提示，让 AI 少走弯路。一局 40 多个动作，用 DeepSeek 两三分钟、约 $0.1（shinchan 实测）：

1. **补标注**（每帧一次 AI 调用，6 帧同时标）：AI 看人按下那一刻的画面和之后的画面，补上界面名和类型、点的是什么、为什么、预期、实际发生了什么；动作用人做的。写回演示帧的 json，只加字段；中断了再跑会接着标
2. **核对、补充提示**（一次 AI 调用）：看补完标注的时间线，直接改 `games/foo.hints.md`，每处都带依据（演示的帧号）：
   - 第 1 步查来的「（未验证）」提示：演示证实了就去掉标记，加一行 `<!-- 人类演示证实… -->`；明显不符的改成注释停用；演示没涉及的不动
   - 新提示加在对应小节末尾，前面一行写「来源：人类演示…」

学过的演示在 `run.json` 里记 `learned`，不重复学；`--force` 从头重来（会再提一遍提示，先 `git checkout games/foo.hints.md` 撤掉上次加的）。`demo --learn` 录完直接接着学。

提示是 AI 从一局演示里提炼的，可能把偶然现象写成了规律（shinchan 就有一条「建最便宜的就能升级」），看 `git diff games/foo.hints.md`，不对的直接删改。人自己想补的也写在这里：

- 每条一行 `- `，只写这款游戏特有的内容；放在 `## 通用`（所有目标）、`## levelup`（只对这个目标）或 `## tracking / switch-server`（只对这一步）小节下
- 不以「- 」开头的文字（包括 `<!-- -->` 注释）只给人看，不会交给 AI；来源写在这种行里

| 类别 | 例子 |
|---|---|
| 画面上哪些不是游戏 | 右侧「GM / key / 日志…」是 stg 调试菜单，不要点 |
| 操作成功是什么样 | 点「募集」后中间弹出「成功」、银币减少，就是点中了；画面变化小不代表没点中 |
| 目标靠什么达成 | 玩家经验来自哪里、玩家等级显示在哪里（不要和设施、角色的等级混淆） |
| 引导结束后做什么 | 引导手指消失后，下一步从哪个入口继续 |
| 必须先做的事 | 某个入口要 Lv.2 才开放，不要提前去点 |

## 常见问题

- **支付步骤**：这一步写 `allowPay: true`（不按 `blockKeywords` 拦截），在 stg 的支付面板里选 TestPay 付款；hotd 已启用，其他游戏还注释着。
- **每局位置都不同的步骤**（切服、取名）：在脚本里用模板找到位置再点，或者那一步写 `g.ai()` 交给 AI。
- **想改 `src/` 来适配这款游戏**：先考虑改成对所有 G123 游戏通用的逻辑，或者新增 yaml 字段。游戏之间的差异只放在 yaml、hints 和自动脚本里。
- **改了 `src/config.ts` 的 schema**：运行 `npm run schema` 重新生成 `games/schema.json`。
