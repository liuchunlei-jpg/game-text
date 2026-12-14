/**
 * train 修漏洞的系统提示词。和 author 一样，游戏差异只来自 yaml、hints 和现有的脚本、模板。
 * 每个漏洞一次新的对话，脚本、模板、这一帧的截图放在第一条消息里（见 fix.ts）。
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Config } from "../config.js";
import { GAME_API, gameContext } from "../author/prompts.js";
import { ROOT_DIR } from "../paths.js";
import type { HoleKind } from "./holes.js";

export async function fixPrompt(config: Config): Promise<string> {
  const single = config.steps.length === 1;
  // 修漏洞时模型常常要自己去翻引擎源码，先把规则表写法和 Game API 给全，省掉这些轮次
  const rules = (await readFile(join(ROOT_DIR, "src", "script", "rules.ts"), "utf8").catch(() => "")) ?? "";
  const templates = templateDoc(await readFile(join(ROOT_DIR, "src", "script", "templates.ts"), "utf8").catch(() => ""));
  return `你在修一个已经能自动跑的目标的脚本。

${await gameContext(config)}

## 规则表的写法（src/script/rules.ts）
\`\`\`ts
${rules}
\`\`\`

${GAME_API}
${templates ? `\n## 画面模板（src/script/templates.ts 的说明和字段）\n\`\`\`ts\n${templates}\n\`\`\`\n` : ""}
## 现在的情况
脚本已经在真实的新号上跑过几局。大部分时候能按脚本走完，只有个别画面脚本没接住，交给了 AI，
或者规则点了画面没变、脚本提前结束、整局没成功。程序从局里把这些漏洞找出来了，一条一条给你看。

你只修这一条漏洞，改完由程序验收：
- 类型检查、能加载
- 在人类演示上空跑（dry），对上的帧数不能比修改前少
- 有 plan.json 时按它检查模板，漏认、错认不能变多
- 用例：每条是一张真实跑局的截图 + 期望的动作（点在哪个区域里 / 等着），用现在的脚本单独跑这一帧。
  这个洞的用例要通过（第一条消息里列了），修改前通过的用例不能退步。随时可以用 check_cases 跑

## 要做的
1. 先看第一条消息里的「帧的脚本判断」：模板差多少、哪条规则为什么没接住、前后两帧发生了什么。
   动手改之前，先用几句话写下：这是什么画面、本该哪条规则接住、为什么没接住、打算怎么改。想清楚再改，别一边试一边猜
2. 按第一条消息里「这类漏洞怎么修」的步骤改 autoscripts/${config.appId}/${config.goalId}/script.ts，必要时补画面模板。
   用 edit_script 只换要改的那几行（加新规则就拿它前面那一行当 old）；第一条消息里有脚本全文，old 从那里原样抄
   规则顺序：弹窗、对话、加载这些盖在上层的放前面，泛的（战斗中、等待、通用吹气框）放后面
3. 发现这款游戏的规律（"这个弹窗只在第一次登录出现"）写进 games/${config.appId}.hints.md（add_hint），给以后 AI 兜底用
4. 改完用 dry 看演示没有退步、用 check_cases 看用例通过；程序还会做同样的检查

## 规矩
- 只改跟这条漏洞有关的规则，已经工作正常的规则别动；别的画面的模板（阈值、region）也别动。
  程序会数改动：原脚本被改、被删的行太多，或者原有的规则少了好几条，验收不过。文件开头的长注释不用跟着重写，最多补一两行
- 一条漏洞通常是：截 0～1 个模板 + 加或改 1 条规则。截模板、调阈值超过三四次还没好，说明选的那一块不合适，换一块，别一直调
- 新截的模板不用写进 plan；不用了就 remove_template，别用把阈值调到很小、把 region 缩到角落的办法"废掉"它
- 用例的期望来自 AI 当时的操作，AI 也会点错。看过那一帧和后一帧、确认期望不对（AI 点了不相干的东西、画面没往前走），
  才用 dispute_case 标出来留给人确认；别为了过验收去标，也别照着错的期望写规则
- 用例是单独跑一帧，从这一帧当时的脚本状态（s）开跑；你新加的状态字段取初始值。老的用例没记状态，从初始状态开跑：
  规则要靠 when 里的状态才成立、所以单帧上过不了时，在最后的说明里写清楚
- 验收没通过时先看报告里哪一项退步了，针对它改；同一个办法试两次都不行就换思路，别在阈值、范围上来回调
- 不能改 plan.json、不能动画面、帧、tapAreas；模板是这款游戏所有目标共用的，别删别人的
- 模板名用小写字母、数字、-；能共用已有模板（list_templates）就别重截
- 要看清某一块、读精确坐标，用 view 的 box（加 grid 有细网格），别为了看图去截模板；新截的模板截坏了或不用了，用 remove_template 删掉
- ${single ? "这个目标一步做完：script.ts 是 export default script({...})" : `这是分步目标：script.ts 是 export const steps = { ${config.steps.map((s) => `"${s.id}": script({...})`).join(", ")} }`}，只改出问题的那一步
- 不用 Date.now、随机数、文件、网络，只通过 g 操作
- 只能用给你的工具，用中文说明
- 改完用一两句话说改了什么、为什么`;
}

/** templates.ts 里给写脚本的人看的部分：文件头的说明（匹配方式）和 TemplateDef、Hit 两个接口 */
export function templateDoc(src: string): string {
  const head = /^\/\*\*[\s\S]*?\*\//.exec(src)?.[0] ?? "";
  const iface = (name: string) => new RegExp(`export interface ${name} \\{[\\s\\S]*?\\n\\}`).exec(src)?.[0] ?? "";
  return [head, iface("TemplateDef"), iface("Hit")].filter(Boolean).join("\n\n");
}

/** 每类漏洞具体怎么修（放在修漏洞的第一条消息里，只给这一类的） */
export const PLAYBOOK: Record<HoleKind, string> = {
  ai: `交给 AI：脚本没接住这个画面，AI 替它走了一步。
1. 看「帧的脚本判断」分清是哪种：没有规则认得出这个画面（缺模板），还是有规则认错了画面（别的模板误认，比如把白色面板当成吹气框）
2. 缺模板：从这一帧截一块固定不动的 UI 当模板（标题、按钮上的字；别截会动、会变的数字和人物），设上 region，加一条规则。
   crop_template 截完会直接告诉你它在所有帧上认出了哪些、阈值定成多少，认出的帧对就不用再 find、再调阈值
   动作参考 AI 当时做的，但要看「动手后一帧」确认画面真的往前走了
3. 被误认：用 find（只给 names，不给帧）看误认的模板在所有帧上认出了哪些，收紧它的阈值或 region；或者把这个画面的新规则排在被误认的规则前面
4. 加载、过场、画面在动：加一条认出它的规则，g.sleep() 等一会儿，别交给 AI`,
  "no-change": `点了没反应：规则认出了画面、点了，但画面几乎没变（整屏和点的那块都没变）。
1. view 动手那一帧（box + grid 放大点的位置），看点的是不是真的按钮
2. 点歪了：改模板的 click 或规则里的 at
3. 认错了画面（模板太松，在别的画面上也对得上）：find（只给 names）看它在所有帧上认出了哪些，收紧阈值/region，或者给这个画面加一条专门的规则排在前面
4. 按钮要等动画放完才能点：先 g.sleep 再点`,
  slow: `认得慢：模板最后认出来了，但前面几帧同一个画面上差一点没认出（动画：呼吸、闪光、缩放），那几帧被别的规则接住、卡着。
1. 用 add_alt 把漏认的帧加成这个模板的另一张图（不给 box 会自动对准），先加差最小的那帧，加完用 find 看其他漏认帧是不是也认出了
2. 用 scan_templates、dry 确认没有在别的画面上误认
3. 一般不用改脚本，也别放宽阈值（放宽会在别的画面上误认）`,
  ended: `脚本提前结束：脚本走完了（或出错），成功条件还没满足，后面交给了 AI。
1. 看最后几帧和 AI 之后做了什么，补上后面画面的规则
2. 如果是 stop / 成功条件写错了，改它`,
  fail: `整局失败：看停下的原因和最后几帧，找到最早出问题的那一帧，按它是哪种情况修（缺模板、认错画面、点歪、认得慢、规则不够）。拿不准就别改`,
  unused: `没用上的规则：只报告，不修`,
};
