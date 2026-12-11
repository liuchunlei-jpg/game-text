/**
 * shinchan 升级到 2 级的游戏脚本。写法见 src/script/game.ts，模板在 knowledge/shinchan/templates/。
 *
 * 依据：人类演示 demos/20261210-130944-run，训练 train/20261211-105019 的两局练习、train/20261211-092702、play/20261211-102154
 * （Claude 看截图整理，2026-12-11）。
 *
 * 流程（新号每次一样，掷骰子停在哪格是随机的）：
 *   ものがたり（读完点スタート）→ 地图上的对话 → 建造面板教程（手指点英雄像两次、三句对话、手指指 ✕）
 *   → 棋盘：按 GO 掷骰子，停下的格子触发事件：恶作剧（点发光圆环 → 对话 → 受取）、翻牌、GET! 补骰子、
 *     BLIND BOX（先点掉对话，再一个个翻盒子，新手教程固定翻满 5 个中奖 → 受取）
 *   → 盲盒之后教程聚光「建築」→ 建造面板里建最便宜的两张（3800、5200），每建一张升 1 级 → 2 级。
 *
 * 写成"看画面做事"的循环而不是固定顺序：骰子点数随机，事件出现的先后、次数每局不同。
 * 对话的文字是一个个打出来的，打完右下角才出现 ∨；打字时点击游戏不理会（盲盒的第一下就这样丢过），
 * 所以有 ∨ 才点 ∨，建造面板、盲盒这些盖着对话框的画面先等 ∨。
 */
import type { Game, View } from "../../../src/script/game.js";

/** 建造面板里卡片的位置（截图像素）：从左数第 1、2、3 张 */
const CARD = [
  { x: 110, y: 1130 },
  { x: 230, y: 1130 },
  { x: 380, y: 1130 },
];
/** 盲盒中奖后的「うばう」过场、GET! 奖励卡：点这里继续（以前成功的局点的位置） */
const UBA_TAP = { x: 376, y: 700 };
const BONUS_TAP = { x: 416, y: 994 };
/** 盖着对话框的画面（建造面板、盲盒）等 ∨ 出现最多等多久 */
const DIALOG_WAIT_MS = 3000;
/** 建造阶段金币不够、关了面板以后，先掷几次骰子攒金币再回去建 */
const ROLLS_FOR_COINS = 5;
/** 建造面板教程里什么都认不出（对话在打字、等手指出现）最多等多久，然后自己点 ✕ */
const PANEL_IDLE_MS = 12_000;

export default async function levelup(g: Game) {
  /** 盲盒中奖、领完奖了：之后教程会聚光「建築」，接着去建造升级 */
  let blindboxDone = false;
  let inBlindbox = false;
  /** 盲盒开场的对话点掉了 */
  let blindboxDialog = false;
  /** 盲盒之后打开过建造面板（建造升级阶段） */
  let buildPhase = false;
  /** 建造阶段建了几张 */
  let built = 0;
  /** 建造面板上没事可做的起点 */
  let panelIdleSince = 0;
  /** 还要掷几次骰子才回去建造 */
  let rollsLeft = 0;

  const next = async (v: View) => (await v.find("next")) ?? (await v.find("next-cloud")) ?? (await v.find("next-story"));

  for (;;) {
    const v = await g.look();

    // 读完的ものがたり：スタート（比 ∨ 优先：读完后 ∨ 还在）
    const start = await v.find("start");
    if (start) {
      await g.tap(start, "スタート");
      continue;
    }

    // 教程的引导手指 / ✓：照着点
    const guide = await v.guide();
    if (guide) {
      await g.tap(guide, `引导${guide.guide.kind}`);
      panelIdleSince = 0;
      continue;
    }

    // 对话打完了：点 ∨ 推进
    const n = await next(v);
    if (n) {
      await g.tap(n, "对话 ∨");
      if (inBlindbox) blindboxDialog = true;
      panelIdleSince = 0;
      continue;
    }

    // 结果弹窗：受取（恶作剧、盲盒）
    const receive = await v.find("receive");
    if (receive) {
      await g.tap(receive, "受取");
      if (inBlindbox) {
        blindboxDone = true;
        inBlindbox = false;
      }
      continue;
    }

    if (await v.has("bonus")) {
      await g.tap(BONUS_TAP, "GET! 奖励卡");
      continue;
    }
    const card = await v.find("flip-card");
    if (card) {
      await g.tap(card, "翻牌");
      continue;
    }
    if (await v.has("uba")) {
      await g.tap(UBA_TAP, "うばう 过场");
      continue;
    }

    // 恶作剧：点一个发光圆环
    const ring = await v.find("ring");
    if (ring) {
      await g.tap(ring, "恶作剧圆环");
      continue;
    }

    // BLIND BOX：先等开场对话打完点掉，再一个个翻没翻开的盒子，直到出「受取」
    if (await v.has("blindbox")) {
      inBlindbox = true;
      if (!blindboxDialog) {
        const nn = await g.waitFor(["next"], DIALOG_WAIT_MS * 2);
        blindboxDialog = true; // 等不到 ∨ 也只等这一次
        if (nn) await g.tap(nn, "盲盒开场对话 ∨");
        continue;
      }
      const boxes = await v.findAll("box");
      if (boxes.length) {
        await g.tap(boxes[0], `翻盲盒（还剩 ${boxes.length} 个）`);
        continue;
      }
      await g.unknown(v, "盲盒画面上没找到没翻开的盒子");
      continue;
    }

    // 建造面板
    if (await v.has("build-panel")) {
      // 盲盒之后打开的面板（教程的手指点开「建築」，或者脚本自己点开）就是去建造升级的
      if (blindboxDone && !buildPhase && rollsLeft <= 0) {
        buildPhase = true;
        built = 0;
      }
      if (buildPhase) {
        // 建造升级：先给对话一个机会（有 ∨ 就下一圈点掉），再按顺序建最便宜的
        if (await g.waitFor(["next"], 1500)) continue;
        if (built < CARD.length) {
          await g.tap(CARD[built], `建造第 ${built + 1} 张卡片`);
          built++;
          await g.sleep(1500); // 升级的上报比画面晚一点
          continue;
        }
        // 都点过了还没到 2 级：关掉面板，回棋盘攒金币
        await g.tap("close", "关闭建造面板，回棋盘攒金币");
        buildPhase = false;
        built = 0;
        rollsLeft = ROLLS_FOR_COINS;
        continue;
      }
      // 教程：对话在打字、手指还没出来，等一会儿；等太久自己关面板
      panelIdleSince ||= Date.now();
      if (Date.now() - panelIdleSince < PANEL_IDLE_MS) {
        await g.sleep(800);
        continue;
      }
      panelIdleSince = 0;
      await g.tap("close", "关闭建造面板（教程等太久）");
      continue;
    }

    // 盲盒之后：去建造（教程会聚光「建築」，GO 这时被遮罩盖住）
    if (blindboxDone && !buildPhase && rollsLeft <= 0) {
      const nav = await v.find("nav-build");
      if (nav) {
        await g.tap(nav, "建築");
        buildPhase = true;
        built = 0;
        continue;
      }
    }

    // 棋盘：掷骰子
    const go = await v.find("go");
    if (go) {
      await g.tap(go, "GO 掷骰子");
      rollsLeft--;
      continue;
    }

    // 加载、过场动画（いたずら、放大镜、金币雨）、认不出的画面：画面在动就等，静止太久交给 AI
    await g.unknown(v);
  }
}
