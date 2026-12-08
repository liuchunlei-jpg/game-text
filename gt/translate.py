"""不用大模型，把一张游戏截图翻译成"文字冒险"格式的描述。

流程：OCR → 术语表翻译 → 颜色规则判断状态（红点 / 置灰）→ 按位置归入区域 → 渲染成文字。

用法：
    python -m gt.translate 截图.png [更多截图...] [--json]
"""
from __future__ import annotations

import argparse
import json
import re
import unicodedata
from dataclasses import dataclass, field
from pathlib import Path

import cv2
import imagehash
import numpy as np
import yaml
from PIL import Image

from .ocr import OcrBox, OcrEngine

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_GLOSSARY = ROOT / "glossary.yaml"
DEFAULT_MEMORY = ROOT / "memory" / "screens.json"

KIND_LABEL = {
    "action": "按钮",
    "nav": "入口",
    "shop": "商品",
    "resource": "资源",
    "status": "状态",
    "popup": "弹窗",
    "price": "价格",
    "number": "数字",
    "unknown": "未收录",
}

# 3×3 区域，按阅读顺序排列
REGIONS = ["左上", "顶部", "右上", "左侧", "中央", "右侧", "左下", "底部", "右下"]

PRICE_RE = re.compile(r"[¥￥]\s*[\d,]+|[\d,]+\s*円")
NUMBER_RE = re.compile(r"^[\d,./:%+\-×xX ]+$")


# ---------------------------------------------------------------- 术语表
def normalize(text: str) -> str:
    return re.sub(r"\s+", "", unicodedata.normalize("NFKC", text)).lower()


class Glossary:
    def __init__(self, path: Path = DEFAULT_GLOSSARY):
        raw = yaml.safe_load(Path(path).read_text(encoding="utf-8")) or {}
        self.entries = {normalize(str(k)): {"ja": str(k), **v} for k, v in raw.items() if v}
        # 长词优先，保证"一括受け取り"不会被"受け取り"抢走
        self._by_len = sorted(self.entries, key=len, reverse=True)

    def lookup(self, text: str) -> tuple[dict | None, str]:
        """返回 (词条, 匹配方式)。匹配方式：exact / partial / none。

        先整句匹配；不行就从左到右逐段做最长匹配，把能翻的词都翻出来，
        例如"デイリーミッション"→"每日任务"，"ゴールド12,350"→"金币 12,350"。
        返回的词条里 zh 是拼好的译文，kind 取最长那个词的类型。
        """
        key = normalize(text)
        if key in self.entries:
            return self.entries[key], "exact"
        flat = re.sub(r"\s+", "", unicodedata.normalize("NFKC", text))
        if len(flat) != len(key):  # 极少数字符大小写转换后长度会变，退化成全小写
            flat = key
        parts: list[tuple[str, bool]] = []  # (片段, 是否已翻译)
        main_term, i = None, 0
        while i < len(key):
            for k in self._by_len:
                if len(k) >= 2 and key.startswith(k, i):
                    entry = self.entries[k]
                    parts.append((entry["zh"], True))
                    if main_term is None or len(k) > len(normalize(main_term["ja"])):
                        main_term = entry
                    i += len(k)
                    break
            else:
                if parts and not parts[-1][1]:
                    parts[-1] = (parts[-1][0] + flat[i], False)
                else:
                    parts.append((flat[i], False))
                i += 1
        if main_term is None:
            return None, "none"
        zh = ""
        for j, (seg, done) in enumerate(parts):
            if j and not (done and parts[j - 1][1]):
                zh += " "
            zh += seg
        how = "exact" if all(done for _, done in parts) else "partial"
        return {**main_term, "zh": zh, "ja": text}, how


# ---------------------------------------------------------------- 界面记忆
class ScreenMemory:
    """记住见过的界面：名字 + 参考截图的感知哈希。"""

    def __init__(self, path: Path = DEFAULT_MEMORY, threshold: int = 10):
        self.path = Path(path)
        self.threshold = threshold
        self.screens: list[dict] = json.loads(self.path.read_text("utf-8")) if self.path.exists() else []

    @staticmethod
    def fingerprint(img: Image.Image) -> imagehash.ImageHash:
        return imagehash.phash(img.convert("L"), hash_size=8)

    def identify(self, img: Image.Image) -> tuple[str | None, int, str]:
        fp = self.fingerprint(img)
        best, best_d = None, 999
        for s in self.screens:
            for h in s["phash"]:
                d = fp - imagehash.hex_to_hash(h)
                if d < best_d:
                    best, best_d = s["name"], d
        if best_d <= self.threshold:
            return best, best_d, str(fp)
        return None, best_d, str(fp)

    def add(self, img: Image.Image, name: str) -> None:
        fp = str(self.fingerprint(img))
        for s in self.screens:
            if s["name"] == name:
                if fp not in s["phash"]:
                    s["phash"].append(fp)
                break
        else:
            self.screens.append({"name": name, "phash": [fp]})
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.path.write_text(json.dumps(self.screens, ensure_ascii=False, indent=2), "utf-8")


# ---------------------------------------------------------------- 颜色规则
def find_red_dots(bgr: np.ndarray) -> list[tuple[int, int]]:
    """找画面里的小红点（通知角标）。返回圆心坐标。"""
    hsv = cv2.cvtColor(bgr, cv2.COLOR_BGR2HSV)
    lo = cv2.inRange(hsv, (0, 150, 150), (8, 255, 255))
    hi = cv2.inRange(hsv, (172, 150, 150), (180, 255, 255))
    mask = cv2.morphologyEx(lo | hi, cv2.MORPH_OPEN, np.ones((2, 2), np.uint8))
    n, _, stats, cents = cv2.connectedComponentsWithStats(mask)
    scale = max(bgr.shape[:2]) / 1280
    dots = []
    for i in range(1, n):
        x, y, w, h, area = stats[i]
        if not (8 * scale**2 <= area <= 900 * scale**2):
            continue
        if not (0.7 <= w / max(h, 1) <= 1.4):
            continue
        if area / (w * h) < 0.6:  # 实心、接近圆形
            continue
        dots.append((int(cents[i][0]), int(cents[i][1])))
    return dots


def looks_disabled(bgr: np.ndarray, box: tuple[int, int, int, int]) -> bool:
    """文字所在按钮的底色是灰的，而且比周围明显更灰 → 大概率是置灰按钮。

    只看"本身灰不灰"会把灰色背景上的普通文字也当成置灰，所以要和周围一圈做比较。
    """
    x0, y0, x1, y1 = box
    h = y1 - y0
    H, W = bgr.shape[:2]
    pad = max(4, h // 2)
    hsv = cv2.cvtColor(bgr, cv2.COLOR_BGR2HSV)

    def crop(p: int) -> np.ndarray:
        return hsv[max(0, y0 - p):min(H, y1 + p), max(0, x0 - p):min(W, x1 + p)]

    inner = crop(pad)
    if inner.size == 0:
        return False
    outer = crop(pad * 4).reshape(-1, 3).astype(float)
    inner_f = inner.reshape(-1, 3).astype(float)
    sat, val = np.median(inner_f[:, 1]), np.median(inner_f[:, 2])
    if not (sat < 30 and 60 < val < 200):
        return False
    # 周围一圈（外框减去内框）的颜色
    o_sat, o_val = np.median(outer[:, 1]), np.median(outer[:, 2])
    return (o_sat - sat > 25) or abs(o_val - val) > 25


def region_of(cx: float, cy: float, w: int, h: int) -> str:
    col = min(2, int(cx / w * 3))
    row = min(2, int(cy / h * 3))
    return REGIONS[row * 3 + col]


# ---------------------------------------------------------------- 翻译
@dataclass
class Element:
    id: str
    text: str
    zh: str | None
    kind: str
    match: str
    box: tuple[int, int, int, int]
    region: str
    states: list[str] = field(default_factory=list)
    score: float = 1.0


def classify(text: str, glossary: Glossary) -> tuple[str | None, str, str]:
    entry, how = glossary.lookup(text)
    if entry:
        return entry["zh"], entry.get("kind", "unknown"), how
    if PRICE_RE.search(text):
        return None, "price", "none"
    if NUMBER_RE.match(text.strip()):
        return None, "number", "none"
    return None, "unknown", "none"


def translate_image(
    img: Image.Image,
    engine: OcrEngine,
    glossary: Glossary,
    memory: ScreenMemory | None = None,
    ocr_boxes: list[OcrBox] | None = None,
) -> dict:
    img = img.convert("RGB")
    W, H = img.size
    bgr = np.array(img)[:, :, ::-1].copy()
    boxes = ocr_boxes if ocr_boxes is not None else engine(img)

    elements: list[Element] = []
    for b in boxes:
        # 只有符号没有文字的识别结果（例如把红点认成"●"）当作噪声丢掉
        if not any(ch.isalnum() for ch in b.text):
            continue
        zh, kind, how = classify(b.text, glossary)
        cx, cy = (b.box[0] + b.box[2]) / 2, (b.box[1] + b.box[3]) / 2
        el = Element("", b.text, zh, kind, how, b.box, region_of(cx, cy, W, H), score=b.score)
        if looks_disabled(bgr, b.box):
            el.states.append("置灰")
        elements.append(el)

    # 红点挂到最近的元素上；附近没有元素的红点单独列出
    orphan_dots = []
    for dx, dy in find_red_dots(bgr):
        best, best_d = None, 1e9
        for el in elements:
            x0, y0, x1, y1 = el.box
            # 红点通常在按钮的角上，而按钮比文字宽，所以横向找得更远
            th = y1 - y0
            reach_x, reach_y = max(60, 3 * th), max(40, 2 * th)
            if x0 - reach_x <= dx <= x1 + reach_x and y0 - reach_y <= dy <= y1 + reach_y:
                d = abs(dx - (x0 + x1) / 2) + abs(dy - (y0 + y1) / 2)
                if d < best_d:
                    best, best_d = el, d
        if best:
            if "红点" not in best.states:
                best.states.append("红点")
        else:
            orphan_dots.append((dx, dy))

    elements.sort(key=lambda e: (REGIONS.index(e.region), e.box[1] // 20, e.box[0]))
    for i, el in enumerate(elements, 1):
        el.id = f"E{i}"

    screen_name, dist, fp = (None, -1, str(ScreenMemory.fingerprint(img)))
    if memory is not None:
        screen_name, dist, fp = memory.identify(img)

    return {
        "size": [W, H],
        "screen": {"name": screen_name, "distance": dist, "phash": fp},
        "elements": [
            {**el.__dict__, "box": list(el.box)} for el in elements
        ],
        "orphan_red_dots": [list(d) for d in orphan_dots],
    }


def render(doc: dict) -> str:
    """把翻译结果渲染成文字冒险风格的描述。"""
    s = doc["screen"]
    if s["name"]:
        lines = [f"【场景】{s['name']}（见过，指纹距离 {s['distance']}）"]
    else:
        lines = [f"【场景】未知界面（指纹 {s['phash']}）"]

    els = doc["elements"]
    resources = [e for e in els if e["kind"] in ("resource", "number") and e["region"] in ("左上", "顶部", "右上")]
    if resources:
        lines.append("【资源栏】" + " ｜ ".join(f"{e['zh'] or e['text']} [{e['id']}]" for e in resources))

    lines.append("【区域】")
    for region in REGIONS:
        group = [e for e in els if e["region"] == region and e not in resources]
        if not group:
            continue
        lines.append(f"  {region}：")
        for e in group:
            label = KIND_LABEL.get(e["kind"], e["kind"])
            extra = "，".join([label] + e["states"])
            if e["zh"]:
                lines.append(f"    - 「{e['text']}」→ {e['zh']} [{e['id']}]（{extra}）")
            else:
                lines.append(f"    - 「{e['text']}」 [{e['id']}]（{extra}）")
    if doc["orphan_red_dots"]:
        pos = "、".join(region_of(x, y, *doc["size"]) for x, y in doc["orphan_red_dots"])
        lines.append(f"【无文字的红点】{pos}（可能是图标入口）")

    known = sum(1 for e in els if e["zh"])
    lines.append(f"【统计】文字元素 {len(els)} 个，术语表命中 {known} 个")
    return "\n".join(lines)


def main() -> None:
    ap = argparse.ArgumentParser(description="把游戏截图翻译成文字（不用大模型）")
    ap.add_argument("images", nargs="+", type=Path)
    ap.add_argument("--glossary", type=Path, default=DEFAULT_GLOSSARY)
    ap.add_argument("--memory", type=Path, default=DEFAULT_MEMORY)
    ap.add_argument("--ocr", default="auto", help="auto / vision / rapidocr")
    ap.add_argument("--json", action="store_true", help="输出结构化 JSON 而不是文字")
    ap.add_argument("--remember", metavar="名字", help="把这张截图记为某个界面（只处理第一张图）")
    args = ap.parse_args()

    memory = ScreenMemory(args.memory)
    if args.remember:
        memory.add(Image.open(args.images[0]), args.remember)
        print(f"已记住界面「{args.remember}」")
        return

    engine, glossary = OcrEngine(args.ocr), Glossary(args.glossary)
    for p in args.images:
        doc = translate_image(Image.open(p), engine, glossary, memory)
        print(f"===== {p}")
        print(json.dumps(doc, ensure_ascii=False, indent=2) if args.json else render(doc))


if __name__ == "__main__":
    main()
