"""OCR 后端：macOS 上优先用系统 Vision 框架（ocrmac），其他平台用 RapidOCR。

两者都不是大语言模型，都在本地运行、免费、无需训练。
"""
from __future__ import annotations

import sys
from dataclasses import asdict, dataclass

import numpy as np
from PIL import Image


@dataclass
class OcrBox:
    text: str
    box: tuple[int, int, int, int]  # x0, y0, x1, y1（像素）
    score: float

    def to_dict(self) -> dict:
        d = asdict(self)
        d["box"] = list(self.box)
        return d


class OcrEngine:
    def __init__(self, backend: str = "auto"):
        if backend == "auto":
            backend = "vision" if sys.platform == "darwin" and _has_ocrmac() else "rapidocr"
        self.backend = backend
        if backend == "rapidocr":
            from rapidocr import RapidOCR

            self._rapid = RapidOCR()
        elif backend == "vision":
            from ocrmac import ocrmac  # noqa: F401
        else:
            raise ValueError(f"未知的 OCR 后端：{backend}")

    def __call__(self, img: Image.Image) -> list[OcrBox]:
        img = img.convert("RGB")
        if self.backend == "rapidocr":
            return self._run_rapid(img)
        return self._run_vision(img)

    def _run_rapid(self, img: Image.Image) -> list[OcrBox]:
        res = self._rapid(np.array(img)[:, :, ::-1])  # RGB -> BGR
        if res.boxes is None or res.txts is None:
            return []
        out = []
        for quad, text, score in zip(res.boxes, res.txts, res.scores):
            xs, ys = quad[:, 0], quad[:, 1]
            out.append(OcrBox(text, (int(xs.min()), int(ys.min()), int(xs.max()), int(ys.max())), float(score)))
        return out

    def _run_vision(self, img: Image.Image) -> list[OcrBox]:
        from ocrmac import ocrmac

        w, h = img.size
        rows = ocrmac.OCR(img, language_preference=["ja-JP", "zh-Hans", "en-US"]).recognize()
        out = []
        for text, conf, (x, y, bw, bh) in rows:
            # Vision 的坐标是归一化的，原点在左下角
            x0, x1 = x * w, (x + bw) * w
            y0, y1 = (1 - y - bh) * h, (1 - y) * h
            out.append(OcrBox(text, (int(x0), int(y0), int(x1), int(y1)), float(conf)))
        return out


def _has_ocrmac() -> bool:
    try:
        import ocrmac  # noqa: F401

        return True
    except Exception:
        return False
