/**
 * train 的 add_hint 往 games/<appId>.hints.md 写提示。
 *
 * 提示是给 AI 兜底看的游戏规律，不是脚本的实现记录。以前只管往目标小节末尾追加，结果同一件事写好几遍、
 * 写满坐标/帧号/模板名/变化百分比。现在写之前先查：
 *   - 内容：不收坐标、帧号、百分比、模板/阈值这些实现细节（已经落在脚本和模板里了），太长的也不收
 *   - 重复：模型在系统提示里看到的是现在文件里的提示（按小节）；要补充、更正就 replace 改写那条。
 *     程序不按字面查重：同一件事换个说法字面相似度很低（实测重复的一对只有 0.29，不相干的也有 0.25），分不出来
 *   - 数量：一个小节最多 HINT_MAX_PER_SECTION 条，满了只能 replace 合并，不能再加
 *   - 位置：所有目标都会遇到的（弹窗、加载、通用画面）写「## 通用」，只跟这个目标有关的写「## <goal>」
 */
import { readFile, writeFile } from "node:fs/promises";
import { HINTS_GAME_SECTION } from "../config.js";
import { gameHintsPath } from "../paths.js";

/** 一条提示最多多少字 */
export const HINT_MAX_CHARS = 120;
/** 一个小节最多几条：满了只能改写合并 */
export const HINT_MAX_PER_SECTION = 15;

/** 实现细节：命中就不收，返回原因 */
const DETAIL_PATTERNS: [RegExp, string][] = [
  [/[（(]\s*\d{1,4}\s*,\s*\d{1,4}\s*[)）]|约\s*\d{1,4}\s*,\s*\d{1,4}|[xy]\s*[≈=]\s*\d/i, "坐标"],
  [/帧\s*[#\d]|\d{8}-\d{6}|\b\d{6}\/\d{4}\b/, "帧号"],
  [/\d+(\.\d+)?\s*%/, "画面变化百分比"],
  [/模板|阈值|\balts?\b|\bregion\b|\bsleep\b|\bwhen\b/i, "模板/阈值/脚本写法"],
  [/\b[a-z0-9]+(?:-[a-z0-9]+){2,}\b/, "模板名"],
];

export function hintProblems(text: string): string[] {
  const out = DETAIL_PATTERNS.filter(([re]) => re.test(text)).map(([, what]) => what);
  if ([...text].length > HINT_MAX_CHARS) out.push(`太长（${[...text].length} 字，最多 ${HINT_MAX_CHARS}）`);
  return out;
}

interface HintLine {
  section: string;
  /** 文件里的行号（0 起） */
  line: number;
  text: string;
}

/** 文件里所有小节下的「- 」提示（注释里的不算） */
function hintLines(src: string): HintLine[] {
  const out: HintLine[] = [];
  let section = "";
  let inComment = false;
  src.split("\n").forEach((raw, i) => {
    if (inComment) {
      if (raw.includes("-->")) inComment = false;
      return;
    }
    if (/^\s*<!--/.test(raw)) {
      if (!raw.includes("-->")) inComment = true;
      return;
    }
    const h2 = /^##\s+(.+?)\s*$/.exec(raw);
    if (h2) section = h2[1];
    else if (section && /^[-*]\s+/.test(raw)) out.push({ section, line: i, text: raw.replace(/^[-*]\s+/, "").trim() });
  });
  return out;
}

/** 给模型看的：现在文件里的提示，按小节 */
export function formatHints(src: string): string {
  const list = hintLines(src);
  if (!list.length) return "（还没有提示）";
  const by = new Map<string, string[]>();
  for (const h of list) by.set(h.section, [...(by.get(h.section) ?? []), `- ${h.text}`]);
  return [...by].map(([s, l]) => `## ${s}\n${l.join("\n")}`).join("\n\n");
}

/** 在小节末尾加一行；没有这个小节就新建（「通用」放在最前面） */
function appendToSection(src: string, section: string, line: string): string {
  const head = new RegExp(`^##\\s+${section.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "m").exec(src);
  if (head) {
    const bodyStart = src.indexOf("\n", head.index) + 1;
    const rest = src.slice(bodyStart);
    const next = /^##\s+/m.exec(rest);
    const at = next ? bodyStart + next.index : src.length;
    const before = src.slice(0, at).replace(/\s+$/, "");
    const after = src.slice(at).replace(/^\s+/, "");
    return `${before}\n${line}\n${after ? `\n${after}` : ""}`;
  }
  const firstH2 = /^##\s+/m.exec(src);
  if (section === HINTS_GAME_SECTION && firstH2) {
    return `${src.slice(0, firstH2.index)}## ${section}\n\n${line}\n\n${src.slice(firstH2.index)}`;
  }
  return `${src.replace(/\s+$/, "")}\n\n## ${section}\n\n${line}\n`;
}

/** 删掉一条提示，连同紧跟在它下面的注释行（出处、证实记录） */
function removeLine(src: string, line: number): string {
  const lines = src.split("\n");
  let end = line + 1;
  while (end < lines.length && /^\s*<!--.*-->\s*$/.test(lines[end])) end++;
  lines.splice(line, end - line);
  return lines.join("\n");
}

export interface WriteHint {
  app: string;
  goal: string;
  /** game：所有目标都用（「## 通用」）；goal：只对这个目标 */
  scope: "game" | "goal";
  text: string;
  /** 要改写的已有提示（原文，不带开头的 - ）：合并、更正时用，新的那条替换它 */
  replace?: string;
}

/** 写一条提示。不收时返回 ok:false 和原因（带上现有的提示，让模型改写） */
export async function writeHint(o: WriteHint): Promise<{ ok: boolean; message: string }> {
  const file = gameHintsPath(o.app);
  let src = await readFile(file, "utf8").catch(() => `# ${o.app} 的提示\n`);
  const text = o.text.replace(/\s*\n\s*/g, " ").replace(/^[-*]\s+/, "").trim();
  const section = o.scope === "game" ? HINTS_GAME_SECTION : o.goal;
  const all = hintLines(src);
  const current = `\n\n现在的提示：\n${formatHints(src)}`;

  const problems = hintProblems(text);
  if (problems.length) {
    return {
      ok: false,
      message:
        `没写：提示里有${problems.join("、")}。提示是给 AI 兜底看的游戏规律（什么画面、该做什么、要注意什么），` +
        `用画面上的文字和相对位置说（"弹窗右上角的 ✕"、"中间那张卡"），坐标、帧号、模板这些已经在脚本和模板里了，不用写。`,
    };
  }

  let old: HintLine | undefined;
  if (o.replace !== undefined) {
    const want = o.replace.replace(/^[-*]\s+/, "").trim();
    old = all.find((h) => h.text === want);
    if (!old) return { ok: false, message: `没写：找不到要改写的提示「${want}」，replace 要从现有提示里原样抄。${current}` };
  } else if (all.filter((h) => h.section === section).length >= HINT_MAX_PER_SECTION) {
    return {
      ok: false,
      message:
        `没写：「## ${section}」已经有 ${HINT_MAX_PER_SECTION} 条了。先看是不是已经说过；要补充就用 replace 把相关的那条改写成一条（原文照抄给 replace）。${current}`,
    };
  }

  const line = `- ${text}`;
  if (old && old.section === section) {
    const lines = src.split("\n");
    lines[old.line] = line;
    src = lines.join("\n");
  } else {
    if (old) src = removeLine(src, old.line);
    src = appendToSection(src, section, line);
  }
  await writeFile(file, src);
  return { ok: true, message: `已${old ? "改写" : "写进"} games/${o.app}.hints.md 的「## ${section}」：${line}` };
}
