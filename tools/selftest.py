"""端到端自测：用本地假游戏跑一遍 录制 → 翻译 → 报告，不需要真实游戏。

    python tools/selftest.py            # 用本机 Chrome
    python tools/selftest.py --executable /path/to/chrome

假游戏放在跨域 iframe 里，并被 CSS 放大了 1.1 倍，用来验证坐标换算。
"""
from __future__ import annotations

import argparse
import functools
import http.server
import shutil
import sys
import threading
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from gt.capture import record  # noqa: E402
from gt.report import build_report  # noqa: E402

GAME_DIR = ROOT / "tools" / "fake_game"


def serve(port: int) -> None:
    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(GAME_DIR))
    handler.log_message = lambda *a, **k: None
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", port), handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()


def page_xy(gx: float, gy: float) -> list[float]:
    """假游戏坐标 → 页面坐标（iframe 位于 80,80，放大 1.1 倍）。"""
    return [80 + gx * 1.1, 80 + gy * 1.1]


SCRIPT = [
    {"at": 1.5, "click": page_xy(150, 455)},  # 主城：ミッション
    {"at": 2.5, "click": page_xy(720, 192)},  # 任务：受け取る
    {"at": 3.5, "click": page_xy(110, 480)},  # 任务：戻る
    {"at": 4.5, "click": page_xy(370, 455)},  # 主城：ショップ
    {"at": 5.5, "key": "F8"},                 # 只截图
    {"at": 6.0, "click": page_xy(190, 335)},  # 商城：購入 ¥120
    {"at": 7.0, "click": page_xy(580, 362)},  # 弹窗：OK
    {"at": 8.0, "click": page_xy(888, 98)},   # 主城：齿轮图标（没有文字）
]


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--executable", default=None)
    ap.add_argument("--channel", default="chrome")
    args = ap.parse_args()

    serve(8601)
    serve(8602)  # 不同端口 = 不同源，模拟跨域 iframe
    out = ROOT / "sessions" / "selftest"
    shutil.rmtree(out, ignore_errors=True)
    record(
        "http://127.0.0.1:8601/index.html?game=http://localhost:8602/game.html",
        out,
        viewport=(1280, 800),
        profile=ROOT / ".profile-selftest",
        headless=True,
        channel=None if args.executable else args.channel,
        executable=args.executable,
        script=SCRIPT,
    )
    report = build_report(out)
    print(f"报告：{report}")


if __name__ == "__main__":
    main()
