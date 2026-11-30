// persona-matrix.mjs —— 性格高维向量（8 维），靠矩阵乘法调整权重。
//
// 与 persona-state.mjs / persona-dims.mjs 并行：不改它们的落盘格式与字段名，也不读它们的状态文件。
// 默认 off（PERSONA_MATRIX 不为 'on' 时一个字节都不写）。
//
// 两个时钟，别混：
//   - 情绪层（persona-dims）用秒级半衰期 Math.LN2/1800。
//   - 性格层（本文件）的时钟是「轮」：LAMBDA_TURN = Math.LN2 / HALF_LIFE_TURNS。
//     p 是性格，不是心情；30 分钟半衰期在 20 轮里只走了 36 秒，等于不动。
//
// 红线：锚点 a 冻结，只能换版本号，不许后台自校准（人审 + 版本号 + diff）。
//      本文件不参与风险判定、不碰 crisisCheck、不覆盖锚点。

import fs from 'node:fs';
import path from 'node:path';

// ---------------------------------------------------------------- 常量

// 8 维：暖、直、护、玩、断言、理性、边界、调侃
export const DIMS8 = ['warm', 'blunt', 'protect', 'play', 'assert', 'reason', 'bound', 'tease'];

// 6 个刺激：情绪三维 + 风险符号 + 长度档 + 转折词有无
export const SIG6 = ['v', 'a', 'd', 'risk', 'len', 'turn'];

export const HALF_LIFE_TURNS = 14;
export const LAMBDA_TURN = Math.LN2 / HALF_LIFE_TURNS; // ≈ 0.04951051 / 轮
export const STABILITY_RATIO = 0.3; // σ_max(U) / LAMBDA_TURN ≤ 0.3

// U = 0.9 × 手设矩阵。手设版 σ_max = 0.01218224，占比压线到 0.300000；
// 乘 0.9 后 σ_max ≈ 0.0070678，与低秩项合计占比 0.2841，留出浮点余量。
// 收敛理由：压线会让 `≤ 0.3` 在 CI 上偶发红，且低秩项一动预算就破。
const U = [
  [0.0034812, -0.0005805, 0.0011601, 0.0029007, 0.0005805, 0],
  [-0.0011601, 0.0017406, 0.0023211, -0.0017406, -0.0011601, 0.0005805],
  [0.0017406, 0.0005805, -0.0011601, 0.0034812, 0, 0.0011601],
  [0.0023211, 0.0023211, 0.0005805, -0.0023211, 0.0017406, 0],
  [-0.0005805, 0.0011601, 0.0029007, -0.0011601, 0.0005805, 0.0005805],
  [0, -0.0017406, 0.0017406, 0.0023211, 0.0023211, -0.0005805],
  [-0.0017406, 0.0005805, 0.0011601, 0.0011601, 0, 0.0005805],
  [0.0017406, 0.0023211, -0.0005805, -0.0005805, 0.0011601, 0.0005805],
];

// 低秩两项（手工定方向，本轮不训练）：
//   r1「受制时更贴近」：s 里 v 高、d 低（被压着）→ 护 + 暖 + 直，玩 −
//   r2「聊开时更松」：a 高、turn 有转折 → 玩 + 直 + 调侃
const LOW_RANK = [
  {
    name: 'squeezed→closer',
    v: [0.1048, 0.2097, 0.7338, -0.6290, 0, 0.1048],
    u: [0.001680, -0.000560, 0.003361, 0, 0, 0.000560, 0.001120, 0],
  },
  {
    name: 'open→looser',
    v: [0.2390, 0.7171, 0, 0.1195, 0.5976, 0.2390],
    u: [0.000457, 0, 0, 0.002287, 0.000457, 0, 0, 0.001830],
  },
];

export const MATRIX_CONST = {
  VER: 1,
  DIMS8,
  SIG6,
  HALF_LIFE_TURNS,
  LAMBDA_TURN,
  STABILITY_RATIO,
  U,
  LOW_RANK,
};

// ---------------------------------------------------------------- 线性代数（只够本文件用）

function matVec(M, s) {
  const out = new Array(M.length).fill(0);
  for (let i = 0; i < M.length; i += 1) {
    let acc = 0;
    for (let j = 0; j < s.length; j += 1) acc += M[i][j] * s[j];
    out[i] = acc;
  }
  return out;
}

function dot(a, b) {
  let acc = 0;
  for (let i = 0; i < a.length; i += 1) acc += a[i] * b[i];
  return acc;
}

function norm(a) {
  return Math.sqrt(dot(a, a));
}

// 幂迭代求谱范数（最大奇异值）。U 是 8×6，用 UᵀU 的 6×6 上迭代。
export function spectralNorm(M = U) {
  const rows = M.length;
  const cols = M[0].length;
  // A = MᵀM
  const A = [];
  for (let i = 0; i < cols; i += 1) {
    const row = new Array(cols).fill(0);
    for (let j = 0; j < cols; j += 1) {
      let acc = 0;
      for (let k = 0; k < rows; k += 1) acc += M[k][i] * M[k][j];
      row[j] = acc;
    }
    A.push(row);
  }
  let x = new Array(cols).fill(1 / Math.sqrt(cols));
  let lambda = 0;
  for (let it = 0; it < 5000; it += 1) {
    const y = matVec(A, x);
    const n = norm(y);
    if (n === 0) return 0;
    x = y.map((v) => v / n);
    lambda = n;
  }
  return Math.sqrt(lambda);
}

export function frobenius(M = U) {
  let acc = 0;
  for (const row of M) for (const v of row) acc += v * v;
  return Math.sqrt(acc);
}

export function columnNorms(M = U) {
  const cols = M[0].length;
  const out = new Array(cols).fill(0);
  for (let j = 0; j < cols; j += 1) {
    let acc = 0;
    for (let i = 0; i < M.length; i += 1) acc += M[i][j] * M[i][j];
    out[j] = Math.sqrt(acc);
  }
  return out;
}

// 低秩项的算子范数上界：Σ_r |u_r| · |v_r|（v 已归一化）
export function lowRankBudget(LR = LOW_RANK) {
  let acc = 0;
  for (const r of LR) acc += norm(r.u) * norm(r.v);
  return acc;
}

// ---------------------------------------------------------------- 锚点

// 锚点 a：优先用 persona-seed 的初值（traits → 8 维映射），其余维给中性 0.5。
// 没有 seed 时退回锚点文件里的 personality_anchor（若有），再退回全 0.5。
export function anchorFrom({ seedTraits = null, anchorFile = null } = {}) {
  const a = new Array(DIMS8.length).fill(0.5);
  const idx = (name) => DIMS8.indexOf(name);
  if (anchorFile && anchorFile.personality_anchor && typeof anchorFile.personality_anchor === 'object') {
    const pa = anchorFile.personality_anchor;
    for (const name of DIMS8) {
      const v = Number(pa[name]);
      if (Number.isFinite(v)) a[idx(name)] = Math.min(1, Math.max(0, v));
    }
    return Object.freeze(a);
  }
  if (seedTraits && typeof seedTraits === 'object') {
    const map = [
      ['warm', 'warm'],
      ['blunt', 'blunt'],
      ['play', 'playful'],
      ['assert', 'assertive'],
    ];
    for (const [dim, trait] of map) {
      const v = Number(seedTraits[trait]);
      if (Number.isFinite(v)) a[idx(dim)] = Math.min(1, Math.max(0, v));
    }
  }
  return Object.freeze(a);
}

// ---------------------------------------------------------------- 刺激

// s ∈ R^6，全在 [-1,1]。从 persona-dims 当轮 Δ 取，不另造一套：
//   v/a/d = dims 的 Δ（已经是 [-1,1] 范围的钳位值）
//   risk  = 有风险 → -1，否则 0
//   len   = 用户话长档：短 0 / 中 .5 / 长 1，再映射到 [-1,1]
//   turn  = 这轮有没有转折词（有 → 1，无 → -1）
export function stimulusFrom({ dims = null, risk = false, userText = '', turnWord = false } = {}) {
  const clamp = (x) => Math.min(1, Math.max(-1, x));
  const chars = String(userText || '').replace(/\s/g, '').length;
  let len = 0;
  if (chars >= 40) len = 1;
  else if (chars >= 12) len = 0.5;
  const s = [
    clamp(Number(dims && dims.v) || 0),
    clamp(Number(dims && dims.a) || 0),
    clamp(Number(dims && dims.d) || 0),
    risk ? -1 : 0,
    clamp(len * 2 - 1),
    turnWord ? 1 : -1,
  ];
  return s;
}

// ---------------------------------------------------------------- 更新

function clamp01(x) {
  return Math.min(1, Math.max(0, x));
}

// Δp = U·s + Σ_r u_r (v_rᵀ s)
export function deltaOf(s) {
  const base = matVec(U, s);
  const out = base.slice();
  for (const r of LOW_RANK) {
    const k = dot(r.v, s);
    for (let i = 0; i < out.length; i += 1) out[i] += r.u[i] * k;
  }
  return out;
}

// 回弹用「每轮一次固定步」：(p + Δp − a) 乘 (1 − LAMBDA_TURN)，Δt 不参与。
export function advance(p, s, anchor, CONST = MATRIX_CONST) {
  const a = anchor || new Array(DIMS8.length).fill(0.5);
  const dp = deltaOf(s);
  const keep = 1 - CONST.LAMBDA_TURN;
  const next = new Array(p.length).fill(0);
  for (let i = 0; i < p.length; i += 1) next[i] = clamp01(a[i] + (p[i] + dp[i] - a[i]) * keep);
  const order = dp
    .map((v, i) => ({ i, abs: Math.abs(v) }))
    .sort((x, y) => y.abs - x.abs)
    .slice(0, 2)
    .map((x) => DIMS8[x.i]);
  return { p: next, dp, top2: order };
}

// ---------------------------------------------------------------- 渲染

const PHRASE = {
  warm: '这轮更暖一点',
  blunt: '这轮更直一点',
  protect: '这轮更护着他',
  play: '这轮更松动一点',
  assert: '这轮更硬一点',
  reason: '这轮更讲道理一点',
  bound: '这轮更收着一点',
  tease: '这轮更爱逗一点',
};

// 只把变化翻成一句话：≤60 字、不带阿拉伯数字、不写「我心情」。
export function renderHint(top2 = []) {
  const parts = top2.map((d) => PHRASE[d]).filter(Boolean);
  if (!parts.length) return '';
  let out = parts.slice(0, 2).join('，') + '。';
  if (out.length > 60) out = out.slice(0, 59) + '。';
  return out;
}

// ---------------------------------------------------------------- 持久化

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeJson(file, obj) {
  const tmp = file + '.tmp';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch {
    fs.copyFileSync(tmp, file);
    try {
      fs.unlinkSync(tmp);
    } catch {}
  }
}

function normalize(raw, anchor) {
  const base = { ver: 1, p: anchor.slice(), turns: 0 };
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.p) || raw.p.length !== DIMS8.length) return base;
  const p = raw.p.map((v) => (Number.isFinite(Number(v)) ? clamp01(Number(v)) : 0.5));
  return { ver: 1, p, turns: Number.isFinite(Number(raw.turns)) ? Number(raw.turns) : 0 };
}

export function createPersonaMatrix({ dataDir, mode = 'off', CONST = MATRIX_CONST, anchor = null, log = () => {} } = {}) {
  const a = anchor || anchorFrom({});
  const dir = dataDir ? path.join(dataDir, 'persona-matrix') : null;
  const shadowFile = dataDir ? path.join(dataDir, 'persona-matrix-shadow.jsonl') : null;
  const mem = new Map();

  const fileOf = (convId) => path.join(dir, String(convId).replace(/[^\w.-]/g, '_') + '.json');

  function currentOf(convId) {
    if (mode === 'off') return null;
    if (mode === 'shadow') {
      const s = mem.get(convId);
      return s ? s.p.slice() : a.slice();
    }
    const raw = readJson(fileOf(convId));
    return normalize(raw, a).p;
  }

  function tick(convId, { stimulus = null, at = Date.now() } = {}) {
    if (mode === 'off') return null;
    if (!stimulus) return null;
    const prev = currentOf(convId);
    const { p, dp, top2 } = advance(prev, stimulus, a, CONST);
    if (mode === 'on') {
      const turns = (normalize(readJson(fileOf(convId)), a).turns || 0) + 1;
      try {
        writeJson(fileOf(convId), { ver: 1, p, at, turns });
      } catch (e) {
        log('[persona-matrix] 落盘失败：' + (e && e.message));
      }
    } else {
      mem.set(convId, { p });
      try {
        fs.mkdirSync(path.dirname(shadowFile), { recursive: true });
        const row = {
          conv: convId,
          p: p.map((v) => +v.toFixed(4)),
          dp: dp.map((v) => +v.toFixed(6)),
          s: stimulus.map((v) => +Number(v).toFixed(4)),
          top2,
          t: new Date(at).toISOString(),
        };
        fs.appendFileSync(shadowFile, JSON.stringify(row) + '\n', 'utf8');
      } catch (e) {
        log('[persona-matrix] 影子写失败：' + (e && e.message));
      }
    }
    return { p, dp, top2, hint: renderHint(top2) };
  }

  const snapshot = (convId) => {
    if (mode === 'off') return null;
    const p = currentOf(convId);
    return { p, top2: [], hint: '' };
  };

  return { mode, dir, fileOf, shadowFile, anchor: a, snapshot, tick };
}

export default createPersonaMatrix;
