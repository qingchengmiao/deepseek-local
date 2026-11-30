// conv-persona.mjs —— 对话级人格：一段对话自己的一张卡。
// 只做三件事：算（从既往对话读出来）、存（cards 落盘）、注入（拼成一段提示）。
// 不碰判定阈值，不碰 crisisCheck。
import fs from 'node:fs';
import path from 'node:path';
import { featuresOf, aggregate, SEED_CONST } from './persona-seed.mjs';
import { toP8 } from './sandbox-wire.mjs';
import { nearestPreset } from './persona-presets.mjs';

export const CARD_FILE = 'persona-cards.json';
export const CARD_MAX = 60;
export const NAME_MAX = 40;
export const TEXT_MAX = 1200;
export const MOOD_DAYS = 7;

const clamp01 = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0;
};
const cut = (v, n) => String(v == null ? '' : v).trim().slice(0, n);

export function sanitizePersona(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const name = cut(raw.name, NAME_MAX);
  const text = cut(raw.text, TEXT_MAX);
  if (!name && !text) return null;
  const src = ['manual', 'derived', 'card'].includes(String(raw.src)) ? String(raw.src) : 'manual';
  const out = {
    id: cut(raw.id, 40) || 'p_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    name: name || '未命名',
    text,
    src,
    at: Number(raw.at) || Date.now(),
  };
  const p = raw.profile && typeof raw.profile === 'object' ? raw.profile : null;
  if (p) {
    const t = p.traits && typeof p.traits === 'object' ? p.traits : {};
    out.profile = {
      n: Math.max(0, Math.floor(Number(p.n) || 0)),
      conf: clamp01(p.conf),
      traits: {
        assertive: clamp01(t.assertive),
        warm: clamp01(t.warm),
        blunt: clamp01(t.blunt),
        playful: clamp01(t.playful),
      },
      preset: p.preset && typeof p.preset === 'object'
        ? {
            state: cut(p.preset.state, 16) || 'unknown',
            id: cut(p.preset.id, 16),
            label: cut(p.preset.label, 40),
            sim: clamp01(p.preset.sim),
          }
        : null,
      mood: p.mood && typeof p.mood === 'object' ? { label: cut(p.mood.label, 24), n: Math.max(0, Math.floor(Number(p.mood.n) || 0)) } : null,
    };
  }
  return out;
}

// ---- 卡库（data/persona-cards.json）----

export function cardsPath(dataDir) {
  return path.join(String(dataDir || '.'), CARD_FILE);
}

export function loadCards(dataDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(cardsPath(dataDir), 'utf8'));
    const list = Array.isArray(raw) ? raw : Array.isArray(raw && raw.cards) ? raw.cards : [];
    return list.map(sanitizePersona).filter(Boolean);
  } catch {
    return [];
  }
}

export function saveCards(dataDir, cards) {
  const list = (Array.isArray(cards) ? cards : []).map(sanitizePersona).filter(Boolean).slice(0, CARD_MAX);
  const target = cardsPath(dataDir);
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = target + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(list, null, 2));
    fs.renameSync(tmp, target);
    return list;
  } catch {
    return list;
  }
}

// ---- 从既往对话里读出来 ----
// 走既有那套：featuresOf → aggregate（同一份 SEED_CONST），再 toP8 → nearestPreset。
// 不新造打分器，也不写任何状态（纯读）。

const TRAIT_WORD = {
  warm: ['偏热乎', '偏冷'],
  blunt: ['说话直', '兜着说'],
  playful: ['爱闹', '正经'],
  assertive: ['有主意', '随和'],
};

function describeTraits(traits) {
  const parts = [];
  for (const k of Object.keys(TRAIT_WORD)) {
    const v = Number(traits[k]);
    if (!Number.isFinite(v)) continue;
    const d = v - 0.5;
    if (Math.abs(d) < 0.08) continue;
    parts.push(TRAIT_WORD[k][d > 0 ? 0 : 1]);
  }
  return parts;
}

export function derivePersona({ convs = [], maxConvs = 24, maxMsgs = 800 } = {}) {
  const texts = [];
  for (const c of (Array.isArray(convs) ? convs : []).slice(0, maxConvs)) {
    const msgs = c && Array.isArray(c.messages) ? c.messages : [];
    for (const m of msgs) {
      if (!m || m.role !== 'user') continue;
      const t = String(m.content || '');
      if (t) texts.push(t);
    }
  }
  const feats = [];
  for (const t of texts.slice(-maxMsgs)) {
    let f = null;
    try {
      f = featuresOf(t);
    } catch {
      f = null;
    }
    if (f && Number(f.chars) >= SEED_CONST.MIN_CHARS) feats.push(f);
  }
  if (!feats.length) {
    return { ok: false, reason: '读不到够长的用户发言', n: 0, traits: null, preset: null, text: '' };
  }
  const snap = aggregate(feats);
  const traits = {
    assertive: clamp01(snap && snap.traits && snap.traits.assertive),
    warm: clamp01(snap && snap.traits && snap.traits.warm),
    blunt: clamp01(snap && snap.traits && snap.traits.blunt),
    playful: clamp01(snap && snap.traits && snap.traits.playful),
  };
  const p8 = toP8(traits);
  let pr = null;
  try {
    pr = nearestPreset(p8);
  } catch {
    pr = null;
  }
  const preset = pr
    ? {
        state: cut(pr.state, 16) || 'unknown',
        id: cut(pr.id, 16),
        label: cut(pr.label, 40),
        sim: clamp01(pr.sim_centered),
        margin: Number(pr.margin) || 0,
      }
    : null;
  const words = describeTraits(traits);
  // 「未归类」也是扁平门的产物（八维被平均回 0.5），不该当成一种脾气报给用户。
  const flat = !preset || preset.state === 'unknown' || !preset.label || preset.label === '未归类';
  const line = flat
    ? words.length
      ? '说不上固定是哪一类，' + words.join('、') + '。'
      : '还没从对话里看出明显的脾气。'
    : '像个「' + preset.label + '」：' + (words.length ? words.join('、') : '脾气不外露') + '。';
  return {
    ok: true,
    n: feats.length,
    conf: clamp01(snap && snap.conf),
    traits,
    p8: p8.map((v) => Number(v.toFixed(4))),
    preset,
    text: line,
  };
}

// ---- 过往事件 → 情绪 ----
// 只读 data/observe-YYYY-MM-DD.jsonl，数 route；不改任何东西。

export function moodFromObserve(dataDir, days = MOOD_DAYS) {
  const dir = String(dataDir || '.');
  const counts = {};
  const recent = [];
  let n = 0;
  try {
    const files = fs
      .readdirSync(dir)
      .filter((f) => /^observe-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
      .sort()
      .slice(-Math.max(1, days));
    for (const f of files) {
      let raw = '';
      try {
        raw = fs.readFileSync(path.join(dir, f), 'utf8');
      } catch {
        continue;
      }
      for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue;
        let o = null;
        try {
          o = JSON.parse(line);
        } catch {
          continue;
        }
        const r = cut(o && o.route, 24) || 'none';
        counts[r] = (counts[r] || 0) + 1;
        n++;
        recent.push({ t: cut(o && o.t, 40), route: r, tier: cut(o && o.tier, 16) });
      }
    }
  } catch {
    /* 没有观测日志就是没有 */
  }
  const crisis = (counts.crisis || 0) + (counts.hotline || 0);
  const label = !n ? '平稳（还没记录）' : crisis > 0 ? (crisis / n > 0.02 ? '偏紧' : '大体平稳，偶有硬话') : '平稳';
  return { n, label, counts, recent: recent.slice(-3) };
}

// ---- 注入 ----

export function personaInjectText(p) {
  const x = sanitizePersona(p);
  if (!x) return '';
  const head = x.name && x.name !== '未命名' ? '这段对话里你是「' + x.name + '」。' : '这段对话里有一个固定人设。';
  const body = x.text || '';
  return ['【对话人格】' + head, body, '这一条只影响这段对话的语气与立场；安全规则与事实优先，冲突时以后者为准。']
    .filter(Boolean)
    .join('\n');
}

export const CONV_PERSONA_CONST = { CARD_FILE, CARD_MAX, NAME_MAX, TEXT_MAX, MOOD_DAYS };
