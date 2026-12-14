/**
 * author 三段的提示词。所有游戏通用：游戏差异只来自 yaml、hints、演示和别的游戏的例子。
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Config } from "../config.js";
import { AUTOSCRIPTS_DIR, ROOT_DIR } from "../paths.js";

const exists = (p: string) => readFile(p, "utf8").catch(() => null);

/** yaml 开头的注释（游戏名、玩法类型） */
async function gameIntro(app: string): Promise<string> {
  const yaml = (await exists(join(ROOT_DIR, "games", `${app}.yaml`))) ?? "";
  return yaml
    .split("\n")
    .filter((l) => l.startsWith("# ") && !l.includes("yaml-language-server"))
    .map((l) => l.slice(2))
    .join("\n");
}

/** 游戏、目标、成功条件、提示：三段共用 */
export async function gameContext(config: Config): Promise<string> {
  const v = config.browser.viewport;
  const s = config.browser.scale;
  const single = config.steps.length === 1;
  const steps = single
    ? `成功条件（平台上报）：${JSON.stringify(config.steps[0].success)}`
    : `分步目标，一局里按顺序做完这些步（每步的 id 就是脚本 steps 的 key）：\n${config.steps
        .map((st) => `- ${st.id}「${st.name}」：${st.text}；成功条件 ${JSON.stringify(st.success)}${st.act === false ? "（这一步不操作，只等上报）" : ""}`)
        .join("\n")}`;
  return `## 游戏
appId：${config.appId}
${await gameIntro(config.appId)}
截图 ${v.width * s}×${v.height * s} 像素（${config.browser.orientation === "landscape" ? "横屏" : "竖屏"}），所有坐标都是截图像素，原点在左上角。

## 目标 ${config.goalId}「${config.goalName}」
${config.goalText || config.goal}
${steps}
成功只看平台上报：达成时程序自动停下，脚本不用自己判断。

## 这款游戏的提示（games/${config.appId}.hints.md，人写的或从资料查的，"（未验证）"的不一定对）
${config.baseHints || "（没有）"}`;
}

/** 别的游戏的例子：script.ts、plan.json（排除自己这款，免得照抄答案） */
async function examples(app: string, file: "script.ts" | "plan.json", max: number): Promise<{ path: string; text: string }[]> {
  const out: { path: string; text: string }[] = [];
  for (const a of (await readdir(AUTOSCRIPTS_DIR).catch(() => [])).sort()) {
    if (a === app) continue;
    for (const g of (await readdir(join(AUTOSCRIPTS_DIR, a)).catch(() => [])).sort()) {
      const t = await exists(join(AUTOSCRIPTS_DIR, a, g, file));
      if (t) out.push({ path: `autoscripts/${a}/${g}/${file}`, text: t });
    }
  }
  return out.sort((x, y) => x.text.length - y.text.length).slice(0, max);
}

const PIPELINE = `你在给一款 G123 网页游戏写"自动脚本"：跑局时程序看截图、按规则点击，把一个目标从新账号自动跑到达成，只在脚本认不出画面时才问 AI。
自动脚本分三段写，每段由程序验收：
1. 读局：看一局人类演示，理出画面和流程 → plan.md、plan.json
2. 截模板：给每个画面截能认出它的画面模板 → templates/
3. 写规则：按 plan 写规则表 → script.ts，在演示上空跑，和人做的对得上

演示录像：每一帧是人做动作的那一刻的截图（帧号 0001、0002…），动作记在 timeline.md 里（"之后变化"是动作后画面变了多少）。
拼图 sheet-NN 每张 12 帧，红圈是点击位置。先看拼图过一遍，需要细看哪一帧再看原图；读坐标用 view 的 grid。

只能用给你的工具。用中文写说明。`;

const PLAN_FORMAT = `plan.json 的字段：
- screens：画面列表。每个画面：
  - name：画面名（中文或游戏里的日文，简短，不重名）
  - frames：属于这个画面的帧号
  - what：怎么认出这个画面（画面上有什么固定的东西：标题字、按钮、图标的位置）
  - do：脚本在这个画面上该做什么
  - tapAreas：[[x, y, 宽, 高], …]，点这些区域里任何位置效果都一样时写（比如"三张技能卡点哪张都行"、"对话框点哪里都行"）；不写就要求和人点的位置差不多
  - wait：true 表示这个画面不用点、等着就行（比如自动战斗中）
- optional：[{ frames, why }]，人多做的操作，脚本不用跟：探索、误点、可做可不做的（倍速、看一眼又关掉的面板）
- 程序检查：每个有动作的帧，要么归到且只归到一个画面，要么在 optional 里`;

export async function planPrompt(config: Config): Promise<string> {
  const ex = await examples(config.appId, "plan.json", 1);
  return `${PIPELINE}

现在是第 1 段：读局。

${await gameContext(config)}

## 要做的
看完整局演示，用 write_plan 写 plan.md 和 plan.json。

画面怎么分：按"脚本要不同处理"来分。看起来一样、做法一样的帧归一个画面（比如反复出现的技能选择）；看起来像、做法不同的要分开，在 what 里写清楚靠什么区分。
只出现一次的引导、剧情也算画面。人在等着就行的画面上点了（比如战斗中点了倍速），那一帧放 optional，或者这个画面写 wait。

plan.md 给人看，写：
- 整体流程：先后顺序、哪里循环（"对话 ∨ 一直点到对话框消失"）、哪里有条件或次数（"技能选够 8 次再结束战斗"）、目标在哪一步达成
- 每个画面：怎么认、做什么
- 脚本要记的状态（计数、阶段）
- 拿不准的地方（演示只有一局，哪些可能每局不一样）

${PLAN_FORMAT}
这一段不写 templates、maybe（第 2 段截模板时填）。
${ex.length ? `\n## 例子（别的游戏，${ex[0].path}，已经填了第 2 段的 templates）\n\`\`\`json\n${ex[0].text}\`\`\`\n` : ""}
写完程序会检查帧有没有都归好；通过后用一两句话说一下整理出的流程就结束。`;
}

/** split：按画面拆开，一个对话只截一个画面的模板（src/author/split.ts） */
export async function templatesPrompt(config: Config, split = false): Promise<string> {
  const todo = split
    ? `这一段按画面拆开了：每个画面一个对话，同时进行。**你只负责第一条消息里指定的那一个画面**，给它截 1～2 个能认出它的模板
（这个画面每一帧都看得到、别的画面的帧上认不出）。等着就行（wait）的画面也要有模板，脚本才知道"现在该等"。
模板库是所有对话共用的：别的对话截的模板不能改、不能删；它正好也能认出你的画面时可以直接用（set_screen_templates 写进你的画面）。
你截的东西别的画面上也有（比如通用的对话箭头）：在 crop_template 的 screens（那个画面每帧都有）或 maybe（有时有）里写上那个画面。`
    : `给 plan 里每个画面截能认出它的模板，用 set_screen_templates 写进 plan：
- templates：这个画面每一帧都看得到的模板（应该认出；别的画面的帧上不应该认出）
- maybe：这个画面有时看得到、有时看不到的
等着就行（wait）的画面也要有模板，脚本才知道"现在该等"。一个模板可以用在好几个画面；已有的模板（list_templates）合适就直接用。`;
  const how = split
    ? `做法：第一条消息里已经有这个画面的图（加了网格），多半还有程序算好的候选框（编号图）：有合适的候选就直接 crop_template 写 candidate 编号，不用自己读坐标。
要点的位置不是模板中心时写 clickAt（截图上的绝对坐标，从网格图上读）。
候选都不合适才自己截：要把框的边读准、或者比较几帧上同一块变没变，用 view 的 box 放大看，别为了看图去截模板
→ crop_template（screens 不写就是你的画面）。
程序截完会自动在演示的所有帧上量一遍、定好阈值、写进 plan，并把结果和截下的图一起返回：
- 「✓ 分得开」：这个模板就好了，不用再 find、set_template、scan_expect，直接结束
- 「✗ 分不开」：按返回的说明看那几帧，换一块重截（同名覆盖），或者改 screens / maybe`
    : `做法：view 加 grid 读坐标（要把框的边读准、或者比较几帧上同一块变没变，用 view 的 box 放大看，别为了看图去截模板）
→ crop_template（带上 screens：这个模板在哪些画面每帧都看得到）。
程序截完会自动在演示的所有帧上量一遍、定好阈值、写进 plan，并把结果和截下的图一起返回：
- 「✓ 分得开」：这个模板就好了，不用再 find、set_template、scan_expect
- 「✗ 分不开」：按返回的说明看那几帧，换一块重截，或者改 screens / maybe
一次请求里同时截好几个画面的模板（几个 crop_template 一起调），别一个一个来。全部画面都有模板后跑一次 scan_expect 确认。`;
  return `${PIPELINE}

现在是第 2 段：截模板。plan.md、plan.json 已经写好（第 1 段）。

${await gameContext(config)}

## 画面模板
模板是从演示截图上截下的一小块。跑局时用 OpenCV 模板匹配在截图上找它：像素差 = 每个像素每个通道的均方根差（0～255），不超过阈值（默认 20）算找到。
脚本靠模板认出"现在是哪个画面"，并且常常直接点模板的位置。

## 要做的
${todo}

好模板：
- 截画面上固定不变的 UI：标题字、按钮、图标、面板的边角。不截人物、背景、会变的数字和文字、动画、半透明的东西
- 大小适中，大约 40～250 像素见方；能区分画面就行，不用截整个面板
- 两个画面只差一点（比如同一个按钮亮着和变暗），就截那个不同的地方
- 位置固定的设 region（搜索范围，比模板大一圈），又快又不容易错认
- 要点的位置不是模板中心时设 click（相对模板左上角）

${how}
不要改 plan 的其他部分（画面、帧、tapAreas、wait），模板名用小写字母、数字、-，note 写是什么。

${
  split
    ? "做完程序会检查你的画面有模板、它的模板在演示上没有漏认错认；通过后用一句话说截了什么就结束。别去管别的画面。"
    : "做完程序会用 scan_expect 检查每个画面都有模板、没有漏认错认；通过后用一两句话说一下截了哪些模板就结束。"
}`;
}

/** Game 的 API（脚本能用的），给第 3 段 */
export const GAME_API = `脚本只拿到一个 g（Game），通过它看画面和操作，拿不到网页、不能读写文件：
- g.look(): Promise<View>  等画面稳定后看一眼（规则表每一圈自动调用）
- g.peek(): Promise<View>  立即看一眼（不等稳定）
- v.find(name) / v.has(name) / v.which(...names) / v.findAll(name)  在这一眼上找模板；命中 Hit { name, x, y, w, h, cx, cy, diff }（cx/cy 是要点的位置）
- v.guide()  找引导标识（新手引导的手指等，autoscripts/<appId>/guides/），命中有 x, y
- g.tap(目标, 标签)  点击：目标可以是 Hit、引导命中、{x, y}（截图像素）或模板名
- g.drag(from, to, 标签)  拖动
- g.waitFor(name 或 [names], 超时毫秒)  等某个模板出现，超时返回 null
- g.sleep(毫秒)  等一会儿
- g.unknown(v)  认不出时调用：画面在动就等，静止 6 秒交给 AI 做一步
- g.ai(原因)  交给 AI 做一步
- g.level  上报的等级（还没收到是 null）
- g.count(key) 计数加一并返回；g.log(文字)
成功条件满足、到上限时 g 的任何操作都会抛出 ScriptStop，脚本不用自己判断。`;

export async function rulesPrompt(config: Config, pass: number): Promise<string> {
  const rules = (await exists(join(ROOT_DIR, "src", "script", "rules.ts"))) ?? "";
  const ex = await examples(config.appId, "script.ts", 2);
  const single = config.steps.length === 1;
  const hasGuides = (await exists(join(AUTOSCRIPTS_DIR, config.appId, "guides", "guides.json"))) !== null;
  return `${PIPELINE}

现在是第 3 段：写规则。plan 和模板已经好了（第 1、2 段）。

${await gameContext(config)}

## 规则表的写法（src/script/rules.ts）
\`\`\`ts
${rules}
\`\`\`

${GAME_API}

## 要做的
按 plan 写 autoscripts/${config.appId}/${config.goalId}/script.ts（第一次用 write_script 写整份，之后小改用 edit_script 只换要改的那几行），用 dry 在演示上空跑，改到对上率 ≥ ${Math.round(pass * 100)}%。
- ${single ? "这个目标只有一步：export default script({...})" : `分步目标：export const steps = { ${config.steps.map((s) => `"${s.id}": script({...})`).join(", ")} }`}
- 脚本不写 import：script、tap、tapGuide、rule 和类型 Hit 是内置的，直接用。只能用这些内置的、Math、规则里拿到的 g / v / s / hit，和文件里自己用 const 声明的常量、箭头函数；不能用 function、class、new、this、while / for 循环、try / throw、正则，也不能用别的全局（Date、console、JSON、process、fetch……）。写了不允许的东西加载时会报错并指出行号
- 规则从上往下，先对上的先做：更具体的、盖在上层的（弹窗、对话）放前面，泛的（战斗中、等待）放后面
- 每个画面照 plan 的 do 做；有 tapAreas 的画面点区域里一个固定的点（tap 的 at）；wait 的画面写一条认出就 g.sleep(1500) 的规则
- 有次数、顺序、阶段的用 state 计数（tap 的 when、then，或者 rule 里改 s）
- 加载、过场：认得出就 sleep；认不出的交给规则表的兜底（g.unknown）
- ${hasGuides ? "这款游戏有引导标识（guides/），新手引导的手指可以用 tapGuide()" : "这款游戏没有引导标识（guides/），不用 tapGuide()"}
- 只用已有的模板（list_templates），不能截新模板、不能改 plan；确实缺模板就在最后的回复里说明
- 不用随机数、文件、网络，只通过 g 操作
- 文件开头写注释：依据哪一局演示、流程概述、关键的判断（参考例子）

dry 的说明：画面不会因为脚本的动作而变，所以只看每个画面脚本认成什么、打算做什么。脚本做了动作或交给 AI 就换下一帧；
看过一帧没动手又来看就算"脚本没点"；g.peek / g.waitFor 轮询不换帧，时间按 g.sleep 累计。
${ex.map((e) => `\n## 例子：${e.path}\n\`\`\`ts\n${e.text}\`\`\``).join("\n")}

做完程序会检查类型、空跑对上率；通过后用一两句话说一下规则表的思路就结束。`;
}
