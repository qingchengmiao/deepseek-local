# sandbox-wire 接线契约（v1，20:00 定）

目的：一个门把 seed / matrix / presets / bubbles 接到沙盒 app，默认 off。
本文件只钉**已有模块的真实签名**，不改它们。

## 1. 已有模块的真实接口（我逐行读过源码）

### persona-seed.mjs
```js
createPersonaSeed({ dataDir, mode, CONST = SEED_CONST, log }) => {
  mode, dir, shadowFile, fileOf, observe, finalize, snapshot, windows
}
```
- `observe(convId, userText)` → 未收口返回 `null`；收口返回 snap 并落盘。
- `snapshot(convId)` → `{ver, n, at, v0, a0, d0, traits:{assertive,warm,blunt,playful}, conf, src}` 或 `null`。
- **没有 tick/advance**：seed 只在窗口收口时产出一次，之后 `w.closed=true` 不再训练。

### persona-matrix.mjs
```js
stimulusFrom({ dims, risk=false, userText='', turnWord=false }) -> number[6]  // [v,a,d,risk,len,turn]
deltaOf(s) -> { dp, p?, top2? }（内部用；对外走 advance）
createPersonaMatrix({ dataDir, mode, CONST, anchor, log }) => { mode, dir, fileOf, shadowFile, anchor, snapshot, tick }
```
- `tick(convId, { stimulus, at })` → `{ p:number[8], dp, top2:[i,j], hint:string }` 或 `null`（off / 无 stimulus）。
- `snapshot(convId)` → `{ p, top2:[], hint:'' }`（注意：snapshot 不返回 top2/hint，只有 tick 返回）。
- `anchorFrom({ seedTraits, anchorFile })` 生成锚点 p8；`renderHint(top2)` 生成 ≤60 字提示。

### persona-presets.mjs
```js
legacyAnchorCandidate(id)  // = anchorCandidate(id) -> { ver:1, source:`preset:${id}`, at:null, p:number[8] }
nearestPreset(p8) -> { state:'single'|'pair'|'unknown', top1, top2, pair_desc, sim_centered, sim_raw, sim2, margin, reason }
createPersonaPreset({ dataDir, mode, log }) => { mode, shadowFile, observe }
```
- `observe(convId, p8, at)` → nearestPreset 结果，并（shadow 模式）append 一行。
- 只吃 **p8**，不吃 4 维 traits。

### reply-bubbles.mjs
```js
splitBubbles(text, { maxChars=90, maxBubbles=5, route='' }) -> string[]
describeBubbles(bubbles, maxChars) -> { n, maxChars, over }  // 名字以源码为准，用前先读
REPLY_BUBBLE_DEFAULTS = { maxChars:90, maxBubbles:5 }
```

## 2. 必须自己补的一片：4 维 traits → 8 维 p

presets 只吃 p8，seed 只给 4 维。映射固定写死在 wire 里（不许进 presets）：

```js
const toP8 = (t, base = 0.5) => ([
  base + (t.warm    - base),      // warm
  base + (t.blunt   - base),      // blunt
  base + (t.warm    - base) * 0.6,// protect = 0.5 + (warm-0.5)*0.6
  base + (t.playful - base),      // play
  base + (t.assertive - base),    // assert
  base,                            // reason  无来源，固定中性
  base,                            // bound   无来源，固定中性
  base + (t.playful - base) * 0.5,// tease = 0.5 + (playful-0.5)*0.5
].map(v => Math.min(1, Math.max(0, v))));
```

理由：8787 在预设三态诊断里用的就是这一组系数（protect 0.6 / tease 0.5 / reason,bound 0.5），
不要在第二处写第二套系数。

## 3. styleHints 的调用顺序（每轮一次，不许重复 tick）

```js
function styleHints({ convId, text, em, snap }) {
  if (!wireOn()) return [];
  // 1) seed：吃本轮用户原话；已收口则返回 null，用 snapshot 兜底
  seedObs.observe(convId, text);
  const s = seedObs.snapshot(convId);           // 可能为 null（窗口未满）
  const p8 = s ? toP8(s.traits) : null;

  // 2) matrix：stimulus 从 dims 的当轮 Δ 来；没有 dims 就用 vad + 长度 + 转折词
  const st = stimulusFrom({
    dims: em && em.dims ? em.dims : null,
    risk: Boolean(em && (em.route === 'crisis' || em.route === 'attention')),
    userText: text,
    turnWord: /但是|不过|其实|可是/.test(text),
  });
  const mt = matrix.tick(convId, { stimulus: st });   // 每轮只调一次
  const hintMatrix = mt && mt.hint ? mt.hint : '';

  // 3) presets：只在有 p8 时判；crisis 轮不调（避免把危机当性格）
  const pr = p8 && (!em || em.route !== 'crisis') ? presetObs.observe(convId, p8) : null;

  // 4) 组装：≤60 字、零阿拉伯数字；crisis 轮返回空数组
  if (em && em.route === 'crisis') return [];
  const parts = [];
  if (s && s.conf >= 0.4) parts.push(describeSeed(s));   // 定性短句，不带数字
  if (hintMatrix) parts.push(hintMatrix);
  if (pr && pr.state !== 'unknown') parts.push(describePreset(pr));
  return parts.filter(Boolean).slice(0, 3);
}
```

硬约束：
- `matrix.tick` **每轮必须恰好一次**；`styleHints` 被调用两次就是 bug（幂等靠调用点保证，模块内不缓存去重）。
- `route === 'crisis'` 时返回 `[]`，且不调 `presetObs.observe`。
- 组装出的字符串里 `/\d/` 必须零命中（数字只在 shadow 行里）。
- 每次调用 append 一行 `DATA/sandbox-wire-shadow.jsonl`：
  `{conv, seed:{assertive,warm,blunt,playful,conf}|null, preset:{state,id,reason,simC,margin}|null, matrix:{p8,dP,norm}, hints:[...], t}`

## 4. server.mjs 只加两处钩子

1. `styleParts` 组装完之后、`systemPrompt` join 之前：
   `if (wireOn()) for (const h of styleHints({ convId, text: lastUserText, em, snap: personaSnap })) styleParts.push(h);`
2. 回复正文产出后、投递前：
   `const bubbles = wireOn() && bubblesEnabled() ? splitBubbles(replyText, { route: em && em.route }) : null;`
   `bubbles` 只进 API 响应的 `bubbles` 字段与 QQ 逐条发送，`reply` 保持 join 全文。

off 时两处都不执行；`SANDBOX_WIRE` 不设即 off。

## 5. 验收（写进 §4 交付）

- `node --check sandbox-wire.mjs` 0。
- 单测 ≥10：toP8 映射边界、crisis 返回空、数字零命中、tick 一次、shadow 行字段齐。
- off 三趟 `body_sha256` 同且钉 `selfTune=false`。
- 20 轮影子：matrix `norm` 有变化、preset 出现 single 与 unknown、seed conf 出现 ≥0.4 与 <0.4 两种。

## 6. 边界

不提交、不推、不重启 8787/8789、不碰运行树、不 pop stash、`crisisCheck` 与 0.62/0.80 不动。
