/**
 * hotd 升到 2 级的游戏脚本。写法见 src/script/rules.ts，模板在 autoscripts/hotd/templates/。
 *
 * 依据：人类演示 runs/hotd/levelup/demos/20261211-163157-run（13 帧，账号 Lv.1→2，帧 0013 平台上报 g_levelup），
 * 以及 20261211-163658-1-run / -163703-2-run / -163708-3-run 的帧 0001（启动加载画面）、
 * 20261211-164501-2-run 的帧 0018、20261211-164506-3-run 的帧 0018-0021、20261211-164456-1-run 的帧 0018
 * （自己弹出的「一時停止中／ダメージ」暂停面板）。
 *
 * 流程：
 *   0) 启动加载画面（新局帧 0001）：标题主视觉 + 黄色进度条 + 「脱出通路を解析中…」，百分比会变，
 *      画面静止几秒也算正常，只要等，不点任何东西。
 *   1) 序章羊皮纸剧情满屏盖住（演示帧 0001）：点正下方的红色「閉じる」→ 进入第 1 关，只出现一次。
 *   2) 第 1 关竖屏塔防，自动攻击，玩家只处理三件事：
 *      - 暂停面板「一時停止中／ダメージ」（局内自己弹出来，盖住整屏，164456/164501/164506 每局都出现过一次）：
 *        先点右上 × 关闭回战斗。× 和「戦闘継続」都用模板认位置再点（固定坐标偏几像素就点不动：
 *        164456-1-run 帧 0018 就是脚本认不出/点不动才交给 AI 的，AI 点「戦闘継続」(516,1171) 才关掉）；
 *        模板没认出来时才退回固定坐标，× 正中 → × 偏下 → 橙色「戦闘継続」，轮换着试，面板关掉后计数从头开始。
 *      - 战斗中的剧情对话（帧 0002、0003）：战斗 HUD 上叠黑边白底对话框 + 立绘，点对话框推进，直到对话框消失。
 *      - スキル選択（帧 0004-0007、0010、0011，共 6 次；164456-1-run 里连弹了十几次）：局内升级三选一，
 *        点三张卡任意一张即可，出现就点，不限次数。
 *   3) 纯战斗画面（帧 0008、0012）：什么都不点，等着（人类点左上暂停看伤害统计只是可选操作，脚本不跟）。
 *
 * 关键判断：
 *   - 认画面靠模板，点固定位置：模板截的都是"标志物"（信件左上角、空地板、「スキル選択」标题条、暂停面板「ダメージ」标题条
 *     或面板上方的「一時停止中」），命中的坐标不是按钮本身，所以用 tap 的 at 点真正的可点处。
 *   - 优先级：加载 → 暂停面板 → 序章 → 对话 → スキル選択 → 战斗等待。暂停面板盖住整个战斗画面（battle-bg、
 *     dialogue-floor 在它下面都认不出），所以它排在战斗类规则前面，先点 × 清掉。
 *   - 暂停面板认出两个标志：黑色标题条上的「ダメージ」（pause-damage-panel，面板换 tab 时可能变）和上方的
 *     「一時停止中」（pause-title，任何 tab 都在）任一命中就处理，搜索范围都锁在头条带，不会和战斗/技能画面混淆。
 *   - 关闭按钮本身也有模板：pause-close（面板右上 ×，中心 685,267）和 pause-continue（底部橙色「戦闘継続」，
 *     中心 515,1171）。三局实测这两个模板在暂停面板上都稳定命中（差 <7），在战斗/スキル選択画面上认不出，所以先认再点，
 *     认不出才退回固定坐标。
 *   - 加载模板截的是进度条下方不动的「脱出通路を解析中…」文字（百分比在上方，会变），搜索范围固定在底部，
 *     不会和战斗/序章画面混淆。
 *   - 局内等级（St.1 里显示 Lv.5/Lv.7）不是账号等级，脚本不用它判断，达成由平台上报、程序自动停。
 */
// 不写 import：script、tap、rule、tapGuide 是内置的（见 src/script/source.ts、autoscripts/env.d.ts）

/** 序章信件正下方的红色「閉じる」（plan 的 tapArea [250,1100,260,100] 中心附近） */
const PROLOGUE_CLOSE = { x: 375, y: 1150 };
/** 战斗对话：对话框在右半边（帧 0002）或左半边（帧 0003）都覆盖到的位置 */
const DIALOGUE_TAP = { x: 394, y: 656 };
/** スキル選択：中间那张卡（三张卡任意一张都行，选固定的中间卡避免误触底部「＜奴ら＞を確認」） */
const SKILL_CARD = { x: 375, y: 620 };
/** 暂停面板右上 × 的固定坐标（模板 pause-close 没认出来时用）：正中、偏下各一个 */
const PAUSE_X_FALLBACK = [
  { x: 685, y: 267 },
  { x: 690, y: 276 },
];
/** 暂停面板底部橙色「戦闘継続」的固定坐标（模板 pause-continue 没认出来时用，AI 实测这个位置能关掉面板） */
const PAUSE_CONTINUE_FALLBACK = { x: 515, y: 1171 };
/** 点完暂停面板后等一会儿，让它做完关闭动画，避免同一帧反复点 */
const PAUSE_SETTLE_MS = 600;
/** 战斗进行中等待的时长 */
const BATTLE_WAIT_MS = 1500;
/** 加载画面等待的时长（进度条走到 100% 一般只要几秒） */
const LOADING_WAIT_MS = 3000;

const state = {
  /** 序章点过「閉じる」了（只出现一次） */
  prologueClosed: false,
  /** 战斗对话点了几次（只做统计） */
  dialogs: 0,
  /** スキル選択点了几次（只做统计，不设上限：局内每次升级都会弹） */
  skillPicks: 0,
  /** 加载画面等了几次（只做统计） */
  loadingWaits: 0,
  /** 暂停面板关了几次（同时用来轮换关闭位置） */
  pauseCloses: 0,
};
type S = typeof state;

export default script<S>({
  state,
  rules: [
    // 0) 启动加载画面：进度条 + 「脱出通路を解析中…」，没有按钮，等就行（别交给 AI）
    rule("加载中 等待", "loading-text", async ({ g, s }) => {
      s.loadingWaits++;
      await g.sleep(LOADING_WAIT_MS);
    }),

    // 1) 自己弹出的暂停面板「一時停止中／ダメージ」：盖在战斗 HUD 上（偶尔叠在スキル選択上）。
    //    先认模板点右上 ×（认不出再退回固定坐标），第一次没关掉就换下一个位置，最后才点橙色「戦闘継続」
    rule("暂停面板 关闭", ["pause-damage-panel", "pause-title"], async ({ g, v, s }) => {
      const attempt = s.pauseCloses % 3;
      s.pauseCloses++;
      if (attempt === 2) {
        const btn = await v.find("pause-continue");
        await g.tap(btn ?? PAUSE_CONTINUE_FALLBACK, "暂停面板 关闭 戦闘継続");
      } else {
        const close = await v.find("pause-close");
        await g.tap(close ?? PAUSE_X_FALLBACK[attempt], `暂停面板 关闭 × ${attempt + 1}`);
      }
      await g.sleep(PAUSE_SETTLE_MS);
    }),

    // 2) 序章羊皮纸剧情：点红色「閉じる」进第 1 关
    tap("prologue-letter", {
      name: "序章 閉じる",
      at: PROLOGUE_CLOSE,
      when: (s) => !s.prologueClosed,
      then: (s) => (s.prologueClosed = true),
    }),

    // 3) 战斗中的剧情对话：点对话框推进，直到对话框消失
    tap("dialogue-floor", {
      name: "战斗对话",
      at: DIALOGUE_TAP,
      then: (s) => s.dialogs++,
    }),

    // 4) スキル選択（局内升级三选一）：点中间那张卡，出现就点
    tap(["skill-title", "skill-confirm"], {
      name: "スキル選択 点卡",
      at: SKILL_CARD,
      then: (s) => s.skillPicks++,
    }),

    // 5) 纯战斗画面：自动攻击，等着（人类点暂停看伤害只是可选操作，脚本不跟）
    rule("战斗进行中", ["battle-bg", "battle-team"], async ({ g }) => {
      await g.sleep(BATTLE_WAIT_MS);
    }),

    // 都认不出（过场等其他画面）：交给规则表的兜底（g.unknown：画面在动就等，静止太久交给 AI）
  ],
});
