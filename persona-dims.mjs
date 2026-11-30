// 心理三维（v / a / d）逐步状态层。
//
// 与 persona-state.mjs（Vexp / Et）**并行、互不干扰**：
//   - 不读、不改、不覆盖 persona-state 的落盘格式（persona/<conv>.json 照旧 vexp/et/dmean/dn）；
//   - 也不用 et 这个字段名。三维落在自己的文件 persona-dims/<conv>.json。
//
// 三个维度各自独立取值，**不许共用同一路 Δ**：
//   v（效价）：情绪层当轮 vad.v + 风险分符号（crisis / score>0 记为负）；
//   a（唤醒）：情绪层当轮 vad.a + arousalStep(route/tier) 档位；
//   d（掌控）：只看用户句式 —— 被动/受制降 d，主动/执行升 d，没有第一人称默认 0。
//
// 衰减各自独立：LAMBDA_V / LAMBDA_A / LAMBDA_D（单位：每秒，默认 ln2/1800 = 半衰期 30 分钟）。
// 递推：x(t) = clamp(x(t−1)·e^(−λx·Δt) + BETA·Δx)
//
// 三种模式（开关在 server.mjs，本文件只认 mode）：
//   'on'     ：读写 persona-dims/<conv>.json，且不写影子日志；
//   'shadow' ：只算不注入，状态只留内存，逐轮 append persona-dims-shadow.jsonl（一行 10 字段：
//              conv, form, v, a, d, dv, da, dd, src, t；form 是 integral|ema，见 PERSONA_DIMS_FORM）；
//   'off'    ：一个字节都不写、不读，返回 null。
//
// ★ 2026-11-30 用户定 P0：先三维，做完再做人格矩阵 P。矩阵本文件不涉及。

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

export const DIMS = ['v', 'a', 'd'];
const CLAMP = 1;

function clamp1(x) {
  const n = Number(x);
  if (!Number.isFinite(n)) return 0;
  return n > CLAMP ? CLAMP : (n < -CLAMP ? -CLAMP : n);
}

function num(x) {
  const n = Number(x);
  return Number.isFinite(n) ? n : 0;
}

// λ 可分别配置：环境变量按「每秒」给，缺省 ln2/1800。
// 单独导出一个 builder，单测可以传自己的 λ，不去动 process.env。
function lambdaOf(name, raw) {
  const n = Number(raw == null ? process.env[name] : raw);
  return Number.isFinite(n) && n > 0 ? n : Math.LN2 / 1800;
}

// 更新形式（双轨）：integral = 现版积分器（默认，等于历史行为）；ema = 指向当轮信号的 EMA。
// 切换权在人手里：env `PERSONA_DIMS_FORM=ema` 才换，其它值一律 integral。
// 理由见 deepseek-app/persona/PENDING-dims-v2.md：积分器在「信号有偏且偏差长期同号」时顶死。
function formOf(raw) {
  const s = String(raw == null ? process.env.PERSONA_DIMS_FORM : raw).trim().toLowerCase();
  return s === 'ema' ? 'ema' : 'integral';
}

export function makeDimsConst(over = {}) {
  const LAMBDA_V = lambdaOf('LAMBDA_V', over.LAMBDA_V);
  const LAMBDA_A = lambdaOf('LAMBDA_A', over.LAMBDA_A);
  const LAMBDA_D = lambdaOf('LAMBDA_D', over.LAMBDA_D);
  return {
    BETA: Number.isFinite(Number(over.BETA)) ? Number(over.BETA) : 0.15,
    FORM: formOf(over.FORM),
    LAMBDA_V,
    LAMBDA_A,
    LAMBDA_D,
    // tick 里直接乘 dt(毫秒) 的那三个
    LAMBDA_V_MS: LAMBDA_V / 1000,
    LAMBDA_A_MS: LAMBDA_A / 1000,
    LAMBDA_D_MS: LAMBDA_D / 1000,
    HALF_LIFE_MS: 30 * 60 * 1000,
  };
}

export const PERSONA_DIMS_CONST = makeDimsConst();

// ---------------------------------------------------------------- 三维各自的来源

// a 的档位：从 route/tier 翻成唤醒台阶。数值与 emotion-http 的 arousalStep 同口径，
// 但这里是**下标快照**，不 import 那个文件（它被 standalone 服务用，不该反向依赖）。
const CRISIS_STEP = {
  explicit: 0.90,
  plan: 0.68,
  hard: 0.60,
  passive: 0.55,
  implicit: 0.50,
  quoted: 0.30,
  technical: 0.25,
};

export function arousalStepOf(route, tier) {
  const r = String(route || '');
  const t = String(tier || '');
  if (r === 'crisis') {
    const v = CRISIS_STEP[t];
    return Number.isFinite(v) ? v : 0.60;
  }
  if (t === 'flag') return 0.42;
  if (r === 'attention') return 0.30;
  if (r === 'inject') return 0.20;
  return 0.05;
}

// d：用户句式。被动/受制 → 降；主动/执行 → 升；没有第一人称 → 0。
const PASSIVE_RE = /被|让|逼|只能|没办法|不得不|轮不到|由不得|只好|没得选/g;
const ACTIVE_RE = /我决定|我去|我来|我自己|我打算|我要|我会|我搞|改成|改好|定了|安排上|我定/g;
const FIRST_PERSON_RE = /我/;

// 返回 { d, src }：src 只用于落盘时标「这一维从哪来」，不参与计算。
export function dominanceDelta(userText) {
  const t = String(userText || '');
  if (!t.trim()) return { d: 0, src: 'empty' };
  if (!FIRST_PERSON_RE.test(t)) return { d: 0, src: 'no-first-person' };
  const passive = (t.match(PASSIVE_RE) || []).length;
  const active = (t.match(ACTIVE_RE) || []).length;
  if (!passive && !active) return { d: 0, src: 'no-marker' };
  const d = clamp1(active * 0.35 - passive * 0.30);
  const src = active && passive ? 'mixed' : (active ? 'active' : 'passive');
  return { d, src };
}

// 一路 turn → 三个 Δ。三个分支之间不共享中间量（只共享入参）。
export function deltasFromTurn({ vad = null, route = '', tier = '', score = 0, userText = '' } = {}) {
  const risk = num(score);
  const riskSign = (String(route) === 'crisis' || risk > 0) ? -1 : 0;
  const vadV = vad ? clamp1(vad.v) : 0;
  const vadA = vad ? clamp1(vad.a) : 0;
  const step = arousalStepOf(route, tier);

  const dv = clamp1(vadV * 0.7 + riskSign * 0.3);
  const da = clamp1(vadA * 0.6 + step * 0.4);
  const dd = dominanceDelta(userText);

  return {
    dv,
    da,
    dd: dd.d,
    src: {
      v: vad ? (riskSign ? 'vad.v+risk' : 'vad.v') : (riskSign ? 'risk' : 'none'),
      a: vad ? 'vad.a+step:' + step.toFixed(2) : 'step:' + step.toFixed(2),
      d: dd.src,
    },
  };
}

// ---------------------------------------------------------------- 状态与落盘

export function freshDims(at) {
  const t = Number.isFinite(Number(at)) ? Number(at) : Date.now();
  return { ver: 1, form: 'integral', v: 0, a: 0, d: 0, at: t, turns: 0, src: { v: 'none', a: 'none', d: 'none' } };
}

function safeId(convId) {
  return String(convId || 'unknown').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 120) || 'unknown';
}

function normalizeDims(raw, at) {
  const base = freshDims(at);
  if (!raw || typeof raw !== 'object') return base;
  base.v = clamp1(raw.v);
  base.a = clamp1(raw.a);
  base.d = clamp1(raw.d);
  base.at = Number.isFinite(Number(raw.at)) ? Number(raw.at) : base.at;
  base.turns = Number(raw.turns) > 0 ? Math.floor(Number(raw.turns)) : 0;
  base.form = raw.form === 'ema' ? 'ema' : 'integral';
  if (raw.src && typeof raw.src === 'object') {
    base.src = { v: String(raw.src.v || 'none'), a: String(raw.src.a || 'none'), d: String(raw.src.d || 'none') };
  }
  return base;
}

// 只算不落盘：给单测和影子模式共用
export function advanceDims(prev, deltas, at, CONST = PERSONA_DIMS_CONST) {
  const state = normalizeDims(prev, at);
  const dt = Math.max(0, Number(at) - Number(state.at));
  const decayV = Math.exp(-CONST.LAMBDA_V_MS * dt);
  const decayA = Math.exp(-CONST.LAMBDA_A_MS * dt);
  const decayD = Math.exp(-CONST.LAMBDA_D_MS * dt);
  const dv = num(deltas.dv);
  const da = num(deltas.da);
  let v;
  let a;
  if (CONST.FORM === 'ema') {
    // 指向当轮信号的 EMA；第一轮直接站在信号上（a0=u1、v0=u1，见 PENDING-dims-v2.md）
    if ((state.turns || 0) === 0) {
      v = clamp1(dv);
      a = clamp1(da);
    } else {
      v = clamp1(state.v + CONST.BETA * (dv - state.v));
      a = clamp1(state.a + CONST.BETA * (da - state.a));
    }
  } else {
    // integral：历史行为，一个字不动
    v = clamp1(state.v * decayV + CONST.BETA * dv);
    a = clamp1(state.a * decayA + CONST.BETA * da);
  }
  return {
    ver: 1,
    // form：这一行是哪种更新形式算出来的。落盘与影子都带，免得两周后分不清
    // 某行是 integral 还是 ema（2026-11-30 已吃过一次「说不清跑的是哪份」的亏）。
    form: CONST.FORM === 'ema' ? 'ema' : 'integral',
    v,
    a,
    d: clamp1(state.d * decayD + CONST.BETA * num(deltas.dd)),
    at: Number.isFinite(Number(at)) ? Number(at) : Date.now(),
    turns: (state.turns || 0) + 1,
    src: deltas.src && typeof deltas.src === 'object'
      ? { v: String(deltas.src.v || 'none'), a: String(deltas.src.a || 'none'), d: String(deltas.src.d || 'none') }
      : { v: 'none', a: 'none', d: 'none' },
  };
}

export function createPersonaDims({ dataDir, mode = 'off', CONST = PERSONA_DIMS_CONST, log = () => {} } = {}) {
  const root = String(dataDir || '.');
  const dir = path.join(root, 'persona-dims');
  const shadowFile = path.join(root, 'persona-dims-shadow.jsonl');
  const mem = new Map(); // shadow（以及 on 的读缓存）用；off 下永远为空

  const fileOf = convId => path.join(dir, safeId(convId) + '.json');

  function readFile(convId, at) {
    try {
      return normalizeDims(JSON.parse(fs.readFileSync(fileOf(convId), 'utf8')), at);
    } catch (e) {
      if (e && e.code !== 'ENOENT') log('[dims] 状态文件读不了，按全新处理：' + (e && e.message || e));
      return freshDims(at);
    }
  }

  function snapshot(convId, at = Date.now()) {
    if (mode === 'off') return null;
    if (mode === 'on') return readFile(convId, at);
    return mem.get(safeId(convId)) || freshDims(at);
  }

  async function saveFile(convId, state) {
    const file = fileOf(convId);
    await fsp.mkdir(dir, { recursive: true });
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(state));
    try {
      await fsp.rename(tmp, file);
    } catch {
      await fsp.copyFile(tmp, file);
      await fsp.unlink(tmp).catch(() => {});
    }
    return file;
  }

  function appendShadow(convId, state, deltas, at) {
    const line = JSON.stringify({
      conv: String(convId || ''),
      form: state.form === 'ema' ? 'ema' : 'integral',
      v: Number(state.v.toFixed(4)),
      a: Number(state.a.toFixed(4)),
      d: Number(state.d.toFixed(4)),
      dv: Number(num(deltas.dv).toFixed(4)),
      da: Number(num(deltas.da).toFixed(4)),
      dd: Number(num(deltas.dd).toFixed(4)),
      src: state.src,
      t: new Date(at).toISOString(),
    });
    fs.appendFileSync(shadowFile, line + '\n');
  }

  // 一轮：读上一态 → 各自衰减 → 加各自 Δ → 落盘（或只写影子）
  async function tick(convId, { vad = null, route = '', tier = '', score = 0, userText = '', at = Date.now() } = {}) {
    if (mode === 'off') return null;
    const prev = snapshot(convId, at);
    const deltas = deltasFromTurn({ vad, route, tier, score, userText });
    const next = advanceDims(prev, deltas, at, CONST);
    if (mode === 'on') {
      await saveFile(convId, next);
    } else {
      mem.set(safeId(convId), next);
      try { appendShadow(convId, next, deltas, at); } catch (e) { log('[dims] 影子日志写失败：' + (e && e.message)); }
    }
    return { state: next, deltas };
  }

  return { mode, dir, fileOf, shadowFile, snapshot, tick };
}
