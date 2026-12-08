"""录制人工试玩：打开游戏，你正常玩，它记下每次点击的位置和"点击前看到的画面"。

用法：
    python -m gt.capture "https://g123.jp/game/xxxx"
    python -m gt.capture URL --out sessions/test1 --viewport 1280x800

操作：
    - 正常用鼠标玩游戏，每次点击都会被记录
    - 按 F8：只截图、不点击（用来补拍某个界面）
    - 关闭浏览器窗口或按 Ctrl+C 结束录制

登录状态保存在 .profile/ 里，下次打开不用重新登录。
"""
from __future__ import annotations

import argparse
import json
import time
from collections import deque
from datetime import datetime
from pathlib import Path

from playwright.sync_api import Error as PwError
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent

# 注入到每个 frame（包括游戏所在的跨域 iframe）里，监听点击和 F8
INIT_JS = """
(() => {
  if (window.__gtInstalled) return;
  window.__gtInstalled = true;
  const send = (payload) => { try { window.__gtEvent(payload); } catch (e) {} };
  window.addEventListener('pointerdown', (e) => {
    send({type: 'click', x: e.clientX, y: e.clientY, button: e.button,
          iw: window.innerWidth, ih: window.innerHeight});
  }, true);
  window.addEventListener('keydown', (e) => {
    if (e.key === 'F8') send({type: 'snap', x: null, y: null,
                              iw: window.innerWidth, ih: window.innerHeight});
  }, true);
})();
"""


def frame_to_page(frame, x: float, y: float, iw: float, ih: float) -> tuple[float, float, list | None]:
    """把 iframe 内的坐标换算成整个页面视口的坐标（考虑 iframe 被缩放的情况）。

    同时返回 iframe 在页面上的位置 [x, y, w, h]，报告据此只分析游戏区域、去掉平台外壳。
    """
    if frame.parent_frame is None:
        return x, y, None
    box = frame.frame_element().bounding_box()
    if not box:
        return x, y, None
    sx = box["width"] / iw if iw else 1.0
    sy = box["height"] / ih if ih else 1.0
    game_box = [round(box[k], 1) for k in ("x", "y", "width", "height")]
    return box["x"] + x * sx, box["y"] + y * sy, game_box


def record(
    url: str,
    out: Path,
    viewport: tuple[int, int] = (1280, 800),
    profile: Path = ROOT / ".profile",
    headless: bool = False,
    channel: str | None = "chrome",
    executable: str | None = None,
    interval_ms: int = 250,
    script: list[dict] | None = None,
    max_seconds: float | None = None,
) -> Path:
    """录制一次试玩。script 用于自动化测试：[{"at": 秒, "click": [x, y]} 或 {"at": 秒, "key": "F8"}]。"""
    out.mkdir(parents=True, exist_ok=True)
    (out / "frames").mkdir(exist_ok=True)
    log = (out / "events.jsonl").open("a", encoding="utf-8")
    meta = {"url": url, "viewport": list(viewport), "started": datetime.now().isoformat()}
    (out / "session.json").write_text(json.dumps(meta, ensure_ascii=False, indent=2), "utf-8")

    pending: list[tuple[float, object, dict]] = []
    ring: deque[tuple[float, bytes]] = deque(maxlen=40)
    step = 0

    with sync_playwright() as p:
        kwargs = dict(
            headless=headless,
            viewport={"width": viewport[0], "height": viewport[1]},
            device_scale_factor=1,
            locale="ja-JP",
        )
        if executable:
            kwargs["executable_path"] = executable
        elif channel:
            kwargs["channel"] = channel
        try:
            ctx = p.chromium.launch_persistent_context(str(profile), **kwargs)
        except PwError:
            if executable or not channel:
                raise
            print(f"找不到 {channel}，改用 Playwright 自带的 Chromium")
            kwargs.pop("channel")
            ctx = p.chromium.launch_persistent_context(str(profile), **kwargs)

        ctx.expose_binding("__gtEvent", lambda src, payload: pending.append((time.time(), src["frame"], payload)))
        ctx.add_init_script(INIT_JS)
        page = ctx.pages[0] if ctx.pages else ctx.new_page()
        closed = {"v": False}
        page.on("close", lambda _: closed.update(v=True))
        page.goto(url, wait_until="domcontentloaded")
        print(f"开始录制 → {out}\n正常玩游戏即可；F8 只截图；关闭窗口或 Ctrl+C 结束。")

        t0 = time.time()
        todo = sorted(script or [], key=lambda a: a["at"])
        script_end = (todo[-1]["at"] + 1.5) if todo else None
        try:
            while not closed["v"]:
                now = time.time()
                try:
                    ring.append((now, page.screenshot(type="jpeg", quality=88)))
                except PwError:
                    break

                while pending:
                    t_evt, frame, ev = pending.pop(0)
                    step += 1
                    # 选"点击之前"最后一帧，这才是玩家做决定时看到的画面
                    before = [f for f in ring if f[0] <= t_evt - 0.03]
                    shot = (before[-1] if before else ring[0])[1]
                    name = f"frames/step_{step:04d}.jpg"
                    (out / name).write_bytes(shot)
                    rec = {"step": step, "type": ev["type"], "time": round(t_evt - t0, 3), "image": name}
                    if ev["type"] == "click":
                        try:
                            px, py, game_box = frame_to_page(frame, ev["x"], ev["y"], ev["iw"], ev["ih"])
                        except PwError:
                            px, py, game_box = ev["x"], ev["y"], None
                        rec.update(x=round(px, 1), y=round(py, 1), frame_url=frame.url)
                        if game_box:
                            rec["game_box"] = game_box
                    log.write(json.dumps(rec, ensure_ascii=False) + "\n")
                    log.flush()
                    print(f"  #{step:04d} {ev['type']}" + (f" ({rec['x']:.0f},{rec['y']:.0f})" if "x" in rec else ""))

                elapsed = time.time() - t0
                while todo and todo[0]["at"] <= elapsed:
                    a = todo.pop(0)
                    if "click" in a:
                        page.mouse.click(*a["click"])
                    elif "key" in a:
                        page.keyboard.press(a["key"])
                if script_end is not None and not todo and not pending and elapsed > script_end:
                    break
                if max_seconds and elapsed > max_seconds:
                    break
                page.wait_for_timeout(interval_ms)
        except KeyboardInterrupt:
            pass
        finally:
            log.close()
            try:
                ctx.close()
            except Exception:
                pass
    print(f"录制结束，共 {step} 步 → {out}")
    return out


def main() -> None:
    ap = argparse.ArgumentParser(description="录制人工试玩（点击 + 点击前的画面）")
    ap.add_argument("url")
    ap.add_argument("--out", type=Path, default=None, help="输出目录，默认 sessions/<时间>")
    ap.add_argument("--viewport", default="1280x800", help="浏览器视口，默认 1280x800")
    ap.add_argument("--profile", type=Path, default=ROOT / ".profile", help="浏览器配置目录（保存登录状态）")
    ap.add_argument("--channel", default="chrome", help="chrome（本机已装的 Chrome）或 none（Playwright 自带 Chromium）")
    ap.add_argument("--executable", default=None, help="指定浏览器可执行文件路径")
    ap.add_argument("--headless", action="store_true")
    args = ap.parse_args()

    w, h = (int(v) for v in args.viewport.lower().split("x"))
    out = args.out or ROOT / "sessions" / datetime.now().strftime("%Y%m%d-%H%M%S")
    record(
        args.url,
        out,
        viewport=(w, h),
        profile=args.profile,
        headless=args.headless,
        channel=None if args.channel == "none" else args.channel,
        executable=args.executable,
    )


if __name__ == "__main__":
    main()
