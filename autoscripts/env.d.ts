/**
 * 游戏脚本（autoscripts/<appId>/<goalId>/script.ts）里直接能用的内置函数和类型，给编辑器和 tsc 看的。
 * 脚本不写 import：运行时这些由运行器注入（src/script/source.ts），那里的白名单才是准的，这里只是类型。
 */
declare const script: typeof import("../src/script/rules.js").script;
declare const tap: typeof import("../src/script/rules.js").tap;
declare const tapGuide: typeof import("../src/script/rules.js").tapGuide;
declare const rule: typeof import("../src/script/rules.js").rule;

type Ctx<S> = import("../src/script/rules.js").Ctx<S>;
type Hit = import("../src/script/templates.js").Hit;
type GuideHit = import("../src/guide.js").GuideHit;
