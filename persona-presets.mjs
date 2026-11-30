// persona-presets.mjs —— 人类常见性格的「预设锚点」。
//
// 方向（lead 定死）：不是加维度，是加预设锚点。12 个性格类型放不进 8 维空间当正交轴，
// 硬加必然共线；能加的是「预设中心 + 归类」，状态仍是 persona-matrix.mjs 的 8 维。
//
// ★ 度量（lead m37363 裁决）：**减质心余弦**，向量一个不动。
//   理由：8 维全正、集中在 0.2–0.9，原始余弦量的是「都在同一边」而不是「性格像不像」；
//   实测原始余弦 max 0.9925、19/66 对 >0.92，减质心后 max 0.9043、0 对超标、margin 中位 0.1768。
//   质心**在加载时由 persona-presets.json 现算**，不硬编码进代码。
//   raw 余弦只作诊断字段进影子日志，不参与判定。
//
// ★ 三态（lead m37398 改判，覆盖先前的两态 unknown/single）：
//   simC < 0.60                                   → unknown
//   simC >= 0.60 且 margin >= 0.05                → single（top1）
//   simC >= 0.60 且 margin < 0.05 且 sim2 >= 0.75  → pair（top1/top2 + 一句合并描述）
//   其余（simC >= 0.60、margin < 0.05、sim2 < 0.75）→ unknown
//   理由（lead 原话）：ps-07 与 ps-12 减质心 0.9043 本来就是同一族，margin 0.008 说明
//   「分不出谁更像」，硬贴一个是假精度。「偏较真也算计」比二选一诚实 ——
//   **pair 不是失败，是这种输入的正确输出。**
//
// ★ 扁平门（lead m37989 补，放在最前、先于 simC）：
//   spread = max(p) − min(p)；spread < 0.06 → unknown，reason='flat'。
//   理由：八个维度几乎拉不开差距，就不构成任何一种性格，跟它离哪个预设近无关。
//   刻意**不用**「离质心距离」当门槛 —— 那个量随质心漂，换语料就会动；spread 只看向量自己。
//   （起因：all-0.5 这类均匀向量减质心后方向明确，simC 0.8876、margin 0.318，两个门槛都过。）
//
//   阈值跑前写死，不许为了让数好看去调。
//
// 纯函数、零依赖（除 node:fs/path 读数据）、无状态。
// 开关：PERSONA_PRESET 默认 off；PERSONA_PRESET_SHADOW=1 只算不注入，逐轮 append
//       DATA/persona-preset-shadow.jsonl 一行
//       {conv,p,state,top1,top2,pair_desc,sim_centered,sim_raw,sim2,margin,t}。
// 红线：preset 只在显式开启时作为锚点候选 a，**不许后台自动改锚点**；锚点改动走人审 + 版本号 + diff。

import fs from 'node:fs';
import path from 'node:path';

export const PRESET_DIMS = ['warm', 'blunt', 'protect', 'play', 'assert', 'reason', 'bound', 'tease'];
export const PRESET_COUNT = 12;

// 判定阈值（跑前写死，不许为了让数好看去调）
export const MATCH_MIN_SIM = 0.6;
export const MATCH_MIN_MARGIN = 0.05;
export const PAIR_MIN_SIM2 = 0.75;
// 扁平门（lead m37989）：八个维度拉不开差距就不构成任何一种性格，先于相似度判。
// 只看向量自己（不看向量离质心多远 —— 那个量随质心漂，换语料就动）。
export const MATCH_MIN_SPREAD = 0.06;

// 文件里写的是 boundary，代码里用 bound —— 两处都认。
const DIM_ALIAS = { boundary: 'bound' };

// pair 合并描述取词：每个预设取一个 2–3 字特征词（零数字）。
// 只用在工作记忆里的「分不出谁更像」场合，不参与任何判定。
const PAIR_WORD = {
  'ps-01': '热心',
  'ps-02': '慢热',
  'ps-03': '直率',
  'ps-04': '讨好',
  'ps-05': '强势',
  'ps-06': '回避',
  'ps-07': '较真',
  'ps-08': '乐观',
  'ps-09': '细腻',
  'ps-10': '佛系',
  'ps-11': '倔强',
  'ps-12': '算计',
};

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const DEFAULT_FILE = path.join(HERE, 'persona-presets.json');

let cache = null;
let cachePath = null;

function normDims(dims) {
  const out = [];
  for (const d of dims) out.push(DIM_ALIAS[d] || d);
  return out;
}

function validate(raw, file) {
  if (!raw || typeof raw !== 'object') throw new Error(`presets: 不是对象 (${file})`);
  const list = raw.presets;
  if (!Array.isArray(list)) throw new Error(`presets: 缺 presets 数组 (${file})`);
  if (list.length !== PRESET_COUNT) throw new Error(`presets: 条数 ${list.length} ≠ ${PRESET_COUNT}`);
  const dims = normDims(Array.isArray(raw.dims) ? raw.dims : PRESET_DIMS);
  if (dims.length !== PRESET_DIMS.length) throw new Error(`presets: 维度数 ${dims.length} ≠ 8`);
  const seen = new Set();
  const out = [];
  for (const p of list) {
    if (!p || typeof p.id !== 'string' || !p.id) throw new Error('presets: 有条目缺 id');
    if (seen.has(p.id)) throw new Error(`presets: id 重复 ${p.id}`);
    seen.add(p.id);
    if (!Array.isArray(p.v) || p.v.length !== PRESET_DIMS.length) throw new Error(`presets: ${p.id} 维度不是 8`);
    const v = p.v.map((x) => Number(x));
    for (const x of v) {
      if (!Number.isFinite(x) || x < 0 || x > 1) throw new Error(`presets: ${p.id} 有值不在 [0,1]：${x}`);
    }
    out.push({ id: p.id, label: String(p.label || ''), desc: String(p.desc || ''), v });
  }
  return { ver: Number(raw.ver) || 1, status: String(raw.status || ''), dims, presets: out };
}

function cosine(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

// 质心 + 去质心后的预设向量：加载时现算一次
function buildIndex(data) {
  const D = data.presets[0].v.length;
  const centroid = new Array(D).fill(0);
  for (const p of data.presets) for (let i = 0; i < D; i += 1) centroid[i] += p.v[i] / data.presets.length;
  const centered = data.presets.map((p) => ({
    id: p.id,
    label: p.label,
    c: p.v.map((x, i) => x - centroid[i]),
  }));
  return { centroid, centered };
}

export function loadPresets(file = DEFAULT_FILE) {
  if (cache && cachePath === file) return cache;
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const data = validate(raw, file);
  const { centroid, centered } = buildIndex(data);
  cache = { ...data, centroid, centered, file };
  cachePath = file;
  return cache;
}

export function clearPresetCache() {
  cache = null;
  cachePath = null;
}

function centeredOf(v, centroid) {
  return v.map((x, i) => x - centroid[i]);
}

// 全部预设的减质心余弦，按高到低
export function allSimilarities(p, data = loadPresets()) {
  const c = centeredOf(p, data.centroid);
  return data.centered
    .map((e, i) => {
      const raw = cosine(p, data.presets[i].v);
      return { id: e.id, label: e.label, sim: cosine(c, e.c), sim_raw: raw };
    })
    .sort((a, b) => b.sim - a.sim);
}

function pairDesc(id1, id2) {
  const w1 = PAIR_WORD[id1] || '';
  const w2 = PAIR_WORD[id2] || '';
  const text = `${w1}带点${w2}`;
  return text.replace(/\d/g, '').slice(0, 12);
}

// 三态判定：unknown / single / pair
export function nearestPreset(p, data = loadPresets()) {
  const ranked = allSimilarities(p, data);
  const top1 = ranked[0];
  const top2 = ranked[1];
  const rawTop = data.presets.find((x) => x.id === top1.id);
  const margin = +(top1.sim - top2.sim).toFixed(4);
  // 扁平门：先看这个向量自己拉不拉得开，再谈像谁（lead m37989）
  const spread = +(Math.max(...p.map(Number)) - Math.min(...p.map(Number))).toFixed(4);
  const base = {
    p: p.map((x) => +Number(x).toFixed(4)),
    sim_centered: +top1.sim.toFixed(4),
    sim_raw: +top1.sim_raw.toFixed(4),
    sim2: +top2.sim.toFixed(4),
    margin,
    sim2_id: top2.id,
    spread,
  };

  if (spread < MATCH_MIN_SPREAD) {
    return {
      ...base,
      state: 'unknown',
      known: false,
      id: 'unknown',
      label: '未归类',
      top1: null,
      top2: null,
      pair_desc: '',
      reason: 'flat',
    };
  }
  if (top1.sim < MATCH_MIN_SIM) {
    return {
      ...base,
      state: 'unknown',
      known: false,
      id: 'unknown',
      label: '未归类',
      top1: null,
      top2: null,
      pair_desc: '',
      reason: 'low_sim',
    };
  }
  if (margin >= MATCH_MIN_MARGIN) {
    return {
      ...base,
      state: 'single',
      known: true,
      id: top1.id,
      label: top1.label,
      desc: rawTop ? rawTop.desc : '',
      top1: top1.id,
      top2: null,
      pair_desc: '',
      reason: 'single',
    };
  }
  if (top2.sim >= PAIR_MIN_SIM2) {
    return {
      ...base,
      state: 'pair',
      known: true,
      id: top1.id,
      label: top1.label,
      top1: top1.id,
      top2: top2.id,
      pair_desc: pairDesc(top1.id, top2.id),
      reason: 'pair',
    };
  }
  return {
    ...base,
    state: 'unknown',
    known: false,
    id: 'unknown',
    label: '未归类',
    top1: null,
    top2: null,
    pair_desc: '',
    reason: 'thin_margin',
  };
}

export function descriptor(id, data = loadPresets()) {
  const p = data.presets.find((x) => x.id === id);
  if (!p) return '';
  return p.desc.replace(/\d/g, '').slice(0, 12);
}

export function presetVector(id, data = loadPresets()) {
  const p = data.presets.find((x) => x.id === id);
  if (!p) return null;
  return p.v.slice();
}

export function presetLabel(id, data = loadPresets()) {
  const p = data.presets.find((x) => x.id === id);
  return p ? p.label : '';
}

// 明确开启时，preset 才可当锚点候选；默认返回 null（不许后台自动改锚点）
export function anchorCandidate(id, data = loadPresets()) {
  const v = presetVector(id, data);
  if (!v) return null;
  return { ver: 1, source: `preset:${id}`, at: null, p: v };
}

// off / shadow / on —— 默认 off
export function presetMode(env = process.env) {
  const v = String(env.PERSONA_PRESET || '').toLowerCase();
  if (env.PERSONA_PRESET_SHADOW === '1') return 'shadow';
  if (v === 'on' || v === '1' || v === 'shadow') return v === 'shadow' ? 'shadow' : 'on';
  return 'off';
}

export function createPersonaPreset({ dataDir, mode = 'off', log = () => {} } = {}) {
  const dir = dataDir || '.';
  const shadowFile = path.join(dir, 'persona-preset-shadow.jsonl');

  function observe(convId, p, at = Date.now()) {
    if (mode === 'off') return null;
    let out = null;
    try {
      out = nearestPreset(p);
    } catch (e) {
      log('[persona-preset] 计算失败：' + (e && e.message));
      return null;
    }
    if (mode === 'shadow' && shadowFile) {
      try {
        fs.mkdirSync(path.dirname(shadowFile), { recursive: true });
        const row = {
          conv: convId,
          p: p.map((v) => +Number(v).toFixed(4)),
          state: out.state,
          top1: out.top1,
          top2: out.top2,
          pair_desc: out.pair_desc,
          sim_centered: out.sim_centered,
          sim_raw: out.sim_raw,
          sim2: out.sim2,
          margin: out.margin,
          reason: out.reason,
          t: new Date(at).toISOString(),
        };
        fs.appendFileSync(shadowFile, JSON.stringify(row) + '\n', 'utf8');
      } catch (e) {
        log('[persona-preset] 影子写失败：' + (e && e.message));
      }
    }
    return out;
  }
  return { mode, shadowFile, observe };
}

export default loadPresets;
