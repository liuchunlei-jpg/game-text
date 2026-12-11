/**
 * 接入一款游戏的步骤（见 docs/auto-onboarding.md）。
 *
 * 每一步一个子命令（npm run g -- <命令>，见 cli.ts），产出管理页面总览里的几列：
 * 总览的表头按步骤分组，每组下面是这一步产出的列。命令、表头、文档都以这张表为准。
 * 主流程：new → demo → author（写自动脚本）→ train（修脚本）→ play（上线前 --publish 留证据，上线后反复跑就是线上回归）。
 * author、train 还没实现：现在在 Claude Code 里让 Claude 读演示写脚本、看 play 的报告改脚本。
 */

/** 谁来产出：ai AI 自动；prog 程序自动（不调用 AI）；mix AI 提建议、人审核；human 要人做 */
export type Who = "ai" | "prog" | "mix" | "human";

export interface Column {
  /** 和 admin/status.ts 的 checklist key 一致；game、goal 是总览的行头 */
  key: string;
  name: string;
  who: Who;
  /** 数据从哪来 */
  src: string;
}

export interface Command {
  /** 子命令名：npm run g -- <name> */
  name: string;
  /** 参数写法 */
  usage: string;
  /** 实际运行的脚本和固定参数（相对仓库根目录），后面接用户给的参数；null：还没实现 */
  run: string[] | null;
}

export interface Step {
  /** docs/add-game.md 的第几步 */
  doc: number;
  name: string;
  /** null：没有命令，人来做 */
  command: Command | null;
  note: string;
  columns: Column[];
}

export const STEPS: Step[] = [
  {
    doc: 1,
    name: "新游戏配置",
    command: { name: "new", usage: "<app> [--force]", run: ["src/new-game.ts"] },
    note: "人给游戏 ID；程序打开游戏测横竖屏，AI 联网查官网、攻略，生成初版 games/<app>.yaml 和 hints.md（提示都标「未验证」）",
    columns: [
      { key: "game", name: "游戏", who: "mix", src: "games/<app>.yaml" },
      { key: "goal", name: "目标", who: "mix", src: "yaml 的 goals（来自 games/_template.yaml）" },
      { key: "hints", name: "提示", who: "mix", src: "games/<app>.hints.md" },
    ],
  },
  {
    doc: 2,
    name: "演示",
    command: { name: "demo", usage: "<app> <goal> [--port 8130] [--learn]", run: ["src/demo.ts"] },
    note: "起一个演示：人用新账号在录制页上玩一遍，系统转发并录下每个动作。写脚本照着它写",
    columns: [{ key: "demo", name: "人类演示", who: "human", src: "runs/<app>/<goal>/demos/" }],
  },
  {
    doc: 3,
    name: "写脚本",
    command: { name: "author", usage: "<app> <goal> [--demo 局] [--from|--to plan|templates|rules] [--force] [--max-cost 5]", run: ["src/author/author.ts"] },
    note:
      "模型照演示写：读局 plan.md / plan.json → 截画面模板 → 写规则表 script.ts，每段由程序验收（空跑对上率 ≥ 90%）。" +
      "调用 Messages API（LLM_BACKEND=anthropic|deepseek）。也可以在 Claude Code 里手工做，工具见 npm run g -- template",
    columns: [{ key: "script", name: "自动脚本", who: "mix", src: "autoscripts/<app>/<goal>/plan.json + script.ts + autoscripts/<app>/templates/" }],
  },
  {
    doc: 4,
    name: "训练",
    command: { name: "train", usage: "<app> <goal>", run: null },
    note: "待实现：跑几局，程序找出脚本没接住、交给 AI 的帧，模型只修那几条规则，练到连续几局不用 AI。现在用 play 跑、在 Claude Code 里改",
    columns: [],
  },
  {
    doc: 5,
    name: "跑局",
    command: { name: "play", usage: "<app> <goal> [--runs 1] [--parallel N] [--publish] [--no-guides]", run: ["src/train/verify.ts"] },
    note:
      "用自动脚本跑 N 局（脚本认不出的画面才问 AI），出汇总报告，人看着验证。上线前 --runs 3 --publish：结果写进 autoscripts/…/verify.json 作为上线证据；" +
      "上线后反复 play 就是线上回归（只留记录）",
    columns: [
      { key: "verify", name: "验证", who: "ai", src: "autoscripts/<app>/<goal>/verify.json（play --publish）" },
      { key: "regress", name: "在跑", who: "ai", src: "runs/<app>/<goal>/play/（上线后的 play）" },
    ],
  },
];

/** 不属于某一步、但常用的命令 */
export const TOOLS: Command[] = [
  { name: "check", usage: "", run: ["src/check-games.ts"] },
  { name: "learn", usage: "<app> <goal> [--force]", run: ["src/learn-demo.ts"] },
  { name: "template", usage: "crop|scan|find|dry|prepare|grid …", run: ["src/script/tool.ts"] },
];

export const TOOL_TEXT: Record<string, string> = {
  check: "检查所有游戏的配置（改了 yaml、hints.md 之后）",
  learn: "从演示提炼提示（不在主流程里；给还没写脚本、要全程靠 AI 跑的目标用）",
  template: "画面模板：从截图截模板、在录像上标定阈值（写游戏脚本时用）",
};
