# game-text：把游戏画面翻译成文字的实验场

目标：验证**不用大模型**，只靠 OCR + 术语表 + 颜色规则，能把 G123 游戏截图翻译成多少"可操作的文字"。

衡量方法不靠人工标注：你正常玩一遍游戏，工具记下每次点击的位置和"点击前的画面"，
然后自动检查每次点击的位置上，翻译结果里有没有对应的文字元素。

## 安装（macOS）

需要 [uv](https://docs.astral.sh/uv/) 和本机的 Google Chrome。

```bash
cd ~/projects/game-text
uv sync                      # 安装依赖；macOS 上会自动装 ocrmac（调用系统 Vision 做 OCR）
```

没有 Chrome 的话：`uv run playwright install chromium`，录制时加 `--channel none`。

## 三步实验

### 1. 录制试玩

```bash
uv run python -m gt.capture "https://g123.jp/game/xxxx"
```

- 弹出浏览器后正常玩：新手引导、领奖、进商城……每次点击都会被记录
- 按 **F8** 只截图不点击（补拍某个界面）
- 关掉浏览器窗口结束
- 登录状态保存在 `.profile/`，下次不用重新登录
- 结果在 `sessions/<时间>/`：`frames/` 是截图，`events.jsonl` 是点击记录

### 2. 生成覆盖率报告

```bash
uv run python -m gt.report sessions/<时间>
open sessions/<时间>/report/index.html
```

每次点击会被判成三类：

| 判定 | 含义 | 怎么改进 |
|---|---|---|
| ✅ 已翻译 | 点在 OCR 文字上，术语表里有 | 已经可以用 |
| 🟡 有文字未收录 | 点在 OCR 文字上，但术语表没有 | 补术语表 |
| ❌ 无文字 | 点击处没有文字（多半是图标） | 需要图标库或小模型 |

报告默认只分析游戏 iframe 区域（去掉 G123 平台外壳），加 `--full` 分析整页。

### 3. 补术语表，重跑

`report/glossary_suggestions.yaml` 里是所有没收录的文字，按出现次数排序。
填好中文和类型，合并进 `glossary.yaml`，再跑一次 `gt.report`（OCR 结果有缓存，很快）。

`report/icons/` 里是 ❌ 点击位置的截图小块，就是将来图标库的素材。

## 单独翻译截图

```bash
uv run python -m gt.translate 截图.png              # 文字冒险格式
uv run python -m gt.translate 截图.png --json       # 结构化 JSON
uv run python -m gt.translate 截图.png --remember 主城   # 记住这个界面，以后能认出来
```

## 自测（不需要真实游戏）

```bash
uv run python tools/selftest.py
```

用 `tools/fake_game/` 里的假游戏（跨域 iframe + 1.1 倍缩放）跑一遍录制 → 翻译 → 报告。

## 代码结构

```
gt/capture.py    录制：Playwright 打开游戏，捕获 iframe 内的点击，保存点击前的画面
gt/ocr.py        OCR：macOS 用系统 Vision，其他平台用 RapidOCR（都在本地，免费）
gt/translate.py  翻译：OCR → 术语表（逐段最长匹配）→ 红点 / 置灰检测 → 区域布局 → 文字
gt/report.py     评测：逐次点击判定命中，生成 HTML 报告、术语建议、图标素材
glossary.yaml    日文 → 中文术语表（约 120 条常见游戏 UI 词）
memory/          记住的界面（--remember 写入）
```

## 已知局限（v0）

- 弹窗识别、遮罩识别还没做，目前只靠"お知らせ"这类文字判断
- 置灰和红点是颜色规则，换了美术风格可能要调阈值（`translate.py` 里的 `looks_disabled`、`find_red_dots`）
- 界面识别只用感知哈希，动态内容多的界面可能认不准
- macOS Vision 后端未在本机以外测试过；如果识别框位置不对，先用 `--ocr rapidocr` 对比
