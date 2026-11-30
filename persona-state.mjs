// 人格状态（Vexp / Et）落盘层。
//
// 这是「心智形成 + 情感模拟」的地基：给每个会话一份跨轮的人格向量（vexp）与
// 情绪标量（et），跟着每一轮对话滑动/衰减。它只负责算和存，不负责注入——
// 注入与温度调节在 server.mjs 的三个接入点，且默认 off。
//
// 参考文档：.analysis/persona-doc.txt（阿北 v2.1 设计说明书）
//   Vexp(t) = α·Vexp(t−1) + β·Δinteraction
//   Et      = E(t−1)·e^(−λΔt)
//   Temperature = Base_Temp + Current_Arousal × Scaling_Factor
//
// ★ 2026-11-30 修漂移：Δinteraction 先减去本会话的累计均值（中心化）再进状态。
//   原式是积分器：半衰期 30 min、一轮约 1 s，λΔt≈4e-4，每轮 Δ 只要有一个恒定
//   不为 0 的均值，几千轮就顶到 clamp。实测 20 轮常数输入 et.a 一路 −0.035→−0.263。
//   中心化后 Σ(Δ−均值) ≡ 0（按构造），常数输入不再推动状态；真实对话的起伏仍有差量。
//
// ★ 运行开关在 server.mjs（PERSONA_STATE，默认 off）。本文件不判断开关。

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

// ---------------------------------------------------------------- 数值（集中一处）
// ★ 用户 2026-11-30 17:02 定为重点实现，数值可改。
// 下面这些是提案默认值，不要散落到调用点；要改就改这里。
// 式子：Vexp(t) = α·Vexp(t−1) + β·Δ，Et = Et(t−1)·e^(−λΔt)。
// λ 两套口径都在这里：LAMBDA_PER_SEC 给人看（ln2/1800，半衰期 30 分钟），
// LAMBDA 是 tick() 里实际乘 dt(毫秒) 的那个 —— 两者只差 1000。
export const PERSONA_CONST = {
  ALPHA: 0.97,          // vexp 的滑动惯性：越大越「记仇」，越小越随每轮重写
  BETA: 0.15,           // 单轮 interaction 的影响强度
  LAMBDA_PER_SEC: Math.LN2 / 1800, // 情绪衰减率（每秒）；1800 s = 半衰期 30 分钟
  VEXP_DIM: 3,          // Vexp 的维度数，与 DIMS 的 v/a/d 一一对应
  HALF_LIFE_MS: 30 * 60 * 1000, // 半衰期（毫秒），单测用它推时间
  TEMP_GAIN: 0.25,      // 温度增益：temperature += et.a * TEMP_GAIN
};
PERSONA_CONST.LAMBDA = PERSONA_CONST.LAMBDA_PER_SEC / 1000; // 每毫秒，tick 里直接乘 dt

const DIMS = ['v', 'a', 'd']; // valence / arousal / dominance，各取值 [-1, 1]
const CLAMP = 1;

function clamp1(x) {
  const n = Number(x);
  if (!Number.isFinite(n)) return 0;
  return n > CLAMP ? CLAMP : (n < -CLAMP ? -CLAMP : n);
}

function vec(x) {
  const o = {};
  for (const k of DIMS) o[k] = clamp1(x && x[k]);
  return o;
}

// 落盘格式按规格走数组：vexp 是 [v,a,d]，et 仍是 {v,a,d,at}。
// 下面两个函数只做「数组 ↔ 具名」的换算，别在调用点手搓下标。
function vexpToArr(x) {
  const src = Array.isArray(x) ? { v: x[0], a: x[1], d: x[2] } : (x || {});
  return DIMS.map(k => clamp1(src[k]));
}

function vexpFromArr(arr) {
  const o = {};
  DIMS.forEach((k, i) => { o[k] = clamp1(Array.isArray(arr) ? arr[i] : 0); });
  return o;
}

// Δ 中心化：先减去本会话「含本轮在内」的累计均值，再进状态。
// 按构造，Σ(Δ−均值) ≡ 0，所以常数输入一轮也推不动状态；真实对话的起伏仍有差量。
// dmean 与 dn 一起落盘，重读之后均值链路不断。
function centerDelta(prev, d) {
  const n = (Number(prev && prev.dn) || 0) + 1;
  const old = Array.isArray(prev && prev.dmean) ? prev.dmean
    : (prev && prev.dmean && typeof prev.dmean === 'object' ? DIMS.map(k => prev.dmean[k]) : [0, 0, 0]);
  const dmean = [];
  const centered = {};
  DIMS.forEach((k, i) => {
    const sum = (Number(old[i]) || 0) * (n - 1) + d[k];
    const mean = clamp1(sum / n);
    dmean[i] = mean;
    centered[k] = d[k] - mean;
  });
  return { n, dmean, centered };
}

function freshState(at) {
  const t = Number(at) || Date.now();
  return { vexp: [0, 0, 0], et: { ...vec({}), at: t }, dmean: [0, 0, 0], dn: 0, turns: 0, updatedAt: t };
}

function safeId(convId) {
  return String(convId || 'unknown').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 120) || 'unknown';
}

// 读坏 / 字段缺 → 当全新状态，绝不抛（一个坏文件不该让对话挂掉）
function normalize(raw, at) {
  const base = freshState(at);
  if (!raw || typeof raw !== 'object') return base;
  const vexp = raw.vexp;
  const et = raw.et;
  // 数组是规格格式；对象是 2026-11-30 15:50 那版 demo 的遗留，读进来也认，下次落盘就转成数组
  if (Array.isArray(vexp) || (vexp && typeof vexp === 'object')) base.vexp = vexpToArr(vexp);
  if (et && typeof et === 'object') {
    base.et = { ...vec(et), at: Number(et.at) > 0 ? Number(et.at) : base.updatedAt };
  }
  base.turns = Number(raw.turns) > 0 ? Math.floor(Number(raw.turns)) : 0;
  base.updatedAt = Number(raw.updatedAt) > 0 ? Number(raw.updatedAt) : base.updatedAt;
  // Δ 的累计均值（中心化用）。老文件没有这两个字段 → 当 0 起算，下轮重新累积。
  const dm = raw.dmean;
  if (Array.isArray(dm) || (dm && typeof dm === 'object')) {
    base.dmean = DIMS.map((k, i) => clamp1(Array.isArray(dm) ? dm[i] : dm[k]));
  }
  base.dn = Number(raw.dn) > 0 ? Math.floor(Number(raw.dn)) : 0;
  return base;
}

export function createPersonaState({ dataDir, log = () => {} } = {}) {
  const dir = path.join(String(dataDir || '.'), 'persona');

  const fileOf = convId => path.join(dir, safeId(convId) + '.json');

  function snapshot(convId, at = Date.now()) {
    const file = fileOf(convId);
    let raw = null;
    try {
      raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      if (e && e.code !== 'ENOENT') log('[persona] 状态文件读不了，按全新处理：' + (e.message || e));
      return freshState(at);
    }
    return normalize(raw, at);
  }

  // 情绪先按经过的时间衰减，再吃这一轮的 Δ；vexp 按 α 滑动。
  // Δ 先过 centerDelta（减去本会话累计均值）——不然常数输入会一路把状态推到地板上。
  async function tick(convId, { delta = {}, at = Date.now() } = {}) {
    const prev = snapshot(convId, at);
    const dt = Math.max(0, Number(at) - Number(prev.et.at || at));
    const decay = Math.exp(-PERSONA_CONST.LAMBDA * dt);
    const raw = vec(delta);
    const { n, dmean, centered } = centerDelta(prev, raw);
    const et = {};
    for (const k of DIMS) et[k] = clamp1(prev.et[k] * decay + PERSONA_CONST.BETA * centered[k]);
    et.at = Number(at);
    const vexp = DIMS.map((k, i) => clamp1(PERSONA_CONST.ALPHA * (prev.vexp[i] || 0) + PERSONA_CONST.BETA * centered[k]));
    const next = { vexp, et, dmean, dn: n, turns: (prev.turns || 0) + 1, updatedAt: Number(at) };
    await save(convId, next);
    return next;
  }

  async function save(convId, state) {
    const file = fileOf(convId);
    await fsp.mkdir(dir, { recursive: true });
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(state, null, 0));
    try {
      await fsp.rename(tmp, file);
    } catch (e) {
      // Windows 上临时锁会挡 rename，退一步直接覆盖
      await fsp.copyFile(tmp, file);
      await fsp.unlink(tmp).catch(() => {});
    }
    return file;
  }

  return { dir, fileOf, snapshot, tick, save };
}

// ---------------------------------------------------------------- 影子用的两种输出
// 1) 一句人话（≤60 字，不带数字）——on 之后才会进 system prompt
export function describeState(snap) {
  const s = snap || freshState();
  const { v, a, d } = s.et || {};
  if (!s.turns) return '';
  const parts = [];
  if (a >= 0.35) parts.push('你现在有点亢奋，话比平时密');
  else if (a <= -0.35) parts.push('你现在提不起劲，回得懒');
  if (v >= 0.35) parts.push('心情偏松快');
  else if (v <= -0.35) parts.push('心里有点堵');
  if (d <= -0.4) parts.push('不太想争，顺着说');
  else if (d >= 0.4) parts.push('说话的底气足');
  if (!parts.length) return '';
  return parts.join('，') + '。';
}

// 1b) 风格提示（PERSONA_VISIBLE 用）：只翻成「怎么说」，不报数值、不写「我心情」。
// 硬约束：≤60 字、只许出现中文字与标点（不出现阿拉伯数字）、只说说话方式。
export function styleHintFromState(snap) {
  const s = snap || freshState();
  if (!s.turns) return '';
  const { v = 0, a = 0, d = 0 } = s.et || {};
  const vexp = Array.isArray(s.vexp) ? s.vexp : [0, 0, 0];
  const longTilt = Number(vexp[1]) || 0; // 慢变量： arousal 的长期偏向
  const parts = [];
  if (a >= 0.35 || longTilt >= 0.35) parts.push('这会儿话密，句子可以更短更跳');
  else if (a <= -0.35 || longTilt <= -0.35) parts.push('这会儿话少，能一句就一句，别铺开');
  if (v >= 0.35) parts.push('语气松一点，别端着');
  else if (v <= -0.35) parts.push('别硬撑热络，平着说');
  if (d <= -0.4) parts.push('别争，顺着对方的话头走');
  else if (d >= 0.4) parts.push('态度可以笃定些，少打商量');
  if (!parts.length) return '';
  const line = parts.join('；') + '。';
  return line.length > 60 ? line.slice(0, 59) + '。' : line;
}

// 2) 温度建议：从当前基准推到「若开」的值——off 时只打日志，不改任何参数
export function suggestTemperature(baseTemp, snap) {
  const base = Number(baseTemp);
  const from = Number.isFinite(base) ? base : 1;
  const a = Number(snap && snap.et && snap.et.a) || 0;
  const raw = from + a * PERSONA_CONST.TEMP_GAIN;
  const to = Math.round(Math.min(2, Math.max(0, raw)) * 100) / 100;
  return { from: Math.round(from * 100) / 100, to, delta: Math.round((to - from) * 100) / 100, arousal: a };
}

// 3) 把一次回复折算成 Δ：（情绪层给了信号就用，没给就按长度与语气兜底）
export function deltaFromTurn({ route = '', tier = '', score = 0, reply = '', user = '' } = {}) {
  const d = { v: 0, a: 0, d: 0 };
  const s = Number(score) || 0;
  if (route === 'inject' || route === 'attention') { d.v = -0.3 - s * 0.4; d.a = 0.25 + s * 0.3; }
  else if (route === 'crisis') { d.v = -0.8; d.a = 0.6; d.d = -0.5; }
  else if (tier === 'plan' || tier === 'explicit') { d.v = -0.15; d.a = -0.1; }
  const len = String(reply || '').length;
  if (len > 0) d.a += len > 400 ? 0.15 : (len < 60 ? -0.08 : 0);
  const text = String(reply || '') + String(user || '');
  if (/哈哈|笑死|太棒|可以啊|真行/.test(text)) d.v += 0.15;
  if (/烦|累|难受|崩了|算了/.test(text)) { d.v -= 0.15; d.a -= 0.1; }
  return d;
}
