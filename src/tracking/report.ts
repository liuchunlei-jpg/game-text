/**
 * 打点校验报告：版式照 H5 Helper 导出的报告（fl.stg.g123.jp/h5-helper/tracking.html），规则用 yaml 里配置的。
 *
 * 用法：
 *   npm run g -- tracking-report <局目录> [--stage1 <阶段 1 的局目录>]
 *
 * 读局目录里的 tracking.json（recorder.ts 录的），按每一步的成功条件（yaml 的 success）判，写到 <局目录>/tracking-report/：
 *   index.html       报告：一般校验 / 异常检测校验 / 事件时间轴，直接双击打开
 *   data.json        同样的内容，机器可读（字段名跟 H5 Helper 导出的 data.json 一致）
 *   stageN_screenshot_K.jpg、events/   截图
 *
 * 一行是 yaml 里的一步：规则是这一步的成功条件拆开的每一条，全满足算通过；做到了但没满足算失败；没做到算未检测到。
 * 两个阶段分成两个目标跑的游戏（tracking: 1 和 tracking: 2 各一局）：给阶段 2 的局出报告时，
 * 自动找同一款游戏最近一次阶段 1 的局合成一份；也可以用 --stage1 指定。
 * 步骤表下面还有一张「上报细则」表：一行是一种事件，按 games/tracking-rules.json 逐条查字段（少字段、类型不对）、
 * 时间和顺序、重复、缺失、字段一致（detail.ts）；细则只写进报告，不影响这一局算不算成功。没有规则文件就没有这张表。
 * 打点校验的局结束时由 main.ts 自动生成；这个命令用来重新生成。不连任何外部服务。
 */
import { existsSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { RUNS_DIR } from "../paths.js";
import { toReport } from "../signals.js";
import { capturePaths, describeSuccess, explain } from "../success.js";
import { loadTrackingRules, validateRecord, type DetailResult } from "./detail.js";
import { TRACKING_FILE, type RecordedEvent, type RecordedStep, type TrackingRecord } from "./recorder.js";

const OUT_DIR = "tracking-report";

interface ReportItem {
  name: string;
  errorMessages: string[];
  successMessages: string[];
  screenshot?: string;
  /** 没做到的步：要校验什么（只在页面上显示） */
  pending?: string;
  /** 跳过的步（这款游戏没有这个功能）：原因 */
  skipped?: string;
}

/** 一局的录制和它所在的目录 */
interface Source {
  dir: string;
  record: TrackingRecord;
}

async function loadRecord(dir: string): Promise<TrackingRecord | null> {
  try {
    return JSON.parse(await readFile(join(dir, TRACKING_FILE), "utf8"));
  } catch {
    return null;
  }
}

/** 一步 → 报告的一行。截图取让这一步达成的那条上报的，没有就取这一步最后一张 */
function stepItem(record: TrackingRecord, i: number): ReportItem {
  const st: RecordedStep = record.steps[i];
  const name = `${st.name}（${st.id}）`;
  if (st.startedAt === null) return { name, errorMessages: [], successMessages: [], pending: describeSuccess(st.success) };
  if (st.skipped) {
    const last = record.events.findLast((e) => e.step === i && e.screenshot);
    return { name, errorMessages: [], successMessages: [], pending: describeSuccess(st.success), skipped: st.skipped, screenshot: last?.screenshot ?? undefined };
  }
  const capture = capturePaths(record.steps.map((s) => s.success));
  const of = (events: RecordedEvent[]) => events.map((e) => toReport(e.body, capture, e.account, new Date(e.timestamp).toISOString()));
  const inStep = record.events.filter((e) => e.step === i);
  // 当前账号到这一步为止的上报
  const inAccount = record.events.filter((e) => e.account === st.account && e.step <= i);
  const rules = explain(st.success, of(inAccount), of(inStep));
  const wanted = new Set([...st.success.events, ...st.success.stepEvents, ...st.success.forbid]);
  const shots = inStep.filter((e) => e.screenshot);
  // 条件在前面的步里就已经满足时（比如第一关过关同时发了 g_milestone 和升级），这一步自己没有上报：取前面满足条件的那条的截图
  const levelOf = (e: RecordedEvent) => Number((e.body.payload as any)?.role?.level);
  const earlier = inAccount.filter((e) => e.screenshot && (wanted.has(e.body.type) || (st.success.levelGte !== undefined && levelOf(e) >= st.success.levelGte)));
  const shot = shots.findLast((e) => wanted.has(e.body.type)) ?? shots.at(-1) ?? earlier.at(-1);
  return {
    name,
    errorMessages: rules.filter((r) => !r.ok).map((r) => r.text),
    successMessages: rules.filter((r) => r.ok).map((r) => r.text),
    screenshot: shot?.screenshot ?? undefined,
  };
}

/** 同一款游戏最近一次录到阶段 1 的局（在 before 之前开始的） */
async function findStage1(appId: string, before: number): Promise<Source | null> {
  const root = join(RUNS_DIR, appId);
  const files = (await readdir(root, { recursive: true }).catch(() => [] as string[])).filter((f) => f.endsWith(TRACKING_FILE));
  let best: Source | null = null;
  for (const f of files) {
    const dir = dirname(join(root, f));
    const record = await loadRecord(dir);
    if (!record?.steps?.some((s) => s.stage === 1 && s.startedAt !== null) || record.startedAt >= before) continue;
    if (!best || record.startedAt > best.record.startedAt) best = { dir, record };
  }
  return best;
}

const esc = (v: unknown) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function clock(ms: number): string {
  const d = new Date(ms);
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

/** 和 H5 Helper 报告同一个判断：有错误 → 失败；有通过的规则 → 通过；都没有 → 未检测到 */
function status(item: ReportItem): { cls: string; text: string } {
  if (item.skipped) return { cls: "skip", text: "⏭ 跳过" };
  if (item.errorMessages.length) return { cls: "bad", text: "❌ 失败" };
  if (item.successMessages.length) return { cls: "ok", text: "✅ 通过" };
  return { cls: "warn", text: "⚠️ 未检测到" };
}

function tableHtml(title: string, desc: string, cls: string, items: ReportItem[], note: string): string {
  const rows = items
    .map((item) => {
      const st = status(item);
      const rules =
        item.errorMessages.length || item.successMessages.length
          ? `<ul>${item.errorMessages.map((m) => `<li class="bad">${esc(m)}</li>`).join("")}${item.successMessages.map((m) => `<li class="ok">${esc(m)}</li>`).join("")}</ul>`
          : item.skipped
            ? `<div class="skip">没有校验，跳过了：${esc(item.skipped)}</div><span class="dim">本来要校验：${esc(item.pending)}</span>`
            : `<span class="dim">没做到这一步。要校验：${esc(item.pending)}</span>`;
      const shot = item.screenshot ? `<img class="shot" loading="lazy" src="${esc(item.screenshot)}" alt="截图">` : "无截图";
      return `<tr><td class="name">${esc(item.name)}</td><td>${rules}</td><td><b class="${st.cls}">${st.text}</b></td><td>${shot}</td></tr>`;
    })
    .join("");
  return (
    `<div class="panel"><div class="ptitle"><i></i>${esc(title)}</div><div class="pdesc ${cls}">${esc(desc)}</div>${note ? `<div class="pnote">${esc(note)}</div>` : ""}` +
    (items.length
      ? `<table><thead><tr><th style="width:240px">步骤</th><th>规则</th><th style="width:150px">通过</th><th style="width:160px">截图</th></tr></thead><tbody>${rows}</tbody></table>`
      : `<div class="empty">暂无${esc(title)}数据</div>`) +
    `</div>`
  );
}

/** 一个阶段的「上报细则」：一行是规则文件里的一种事件，把这个阶段里这种事件的每一条的结果合在一起 */
function eventItems(n: 1 | 2, sources: Source[], details: DetailResult[], shotOf: Map<RecordedEvent, string>): ReportItem[] {
  const d0 = details[0];
  if (!d0) return [];
  const tally = (list: string[]) => {
    const count = new Map<string, number>();
    for (const m of list) count.set(m, (count.get(m) ?? 0) + 1);
    return [...count].map(([m, k]) => (k > 1 ? `${m}（${k} 条）` : m));
  };
  return d0.targets.map((type): ReportItem => {
    if (d0.serverOnly.includes(type)) return { name: type, errorMessages: [], successMessages: [], skipped: "服务端发的事件，浏览器里看不到" };
    const errors: string[] = [];
    const passed: string[] = [];
    let shot: string | undefined;
    let badShot: string | undefined;
    let seen = 0;
    sources.forEach((src, k) => {
      for (const e of src.record.events) {
        if (e.body.type !== type || src.record.steps[e.step]?.stage !== n) continue;
        const c = details[k]?.checks.get(e);
        if (!c) continue;
        seen++;
        errors.push(...c.errors);
        passed.push(...c.passed);
        shot = shotOf.get(e) ?? shot;
        if (c.errors.length) badShot ??= shotOf.get(e);
      }
      errors.push(...(details[k]?.missing ?? []).filter((m) => m.stage === n && m.type === type).map((m) => m.message));
    });
    return {
      name: seen > 1 ? `${type}（${seen} 条）` : type,
      errorMessages: tally(errors),
      successMessages: seen && !errors.length && !passed.length ? ["录到了，规则文件里没有针对它的检查"] : tally(passed),
      screenshot: badShot ?? shot,
      pending: "这个阶段没有录到这个事件",
    };
  });
}

function eventTableHtml(items: ReportItem[]): string {
  if (!items.length) return "";
  const rows = items
    .map((item) => {
      const st = status(item);
      const rules =
        item.errorMessages.length || item.successMessages.length
          ? `<ul>${item.errorMessages.map((m) => `<li class="bad">${esc(m)}</li>`).join("")}${item.successMessages.map((m) => `<li class="ok">${esc(m)}</li>`).join("")}</ul>`
          : `<span class="dim">${esc(item.skipped ? `不校验：${item.skipped}` : item.pending)}</span>`;
      const shot = item.screenshot ? `<img class="shot" loading="lazy" src="${esc(item.screenshot)}" alt="截图">` : "无截图";
      return `<tr><td class="name">${esc(item.name)}</td><td>${rules}</td><td><b class="${st.cls}">${st.text}</b></td><td>${shot}</td></tr>`;
    })
    .join("");
  return (
    `<div class="panel" style="margin-top:16px"><div class="ptitle"><i></i>上报细则</div>` +
    `<div class="pnote">按规则文件（games/tracking-rules.json）逐条检查这个阶段录到的上报：字段、时间和顺序、重复、缺失、字段一致。同一种事件有几条时结果合在一行；哪一条出的错看「事件时间轴」。</div>` +
    `<table><thead><tr><th style="width:240px">事件名称</th><th>规则</th><th style="width:150px">通过</th><th style="width:160px">截图</th></tr></thead><tbody>${rows}</tbody></table></div>`
  );
}

/** 时间轴：每一局按时间列出录到的每条上报，中间插入「第 N 步」「刷新」的分隔 */
function timelineHtml(sources: Source[], shotOf: Map<RecordedEvent, string>, details: DetailResult[]): string {
  const out: string[] = [];
  for (const [k, { dir, record }] of sources.entries()) {
    out.push(`<div class="mark stage">${esc(record.goalId)} <span class="dim">${esc(dir)}</span></div>`);
    type Row = { at: number; html: string };
    const rows: Row[] = [];
    record.steps.forEach((s, i) => {
      if (s.startedAt !== null) rows.push({ at: s.startedAt, html: `<div class="mark">第 ${i + 1} 步「${esc(s.name)}」${s.stage === 2 ? "（异常检测）" : ""} <span class="dim">${esc(clock(s.startedAt))}</span></div>` });
    });
    for (const r of record.refreshes) rows.push({ at: r.timestamp, html: `<div class="mark sub">刷新 <span class="dim">${esc(clock(r.timestamp))}</span></div>` });
    for (const e of record.events) {
      const level = (e.body.payload as any)?.role?.level;
      const shot = shotOf.get(e);
      const check = details[k]?.checks.get(e);
      const checked = check
        ? `<ul>${check.errors.map((m) => `<li class="bad">${esc(m)}</li>`).join("")}</ul>` +
          (check.passed.length ? `<details><summary>通过的规则 ${check.passed.length} 条</summary><ul>${check.passed.map((m) => `<li class="ok">${esc(m)}</li>`).join("")}</ul></details>` : "")
        : "";
      rows.push({
        at: e.timestamp,
        html:
          `<div class="ev"><i class="dot${check ? (check.errors.length ? " bad" : " ok") : ""}"></i><div class="evmain"><div><span class="time">${esc(clock(e.timestamp))}</span> <b>${esc(e.body.type)}</b>` +
          `${level !== undefined ? ` <span class="tag">等级 ${esc(level)}</span>` : ""}</div>${checked}` +
          `<details><summary>payload</summary><pre>${esc(JSON.stringify(e.body.payload, null, 2))}</pre></details></div>` +
          `${shot ? `<img class="shot" loading="lazy" src="${esc(shot)}" alt="截图">` : ""}</div>`,
      });
    }
    for (const m of details[k]?.missing ?? [])
      rows.push({ at: m.timestamp, html: `<div class="ev"><i class="dot bad"></i><div class="evmain"><b class="bad">缺 ${esc(m.type)}</b> <span class="bad">${esc(m.message)}</span></div></div>` });
    // 稳定排序：同一时刻步骤、刷新的分隔排在上报前面（它们先放进去的）
    out.push(...rows.sort((a, b) => a.at - b.at).map((r) => r.html));
  }
  if (!out.length) return `<div class="panel"><div class="empty">暂无事件</div></div>`;
  return `<div class="panel"><div class="ptitle"><i></i>事件时间轴</div><div class="pdesc dim">按时间列出录到的每一条平台上报和它的内容；截图是上报发出那一刻的画面。</div>${out.join("")}</div>`;
}

function renderHtml(o: {
  url: string;
  generateTime: string;
  stage1: ReportItem[];
  stage2: ReportItem[];
  events1: ReportItem[];
  events2: ReportItem[];
  details: DetailResult[];
  sources: Source[];
  shotOf: Map<RecordedEvent, string>;
  notes: Record<1 | 2, string>;
}): string {
  const count = (items: ReportItem[]) => {
    const all = items.map((i) => status(i).cls);
    if (!items.length) return "没有数据";
    const skipped = all.filter((c) => c === "skip").length;
    return `通过 ${all.filter((c) => c === "ok").length} · 失败 ${all.filter((c) => c === "bad").length} · 未检测到 ${all.filter((c) => c === "warn").length}${skipped ? ` · 跳过 ${skipped}` : ""}`;
  };
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>H5 游戏事件报告</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#fff;color:#000;font:14px/22px -apple-system,BlinkMacSystemFont,"PingFang SC","Hiragino Sans",sans-serif;padding-bottom:20px}
.wrap{max-width:1440px;margin:0 auto;padding:0 16px}
@media(min-width:1024px){.wrap{padding:0 120px}}
h1{font-size:36px;line-height:40px;font-weight:600;text-align:center;margin:0 0 48px;padding:24px 0;box-shadow:inset 0 -3px 0 #90c5fe}
h3{font-size:18px;font-weight:600;margin:0}
.head{display:flex;justify-content:space-between;align-items:center;margin-bottom:12px}
.head span{font-size:16px;font-weight:600}
.url{background:#f3f4f6;border-radius:8px;padding:24px}
.url div{background:#fff;border:1px solid rgba(0,0,0,.15);border-radius:6px;padding:8px 12px;font-size:16px;word-break:break-all}
.tabs{display:flex;gap:32px;border-bottom:1px solid rgba(0,0,0,.06);margin:16px 0 24px;position:sticky;top:0;background:#fff;z-index:10}
.tabs button{padding:12px 0;font:inherit;background:none;border:0;border-bottom:2px solid transparent;cursor:pointer;color:#000}
.tabs button:hover{color:#3699ff}
.tabs button.on{color:#3699ff;font-weight:600;border-color:#3699ff}
.tabs small{color:#86909c;font-weight:400;margin-left:6px}
.tab{display:none}.tab.on{display:block}
.panel{background:#f3f4f6;border-radius:8px;padding:16px}
.ptitle{display:flex;gap:12px;align-items:center;font-size:16px;font-weight:600;margin-bottom:12px}
.ptitle i{width:6px;height:24px;background:#000;border-radius:2px}
.pdesc{font-weight:500;margin-bottom:12px}.pdesc.green{color:rgba(0,128,0,.88)}.pdesc.orange{color:rgba(250,141,21,.88)}
.pnote{margin-bottom:12px;color:#4b5563}
table{width:100%;background:#fff;border-radius:8px;overflow:hidden;border-collapse:collapse}
th{background:#000;color:#fff;font-weight:600;text-align:left;padding:12px;height:48px}
td{padding:12px;vertical-align:middle;border-bottom:1px solid #f3f4f6}
tbody tr:nth-child(even){background:rgba(0,0,0,.02)}
tbody tr:hover{background:rgba(0,0,0,.15)}
td.name{font-weight:700;color:#111928}
ul{margin:0;padding-left:20px}li{margin:2px 0}
.ok{color:#15803d}.bad{color:#ef4444}.warn{color:#f97316}.dim{color:#86909c}
b.ok{color:#16a34a}b.bad{color:#dc2626}.skip{color:#6b7280}div.skip{font-weight:600;color:#374151}
.shot{max-width:122px;max-height:216px;border-radius:4px;cursor:pointer;object-fit:cover;display:block}
.shot:hover{opacity:.8}
.empty{text-align:center;color:#9ca3af;font-style:italic;padding:40px 0;background:#fff;border-radius:8px}
.mark{margin:14px 0 6px;font-weight:600;color:#111928}.mark.sub{font-weight:500;color:#4b5563;margin-top:8px}.mark.stage{font-size:16px;color:#000;margin-top:20px}.mark.stage .dim{font-size:12px;font-weight:400}
.ev{display:flex;gap:12px;background:#fff;border-radius:6px;padding:10px 12px;margin-bottom:6px;align-items:flex-start}
.ev .dot{flex:0 0 10px;height:10px;border-radius:50%;margin-top:6px;background:#d1d5db}.ev .dot.ok{background:#22c55e}.ev .dot.bad{background:#ef4444}
.evmain{flex:1;min-width:0}
.time{font-family:Menlo,monospace;color:#3b82f6}
.tag{font-size:12px;border:1px solid #d1d5db;border-radius:3px;padding:0 4px;color:#6b7280}.tag.bad{border-color:#fca5a5;color:#dc2626}
summary{cursor:pointer;color:#86909c;font-size:13px}
pre{margin:4px 0;white-space:pre-wrap;word-break:break-all;font:11px/1.5 Menlo,monospace;background:#f3f4f6;padding:8px;border-radius:4px;max-height:260px;overflow:auto}
#viewer{position:fixed;inset:0;background:rgba(0,0,0,.9);display:none;align-items:center;justify-content:center;z-index:1000}
#viewer.on{display:flex}#viewer img{max-width:90%;max-height:90vh;border-radius:8px}
</style>
</head>
<body>
<div class="wrap">
<h1>H5 游戏事件报告</h1>
<div class="head"><h3>游戏URL</h3><span>生成时间：${esc(o.generateTime)}</span></div>
<div class="url"><div>${esc(o.url)}</div></div>
<h3 style="margin-top:24px">事件报告</h3>
<div class="tabs">
<button data-tab="stage1" class="on">一般校验<small>${esc(count(o.stage1))}</small></button>
<button data-tab="stage2">异常检测校验<small>${esc(count(o.stage2))}</small></button>
<button data-tab="timeline">事件时间轴</button>
</div>
<div class="tab on" id="stage1">${tableHtml("一般校验", "基础事件校验，检查游戏中基本的打点事件是否正确触发和传递。", "green", o.stage1, o.notes[1])}${eventTableHtml(o.events1)}</div>
<div class="tab" id="stage2">${tableHtml("异常检测校验", "高级异常检测校验，检查游戏中可能出现的异常情况和边界条件。", "orange", o.stage2, o.notes[2])}${eventTableHtml(o.events2)}</div>
<div class="tab" id="timeline">${timelineHtml(o.sources, o.shotOf, o.details)}</div>
</div>
<div id="viewer"><img alt=""></div>
<script>
(()=>{
const tabs=[...document.querySelectorAll(".tabs button")];
tabs.forEach(b=>b.addEventListener("click",()=>{
  tabs.forEach(x=>x.classList.toggle("on",x===b));
  document.querySelectorAll(".tab").forEach(t=>t.classList.toggle("on",t.id===b.dataset.tab));
}));
const viewer=document.getElementById("viewer");
document.addEventListener("click",e=>{
  if(e.target.classList&&e.target.classList.contains("shot")){viewer.querySelector("img").src=e.target.src;viewer.classList.add("on")}
  else if(viewer.contains(e.target))viewer.classList.remove("on");
});
addEventListener("keydown",e=>{if(e.key==="Escape")viewer.classList.remove("on")});
})();
</script>
</body>
</html>
`;
}

/**
 * 给一局生成打点校验报告，返回 index.html 的路径；这一局没有录打点时返回 null。
 * stage1Dir：阶段 1 取自另一局（这一局只有阶段 2 时；不给就自动找最近的）。
 */
export async function writeTrackingReport(runDir: string, stage1Dir?: string): Promise<string | null> {
  runDir = resolve(runDir);
  const record = await loadRecord(runDir);
  if (!record) return null;
  const sources: Source[] = [{ dir: runDir, record }];
  const notes: Record<1 | 2, string> = { 1: "", 2: "" };

  if (!record.steps.some((s) => s.stage === 1)) {
    const other = stage1Dir
      ? await loadRecord(resolve(stage1Dir)).then((r) => (r ? { dir: resolve(stage1Dir), record: r } : null))
      : await findStage1(record.appId, record.startedAt);
    if (other?.record.steps.some((s) => s.stage === 1)) {
      sources.unshift(other);
      notes[1] = `来自另一局：${other.dir}`;
    } else if (stage1Dir) {
      throw new Error(`${stage1Dir} 里没有阶段 1 的打点录制`);
    }
  }

  const out = join(runDir, OUT_DIR);
  await rm(out, { recursive: true, force: true });
  await mkdir(join(out, "events"), { recursive: true });

  // 上报截图拷进报告目录（报告目录自己就能打开、能打包）
  const shotOf = new Map<RecordedEvent, string>();
  for (const [k, src] of sources.entries()) {
    for (const e of src.record.events) {
      if (!e.screenshot || !existsSync(join(src.dir, e.screenshot))) continue;
      const name = `events/r${k + 1}-${e.screenshot.split("/").pop()}`;
      await copyFile(join(src.dir, e.screenshot), join(out, name));
      shotOf.set(e, name);
    }
  }

  const items = async (n: 1 | 2) => {
    const list: ReportItem[] = [];
    for (const src of sources) {
      for (const [i, st] of src.record.steps.entries()) {
        if (st.stage !== n) continue;
        const item = stepItem(src.record, i);
        if (item.screenshot && existsSync(join(src.dir, item.screenshot))) {
          const file = `stage${n}_screenshot_${list.length}${extname(item.screenshot)}`;
          await copyFile(join(src.dir, item.screenshot), join(out, file));
          item.screenshot = file;
        } else delete item.screenshot;
        list.push(item);
      }
    }
    return list;
  };
  const stage1 = await items(1);
  const stage2 = await items(2);

  // 上报细则：有规则文件才查
  const rule = await loadTrackingRules();
  const details = rule ? sources.map((s) => validateRecord(s.record, rule)) : [];
  const events1 = stage1.length ? eventItems(1, sources, details, shotOf) : [];
  const events2 = stage2.length ? eventItems(2, sources, details, shotOf) : [];

  const generateTime = new Date().toLocaleString("zh-CN");
  const plain = ({ pending: _, ...item }: ReportItem) => item;
  const firstStage2 = sources.flatMap((s) => s.record.steps).find((s) => s.stage === 2 && s.startedAt !== null);
  const data = {
    reportData: stage1.map(plain),
    reportDataStage2: stage2.map(plain),
    eventReportData: events1.map(plain),
    eventReportDataStage2: events2.map(plain),
    url: record.url,
    generateTime,
    reportId: crypto.randomUUID(),
    extraReportData: {
      trackingEventsData: sources.flatMap((s) =>
        s.record.events.map((e) => ({
          event: e.body,
          timestamp: e.timestamp,
          screenshot: shotOf.get(e) ?? null,
          goalStep: s.record.steps[e.step]?.id,
          errorMessages: details[sources.indexOf(s)]?.checks.get(e)?.errors ?? [],
          successMessages: details[sources.indexOf(s)]?.checks.get(e)?.passed ?? [],
        })),
      ),
      refreshEventsData: sources.flatMap((s) => s.record.refreshes.map((r) => ({ timestamp: r.timestamp }))),
      enterSecondStageTime: firstStage2?.startedAt ?? null,
    },
  };
  await writeFile(join(out, "data.json"), JSON.stringify(data, null, 2));
  const html = join(out, "index.html");
  await writeFile(html, renderHtml({ url: record.url, generateTime, stage1, stage2, events1, events2, details, sources, shotOf, notes }));
  return html;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { stage1: { type: "string" } } });
  if (positionals.length !== 1) {
    console.error("用法：npm run g -- tracking-report <局目录> [--stage1 <阶段 1 的局目录>]");
    process.exit(1);
  }
  const html = await writeTrackingReport(positionals[0], values.stage1);
  if (!html) {
    console.error(`${positionals[0]} 里没有 ${TRACKING_FILE}：这一局没有录打点（目标要写 tracking: 1 或 2）`);
    process.exit(1);
  }
  console.log(html);
}
