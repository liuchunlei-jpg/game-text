/**
 * train 修漏洞的系统提示词。和 author 一样，游戏差异只来自 yaml、hints 和现有的脚本、模板。
 * 每个漏洞一次新的对话，脚本、模板、这一帧的截图放在第一条消息里（见 fix.ts）。
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Config } from "../config.js";
import { GAME_API, gameContext } from "../author/prompts.js";
import { ROOT_DIR } from "../paths.js";

export async function fixPrompt(config: Config): Promise<string> {
  const single = config.steps.length === 1;
  // 修漏洞时模型常常要自己去翻引擎源码，先把规则表写法和 Game API 给全，省掉这些轮次
  const rules = (await readFile(join(ROOT_DIR, "src", "script", "rules.ts"), "utf8").catch(() => "")) ?? "";
  return `你在修一个已经能自动跑的目标的脚本。

${await gameContext(config)}

## 规则表的写法（src/script/rules.ts）
\`\`\`ts
${rules}
\`\`\`

${GAME_API}

## 现在的情况
脚本已经在真实的新号上跑过几局。大部分时候能按脚本走完，只有个别画面脚本没接住，交给了 AI，
或者规则点了画面没变、脚本提前结束、整局没成功。程序从局里把这些漏洞找出来了，一条一条给你看。

你只修这一条漏洞，改完由程序验收：
- 类型检查、能加载
- 在人类演示上空跑（dry），对上的帧数不能比修改前少
- 有 plan.json 时按它检查模板，漏认、错认不能变多

## 要做的
1. 先看第一条消息里的「帧的脚本判断」：模板差多少、哪条规则为什么没接住、前后两帧发生了什么
2. 改 autoscripts/${config.appId}/${config.goalId}/script.ts（write_script 整份覆盖），必要时补画面模板：
   - 演示里没有的弹窗、公告、加载画面：截一块固定的 UI 当模板，加一条规则
   - 加载时间不同、画面在动：加一条认出加载/过场的规则，g.sleep() 等一会儿，别交给 AI
   - 点了没反应：用 find 看模板认出的位置对不对，调阈值（set_template）或换一条规则
   - 脚本提前结束：补后面的规则
   - 规则顺序：弹窗、对话、加载这些盖在上层的放前面，泛的（战斗中、等待）放后面
3. 发现这款游戏的规律（"这个弹窗只在第一次登录出现"）写进 games/${config.appId}.hints.md（add_hint），给以后 AI 兜底用
4. 改完用 dry 看演示没有退步；程序还会做同样的检查

## 规矩
- 只改跟这条漏洞有关的规则，已经工作正常的规则别动
- 不能改 plan.json、不能动画面、帧、tapAreas；模板是这款游戏所有目标共用的，别删别人的
- 模板名用小写字母、数字、-；能共用已有模板（list_templates）就别重截
- ${single ? "这个目标一步做完：script.ts 是 export default script({...})" : `这是分步目标：script.ts 是 export const steps = { ${config.steps.map((s) => `"${s.id}": script({...})`).join(", ")} }`}，只改出问题的那一步
- 不用 Date.now、随机数、文件、网络，只通过 g 操作
- 只能用给你的工具，用中文说明
- 改完用一两句话说改了什么、为什么`;
}
