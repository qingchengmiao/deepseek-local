// sandbox-wire.mjs —— 把 seed / matrix / presets / bubbles 收成「一个门」接进沙盒 app。
//
// 契约：deepseek-app\sandbox-wire.CONTRACT.md（v1，20:00 定）。本文件只做「接线」，
// 不改任何被接模块的行为，也不在第二处另写一套系数。
//
// 规矩：
//   · 只导出三个函数：wireOn() / styleHints() / bubblesFor()
//   · SANDBOX_WIRE=1 才开；默认 off，off 时对外零副作用
//   · matrix.tick 每轮恰好一次（由 styleHints 调用点保证）
//   · route === 'crisis' → 返回 []，且不调 presetObs.observe
//   · 输出的每个字符串 /\d/ 零命中（数字只出现在 shadow 行里）
//   · 每次调用 append 一行 DATA/sandbox-wire-shadow.jsonl

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createPersonaSeed } from './persona-seed.mjs';
import { createPersonaMatrix, stimulusFrom } from './persona-matrix.mjs';
import { createPersonaPreset } from './persona-presets.mjs';
import { splitBubbles, bubblesEnabled } from './reply-bubbles.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export function wireOn(env = process.env) {
  return String(env.SANDBOX_WIRE || '') === '1';
}

// 契约 §2：4 维 traits → 8 维 p8。系数与 8787 预设三态诊断里那组一致（protect 0.6 / tease 0.5 / reason,bound 0.5）。
// 只在本文件写这一份，不许再复制第二套系数。
export function toP8(t, base = 0.5) {
  const x = t || {};
  const g = (k) => {
    const n = Number(x[k]);
    return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : base;
  };
  const warm = g('warm');
  const blunt = g('blunt');
  const play = g('playful');
  const assert = g('assertive');
  return [
    base + (warm - base),           // warm
    base + (blunt - base),          // blunt
    base + (warm - base) * 0.6,     // protect
    base + (play - base),           // play
    base + (assert - base),         // assert
    base,                           // reason：无来源，固定中性
    base,                           // bound：无来源，固定中性
    base + (play - base) * 0.5,     // tease
  ].map((v) => Math.min(1, Math.max(0, v)));
}

function dataDirOf(env) {
  const raw = env.DSAPP_DATA;
  if (raw && String(raw).trim()) {
    return path.isAbsolute(raw) ? raw : path.resolve(HERE, raw);
  }
  return path.join(HERE, 'data');
}

// 数字与「我心情」一律不许出现在注入串里
function clean(s) {
  return String(s || '').replace(/[0-9]/g, '').replace(/我心情/g, '').trim();
}

let _wired = null;
function wired(env) {
  if (_wired) return _wired;
  const dataDir = dataDirOf(env);
  // 三件一律 shadow：接入期只记账、不改行为。真要 on 由各自开关单独开。
  _wired = {
    dataDir,
    seed: createPersonaSeed({ dataDir, mode: 'shadow' }),
    matrix: createPersonaMatrix({ dataDir, mode: 'shadow' }),
    presets: createPersonaPreset({ dataDir, mode: 'shadow' }),
  };
  return _wired;
}

const TRAIT_WORD = { warm: '热乎', blunt: '直', playful: '爱闹', assertive: '有主意' };

function describeSeed(s) {
  if (!s || !s.traits) return '';
  const t = s.traits;
  const ranked = Object.keys(TRAIT_WORD)
    .map((k) => ({ k, d: Math.abs((Number(t[k]) || 0) - 0.5) }))
    .filter((x) => x.d >= 0.08)
    .sort((a, b) => b.d - a.d);
  if (!ranked.length) return '';
  const word = TRAIT_WORD[ranked[0].k] || '';
  return word ? clean('这轮说话偏' + word + '一点') : '';
}

function describePreset(pr) {
  if (!pr) return '';
  if (pr.state === 'pair' && pr.pair_desc) return clean(pr.pair_desc);
  if (pr.state === 'single' && pr.label) return clean('更像' + pr.label);
  return '';
}

function shadowAppend(file, row) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify(row) + '\n', 'utf8');
  } catch {
    /* 影子写失败不影响主流程 */
  }
}

function norm8(v) {
  if (!Array.isArray(v)) return 0;
  let s = 0;
  for (const x of v) s += (Number(x) || 0) * (Number(x) || 0);
  return +Math.sqrt(s).toFixed(4);
}

function round4(a) {
  return Array.isArray(a) ? a.map((x) => +Number(x).toFixed(4)) : [];
}

// 主入口：每轮一次。返回要 push 进 styleParts 的字符串数组。
export function styleHints({ convId, text, em, snap, env = process.env } = {}) {
  if (!wireOn(env)) return [];
  if (!convId) return [];

  const wire = wired(env);
  const shadowFile = path.join(wire.dataDir, 'sandbox-wire-shadow.jsonl');
  const userText = String(text || '');
  const route = em && em.route ? String(em.route) : '';

  // 1) seed：吃本轮用户原话；已收口则 observe 返回 null，用 snapshot 兜底
  try {
    wire.seed.observe(convId, userText);
  } catch {
    /* 冷启动期异常不影响主流程 */
  }
  let s = null;
  try {
    s = wire.seed.snapshot(convId);
  } catch {
    s = null;
  }
  const p8 = s && s.traits ? toP8(s.traits) : null;

  // 2) matrix：每轮恰好一次 tick
  let mt = null;
  try {
    const dims = em && em.dims ? em.dims : (snap && snap.dims) || null;
    const st = stimulusFrom({
      dims: dims ? { v: Number(dims.v) || 0, a: Number(dims.a) || 0, d: Number(dims.d) || 0 } : null,
      risk: Boolean(em && (route === 'crisis' || route === 'attention')),
      userText,
      turnWord: /但是|不过|其实|可是/.test(userText),
    });
    mt = wire.matrix.tick(convId, { stimulus: st });
  } catch {
    mt = null;
  }
  const hintMatrix = mt && mt.hint ? clean(mt.hint) : '';

  // 3) presets：只在有 p8 且非危机轮时判
  let pr = null;
  if (p8 && route !== 'crisis') {
    try {
      pr = wire.presets.observe(convId, p8);
    } catch {
      pr = null;
    }
  }

  // 4) 组装
  const hints = [];
  if (route !== 'crisis') {
    if (s && Number(s.conf) >= 0.4) hints.push(describeSeed(s));
    if (hintMatrix) hints.push(hintMatrix);
    if (pr && pr.state && pr.state !== 'unknown') hints.push(describePreset(pr));
  }
  const out = hints.filter(Boolean).map(clean).filter(Boolean).slice(0, 3);

  shadowAppend(shadowFile, {
    conv: String(convId),
    seed: s
      ? {
          assertive: +Number(s.traits.assertive).toFixed(4),
          warm: +Number(s.traits.warm).toFixed(4),
          blunt: +Number(s.traits.blunt).toFixed(4),
          playful: +Number(s.traits.playful).toFixed(4),
          conf: +Number(s.conf).toFixed(4),
        }
      : null,
    preset: pr
      ? {
          state: pr.state,
          id: pr.id || (pr.state === 'pair' ? pr.top1 && pr.top1.id : null) || 'unknown',
          reason: pr.reason || '',
          simC: +Number(pr.sim_centered).toFixed(4),
          margin: +Number(pr.margin).toFixed(4),
          // 扁平门用它判 flat（max−min < 0.06）。只增字段，不改判定；
          // 没有 spread 的旧行照旧能读，这里恒给 number。
          spread: Number.isFinite(Number(pr.spread)) ? +Number(pr.spread).toFixed(4) : null,
        }
      : null,
    matrix: mt ? { p8: round4(mt.p), dP: norm8(mt.dp), norm: norm8(mt.p) } : null,
    hints: out,
    t: new Date().toISOString(),
  });

  // 危机轮：不注入任何人格风格提示（安全底线照常，一行不动）
  if (route === 'crisis') return [];
  return out;
}

// 气泡：转调 reply-bubbles；同样受 SANDBOX_WIRE 与 REPLY_BUBBLES 双开关约束。
export function bubblesFor(text, { route = '', env = process.env } = {}) {
  const full = String(text || '');
  if (!wireOn(env)) return [full];
  if (!bubblesEnabled(env)) return [full];
  try {
    const bs = (splitBubbles(full, { route }) || []).map((x) => String(x).trim()).filter(Boolean);
    return bs.length ? bs : [full];
  } catch {
    return [full];
  }
}

export const SANDBOX_WIRE_DEFAULTS = Object.freeze({ maxHints: 3, maxHintChars: 60 });

export default { wireOn, styleHints, bubblesFor, toP8 };
