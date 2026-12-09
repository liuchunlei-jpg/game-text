# hotd：yaml 修改建议

完整的修改后文件是同目录的 `suggested.yaml`，和 `games/hotd.yaml` 做 diff 看改了哪里；每处修改前有一行「预训练建议 #n」的注释。
要采用就把需要的部分合并进 `games/hotd.yaml`（注释可以删掉），再跑 `npm run check-games`。

## #1 补提示：游戏 hints（所有目标）

> - 战斗是自动射击的，不用手动操作；会反复弹出スキル選択，三张技能卡随便点一张就能继续，然后接着等。St.1廃校1 要选将近 20 次技能才打完，打完后升级。

理由：整局战斗基本都是「等待→スキル選択点卡」的循环，前后选了近 20 次。AI 好几次以为战斗要结束了（预期✗），直到第 55 帧通关才升级。写明这个规律可以少做无效判断，也不会被长战斗误导。

依据：[levelup/20261209-155627-run#6](levelup/runs/20261209-155627-run/report.html#s6)、[levelup/20261209-155627-run#7](levelup/runs/20261209-155627-run/report.html#s7)、[levelup/20261209-155627-run#13](levelup/runs/20261209-155627-run/report.html#s13)、[levelup/20261209-155627-run#55](levelup/runs/20261209-155627-run/report.html#s55)

## #2 改上限：目标 levelup

- maxSteps：300 → **83**
- maxMinutes：60 → **17**

理由：只有 1 局，样本少，成功的 1 局里这一步最多用了 55 步、10.8 分钟，上限取 1.5 倍

依据：[levelup/20261209-155627-run](levelup/runs/20261209-155627-run/report.html)
