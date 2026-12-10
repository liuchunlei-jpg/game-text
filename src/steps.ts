/**
 * 接入一款游戏的步骤，编号和 docs/add-game.md 一致。
 *
 * 每一步一个子命令（npm run g -- <命令>，见 cli.ts），产出管理页面总览里的几列：
 * 总览的表头按步骤分组，每组下面是这一步产出的列。命令、表头、文档都以这张表为准。
 * 第 1 步（准备）、第 3 步（查攻略）、第 8 步（审核配置建议）、第 10 步（提交）不产出列，不在表里。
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
    doc: 2,
    name: "写配置",
    command: { name: "check", usage: "", run: ["src/check-games.ts"] },
    note: "人写 games/<app>.yaml；check 检查所有游戏的配置",
    columns: [
      { key: "game", name: "游戏", who: "human", src: "games/<app>.yaml" },
      { key: "goal", name: "目标", who: "human", src: "yaml 的 goals" },
    ],
  },
  {
    doc: 4,
    name: "人示范",
    command: { name: "demo", usage: "<app> <goal>", run: null },
    note: "人用新账号玩一遍；录制工具待实现，现在只记提示",
    columns: [{ key: "demo", name: "人类演示", who: "human", src: "runs/<app>/<goal>/demos/" }],
  },
  {
    doc: 5,
    name: "写提示",
    command: null,
    note: "人写 games/<app>.hints.md；训练没掌握的步骤会给出建议（第 8 步审核）",
    columns: [{ key: "hints", name: "提示", who: "mix", src: "games/<app>.hints.md" }],
  },
  {
    doc: 6,
    name: "摸底",
    command: { name: "probe", usage: "<app> <goal>", run: ["src/main.ts", "--no-replay"] },
    note: "AI 不回放跑一局，看有了提示能不能自己玩下去",
    columns: [{ key: "probe", name: "摸底", who: "ai", src: "runs/<app>/<goal>/sessions/" }],
  },
  {
    doc: 7,
    name: "训练",
    command: { name: "train", usage: "<app> <goal> [--rounds 3] [--budget 30] [--fresh]", run: ["src/train/control.ts"] },
    note: "探索 → 提炼知识 → 自测，反复几轮，最后验证；知识在 knowledge/<app>/，提交",
    columns: [
      { key: "train", name: "训练", who: "ai", src: "runs/<app>/<goal>/train/<时间>/control.json" },
      { key: "memory", name: "界面库/跳转图/经验", who: "ai", src: "knowledge/<app>/ screens · transitions · facts · manifest .json" },
      { key: "route", name: "通关路线", who: "ai", src: "knowledge/<app>/<goal>/route.json" },
      { key: "replay", name: "回放脚本", who: "prog", src: "knowledge/<app>/<goal>/replay.json" },
      { key: "status", name: "步骤标签", who: "prog", src: "knowledge/<app>/<goal>/status.json" },
    ],
  },
  {
    doc: 9,
    name: "验证",
    command: { name: "verify", usage: "<app> <goal> [--runs 3]", run: ["src/train/verify.ts"] },
    note: "用当前知识跑 N 局，全部完成才算通过，是上线依据",
    columns: [{ key: "verify", name: "验证", who: "ai", src: "knowledge/<app>/<goal>/verify.json" }],
  },
  {
    doc: 11,
    name: "线上回归",
    command: { name: "regress", usage: "<app> <goal> [--runs 3]", run: ["src/train/verify.ts", "--regress"] },
    note: "上线后反复跑，确认目标仍然能完成；只留记录和报告，不改任何东西",
    columns: [{ key: "regress", name: "在跑", who: "ai", src: "runs/<app>/<goal>/regress/" }],
  },
];

/** 不属于某一步、但常用的命令 */
export const TOOLS: Command[] = [
  { name: "run", usage: "<app> <goal>", run: ["src/main.ts"] },
  { name: "knowledge", usage: "<app> [--replay-only | --suggest-only]", run: ["src/build-knowledge.ts"] },
];

export const TOOL_TEXT: Record<string, string> = {
  run: "正式跑一局（有回放脚本就回放）",
  knowledge: "不跑局，用现有的局重新生成知识",
};
