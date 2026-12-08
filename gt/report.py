"""覆盖率评测：用录到的真实点击，自动统计"不用大模型的翻译"能覆盖多少操作。

对每一次点击，看点击位置上有没有被翻译出来的元素：
    ✅ 已翻译   点在一段 OCR 文字上，且术语表里有它
    🟡 有文字   点在一段 OCR 文字上，但术语表里没收录（补术语表就能解决）
    ❌ 无文字   附近没有任何文字（多半是图标，需要图标库或小模型）

用法：
    python -m gt.report sessions/20261208-160000
输出：
    <session>/report/index.html            可视化报告
    <session>/report/summary.json          汇总数字
    <session>/report/glossary_suggestions.yaml  没收录的文字，按出现次数排序，填好中文后合并进 glossary.yaml
    <session>/report/icons/                ❌ 点击位置的截图小块，可作为图标库的素材
"""
from __future__ import annotations

import argparse
import html
import json
from collections import Counter
from pathlib import Path

import imagehash
import yaml
from PIL import Image, ImageDraw

from .ocr import OcrBox, OcrEngine
from .translate import DEFAULT_GLOSSARY, DEFAULT_MEMORY, Glossary, ScreenMemory, render, translate_image

VERDICT = {"known": "✅ 已翻译", "text": "🟡 有文字未收录", "none": "❌ 无文字"}


def load_events(session: Path) -> list[dict]:
    path = session / "events.jsonl"
    return [json.loads(line) for line in path.read_text("utf-8").splitlines() if line.strip()]


def cached_ocr(session: Path, ev: dict, img: Image.Image, engine: OcrEngine, tag: str = "full") -> list[OcrBox]:
    """OCR 结果缓存起来：改了术语表重跑报告时不用重新识别。tag 区分是否裁剪过。"""
    cache = session / "ocr" / (Path(ev["image"]).stem + f".{engine.backend}.{tag}.json")
    if cache.exists():
        return [OcrBox(d["text"], tuple(d["box"]), d["score"]) for d in json.loads(cache.read_text("utf-8"))]
    boxes = engine(img)
    cache.parent.mkdir(exist_ok=True)
    cache.write_text(json.dumps([b.to_dict() for b in boxes], ensure_ascii=False), "utf-8")
    return boxes


def hit_element(doc: dict, x: float, y: float) -> dict | None:
    """点击位置落在哪个文字元素上。文字框比按钮小，所以把框适当放大再判断。"""
    best, best_d = None, 1e9
    for el in doc["elements"]:
        x0, y0, x1, y1 = el["box"]
        h = y1 - y0
        mx, my = max(16, 1.0 * h), max(12, 0.8 * h)
        if x0 - mx <= x <= x1 + mx and y0 - my <= y <= y1 + my:
            d = abs(x - (x0 + x1) / 2) + abs(y - (y0 + y1) / 2)
            if d < best_d:
                best, best_d = el, d
    return best


def annotate(img: Image.Image, doc: dict, ev: dict, out: Path, width: int = 640) -> None:
    im = img.convert("RGB").copy()
    d = ImageDraw.Draw(im)
    lw = max(2, im.width // 400)
    for el in doc["elements"]:
        color = (40, 200, 80) if el["zh"] else (255, 170, 0)
        d.rectangle(el["box"], outline=color, width=lw)
    for x, y in doc["orphan_red_dots"]:
        d.ellipse((x - 10, y - 10, x + 10, y + 10), outline=(255, 0, 255), width=lw)
    if ev.get("x") is not None:
        x, y, r = ev["x"], ev["y"], max(14, im.width // 60)
        d.ellipse((x - r, y - r, x + r, y + r), outline=(255, 30, 30), width=lw * 2)
        d.line((x - r * 1.6, y, x + r * 1.6, y), fill=(255, 30, 30), width=lw)
        d.line((x, y - r * 1.6, x, y + r * 1.6), fill=(255, 30, 30), width=lw)
    im.thumbnail((width, width * 4))
    im.save(out, quality=85)


def cluster_screens(hashes: list[imagehash.ImageHash], threshold: int = 10) -> int:
    reps: list[imagehash.ImageHash] = []
    for h in hashes:
        if not any(h - r <= threshold for r in reps):
            reps.append(h)
    return len(reps)


def game_area(events: list[dict]) -> tuple[int, int, int, int] | None:
    """取点击最多的那个 iframe 的位置作为游戏区域（x0, y0, x1, y1）。"""
    boxes = Counter(tuple(round(v) for v in ev["game_box"]) for ev in events if ev.get("game_box"))
    if not boxes:
        return None
    x, y, w, h = boxes.most_common(1)[0][0]
    return x, y, x + w, y + h


def build_report(
    session: Path,
    glossary_path: Path = DEFAULT_GLOSSARY,
    memory_path: Path = DEFAULT_MEMORY,
    ocr: str = "auto",
    crop_game: bool = True,
) -> Path:
    session = Path(session)
    events = load_events(session)
    area = game_area(events) if crop_game else None
    rep = session / "report"
    (rep / "icons").mkdir(parents=True, exist_ok=True)
    engine, glossary, memory = OcrEngine(ocr), Glossary(glossary_path), ScreenMemory(memory_path)

    verdicts: Counter[str] = Counter()
    match_stats: Counter[str] = Counter()
    unknown_texts: Counter[str] = Counter()
    hashes = []
    rows = []

    for ev in events:
        img = Image.open(session / ev["image"])
        if area:
            # 只看游戏区域：裁掉平台外壳，点击坐标也平移到游戏区域内
            img = img.crop(area)
            ev = dict(ev)
            if ev.get("x") is not None:
                ev["x"], ev["y"] = ev["x"] - area[0], ev["y"] - area[1]
        doc = translate_image(img, engine, glossary, memory, ocr_boxes=cached_ocr(session, ev, img, engine, tag="-".join(map(str, area)) if area else "full"))
        hashes.append(imagehash.hex_to_hash(doc["screen"]["phash"]))
        text = render(doc)
        stem = Path(ev["image"]).stem
        (rep / f"{stem}.txt").write_text(text, "utf-8")

        seen = set()
        for el in doc["elements"]:
            match_stats[el["match"] if el["kind"] not in ("number", "price") else "number"] += 1
            if el["kind"] == "unknown" and el["text"] not in seen:
                seen.add(el["text"])
                unknown_texts[el["text"]] += 1

        verdict, hit, note = None, None, ""
        if ev["type"] == "click":
            hit = hit_element(doc, ev["x"], ev["y"])
            if hit and hit["zh"]:
                verdict = "known"
            elif hit:
                verdict = "text"
            else:
                verdict = "none"
                x, y = int(ev["x"]), int(ev["y"])
                img.crop((x - 60, y - 60, x + 60, y + 60)).save(rep / "icons" / f"{stem}.png")
                if any(abs(dx - x) < 70 and abs(dy - y) < 70 for dx, dy in doc["orphan_red_dots"]):
                    note = "附近有红点"
            verdicts[verdict] += 1
        annotate(img, doc, ev, rep / f"{stem}.jpg")
        rows.append((ev, verdict, hit, note, text, stem))

    clicks = sum(verdicts.values())
    pct = lambda n: f"{(100 * n / clicks):.0f}%" if clicks else "-"  # noqa: E731
    total_tokens = sum(match_stats.values())
    summary = {
        "steps": len(events),
        "clicks": clicks,
        "click_known": verdicts["known"],
        "click_text_unlisted": verdicts["text"],
        "click_no_text": verdicts["none"],
        "ocr_elements": total_tokens,
        "glossary_exact": match_stats["exact"],
        "glossary_partial": match_stats["partial"],
        "glossary_miss": match_stats["none"],
        "numbers_or_prices": match_stats["number"],
        "distinct_screens_estimate": cluster_screens(hashes),
        "ocr_backend": engine.backend,
    }
    (rep / "summary.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2), "utf-8")
    suggestions = {t: {"zh": "", "kind": "", "count": n} for t, n in unknown_texts.most_common()}
    (rep / "glossary_suggestions.yaml").write_text(
        "# 没收录的文字（按出现的截图数排序）。填好 zh 和 kind，删掉 count，合并进 glossary.yaml\n"
        + yaml.safe_dump(suggestions, allow_unicode=True, sort_keys=False),
        "utf-8",
    )

    cards = []
    for ev, verdict, hit, note, text, stem in rows:
        title = f"#{ev['step']:04d} · {ev['type']}"
        if verdict:
            title += f" · {VERDICT[verdict]}"
            if hit:
                title += f" · 点中「{html.escape(hit['text'])}」" + (f" → {html.escape(hit['zh'])}" if hit["zh"] else "")
            if note:
                title += f" · {note}"
        cls = verdict or "snap"
        cards.append(
            f'<section class="card {cls}"><h3>{title}</h3><div class="row">'
            f'<img src="{stem}.jpg" loading="lazy"><pre>{html.escape(text)}</pre></div></section>'
        )

    page = f"""<!DOCTYPE html><html lang="zh"><head><meta charset="utf-8">
<title>翻译覆盖率报告 · {html.escape(session.name)}</title>
<style>
body {{ font-family: -apple-system, "PingFang SC", "Noto Sans CJK SC", sans-serif; margin: 24px; color: #222; background: #fafafa; }}
h1 {{ font-size: 22px; font-weight: 500; }}
.stats {{ display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; margin: 16px 0 24px; }}
.stat {{ background: #fff; border: 1px solid #e5e5e5; border-radius: 10px; padding: 12px 14px; }}
.stat b {{ display: block; font-size: 24px; font-weight: 500; }}
.stat span {{ font-size: 13px; color: #666; }}
.legend {{ font-size: 13px; color: #555; margin-bottom: 16px; }}
.card {{ background: #fff; border: 1px solid #e5e5e5; border-radius: 10px; padding: 12px 16px; margin-bottom: 14px; }}
.card.known {{ border-left: 5px solid #2fb35a; }} .card.text {{ border-left: 5px solid #f0a500; }}
.card.none {{ border-left: 5px solid #e04040; }} .card.snap {{ border-left: 5px solid #999; }}
.card h3 {{ font-size: 15px; font-weight: 500; margin: 0 0 10px; }}
.row {{ display: flex; gap: 16px; align-items: flex-start; flex-wrap: wrap; }}
.row img {{ max-width: 640px; width: 100%; border-radius: 6px; }}
pre {{ flex: 1; min-width: 280px; margin: 0; white-space: pre-wrap; font-size: 13px; line-height: 1.6; background: #f6f6f6; padding: 10px; border-radius: 6px; }}
</style></head><body>
<h1>翻译覆盖率报告 · {html.escape(session.name)}</h1>
<div class="stats">
<div class="stat"><b>{clicks}</b><span>点击次数</span></div>
<div class="stat"><b>{pct(verdicts['known'])}</b><span>✅ 点中已翻译的文字</span></div>
<div class="stat"><b>{pct(verdicts['text'])}</b><span>🟡 点中未收录的文字</span></div>
<div class="stat"><b>{pct(verdicts['none'])}</b><span>❌ 点击处没有文字</span></div>
<div class="stat"><b>{match_stats['exact'] + match_stats['partial']}/{total_tokens}</b><span>OCR 文字被术语表翻译</span></div>
<div class="stat"><b>{summary['distinct_screens_estimate']}</b><span>不同界面（估计）</span></div>
</div>
<p class="legend">图中：绿框 = 已翻译的文字，橙框 = 未收录的文字，紫圈 = 没挂到文字上的红点，红色准星 = 点击位置。
OCR 后端：{engine.backend}。分析范围：{"游戏 iframe " + str(list(area)) if area else "整个页面"}。未收录文字见 glossary_suggestions.yaml，❌ 处的截图小块在 icons/。</p>
{''.join(cards)}
</body></html>"""
    out = rep / "index.html"
    out.write_text(page, "utf-8")
    return out


def main() -> None:
    ap = argparse.ArgumentParser(description="生成翻译覆盖率报告")
    ap.add_argument("session", type=Path)
    ap.add_argument("--glossary", type=Path, default=DEFAULT_GLOSSARY)
    ap.add_argument("--memory", type=Path, default=DEFAULT_MEMORY)
    ap.add_argument("--ocr", default="auto", help="auto / vision / rapidocr")
    ap.add_argument("--full", action="store_true", help="分析整个页面，不裁剪到游戏 iframe")
    args = ap.parse_args()
    out = build_report(args.session, args.glossary, args.memory, args.ocr, crop_game=not args.full)
    s = json.loads((out.parent / "summary.json").read_text("utf-8"))
    print(json.dumps(s, ensure_ascii=False, indent=2))
    print(f"报告：{out}")


if __name__ == "__main__":
    main()
