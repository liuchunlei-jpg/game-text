/**
 * hotd 升到 2 级的游戏脚本（规则表，写法见 src/script/rules.ts），模板在 autoscripts/hotd/templates/。
 *
 * 依据：人类演示 demos/20261211-140412-run、play/20261211-141018 两局（Claude 看截图整理，2026-12-11）。
 *
 * 流程（新号）：St.1 故事信笺 →「閉じる」→ 进战斗 St.1-廃校1，出两句对话 → 战斗自动打，
 *   中途反复弹「スキル選択」三选一（点哪张都行）→ 打一阵后点左上 ⏸ →「一時停止中」面板点「戦闘終了」
 *   → 结算时上报 g_levelup（演示里直接到 3 级）。
 * 战斗里的 Lv 是局内等级，不是玩家等级。
 *
 * 对话气泡的位置不固定，▼ 可能在画面外（演示 #2 气泡靠右被切掉），所以认"变暗的 ⏸"（出对话时战斗暂停），
 * 点画面中间：两种位置的气泡都盖着这里。
 */
import { script, tap, rule } from "../../../src/script/rules.js";

/** 「スキル選択」点中间那张卡（截图像素） */
const SKILL_CARD = { x: 376, y: 800 };
/** 对话：点画面中间 */
const DIALOG_TAP = { x: 376, y: 610 };
/** 选过几次技能后结束战斗（演示选了 8 次、打了 2 分半才结束） */
const QUIT_AFTER_SKILLS = 8;

const state = {
  /** 选了几次技能 */
  skills: 0,
};
type S = typeof state;

export default script<S>({
  state,
  rules: [
    // 开游戏的加载画面：进度条会停在某个百分比好几秒，不是卡住
    rule("加载中", "loading", async ({ g }) => g.sleep(1500)),
    tap("close-story", { name: "閉じる" }),
    tap("skill-select", { name: "スキル選択", at: SKILL_CARD, then: (s) => s.skills++ }),
    tap("dialog-next", { name: "对话 ▼" }),
    tap("pause-dim", { name: "对话", at: DIALOG_TAP }),
    tap("end-battle", { name: "戦闘終了" }),

    // 战斗中：打够了就暂停（下一圈点「戦闘終了」），没打够就等
    tap("pause", { name: "暂停", when: (s) => s.skills >= QUIT_AFTER_SKILLS }),
    rule("战斗中", "pause", async ({ g }) => g.sleep(1500)),

    // 都认不出（加载、结算画面）：画面在动就等，静止太久交给 AI
  ],
});
