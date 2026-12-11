/**
 * HTML 回放：把一局的存档拼成 report.html，逐步查看画面、AI 的理解、动作和结果。
 *
 * 用法：
 *   npx tsx src/report.ts <运行目录> [<运行目录> ...]
 *   例：npm run report -- runs/arifure/levelup/sessions/*-run
 *
 * 正式运行和生成知识的局结束时由 main.ts 自动生成；这个命令用来给旧的局补生成。
 * 图片用相对路径引用（NNNN.png / NNNN.mark.png），report.html 要和运行目录放在一起打开。
 * 只读存档、只写 report.html，不改其他文件。
 */
import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";

/* eslint-disable @typescript-eslint/no-explicit-any -- 存档 JSON 跨版本格式不完全一致，按可选字段读 */
type Json = any;

type Kind = "ai" | "human" | "error" | "replay" | "replay-wait" | "script" | "loading" | "recover" | "blocked";

const KIND_LABEL: Record<Kind, string> = {
  ai: "AI",
  human: "人类演示",
  error: "AI 失败",
  blocked: "被拦截",
  replay: "回放脚本",
  "replay-wait": "回放等待",
  script: "游戏脚本",
  loading: "加载跳过",
  recover: "自救",
};

function kindOf(s: Json): Kind {
  if (s.auto === "loading") return "loading";
  if (s.auto === "recover") return "recover";
  if (s.auto === "script") return "script";
  if (s.auto === "replay") return s.replay?.index !== undefined || s.replay?.rule || s.replay?.guide ? "replay" : "replay-wait";
  if (s.source === "human") return "human";
  if (s.error || !s.decision) return "error";
  if (s.verdict && s.verdict.ok === false) return "blocked";
  return "ai";
}

/** run.json 的 purpose */
const PURPOSE: Record<string, string> = {
  online: "正式运行",
  knowledge: "生成知识（早期预训练）",
  explore: "训练 · 探索",
  practice: "训练 · 练习",
  selftest: "训练 · 自测",
  verify: "验证",
  demo: "人类演示",
  regress: "线上回归",
};

const esc = (v: unknown) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const pct = (d: number | undefined) => (typeof d === "number" ? `${(d * 100).toFixed(1)}%` : "");

function localTime(iso: string | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** 一行「标签：内容」，内容为空就不输出 */
const row = (label: string, value: string, cls = "") => (value ? `<div class="kv ${cls}"><span class="k">${esc(label)}</span><span class="v">${value}</span></div>` : "");

const MET: Record<string, string> = { yes: '<b class="ok">✓ 达成</b>', no: '<b class="bad">✗ 未达成</b>', unknown: '<b class="dim">? 不确定</b>' };

function stepBody(s: Json, kind: Kind): string {
  const r = s.record ?? {};
  const st = s.decision?.step;
  const out: string[] = [];

  if (st) {
    const aiName = st.screen?.name;
    const shownName = r.screen && r.screen !== aiName ? `${esc(r.screen)} <span class="dim">（AI 叫它「${esc(aiName)}」）</span>` : esc(aiName);
    out.push(row("界面", `${shownName} <span class="tag">${esc(st.screen?.type)}</span>`));
    out.push(row("上步预期", MET[st.prevExpectMet] ?? ""));
    out.push(row("看到", esc(st.summary)));
    if (st.dialogText) out.push(row("对话", esc(st.dialogText)));
    out.push(row("进度", esc(st.progress)));
    const a = st.action ?? {};
    const pos = a.x !== null && a.x !== undefined ? ` (${a.x}, ${a.y})${a.toX !== null && a.toX !== undefined ? ` → (${a.toX}, ${a.toY})` : ""}` : "";
    const extra = [a.ms ? `${a.ms}ms` : "", a.key ? `键 ${a.key}` : ""].filter(Boolean).join(" ");
    out.push(row("动作", `<b>${esc(a.type)}</b>${esc(pos)} ${esc(extra)} ${a.target ? `「${esc(a.target)}」` : ""}`, "act"));
    out.push(row("理由", esc(a.reason)));
    out.push(row("预期", esc(a.expect)));
    if (s.why) out.push(row("为什么问 AI", esc(s.why)));
  } else {
    out.push(row("界面", esc(r.screen) + (r.screenType && r.screenType !== "unknown" ? ` <span class="tag">${esc(r.screenType)}</span>` : "")));
    if (s.match) out.push(row("识别", `${esc(s.match.name)} <span class="dim">指纹差 ${esc(s.match.dist)}</span>`));
    if (kind === "replay") out.push(row("脚本", `${esc(r.note)} <span class="dim">${s.replay.guide ? "像素差" : "指纹差"} ${esc(s.replay.dist)}</span>`));
    if (kind === "script" && s.script) {
      const by = s.script.template ? `模板「${esc(s.script.template)}」` : s.script.guide ? `引导标识「${esc(s.script.guide)}」` : "坐标";
      const rule = s.script.rule && s.script.rule !== s.script.label ? `规则「${esc(s.script.rule)}」 ` : "";
      out.push(row("脚本", `${esc(s.script.label)} <span class="dim">${rule}${by}${s.script.diff !== undefined ? ` 像素差 ${esc(s.script.diff)}` : ""}</span>`));
    }
    out.push(row("动作", `<b>${esc(r.action)}</b>`, "act"));
    if (kind === "human" && s.idleMs >= 1000) out.push(row("之前停了", `${(s.idleMs / 1000).toFixed(1)} 秒`));
  }

  if (s.error) out.push(row("错误", esc(s.error), "bad"));
  if (s.verdict && s.verdict.ok === false) out.push(row("守卫", `拦截：${esc(s.verdict.reason)}`, "bad"));
  out.push(row("结果", esc(r.result ?? s.result)));
  if (kind === "recover") out.push(row("原因", esc(s.sign?.detail)));
  else if (r.note && kind !== "replay" && kind !== "script") out.push(row("备注", esc(r.note)));
  if (s.stuck) out.push(row("卡住", `${esc(s.stuck.detail)} <span class="dim">（${esc(s.stuck.kind)}，自救 ${esc(s.stuck.level)} 级）</span>`, "bad"));
  if (r.events?.length) {
    const ev = r.events.map((e: string) => `<span class="ev${/levelup/.test(e) ? " up" : ""}">${esc(e)}</span>`).join(" ");
    out.push(row("上报", ev));
  }

  // 折叠区：元素、AI 收到的提示、原始 JSON
  const more: string[] = [];
  if (st?.elements?.length) {
    const items = st.elements
      .map((e: Json, i: number) => `<li><b>${i}</b> ${esc(e.label)} <span class="dim">${esc(e.kind)} (${esc(e.x)}, ${esc(e.y)}) ${esc(e.state)}</span></li>`)
      .join("");
    more.push(`<details><summary>画面元素（${st.elements.length}，编号对应标注图的蓝点）</summary><ol class="els">${items}</ol></details>`);
  }
  const sit = s.situation;
  if (sit) {
    const block = (title: string, lines: string[] | undefined) =>
      lines?.length ? `<div class="sit"><div class="dim">${esc(title)}</div><pre>${esc(lines.join("\n"))}</pre></div>` : "";
    const body = [
      block("系统提醒", sit.notes),
      block("界面提示", sit.screenHint),
      block("状态", sit.state),
      block("最近几步", sit.recent),
      block("相关事实", sit.facts),
    ].join("");
    if (body) more.push(`<details><summary>AI 收到的记忆</summary>${body}</details>`);
  }
  more.push(`<details><summary>原始 JSON</summary><pre class="raw">${esc(JSON.stringify(s, null, 2))}</pre></details>`);

  return out.join("") + `<div class="more">${more.join("")}</div>`;
}

/** 没有标注图的步（回放、自救）：在原图上用 CSS 画出点击位置 */
function overlay(s: Json, shot: Json): string {
  const r = s.record ?? {};
  if (!shot?.width || r.x === null || r.x === undefined || r.y === null || r.y === undefined) return "";
  const left = (r.x / shot.width) * 100;
  const top = (r.y / shot.height) * 100;
  return `<i class="tap" style="left:${left.toFixed(2)}%;top:${top.toFixed(2)}%"></i>`;
}

/** run.json 的回放信息：按 step 分段；早期的局是整个目标一段 */
/** 规则表脚本每条规则用了几次（run.json 的 script.steps[].rules） */
function scriptRulesText(sc: any): string {
  const steps: any[] = (sc?.steps ?? []).filter((s: any) => s.rules);
  return steps
    .map((s) => {
      const hits = (Object.entries(s.rules) as [string, number][]).sort((a, b) => b[1] - a[1]);
      return `${steps.length > 1 ? `${esc(s.goalStep)}：` : ""}${hits.map(([n, c]) => `${esc(n)} ×${c}`).join("、")}`;
    })
    .join("；");
}

function replayText(r: any): string {
  if (!r) return "";
  if (!r.segments) return `脚本 ${esc(r.steps)} 步，走到第 ${esc(r.reached)} 步`;
  const segs: any[] = r.segments;
  if (!segs.length) return "这局进入的步骤都没有回放脚本";
  return segs
    .map(
      (s) =>
        `${segs.length > 1 ? `${esc(s.goalStep)}：` : ""}脚本 ${esc(s.steps)} 步，走到第 ${esc(s.reached)} 步` +
        (s.rules ? `；画面规则 ${esc(s.rules)} 条，执行 ${esc(s.ruleExecs)} 次${s.rulesOff ? "（中途停用）" : ""}` : ""),
    )
    .join("；");
}

export async function writeReport(dir: string): Promise<string> {
  dir = resolve(dir);
  const run: Json = JSON.parse(await readFile(join(dir, "run.json"), "utf8").catch(() => "{}"));
  const files = (await readdir(dir)).filter((f) => /^\d{4}\.json$/.test(f)).sort();
  const steps: Json[] = await Promise.all(files.map(async (f) => JSON.parse(await readFile(join(dir, f), "utf8"))));

  let cum = 0;
  let level: number | null = null;
  const cards: string[] = [];
  const cells: string[] = [];
  for (const s of steps) {
    const kind = kindOf(s);
    const n = String(s.step).padStart(4, "0");
    const hasPng = existsSync(join(dir, `${n}.png`));
    const hasMark = existsSync(join(dir, `${n}.mark.png`));
    const cost: number = s.decision?.usage?.costUsd ?? 0;
    cum += cost;
    if (typeof s.level === "number") level = s.level;
    const r = s.record ?? {};
    const title = r.screen || s.decision?.step?.screen?.name || "";

    const img = hasPng
      ? `<div class="shot${hasMark ? " has-mark" : ""}" title="${hasMark ? "点击切换标注图 / 原图" : ""}">` +
        `<img loading="lazy" src="${n}.png" class="orig" alt="">` +
        (hasMark ? `<img loading="lazy" src="${n}.mark.png" class="mark" alt="">` : overlay(s, run.shot)) +
        `</div>`
      : `<div class="shot none">无截图</div>`;

    const meta = [
      s.decision?.ms ? `${(s.decision.ms / 1000).toFixed(1)}s` : "",
      cost ? `$${cost.toFixed(4)}` : "",
      cum ? `累计 $${cum.toFixed(3)}` : "",
      level !== null ? `Lv${level}` : "",
      s.frame && s.frame.stable === false ? "画面未稳定" : "",
    ]
      .filter(Boolean)
      .join(" · ");

    cards.push(
      `<section class="step k-${kind}" id="s${s.step}" data-step="${s.step}">` +
        img +
        `<div class="info"><header><span class="no">#${esc(s.step)}</span><span class="badge k-${kind}">${KIND_LABEL[kind]}</span>` +
        `<span class="title">${esc(title)}</span><span class="meta">${esc(meta)}</span></header>` +
        stepBody(s, kind) +
        `</div></section>`,
    );
    const up = r.events?.some((e: string) => /levelup/.test(e)) ? " up" : "";
    cells.push(`<a href="#s${s.step}" class="cell k-${kind}${up}" title="#${s.step} ${esc(KIND_LABEL[kind])} ${esc(title)} | ${esc(r.action)}"></a>`);
  }

  const ok = typeof run.stopReason === "string" && run.stopReason.startsWith("成功");
  const counts = (Object.keys(KIND_LABEL) as Kind[])
    .map((k) => [k, steps.filter((s) => kindOf(s) === k).length] as const)
    .filter(([, c]) => c > 0)
    .map(([k, c]) => `<span class="legend"><i class="cell k-${k}"></i>${KIND_LABEL[k]} ${c}</span>`)
    .join("");
  const name = `${run.appId ?? ""}${run.goalId ? ` / ${run.goalId}` : ""}`;
  const summary = [
    ["结果", `<b class="${ok ? "ok" : "bad"}">${esc(run.stopReason || "（未写总结，可能中途退出）")}</b>`],
    ["等级", esc(run.level ?? "?")],
    ["步数", `${esc(run.steps ?? steps.length)}（AI ${esc(run.llmCalls ?? "?")} 次，自动 ${esc(run.autoSteps ?? "?")} 步${run.replaySteps ? `，回放 ${esc(run.replaySteps)} 步` : ""}${run.scriptSteps ? `，游戏脚本 ${esc(run.scriptSteps)} 步` : ""}）`],
    ["耗时", run.minutes !== undefined ? `${esc(run.minutes)} 分钟` : ""],
    ["花费", run.costUsd !== undefined ? `$${esc(run.costUsd)}` : ""],
    ["开始", esc(localTime(run.startedAt))],
    ["用途", esc(PURPOSE[run.purpose] ?? run.purpose)],
    ["模型", esc([run.model, run.backend].filter(Boolean).join(" · "))],
    ["知识", esc(run.knowledge?.version ?? (run.knowledge === null ? "未使用" : ""))],
    ["回放", replayText(run.replay)],
    ["脚本规则", scriptRulesText(run.script)],
  ]
    .map(([k, v]) => row(k!, v!))
    .join("");

  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>回放 ${esc(name)} ${esc(basename(dir))}</title>
<style>
:root{--bg:#f6f7f9;--card:#fff;--fg:#1d2129;--dim:#86909c;--line:#e5e6eb;--ok:#16a34a;--bad:#dc2626;--sel:#2563eb;
--ai:#2563eb;--human:#0891b2;--error:#dc2626;--blocked:#ea580c;--replay:#16a34a;--script:#059669;--replay-wait:#86efac;--loading:#c9cdd4;--recover:#a855f7}
@media (prefers-color-scheme:dark){:root{--bg:#17181a;--card:#222326;--fg:#e5e6eb;--dim:#8a8f98;--line:#33353a;--loading:#4b4f57;--replay-wait:#2f6f45}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.55 -apple-system,BlinkMacSystemFont,"PingFang SC","Hiragino Sans",sans-serif}
.top{position:sticky;top:0;z-index:5;background:var(--bg);border-bottom:1px solid var(--line);padding:10px 20px}
h1{font-size:16px;margin:0 0 6px}h1 .dim{font-weight:normal;font-size:13px}
.summary{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:0 20px;margin-bottom:8px}
.timeline{display:flex;flex-wrap:wrap;gap:3px;margin:6px 0 4px}
.cell{display:inline-block;width:14px;height:14px;border-radius:3px;background:var(--c)}
.cell.up{outline:2px solid #f59e0b;outline-offset:1px}
.cell.cur{box-shadow:0 0 0 2px var(--bg),0 0 0 4px var(--sel)}
.legend{margin-right:14px;font-size:12px;color:var(--dim);white-space:nowrap}.legend .cell{width:10px;height:10px;vertical-align:-1px;margin-right:4px}
.hint{font-size:12px;color:var(--dim)}
main{padding:16px 20px 60vh;max-width:1200px}
.step{display:flex;gap:16px;background:var(--card);border:1px solid var(--line);border-left:4px solid var(--c);border-radius:8px;padding:12px;margin-bottom:12px;scroll-margin-top:var(--top,160px)}
.step.cur{box-shadow:0 0 0 2px var(--sel)}
.shot{position:relative;flex:0 0 260px;align-self:flex-start;border-radius:4px;overflow:hidden;background:#000;line-height:0}
.shot img{width:100%;display:block}
.shot.has-mark{cursor:pointer}.shot.has-mark .orig{display:none}.shot.has-mark.show-orig .orig{display:block}.shot.has-mark.show-orig .mark{display:none}
.shot.none{line-height:1.5;color:var(--dim);background:var(--bg);padding:40px 0;text-align:center}
.tap{position:absolute;width:28px;height:28px;margin:-14px 0 0 -14px;border:3px solid #ff2020;border-radius:50%;box-shadow:0 0 0 2px rgba(0,0,0,.5)}
.info{flex:1;min-width:0}
header{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;margin-bottom:6px}
.no{font-family:Menlo,monospace;color:var(--dim)}
.badge{font-size:12px;color:#fff;background:var(--c);border-radius:3px;padding:0 6px}
.badge.k-loading,.badge.k-replay-wait{color:var(--fg)}
.title{font-weight:600}.meta{margin-left:auto;font-size:12px;color:var(--dim)}
.kv{display:flex;gap:10px;padding:2px 0}.kv .k{flex:0 0 64px;color:var(--dim)}.kv .v{flex:1;min-width:0;overflow-wrap:anywhere}
.kv.act .v{font-family:Menlo,monospace;font-size:13px}.kv.bad .v{color:var(--bad)}
.ok{color:var(--ok)}.bad{color:var(--bad)}.dim{color:var(--dim)}
.tag{font-size:12px;color:var(--dim);border:1px solid var(--line);border-radius:3px;padding:0 4px}
.ev{font-size:12px;font-family:Menlo,monospace;background:var(--bg);border-radius:3px;padding:0 4px}.ev.up{background:#f59e0b;color:#000}
.more{margin-top:6px}details{margin-top:4px}summary{cursor:pointer;color:var(--dim);font-size:13px}
pre{margin:4px 0;white-space:pre-wrap;font:12px/1.5 Menlo,monospace;background:var(--bg);padding:8px;border-radius:4px}
pre.raw{max-height:480px;overflow:auto}.els{margin:4px 0;padding-left:20px;font-size:13px}.els li{list-style:none;margin-left:-20px}
.sit{margin-top:6px}
${(Object.keys(KIND_LABEL) as Kind[]).map((k) => `.k-${k}{--c:var(--${k})}`).join("")}
@media (max-width:700px){.step{flex-direction:column}.shot{flex-basis:auto;width:100%;max-width:320px}}
</style>
</head>
<body>
<div class="top">
<h1>${esc(name)} <span class="dim">${esc(basename(dir))}</span></h1>
<div class="summary">${summary}</div>
<div class="timeline">${cells.join("")}</div>
<div>${counts}<span class="hint">← → 或 J K 翻步，点截图切换标注图 / 原图，M 全部切换</span></div>
</div>
<main>${cards.join("\n") || '<p class="dim">这一局没有步骤存档。</p>'}</main>
<script>
(()=>{
const steps=[...document.querySelectorAll(".step")];
const cells=[...document.querySelectorAll(".timeline .cell")];
const bar=document.querySelector(".top");
const setTop=()=>document.documentElement.style.setProperty("--top",bar.offsetHeight+12+"px");
setTop();addEventListener("resize",setTop);
let cur=-1;
function select(i,scroll){
  if(i<0||i>=steps.length)return;
  steps[cur]?.classList.remove("cur");cells[cur]?.classList.remove("cur");
  cur=i;steps[i].classList.add("cur");cells[i].classList.add("cur");
  if(scroll)steps[i].scrollIntoView({block:"start"});
  history.replaceState(null,"","#"+steps[i].id);
}
cells.forEach((c,i)=>c.addEventListener("click",e=>{e.preventDefault();select(i,true)}));
steps.forEach((s,i)=>s.addEventListener("click",()=>select(i,false)));
document.querySelectorAll(".shot.has-mark").forEach(s=>s.addEventListener("click",()=>s.classList.toggle("show-orig")));
addEventListener("keydown",e=>{
  if(e.metaKey||e.ctrlKey||e.altKey||/INPUT|TEXTAREA/.test(e.target.tagName))return;
  if(e.key==="ArrowRight"||e.key==="j"){e.preventDefault();select(cur<0?0:cur+1,true)}
  else if(e.key==="ArrowLeft"||e.key==="k"){e.preventDefault();select(cur<0?0:cur-1,true)}
  else if(e.key==="m"){const all=document.querySelectorAll(".shot.has-mark");const on=![...all].every(s=>s.classList.contains("show-orig"));all.forEach(s=>s.classList.toggle("show-orig",on))}
});
const h=steps.findIndex(s=>"#"+s.id===location.hash);
if(h>=0)select(h,true);
})();
</script>
</body>
</html>
`;
  const out = join(dir, "report.html");
  await writeFile(out, html);
  return out;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const dirs = process.argv.slice(2).filter((a) => !a.startsWith("-"));
  if (!dirs.length) {
    console.error("用法：npx tsx src/report.ts <运行目录> [<运行目录> ...]");
    process.exit(1);
  }
  let failed = 0;
  for (const d of dirs) {
    try {
      console.log(await writeReport(d));
    } catch (err) {
      failed += 1;
      console.error(`${d}：${(err as Error).message}`);
    }
  }
  process.exit(failed ? 1 : 0);
}
