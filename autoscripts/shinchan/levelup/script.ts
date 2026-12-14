/**
 * shinchan 升到 2 级的游戏脚本。写法见 src/script/rules.ts，模板在 autoscripts/shinchan/templates/。
 *
 * 依据：人类演示 runs/shinchan/levelup/demos/20261211-171909-run（44 帧，账号 Lv.0 → 2，
 * 帧 0043 / 0044 平台上报 g_levelup 各一次），流程见 autoscripts/shinchan/levelup/plan.md / plan.json。
 *
 * 流程（和 plan 的 screens 一一对应）：
 *   -2) 平台加载页（g123-loading，深色背景 + 黄绿色「G123」logo，底部黄条上的角色会慢慢走）：点哪里都没用，
 *      不动就等，不能交给 AI。新号开局会停在这里好几秒（20261211-175211-1-run/0001、0002）。
 *   -1) 游戏本体的启动 splash（game-loading-splash，整屏小新全家福 + 底部彩虹进度条 70.0% / 75.0% +
 *      最底部两行版权小字）：进度条会走、但走得慢，进度卡住超过 6 秒就会被兜底当成「静止画面」交给 AI
 *      （真实号 20261211-175221-3-run/0003 就是这样被交出去的）。所以单独一条规则认出后 sleep 等它过去。
 *   -0.5) ストア（付费商店弹窗，store-title 顶部「G ストア」标题）：开场就盖在ものがたり 上面
 *      （20261214-094859-1-run/0002、094909-3-run/0002、094904-2-run/0002）。里面全是付费商品，
 *      而且底部还有一颗橙色「スタート」（付款流程），所以认出就点右上角 ×（670,77）关掉，别交给 AI。
 *      这一帧里 speech-paper-blank 也会误认（商店的白色面板，差 5.9），所以商店规则必须排在它前面。
 *   0) ものがたり（0001，story-title）：点底部橙色「スタート」→ 进入カスカベ城镇。只出现一次。
 *   1) タウンの会話バブル（0002/0003，town-bubble-right）：城镇俯瞰 + 底部白色纸带吹气框（右下▽），
 *      点吹气框推进新手引导台词，到建筑面板出来为止。
 *   2) カスカベへようこそ建設（0004/0005 教学，0043/0044 正式）：水色建筑面板 + 5 张建筑卡，
 *      点卡做「工事」——这是**唯一涨等级的操作**（演示里 0043/0044 两次工事连涨 level 1、2）。
 *      教学（0004/0005）时吹气框压着面板、只有一张卡在发光，点模板命中的那张；
 *      正式（0043/0044 和真实号 0068〜0075）时没有吹气框，第 3 张（英雄像）已经建满、
 *      底部只有一个绿色花标、点了完全没反应，所以要按卡位轮换着点别的卡。
 *   3) カスカベ建設パネルの会話（0006/0007，panel-talk-arrow）：同一块面板上压着吹气框 + 右下▽，点▽推进。
 *   4) カスカベ建設パネル閉じる（0008，panel-close-text）：面板 + 吹气框两行台词（无▽），点面板下中央 ✕ 关掉。
 *   5) すごろく盤面（0011/0020〜0024/0026〜0028/0031〜0033，sugoroku-go）：点大红「GO」掷骰。人连点 GO 是主循环。
 *   6) すごろくの会話バブル（0009/0010/0017/0018/0019，speech-paper-blank）：盘面上叠吹气框，点吹气框推进。
 *   7) 青空の吹き出し（0012/0034，sky-talk-end）：淡蓝天空 + 草绿气泡，点气泡推进。
 *   8) 風間トオルのボード（0013/0015 会話，0014 探索 kazama-ring，0016 结果 kazama-result-btn 点「受取」）。
 *   9) みさえのボード（0029 探索 misae-change-bar，0030 结果 misae-result-share，点右侧「受取」，不点シェア）。
 *  10) GET!!ボーナス（0025，get-bonus-logo）：点卡片任意处关掉（骰子 +10）。
 *  11) カードパック（0035 会話 cardpack-talk-end，0036〜0040 开盒 cardpack-box，0041 おめでとう congrats-text 点受取）。
 *  12) 建設ボタン促し（0042，build-prompt-icon）：盘面变暗、左下建设图标放大发光，点它打开建筑面板 → 回到 2) 工事。
 *
 * 关键判断：
 *   - 等级只靠「建筑面板里点卡工事」涨（教学阶段的两次工事没涨，0043/0044 两次工事涨到 2）。
 *     所以建造相关规则（两条工事 / build-prompt-icon / panel-talk-arrow / panel-close-text）排在
 *     所有すごろく规则前面，一看到面板就先工事。
 *   - **面板里第 3 张卡（英雄像）是教学时就建满的**：底部没有价格、只有一个绿色花标，点它完全没反应
 *     （20261211-175211-1-run/0068〜0071 就是这么卡住的：以前按第 3 张卡的立绘认（panel-build-card），
 *     那栋楼满了以后立绘还在，于是每次都点满级卡空转 4 次，只能交给 AI）。
 *     现在分两种状态处理：
 *       * 教学（0043 之前的 0004/0005）：面板上压着吹气框（speech-paper-blank），发光的就是教学要建的那张 → 点模板命中处。
 *       * 正式（0043/0044、真实号 0068〜0075）：没有吹气框，第 3 张已建满 → 按卡位中心轮换着点第 1/2/4/5 张，
 *         满级或コイン不够的卡点了不会变，轮换一下就落到还能工事的卡上（实测 0068 点第 1 张就工事成功，コイン 37,370→33,570）。
 *     两种状态的区分只靠「有没有吹气框」，都是 plan 里已有的模板，不用新模板。
 *   - 优先级按「盖在上面的先处理」：两张加载页（平台 logo / 游戏 splash）→ ストア（付费商店弹窗）→
 *     ものがたり → 建造面板 / 建造提示 → 各类结算弹窗（おめでとう、風間/みさえ結果、GET!!ボーナス、カードパック会話/开盒）
 *     → 事件画面（風間/みさえのボード、青空、城镇吹气框）→ すごろく「GO」→ 通用吹气框（speech-paper-blank）。
 *     GO 放在通用吹气框前面：教程气泡「さて、まずはサイコロですな」时两者同时可见，点气泡纸面不推进，点 GO 才有效。
 *     通用的 speech-paper-blank 放在所有专用模板之后：它阈值很低（6），但只要画面里已有更具体的标志就先用具体的。
 *     实测纯盘面帧（0011/0021/0024 等）认不出 speech-paper-blank（差 46 左右），所以不会误顶掉 GO。
 *   - 加载类画面（平台 logo、游戏 splash）都是「静止＋只等不点」的：交给兜底的 g.unknown 会因为在动/不动
 *     分别被判成「一直在动」或「6 秒没动」而交给 AI，所以各写一条只 sleep 的规则，而且排在最前面：
 *       * g123-loading：深色底 + 黄绿色「G123」logo（底部黄条上的角色会慢慢走，所以不截底部）。
 *       * game-loading-splash：整屏小新全家福 + 底部彩虹进度条 + 最底部两行版权小字；进度条一直在动、
 *         logo 也会闪，只能截**最下面那两行静态版权小字**（20261211-175221-3-run/0003 卡在 70.0% 被交给 AI 的教训）。
 *   - **吹气框（白色纸带）的纸面本身点不动**：这游戏的推进热区只在气泡右下角的 ▽/∨ 上。
 *     20261211-182723-1-run 里按纸面空白点了 35 次、每次画面只变化 0.3%（0007/0010/0012/0018 都被交给 AI）。
 *     那些帧的共同点：台词还在逐字打、右下角的 ▽ 还没淡出来（`next` 差 30 上下、panel-talk-arrow 差 20），
 *     台词打完后下一帧 ∨ 就出现（0008 差 6.3、0013 差 3.3，`对话 ∨` 一点就过）。
 *     所以通用吹气框规则不再点纸面，而是**先等**（sleep），让前面那几条点 ▽ 的规则在箭头出来后接住；
 *     同一个气泡等满 BUBBLE_WAIT_TRIES 次仍然没有箭头（台词打完却不给箭头），才按箭头平时的位置补点一下兜底：
 *     气泡右缘固定在 x≈735、箭头 x≈670，箭头 y ≈ 纸面最下面一块命中格的 cy − 16
 *     （实测 0008 845、0013 1106、0019 1115、0003 1111 都落在这条公式 ±4 像素内）。
 *   - 吹气框位置每帧都不同（有时在底部、有时在中间），所以专用模板（▽、受取按钮、✕、气泡上缘）都用固定点，
 *     只有兜底补点用「纸面命中最下面那一格算出来的右下角」。
 *   - 建筑卡价格/位置每局不同，所以正式工事只按「5 个卡位的中心」轮换，不依赖卡面上的价格数字。
 *   - カードパック开盒不停点同一个位置会让盒子点空，所以按 4×3 货架的格子轮换着点（演示里人也是一格一格点的）。
 *   - 脚本不判断等级（平台上报 levelGte 2 后程序自己停）。
 */
import type { Hit } from "../../../src/script/templates.js";
import { rule, script, tap } from "../../../src/script/rules.js";

/** ものがたり 底部橙色「スタート」（plan tapArea [240,1180,270,95]） */
const STORY_START = { x: 376, y: 1220 };
/** ストア（付费商店弹窗）右上角的关闭 ×（三局实测都在 (668〜676, 72〜77)） */
const STORE_CLOSE_TAP = { x: 670, y: 76 };
/** タウンの会話バブル：吹气框右侧▽（plan tapArea [20,980,700,210] 内） */
const TOWN_BUBBLE_TAP = { x: 670, y: 1110 };
/** カスカベ建設パネルの会話：吹气框右下▽（plan tapArea [20,690,700,220] 内） */
const PANEL_TALK_TAP = { x: 674, y: 844 };
/** カスカベ建設パネル閉じる：面板下中央蓝色 ✕（plan tapArea [320,1250,115,80] 内） */
const PANEL_CLOSE_TAP = { x: 376, y: 1290 };
/** おめでとう：蓝色「受取」（plan tapArea [230,1180,290,90] 内） */
const CONGRATS_ACCEPT = { x: 376, y: 1210 };
/** 風間トオルのボード結果：蓝色「受取」（plan tapArea [230,1195,300,85] 内） */
const KAZAMA_ACCEPT = { x: 376, y: 1242 };
/** みさえのボード結果：右侧蓝色「受取」（plan tapArea [390,1195,250,85] 内；左边是シェア，不点） */
const MISAE_ACCEPT = { x: 514, y: 1240 };
/** みさえのボード探索：园内一个金色光圈的固定位置（plan tapArea [100,330,560,530] 内） */
const MISAE_RING_TAP = { x: 196, y: 462 };
/** GET!!ボーナス：大卡片中间（plan tapArea [100,150,560,900] 内） */
const GET_BONUS_TAP = { x: 370, y: 1010 };
/** カードパック会話：底部吹气框右端▽（plan tapArea [20,840,700,180] 内） */
const CARDPACK_TALK_TAP = { x: 672, y: 966 };
/** 青空の吹き出し：气泡右下▽（plan tapArea [30,450,700,250] 内） */
const SKY_TAP = { x: 672, y: 638 };
/**
 * カスカベへようこそ建設：5 张建筑卡的卡面中心 x（750 宽截图实测间距 142px）。
 * 卡面在 y≈1050〜1230，点卡面中间最稳（实测点第 1 张卡 (120,1075) 就工事成功）。
 */
const CARD_SLOT_X = [105, 247, 389, 531, 673];
/** 卡面中心的高度 */
const CARD_SLOT_Y = 1140;
/** 教学时就建满的那张卡（第 3 张、英雄像）：底部只有绿色花标，点了没反应，正式工事时跳过 */
const MAXED_SLOT = 2;
/** 正式工事轮换的卡位（第 1/2/4/5 张） */
const BUILD_SLOTS = CARD_SLOT_X.map((_, i) => i).filter((i) => i !== MAXED_SLOT);
/** 点完 GO 等走格子/落地动画（画面稳定判断不了事件动画，先给一点时间） */
const ROLL_SETTLE_MS = 1200;
/** 开一个盲盒后等开包动画 */
const CARD_OPEN_SETTLE_MS = 400;
/** 工事后等面板刷新（价格、枚数会变） */
const BUILD_SETTLE_MS = 500;
/** 认出平台加载页后等多久再看（真实号这一页停了 6 秒以上，一次 sleep 不用等到底） */
const LOADING_WAIT_MS = 2000;
/** 认出游戏本体 splash 后等多久再看（进度条走得慢，一次 sleep 不用等到底） */
const SPLASH_WAIT_MS = 2000;
/** 吹气框台词打完后右下角 ▽/∨ 的 x（纸带右缘固定在 x≈735，各画面箭头都在 x≈670） */
const BUBBLE_ARROW_X = 670;
/** 箭头 y ≈ 纸面最下面一块命中格的中心 cy 往上这么多（实测 0008/0013/0019/0003 都在 ±4 像素内） */
const BUBBLE_ARROW_DY = 16;
/** 认出吹气框但还没有 ▽/∨ 时先等多久再看（台词在逐字打，箭头随后才淡入） */
const BUBBLE_WAIT_MS = 800;
/** 同一个气泡最多白等几次，还没有箭头才补点一下右下角兜底 */
const BUBBLE_WAIT_TRIES = 3;

const state = {
  /** ものがたり 点过「スタート」了（只出现一次，只做统计用） */
  storyStarted: false,
  /** 开盒点了几次（用来轮换格子） */
  boxTaps: 0,
  /** 工事点了几次（也用来轮换建筑卡位，涨等级全靠它） */
  builds: 0,
  /** 掷骰点了几次（只做统计） */
  rolls: 0,
  /** 吹气框兜底补点了几次（只做统计） */
  bubbles: 0,
  /** 现在等的是哪个气泡（纸面最下面那一格按 40px 分桶，换台词了就重新数） */
  bubbleKey: -1,
  /** 这个气泡已经等了几个来回 */
  bubbleWaits: 0,
  /** 平台加载页等了几次（只做统计） */
  loadWaits: 0,
  /** 游戏本体 splash 等了几次（只做统计） */
  splashWaits: 0,
  /** 付费商店弹窗关了几次（只做统计） */
  storeCloses: 0,
};
type S = typeof state;

export default script<S>({
  state,
  rules: [
    // -2) 平台加载页（深色背景 + 黄绿色「G123」logo）：点哪里都没用，sleep 等一下再看，别交给 AI
    rule("平台加载 等待", "g123-loading", async ({ g, s }) => {
      s.loadWaits++;
      await g.sleep(LOADING_WAIT_MS);
    }),

    // -1) 游戏本体的启动 splash（整屏插画 + 底部彩虹进度条 70.0% / 75.0%）：进度条会慢慢走、有时卡住，
    //     兜底会把它当成「静止画面」6 秒后交给 AI（20261211-175221-3-run/0003 就是这样）。
    //     只截了最下面两行静态版权小字当模板，认出后 sleep 等它过去，绝不点击。
    rule("ゲーム起動ロード 等待", "game-loading-splash", async ({ g, s }) => {
      s.splashWaits++;
      await g.sleep(SPLASH_WAIT_MS);
    }),

    // -0.5) ストア（付费商店弹窗，顶部黄绿色「G ストア」标题）：开局就盖在ものがたり 上面
    //     （20261214-094859-1-run/0002 等三局，以前都因为「吹气框 等推进▽」认了商店的白面板而白等 30 秒交给 AI）。
    //     里面全是付费商品、底部还有付款用的橙色「スタート」，所以只点右上角的 × 关掉，点完立刻回后面的画面。
    tap("store-title", {
      name: "ストア 閉じる",
      at: STORE_CLOSE_TAP,
      then: (s) => (s.storeCloses += 1),
    }),

    // 0) ものがたり：点「スタート」进城镇
    tap("story-title", {
      name: "ものがたり スタート",
      at: STORY_START,
      then: (s) => (s.storyStarted = true),
    }),

    // 1) 建設ボタン促し：盘面变暗、左下建设图标放大发光，点它打开建筑面板去工事（涨等级）
    tap("build-prompt-icon", { name: "建設ボタン 点图标" }),

    // 2) カスカベへようこそ建設（教学 0004/0005）：面板上压着吹气框，只有教学指定的那张卡发光，
    //    点模板命中的那一张工事（这时卡底的价格行被吹气框/暗幕挡住，认不出价格）。
    rule(
      "建設面板 工事（教学）",
      async (v) => {
        const card = await v.find("panel-build-card");
        if (!card) return null;
        return (await v.find("speech-paper-blank")) ? card : null;
      },
      async ({ g, s, hit }) => {
        s.builds++;
        await g.tap(hit as Hit, `建設面板 工事（教学） ${s.builds}`);
        await g.sleep(BUILD_SETTLE_MS);
      },
    ),

    // 3) カスカベへようこそ建設（正式 0043/0044、真实号 0068〜0075）：面板上没有吹气框，
    //    第 3 张卡（英雄像）已经建满、只有绿色花标、点了没反应。所以按卡位轮换着点第 1/2/4/5 张：
    //    满级或コイン不够的卡点了画面不会变，轮换下去就会落到还能工事的卡上（这是唯一涨等级的操作）。
    rule("建設面板 工事", "panel-build-card", async ({ g, s }) => {
      const slot = BUILD_SLOTS[s.builds % BUILD_SLOTS.length];
      s.builds++;
      await g.tap(
        { x: CARD_SLOT_X[slot], y: CARD_SLOT_Y },
        `建設面板 工事 第${slot + 1}张 ${s.builds}`,
      );
      await g.sleep(BUILD_SETTLE_MS);
    }),

    // 4) カスカベ建設パネルの会話：面板上压着吹气框 + 右下▽，点▽推进台词
    tap("panel-talk-arrow", { name: "建設パネル 会話▽", at: PANEL_TALK_TAP }),

    // 5) カスカベ建設パネル閉じる：面板还在、吹气框只剩台词（无▽），点面板下中央 ✕ 关掉回すごろく
    tap("panel-close-text", { name: "建設パネル ✕閉じる", at: PANEL_CLOSE_TAP }),

    // 6) おめでとう（コレクション獲得）：点蓝色「受取」回すごろく
    tap("congrats-text", { name: "おめでとう 受取", at: CONGRATS_ACCEPT }),

    // 7) 風間トオルのボード結果：点蓝色「受取」拿コイン
    tap("kazama-result-btn", { name: "風間ボード 受取", at: KAZAMA_ACCEPT }),

    // 8) みさえのボード結果：点右侧蓝色「受取」（左边是シェア，不点）
    tap("misae-result-share", { name: "みさえボード 受取", at: MISAE_ACCEPT }),

    // 9) GET!!ボーナス：点卡片任意处关掉（骰子 +10 回盘面）
    tap("get-bonus-logo", { name: "GETボーナス 閉じる", at: GET_BONUS_TAP }),

    // 10) カードパック会話：底部吹气框右端▽推进，之后才开盒
    tap("cardpack-talk-end", { name: "カードパック 会話▽", at: CARDPACK_TALK_TAP }),

    // 11) カードパック開封：按模板找还没开的盲盒，点第一个（开出整套会自动弹「おめでとう」，由规则 6 接）。
    //    真实局的货架整体比演示下移（演示 y≈730，真实局 y≈925），固定格子会点在货架上方空白，所以用模板找。
    rule("カードパック 開封", "cardpack-box", async ({ g, v, s, hit }) => {
      const boxes = await v.findAll("cardpack-box");
      s.boxTaps++;
      await g.tap((boxes[0] ?? hit) as Hit, `カードパック 開封 ${s.boxTaps}`);
      await g.sleep(CARD_OPEN_SETTLE_MS);
    }),

    // 12) 風間トオルのボード探索：点任意一个金色光圈（いたずら判定）
    tap("kazama-ring", { name: "風間ボード 探索点" }),

    // 13) みさえのボード探索：点任意一个金色光圈
    tap("misae-change-bar", { name: "みさえボード 探索点", at: MISAE_RING_TAP }),

    // 14) 青空の吹き出し：点气泡推进
    tap("sky-talk-end", { name: "青空 吹き出し▽", at: SKY_TAP }),

    // 15) タウンの会話バブル：城镇上的吹气框（这时候还没有建筑面板），点框推进新手引导
    tap("town-bubble-right", { name: "タウン 会話バブル", at: TOWN_BUBBLE_TAP }),

    // 16) 对话 ∨（旧脚本沿用、已验证的模板）：一句话打完后右下角出现 ∨，点它推进。
    // 放在 GO 和通用纸面之前：有 ∨ 时点 ∨ 最稳；教程「さて、まずはサイコロ」没有 ∨，由 GO 接。
    tap(["next", "next-cloud", "next-story"], { name: "对话 ∨" }),

    // 17) すごろく盤面：点大红「GO」掷骰，等走格子动画。
    // 放在通用吹气框前面：教程气泡「さて、まずはサイコロですな」时 GO 和气泡同时可见，手指也指着 GO，
    // 点气泡纸面不会推进，点 GO 才有效（plan 0010 也是两种点法都能推进）。
    rule("すごろく GO", "sugoroku-go", async ({ g, s, hit }) => {
      s.rolls++;
      await g.tap(hit as Hit, `すごろく GO ${s.rolls}`);
      await g.sleep(ROLL_SETTLE_MS);
    }),

    // 18) 通用吹气框（台词还在逐字打 / 右下角 ▽ 还没淡出来的那几帧，上面几条专用规则都没接住）：
    //     **不再点纸面空白**——这游戏纸面点不动（20261211-182723-1-run 按纸面点了 35 次、每次只变 0.3%，
    //     0007/0010/0012/0018 就是这样被交给 AI 的）。先睡一会儿等台词打完、▽/∨ 淡出来，
    //     下一轮规则 4/16 就会点那个箭头把它推进；
    //     同一个气泡等满 BUBBLE_WAIT_TRIES 次还是没有箭头（台词打完却一直不给箭头），
    //     才按箭头平时的位置（纸面右下角）补点一下兜底。
    //     用「纸面最下面那一格的 y」认是不是同一个气泡（那一格每帧都一样；find 命中的是差最小的那块，位置会跳）。
    rule("吹气框 等推进▽", "speech-paper-blank", async ({ g, v, s }) => {
      const papers = await v.findAll("speech-paper-blank");
      const bottom = Math.max(...papers.map((h) => h.cy));
      const key = Math.round(bottom / 40);
      if (s.bubbleKey !== key) {
        // 换了一句台词（气泡纵向位置变了）：重新数
        s.bubbleKey = key;
        s.bubbleWaits = 0;
      }
      s.bubbleWaits++;
      if (s.bubbleWaits <= BUBBLE_WAIT_TRIES) {
        await g.sleep(BUBBLE_WAIT_MS);
        return;
      }
      s.bubbleWaits = 0;
      s.bubbles++;
      await g.tap(
        { x: BUBBLE_ARROW_X, y: bottom - BUBBLE_ARROW_DY },
        `吹气框 点▽位置 ${s.bubbles}`,
      );
      await g.sleep(BUBBLE_WAIT_MS);
    }),

    // 都认不出（过场、没见过的活动画面）：交给规则表的兜底（g.unknown：画面在动就等，静止太久交给 AI）
  ],
});
