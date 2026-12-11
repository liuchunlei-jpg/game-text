/**
 * 接入一款游戏的步骤，编号和 docs/add-game.md 一致。
 *
 * 每一步一个子命令（npm run g -- <命令>，见 cli.ts），产出管理页面总览里的几列：
 * 总览的表头按步骤分组，每组下面是这一步产出的列。命令、表头、文档都以这张表为准。
 * 主流程 5 步：new → demo → learn → train（一轮一轮，人决定节奏）→ play（上线前 --publish 留证据，上线后反复跑就是线上回归）。
 * 准备环境、整理经验和路线（在 Claude Code 里让 Claude 读局）、提交由人做，不在表里（见 docs/add-game.md）。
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
    ],
  },
  {
    doc: 2,
    name: "演示",
    command: { name: "demo", usage: "<app> <goal> [--port 8130] [--learn]", run: ["src/demo.ts"] },
    note: "起一个演示：人用新账号在录制页上玩一遍，系统转发并录下每个动作（--learn 录完接着做第 3 步）",
    columns: [{ key: "demo", name: "人类演示", who: "human", src: "runs/<app>/<goal>/demos/" }],
  },
  {
    doc: 3,
    name: "从演示学习",
    command: { name: "learn", usage: "<app> <goal> [--force]", run: ["src/learn-demo.ts"] },
    note: "AI 给演示逐帧补标注，核对、补充 games/<app>.hints.md，生成初版知识",
    columns: [{ key: "hints", name: "提示", who: "mix", src: "games/<app>.hints.md" }],
  },
  {
    doc: 4,
    name: "训练一轮",
    command: { name: "train", usage: "<app> <goal> [--parallel N] [--fresh]", run: ["src/train/control.ts"] },
    note: "练习（开着回放，对不上才问 AI，看调用 AI 降了多少）→ 提炼知识（不调用 AI），跑一轮就停，给出下一步建议；什么时候再练由人决定。之后在 Claude Code 里让 Claude 读练习局整理经验、路线和提示。知识在 knowledge/<app>/，提交",
    columns: [
      { key: "train", name: "训练", who: "ai", src: "runs/<app>/<goal>/train/<时间>/control.json" },
      { key: "memory", name: "界面库/跳转图/经验", who: "ai", src: "knowledge/<app>/ screens · transitions · facts · manifest .json" },
      { key: "route", name: "通关路线", who: "mix", src: "knowledge/<app>/<goal>/route.json（Claude 读局整理，人审核）" },
      { key: "replay", name: "回放脚本", who: "prog", src: "knowledge/<app>/<goal>/replay.json" },
      { key: "status", name: "步骤标签", who: "prog", src: "knowledge/<app>/<goal>/status.json" },
    ],
  },
  {
    doc: 5,
    name: "拿知识跑",
    command: { name: "play", usage: "<app> <goal> [--runs 1] [--parallel N] [--publish] [--no-guides]", run: ["src/train/verify.ts"] },
    note:
      "用现有知识跑 N 局（有回放脚本就回放，对不上才问 AI），出汇总报告，人看着验证。上线前 --runs 3 --publish：结果写进 knowledge/…/verify.json 作为上线证据；" +
      "上线后反复 play 就是线上回归（只留记录）",
    columns: [
      { key: "verify", name: "验证", who: "ai", src: "knowledge/<app>/<goal>/verify.json（play --publish）" },
      { key: "regress", name: "在跑", who: "ai", src: "runs/<app>/<goal>/play/（上线后的 play）" },
    ],
  },
];

/** 不属于某一步、但常用的命令 */
export const TOOLS: Command[] = [
  { name: "check", usage: "", run: ["src/check-games.ts"] },
  { name: "knowledge", usage: "<app> [--replay-only]", run: ["src/build-knowledge.ts"] },
  { name: "template", usage: "crop|scan|find|dry <app> …", run: ["src/script/tool.ts"] },
];

export const TOOL_TEXT: Record<string, string> = {
  check: "检查所有游戏的配置（改了 yaml、hints.md 之后）",
  knowledge: "不跑局，用现有的局重新生成知识",
  template: "画面模板：从截图截模板、在录像上标定阈值（写游戏脚本时用）",
};
