/**
 * 统一的命令入口：每一步一个子命令，步骤见 steps.ts（编号和 docs/add-game.md 一致）。
 *
 * 用法：npm run g -- <命令> [参数]      不带命令时列出所有步骤和命令
 *
 * 子命令只是转给原来的脚本（npm run train / verify / regress 等照常可用），参数原样传过去。
 * 子进程和本进程同一个进程组：按 Ctrl+C 时子进程自己收尾，本进程等它退出、用它的退出码退出。
 */
import { spawn } from "node:child_process";
import { join } from "node:path";
import { ROOT_DIR } from "./paths.js";
import { STEPS, TOOL_TEXT, TOOLS } from "./steps.js";

/** 终端里的显示宽度：中文占两格 */
const width = (s: string) => [...s].reduce((n, c) => n + (/[\u2e80-\uffef]/.test(c) ? 2 : 1), 0);
const pad = (s: string, n: number) => s + " ".repeat(Math.max(1, n - width(s)));

function help(): string {
  const row = (head: string, cmd: string, tail: string) => `  ${pad(head, 14)}${pad(cmd, 56)}${tail}`;
  const steps = STEPS.map((s) => {
    const cmd = !s.command ? "（人来做）" : `${s.command.name} ${s.command.usage}${s.command.run ? "" : "（待实现）"}`;
    return row(`${s.doc}. ${s.name}`, cmd, `→ ${s.columns.map((c) => c.name).join("、")}`);
  });
  return [
    "用法：npm run g -- <命令> [参数]",
    "",
    "步骤（编号见 docs/add-game.md；→ 后面是管理页面总览里这一步产出的列）：",
    ...steps,
    "",
    "其他：",
    ...TOOLS.map((c) => row("", `${c.name} ${c.usage}`, TOOL_TEXT[c.name] ?? "")),
  ].join("\n");
}

function main() {
  const [name, ...rest] = process.argv.slice(2);
  if (!name || name === "help" || name === "-h" || name === "--help") {
    console.log(help());
    return;
  }
  const step = STEPS.find((s) => s.command?.name === name);
  const cmd = step?.command ?? TOOLS.find((c) => c.name === name);
  if (!cmd) {
    console.error(`没有命令 ${name}\n\n${help()}`);
    process.exit(1);
  }
  if (!cmd.run) {
    console.error(`${step ? `${step.doc}. ${step.name}：` : ""}${name} 还没实现。${step?.note ?? ""}`);
    process.exit(1);
  }
  const [script, ...fixed] = cmd.run;
  const child = spawn(join(ROOT_DIR, "node_modules", ".bin", "tsx"), [join(ROOT_DIR, script), ...fixed, ...rest], { cwd: ROOT_DIR, stdio: "inherit" });
  // Ctrl+C 同时发给子进程，由它收尾；这里只等它退出
  process.on("SIGINT", () => {});
  child.on("close", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
}

main();
