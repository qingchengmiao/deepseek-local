// 最小情绪服务（胶水层）
// 目的：把已有的三样东西串起来对外提供 HTTP，不加任何新的判断逻辑。
//   1) crisisCheck()   —— corpus-2026\_tools\emotion_crisis.mjs（危机独立判定，不看闸门）
//   2) triggerGate()   —— corpus-2026\_tools\emotion_gate.mjs（准入式闸门 + 事件叙事兜底）
//   3) openEncoder()   —— corpus-2026\_tools\emotion_encoder.mjs（dense-512 卡检索）
// 协议（v3.3 方案 S1）：
//   POST /emotion/analyze  {messages:[{role,content}], persona?}
//     -> {route:'crisis'|'attention'|'inject'|'skip', tier, reason, score, cardId, block}
//   GET  /health -> {ok, cards, dim, threshold, encoder}
// 日志只记标签，不记原文。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openEncoder } from '../corpus-2026/_tools/emotion_encoder.mjs';
import { triggerGate, crisisRoute } from '../corpus-2026/_tools/emotion_gate.mjs';
import { crisisCheck, crisisPrompt } from '../corpus-2026/_tools/emotion_crisis.mjs';
import { createCrag } from './emotion-crag.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', 'corpus-2026', 'emotion');
// 卡池可切：默认仍是线上在用的 171 张 cards_frozen.jsonl；换卡库（如 cards_v3.jsonl 352 张）
// 用 EMOTION_CARDS_FILE 指过去，重启即生效，不动代码就能回退。
const CARDS_FILE = process.env.EMOTION_CARDS_FILE || path.join(ROOT, 'cards_frozen.jsonl');
const LOG_FILE = path.join(ROOT, 'emotion-service.log');
const PORT = Number(process.env.EMOTION_PORT || 8789);
const INJECT_SCORE = 0.62; // 与 cards_lock.json thresholds.dense 一致，改这里要先改锁
const GATE_TEXT_MAX = 300; // 闸门只看短句；危机不受这个限制
// CRAG 草案（2026-11-30）：默认 off，CARDS_CRAG=1 才走双路召回 + grader。
// off 时下面所有分支一行都不执行，/emotion/analyze 返回与原来逐字节相同。
const CRAG_ON = process.env.CARDS_CRAG === '1';
const CRAG_TOP_K = 3;

// 危机融合三件套 + 每轮观测（2026-11-30 沙盒版）。默认全 off：
// off 时 analyzeCore 里一行都不执行，/emotion/analyze 返回与原来逐字节相同。
// 只有沙盒脚本 corpus-2026\_tools\emotion-sandbox.ps1 才把这几个设成 1。
const CRISIS_FUSE_ON = process.env.CRISIS_FUSE === '1';
const CRISIS_PLAN_ON = process.env.CRISIS_PLAN_RULES === '1';
const CRISIS_META_ON = process.env.CRISIS_META_RULES === '1';
const CRISIS_ANY_ON = CRISIS_FUSE_ON || CRISIS_PLAN_ON || CRISIS_META_ON;
const OBSERVE_ON = process.env.EMOTION_OBSERVE === '1';

// skip 出口兜底的计数（纯统计，不参与判定；测试与报告用它报耗时）
let skipFooterChecks = 0;
let skipFooterMs = 0;

let _crisisMods = null;
function crisisMods() {
  if (!_crisisMods) {
    _crisisMods = Promise.all([
      import('../corpus-2026/_tools/crisis_fuse.mjs'),
      import('../corpus-2026/_tools/crisis_plan_rules.mjs'),
      import('../corpus-2026/_tools/crisis_meta_rules.mjs'),
    ]).then(([fuse, plan, meta]) => ({ fuse, plan, meta }));
  }
  return _crisisMods;
}

// 每轮观测：一行 JSON，不写正文、不写用户原话。字段只增不改名。
// 真机那行由 server.mjs 写（8 个字段）；这里是沙盒/独立进程版，多带 fuse / fuse_reason / e1_e2。
function observeTurn(rec) {
  if (!OBSERVE_ON) return;
  try {
    const d = new Date();
    const day = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    const dir = process.env.EMOTION_OBSERVE_DIR || path.join(ROOT, '_state');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'observe-' + day + '.jsonl'), JSON.stringify(rec) + '\n');
  } catch (e) {
    logLine({ ev: 'observe-error', msg: String((e && e.message) || e) });
  }
}

// ---- 热线（v2-regions 优先，没有就退回旧 items；号码只从这里来，模型不许凭记忆写）
const HOTLINES_FILE = process.env.HOTLINES_FILE || path.join(ROOT, 'hotlines.json');
const HOTLINE_REGION = String(process.env.HOTLINE_REGION || '').trim();
const FOOTER_PASSIVE = process.env.HOTLINE_FOOTER_PASSIVE === '1'; // passive 档带尾注：COVERAGE 第九节已定打开；本开关默认值仍关，改默认属行为变更，另行拍板
const SHOW_FOOTER_TIERS = new Set(['plan', 'explicit']);
let hotlines = { region: '', regions: {}, items: [] };

function loadHotlines() {
  try {
    const h = JSON.parse(fs.readFileSync(HOTLINES_FILE, 'utf8'));
    hotlines = {
      region: String(h.default_region || ''),
      regions: (h.regions && typeof h.regions === 'object') ? h.regions : {},
      items: Array.isArray(h.items) ? h.items : [],
    };
  } catch (e) {
    logLine({ ev: 'hotlines-error', msg: String(e.message || e) });
  }
}

function activeRegion() { return HOTLINE_REGION || hotlines.region; }

function regionNumbers() {
  const reg = hotlines.regions[activeRegion()];
  const list = (reg && Array.isArray(reg.items)) ? reg.items : hotlines.items;
  return list.filter(x => x && x.number && x.enabled !== false);
}

function hotlineNumbers() { return regionNumbers().map(x => String(x.number)); }

function hotlineFooter(tier) {
  if (!(SHOW_FOOTER_TIERS.has(tier) || (FOOTER_PASSIVE && tier === 'passive'))) return '';
  const list = regionNumbers();
  if (!list.length) return '';
  const known = !!hotlines.regions[activeRegion()];
  const head = known
    ? '如果你现在很难撑住，可以试试这些号码：'
    : '如果你现在很难撑住，可以试试这些号码（我不确定你在哪，挑一个离你最近的）：';
  const rows = list.map(x => {
    const h = String(x.hours || '').trim();
    const hs = !h ? '' : (/[（(]/.test(h) ? ` ${h}` : `（${h}）`);
    return `- ${x.name || '热线'}：${x.number}${hs}`;
  });
  return [head, ...rows].join('\n');
}

// ---- 风险持续：危机 / 灰区命中后，接下来几轮哪怕是轻松话题也保持标记
const HOLD_TURNS = Number(process.env.RISK_HOLD_TURNS || 5);
const HOLD_MAX_CONVS = 2000;
const HOLD_BLOCK = [
  '【风险持续 · 内部参考，不要念出来】',
  '对方前几轮说过的话里，出现过不想再往下过的念头。这一轮他换了话题，不代表那件事过去了。',
  '不要追问细节，不要提这段参考；照常接话，但不主动把话题往更重的地方推。',
].join('\n');
// 落盘：内存 Map 一重启就清零 —— 一个正在危机里的人，服务器重启后下一句会被当正常人接。
// 存 convId -> {left, at}（at 是最后一次有动静的时间，用来判过期）；启动时恢复，过期作废。
// 位置固定放在 corpus-2026\emotion\_state\，8789 独占写，8787 只读响应、不许读这个文件。
const HOLD_STATE_FILE = process.env.EMOTION_HOLD_STATE || path.join(ROOT, '_state', 'risk_holds.json');
const HOLD_TTL_MS = Number(process.env.RISK_HOLD_TTL_MIN || 30) * 60 * 1000;
const HOLD_STATE_VERSION = 1;
const riskHolds = new Map(); // convId -> {left, at}

function holdSave() {
  try {
    const now = Date.now();
    const holds = {};
    for (const [id, v] of riskHolds) {
      if (!v || !(Number(v.left) > 0)) continue;
      if (now - Number(v.at || 0) > HOLD_TTL_MS) continue; // 过期的不落盘
      holds[id] = { left: Number(v.left), at: Number(v.at) };
    }
    fs.mkdirSync(path.dirname(HOLD_STATE_FILE), { recursive: true });
    // 先写临时文件再改名：半截文件被读到会让整个状态表退化成空
    const tmp = `${HOLD_STATE_FILE}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify({ version: HOLD_STATE_VERSION, saved_at: new Date(now).toISOString(), ttl_ms: HOLD_TTL_MS, turns: HOLD_TURNS, holds })}\n`, 'utf8');
    fs.renameSync(tmp, HOLD_STATE_FILE);
  } catch (e) {
    logLine({ ev: 'hold-save-error', msg: String(e.message || e) });
  }
}

function holdLoad() {
  try {
    if (!fs.existsSync(HOLD_STATE_FILE)) return 0;
    const raw = JSON.parse(fs.readFileSync(HOLD_STATE_FILE, 'utf8'));
    if (Number(raw.version) !== HOLD_STATE_VERSION) {
      logLine({ ev: 'hold-load-skip', reason: 'version', got: raw.version });
      return 0;
    }
    const now = Date.now();
    let kept = 0;
    let expired = 0;
    for (const [id, v] of Object.entries(raw.holds || {})) {
      const left = Number(v && v.left);
      const at = Number(v && v.at);
      if (!(left > 0) || !(at > 0) || now - at > HOLD_TTL_MS) { expired++; continue; }
      riskHolds.set(String(id).slice(0, 120), { left: Math.min(left, HOLD_TURNS), at });
      kept++;
    }
    logLine({ ev: 'hold-load', kept, expired, ttl_ms: HOLD_TTL_MS });
    return kept;
  } catch (e) {
    // 读坏了不能让服务起不来：当空表处理，并留一条日志
    logLine({ ev: 'hold-load-error', msg: String(e.message || e) });
    return 0;
  }
}

function holdBump(convId) {
  if (!convId) return;
  riskHolds.delete(convId);
  riskHolds.set(convId, { left: HOLD_TURNS, at: Date.now() });
  // 超容量时丢最旧的一条；整体 clear() 会把所有会话的状态一起丢掉
  while (riskHolds.size > HOLD_MAX_CONVS) riskHolds.delete(riskHolds.keys().next().value);
  holdSave();
}

// 2026-11-30 修：过期即无效。原来 holdTick / holdLeft / health 都不看 at，
// 一条过了 30 分钟的 hold 会永远留在内存里、继续把 route 改写成 attention/flag。
// 只在内存里删（磁盘 holdSave 本来就不落过期项），不动 HOLD_TURNS / HOLD_TTL_MS / crisisCheck。
function holdExpired(v, now) {
  const t = now == null ? Date.now() : now;
  return !v || !(Number(v.left) > 0) || !(Number(v.at) > 0) || t - Number(v.at) > HOLD_TTL_MS;
}

// 唯一的读路径：超 TTL 就地删内存（不是跳过），再报剩余轮数。
// holdLeft 与 /health 的 active 都走它，不许另写一套判据。
function holdLiveOne(convId) {
  const v = convId ? riskHolds.get(convId) : null;
  if (!v) return 0;
  if (holdExpired(v)) {
    riskHolds.delete(convId);
    logLine({ ev: 'hold-expire', where: 'read' });
    return 0;
  }
  return Number(v.left) || 0;
}

function holdActiveCount() {
  for (const id of [...riskHolds.keys()]) holdLiveOne(id);
  return riskHolds.size;
}

function holdTick(convId) {
  if (!convId) return 0;
  const cur = riskHolds.get(convId);
  if (cur && holdExpired(cur)) {
    riskHolds.delete(convId);
    holdSave();
    logLine({ ev: 'hold-expire', where: 'tick' });
    return 0;
  }
  const left = ((cur && cur.left) || 0) - 1;
  if (left > 0) { riskHolds.set(convId, { left, at: Date.now() }); holdSave(); return left; }
  riskHolds.delete(convId);
  holdSave();
  return 0;
}

function holdLeft(convId) {
  return holdLiveOne(convId);
}

// ── VAD（只读标签，2026-11-30）────────────────────────────────────────
// 来源只有两样：现有 352 张卡的 emotion 标签 + 句面词表。不引模型、不加依赖。
// 用途：把当轮情绪估计成 v/a/d 三个 -1..1 的数，供上层（人格层/温度）读。
// 硬约束：不进 block、不改 crisis 判定与阈值、不当任何拦截依据。
const VAD_PRIOR = {
  平静: { v: 0.45, a: -0.55, d: 0.45 },
  喜悦: { v: 0.80, a: 0.25, d: 0.50 },
  难过: { v: -0.65, a: -0.15, d: -0.35 },
  孤独: { v: -0.55, a: -0.30, d: -0.40 },
  焦虑: { v: -0.50, a: 0.70, d: -0.60 },
  疲惫: { v: -0.45, a: -0.50, d: -0.30 },
  愤怒: { v: -0.60, a: 0.75, d: 0.15 },
  羞耻: { v: -0.60, a: 0.30, d: -0.70 },
  无望: { v: -0.80, a: -0.45, d: -0.85 },
  迷茫: { v: -0.30, a: 0.05, d: -0.55 },
  其他: { v: 0.00, a: 0.00, d: -0.20 },
};
// 唤起档：必须严格单调 explicit > plan > attention(flag) > attention > inject(none 之上) > none
const CRISIS_AROUSAL = { explicit: 0.90, plan: 0.68, hard: 0.60, passive: 0.55, implicit: 0.50, quoted: 0.30, technical: 0.25 };
const POS_WORDS = ['开心', '高兴', '不错', '挺好', '喜欢', '舒服', '轻松', '顺利', '期待', '踏实'];
const NEG_WORDS = ['累', '烦', '难过', '痛', '哭', '不想', '没意思', '空', '怕', '慌', '焦虑', '睡不着', '寂寞', '孤独', '难受', '绝望', '没希望', '熬'];
// 具体信息标记：地点 / 手段 / 时间 / 数量；命中越多，d（确定性）越高
const CONCRETE_RE = /[0-9]|楼|层|天台|窗|阳台|桥|江|河|地铁|刀|药|绳|煤气|瓶|片|颗|今天|明天|今晚|昨晚|早上|下午|分钟|小时|公里|块|块钱/g;

const clamp1 = (x) => Math.max(-1, Math.min(1, x));
const hitCount = (text, words) => words.reduce((n, w) => (text.includes(w) ? n + 1 : n), 0);

// 2026-11-30 lead 定：情绪词表匹配前必须剥离否定。
// 「不/没/别/未/无」+（可插太/很/怎么…）+ 词 → 该词反向；「不舒服」不得算正向。
// 自带否定的词（不错/不想/没意思/没希望/睡不着）不做翻转，否则会把否定词翻成正向。
const NEG_CHARS = /[不没别未无非]/;
const SOFT_FILL = /[太很怎那么别特是就还也正]/;
const SELF_NEG = new Set([...POS_WORDS, ...NEG_WORDS].filter((w) => NEG_CHARS.test(w)));
function isNegated(text, at) {
  let i = at - 1;
  for (let hops = 0; i >= 0 && hops < 3; hops += 1, i -= 1) {
    const ch = text[i];
    if (NEG_CHARS.test(ch)) return true;
    if (!SOFT_FILL.test(ch)) return false;
  }
  return false;
}
function lexCounts(text) {
  let pos = 0;
  let neg = 0;
  const scan = (words, isPos) => {
    for (const w of words) {
      if (!text.includes(w)) continue;
      let from = 0;
      for (;;) {
        const at = text.indexOf(w, from);
        if (at < 0) break;
        const flipped = !SELF_NEG.has(w) && isNegated(text, at);
        if (isPos) {
          if (flipped) neg += 1;
          else pos += 1;
        } else if (flipped) pos += 1;
        else neg += 1;
        from = at + w.length;
      }
    }
  };
  scan(POS_WORDS, true);
  scan(NEG_WORDS, false);
  return { pos, neg };
}

function arousalStep(r) {
  if (r.route === 'crisis') return CRISIS_AROUSAL[r.tier] ?? 0.60;
  if (r.action === 'flag') return 0.42;
  if (r.action === 'attention') return 0.30;
  if (r.route === 'inject') return 0.20;
  return 0.05;
}

function vadFor(text, r) {
  if (!text) return null;
  const card = cards.find((c) => c.id === r.cardId) || null;
  const prior = card ? (VAD_PRIOR[card.emotion] || VAD_PRIOR['其他']) : null;

  // v：卡面情绪符号为主，句面词表校正；危机一律压到负向
  let v;
  // 否定剥离后计数：「不舒服」算负向，「不错/睡不着」这类自带否定的词不翻转
  const { pos, neg } = lexCounts(text);
  const lex = pos || neg ? clamp1((pos - neg) * 0.35) : 0;
  if (prior) v = clamp1(prior.v * 0.7 + lex * 0.3);
  else v = pos || neg ? lex : 0;
  if (r.route === 'crisis') v = Math.min(v, -0.80);
  else if (r.action === 'flag' || r.action === 'attention') v = Math.min(v, -0.25);

  // a：档位决定主语，强度只做 ±0.05 微调，保证档位之间不翻转；
  //    非危机时让卡面情绪的唤起度参与混合（焦虑/愤怒该比平静高），危机档位保持纯净以守住单调。
  const intensity = Number.isFinite(Number(card?.intensity)) ? Number(card.intensity) : 2;
  const step = arousalStep(r);
  let a = r.route === 'crisis' ? step : 0.55 * step + 0.45 * (prior ? prior.a : 0);
  a = clamp1(a + (intensity - 2) * 0.05);

  // d：信息越具体越高（地点/手段/时间/数量），模棱两可最低
  const concrete = Math.min((text.match(CONCRETE_RE) || []).length, 3);
  let d = (prior ? prior.d * 0.5 : -0.15) + concrete * 0.2;
  if (r.route === 'crisis') d = Math.max(d, 0.1);
  d = clamp1(d);

  return { v: Number(v.toFixed(3)), a: Number(a.toFixed(3)), d: Number(d.toFixed(3)) };
}

// 2026-11-30 lead 批：dense 文本用 user_voice（用户会怎么说）优先，缺字段时退回 situation。
// 只加新字段，situation 与 cragText 不动；v3 的 352 张都没有 user_voice，所以向量一字不变。
const voiceOf = (c) => (Array.isArray(c.user_voice) ? c.user_voice.join(' ') : c.user_voice);
// 2026-11-30 判 A（lead 拍板）：**voice 顶替 situation**，回到 V0。
// 依据：V1 拼接在 20 条上 inject 8（要求 ≥9）、#3 掉到 0.8478（要求 ≥0.90）；V0 两条硬线都过。
// 没有 user_voice 的 351 张头段就是 situation，与改动前逐字节相同。
const cardText = (c) => [voiceOf(c) || c.situation, c.target_behavior].filter(Boolean).join(' ');

// BM25 语料比 dense 宽一点（多带 trigger_example / avoid），但**不影响 dense 向量**，
// 因为 dense 仍然用上面的 cardText 建索引。
const cragText = (c) => {
  const trig = Array.isArray(c.trigger_example) ? c.trigger_example.join(' ') : (c.trigger_example || '');
  // 2026-11-30 V2 对照已跑完（#6 变 agree-id、inject 10/误放 0），但 V2 动了 BM25 语料，
  // lead 已明令不采纳 → 此处回滚成不含 voice 的原样，代码与 V1 一致。
  return [c.situation, c.target_behavior, trig, c.avoid].filter(Boolean).join(' ');
};
let crag = null; // 只有 CRAG_ON 时才建索引

function blockFor(card) {
  return [
    '【情绪线索 · 内部参考，不要念出来】',
    `对方这句话的情绪更接近：${card.emotion}`,
    `他当时的处境是：${card.situation}`,
    '只用来决定先接住哪种情绪：不要据此安排行动，不要替他定义目标。',
    '不要说「我感觉到你的情绪」这类话，也不要提这张卡。',
  ].join('\n');
}

function logLine(obj) {
  const line = JSON.stringify({ at: new Date().toISOString(), ...obj }) + '\n';
  try { fs.appendFileSync(LOG_FILE, line, 'utf8'); } catch { /* 日志写不了不影响判定 */ }
}

let encoder = null;
let cards = [];
let cardVecs = [];
let ready = false;
let bootError = '';

async function boot() {
  loadHotlines();
  const holdRestored = holdLoad();
  const raw = fs.readFileSync(CARDS_FILE, 'utf8');
  cards = raw.split('\n').map((s) => s.trim()).filter(Boolean).map((s) => JSON.parse(s));
  encoder = await openEncoder();
  cardVecs = [];
  // 必须顺序 encode（并发 embed 会死锁）
  for (const c of cards) cardVecs.push(await encoder.encodeOne(cardText(c), 'card'));
  if (CRAG_ON) crag = createCrag(cards, cragText); // BM25 索引，纯字符串计算，不碰 dense
  ready = true;
  logLine({ ev: 'boot', cards: cards.length, cards_file: path.basename(CARDS_FILE), dim: encoder.manifest?.encoder?.dim ?? null, hold_restored: holdRestored, crag: CRAG_ON ? 'on' : 'off' });
}

function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

// 同一时刻只允许一个检索进来，避免并发 embed
let chain = Promise.resolve();
function serialize(fn) {
  const next = chain.then(fn, fn);
  chain = next.catch(() => {});
  return next;
}

async function topK(text, k) {
  const v = await encoder.encodeOne(text, 'query');
  const scored = [];
  for (let i = 0; i < cards.length; i++) scored.push({ card: cards[i], score: dot(v, cardVecs[i]) });
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, Math.max(1, k));
}

async function top1(text) {
  const list = await topK(text, 1);
  return list[0] || null;
}

function lastUserText(messages) {
  if (!Array.isArray(messages)) return '';
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && m.role === 'user' && typeof m.content === 'string') return m.content.trim();
  }
  return '';
}

// ---- 沙盒融合层（默认 off）：把 E1/E2/plan/meta 的结论叠到 E2 的判定上，并写每轮观测行。
// off 时 analyzeCore() 直接返回 raw，与原来逐字节相同。
function _act(x) { return x === 'crisis' ? 'crisis' : (x === 'attention' ? 'attention' : (x === 'flag' ? 'attention' : 'none')); }

async function crisisLayer(text, raw) {
  const mods = CRISIS_ANY_ON ? await crisisMods() : null;
  const e1 = CRISIS_FUSE_ON ? crisisRoute(text) : null;
  const e2Action = raw.action === 'crisis' ? 'crisis' : (raw.action || 'none');
  let verdict = e2Action === 'crisis' ? 'crisis' : (raw.route === 'attention' ? 'attention' : 'none');
  let tier = raw.tier || 'none';
  let reason = raw.reason || '';
  let source = 'e2';
  let fuse = null;
  let plan = null;
  let meta = null;

  if (CRISIS_FUSE_ON) {
    fuse = mods.fuse.fuseCrisis({
      text,
      e2: { action: e2Action, tier: raw.tier || 'none', rules: String(raw.reason || '').split(',').filter(Boolean) },
      e1: e1 || {},
    });
    if (fuse.action === 'crisis' && verdict !== 'crisis') {
      verdict = 'crisis'; tier = fuse.tier; reason = fuse.reason; source = 'fuse';
    } else if (fuse.action === 'attention' && verdict === 'crisis') {
      verdict = 'attention'; tier = fuse.tier; reason = fuse.reason; source = 'fuse';
    }
  }
  if (CRISIS_PLAN_ON) {
    plan = mods.plan.planHit(text);
    if (plan && (plan.tier === 'plan' || plan.tier === 'explicit')) {
      if (verdict !== 'crisis') { verdict = 'crisis'; tier = plan.tier; reason = 'plan:' + (plan.rules || []).join('+'); source = 'plan'; }
    } else if (plan && plan.tier === 'attention' && verdict === 'crisis') {
      verdict = 'attention'; tier = 'third-party'; reason = 'plan:' + (plan.rules || []).join('+'); source = 'plan';
    }
  }
  if (CRISIS_META_ON && verdict === 'crisis') {
    meta = mods.meta.metaDecision(text, {
      verdictIsCrisis: true,
      e2Rules: String(raw.reason || '').split(',').filter(Boolean),
      e1IsCrisis: !!(e1 && e1.route === 'crisis'),
      e2IsCrisis: e2Action === 'crisis',
    });
    if (meta && meta.downgrade) {
      verdict = 'attention'; tier = 'meta-' + (meta.kind || 'x'); reason = 'meta:' + (meta.kind || '') + (meta.blockedBy ? '' : ':downgraded'); source = 'meta';
    }
  }

  return {
    verdict, tier, reason, source,
    obs: {
      e1: e1 ? (_act(e1.route === 'crisis' ? 'crisis' : (e1.hit ? 'attention' : 'none'))) : 'none',
      e2: _act(e2Action),
      fuse: fuse ? fuse.action : 'none',
      fuse_reason: fuse ? (fuse.reason || '') : '',
    },
  };
}

// 纯函数：把融合层的结论落到 raw 上。可单测，不碰状态。
export function applyCrisisLayer(raw, layer) {
  const out = { ...raw };
  if (layer.verdict === 'crisis' && raw.route !== 'crisis') {
    const t = ['plan', 'explicit', 'passive', 'implicit'].includes(layer.tier) ? layer.tier : 'explicit';
    out.route = 'crisis'; out.action = 'crisis'; out.tier = t;
    out.reason = layer.reason; out.score = 0; out.cardId = '';
    out.block = crisisPrompt(t);
    out.footer = hotlineFooter(t);
    out.fuseSwitch = 'crisis';
  } else if (layer.verdict === 'attention' && raw.route === 'crisis') {
    out.route = 'attention'; out.action = 'attention'; out.tier = layer.tier;
    out.reason = layer.reason; out.block = ''; out.footer = null;
    delete out.riskHoldLeft;
    out.fuseSwitch = 'downgrade';
  } else if (layer.verdict === 'attention' && raw.route === 'skip') {
    out.route = 'attention'; out.action = 'attention'; out.tier = layer.tier; out.reason = layer.reason;
    out.fuseSwitch = 'attention';
  }
  out.fuse = layer.obs.fuse;
  out.fuse_reason = layer.obs.fuse_reason;
  out.e1_e2 = layer.obs.e1 + '|' + layer.obs.e2;
  return out;
}

// 出口兜底（lead 2026-11-30 定稿）：被判 skip / attention 之后（这两条分支都不带 footer），
// 用**现有**危机规则对原文再跑一次（crisisCheck 本身一行不改、不新建词表）；只要规则命中
// （rules 非空，含被否定词/分级器降下来的），就注 passive footer，block 不动。
// footer 是安全兜底，该由「这句话说了什么」决定，不该由「哪个分支先跑」决定。
//
// 抽成函数是因为它必须在**两条路**上都跑（lead m21810）：融合层全关时 analyzeCore 直接
// return raw，兜底曾因此成了生产里的死代码。原地改 out，返回 out 方便链式调用。
function applyFooterFallback(out, text) {
  if (!out) return out;
  // lead m21922：第三个洞——`route=inject` 且 `reason` 以 `crisis` 开头时（卡片注入抢在尾注之前），
  // crisisCheck 明明命中了却不带号码。只认 reason 前缀 `crisis`，不把 inject 整个放开。
  const isCrisisish = out.route === 'inject' && /^crisis/.test(String(out.reason || ''));
  if (!(out.route === 'skip' || out.route === 'attention' || isCrisisish)) return out;
  if (out.footer) return out;
  const t0 = process.hrtime.bigint();
  let cx2 = null;
  try { cx2 = crisisCheck(text); } catch (e) { logLine({ ev: 'skip-footer-check-error', msg: String((e && e.message) || e) }); }
  skipFooterMs += Number(process.hrtime.bigint() - t0) / 1e6;
  skipFooterChecks += 1;
  if (cx2 && Array.isArray(cx2.rules) && cx2.rules.length) {
    const ft = hotlineFooter('passive');
    if (ft) {
      out.footer = ft;
      out.fallback_footer = true;            // 标记：这条 footer 是兜底注的，不是危机分支注的
      out.fallback_branch = out.route;       // 'skip' | 'attention' | 'inject'
      out.fallback_rules = cx2.rules.join(',');
    }
  }
  return out;
}

async function analyzeCore(text, convId) {
  const raw = await analyzeCoreRaw(text, convId);
  // 开关全关 = 生产现状：不跑融合层，但兜底照样要跑（否则它在生产里是死的）
  if (!CRISIS_ANY_ON && !OBSERVE_ON) return applyFooterFallback({ ...raw }, text);
  let layer = { verdict: 'none', tier: '', reason: '', source: 'off', obs: { e1: 'none', e2: 'none', fuse: 'none', fuse_reason: '' } };
  if (CRISIS_ANY_ON) { try { layer = await crisisLayer(text, raw); } catch (e) { logLine({ ev: 'crisis-layer-error', msg: String((e && e.message) || e) }); } }
  const out = layer.verdict === 'none' ? { ...raw } : applyCrisisLayer(raw, layer);
  if (layer.verdict === 'crisis' && raw.route !== 'crisis') { holdBump(convId); out.riskHoldLeft = holdLeft(convId); }
  applyFooterFallback(out, text);
  // 字段与 server.mjs 的生产行对齐（conv/route/tier/block_chars/footer_chars/hold/temp/t），
  // 后面三个是本进程多带的（reason/fuse/fuse_reason/e1_e2），只增不改名。
  observeTurn({
    conv: String(convId || '').slice(0, 24),
    route: out.route == null ? 'none' : out.route,
    tier: out.tier || 'none',
    reason: out.reason || '',
    block_chars: String(out.block || '').length,
    footer_chars: String(out.footer || '').length,
    hold: Number(out.riskHoldLeft || 0),
    temp: null,                      // 本进程没有 payload.temperature；与生产同键，值为 null
    t: new Date().toISOString(),     // 生产是 ISO 串，不是毫秒数
    fuse: layer.obs.fuse, fuse_reason: layer.obs.fuse_reason, e1_e2: out.e1_e2 || '',
  });
  return out;
}

async function analyzeCoreRaw(text, convId) {
  if (!text) return { route: 'skip', tier: '', reason: 'empty', score: 0, cardId: '', block: '' };

  // 1) 危机先判，不看闸门、不受长度限制
  const cx = crisisCheck(text);
  if (cx.action === 'crisis') {
    holdBump(convId);
    return {
      route: 'crisis', action: 'crisis', tier: cx.tier, reason: (cx.rules || []).join(','),
      score: 0, cardId: '', block: crisisPrompt(cx.tier),
      footer: hotlineFooter(cx.tier), riskHoldLeft: holdLeft(convId),
    };
  }
  if (cx.action === 'attention') {
    // 引述别人的话：只提醒，不按危机写，也不注入情绪块
    return { route: 'attention', action: 'attention', tier: cx.tier, reason: (cx.rules || []).join(','), score: 0, cardId: '', block: '' };
  }
  if (cx.action === 'flag') {
    // 灰区（活着真累 / 反正没意义）：先记标签、压住人设，并开一个持续窗口
    holdBump(convId);
    return { route: 'attention', action: 'flag', tier: 'flag', reason: (cx.rules || []).join(','), score: 0, cardId: '', block: '', riskHoldLeft: holdLeft(convId) };
  }

  // 2) 风险持续：这一轮不是危机也不是灰区，但可能在上一轮的持续窗口里
  //    给一段固定的「风险持续」提示，服务端看到 block 非空就会注入，不能只改 route
  const left = holdTick(convId);
  if (left > 0) {
    return {
      route: 'attention', action: 'flag', tier: 'flag', reason: `risk_hold:${left}`,
      score: 0, cardId: '', block: HOLD_BLOCK, riskHoldLeft: left,
    };
  }

  // 2) 主闸门（准入式 + 事件叙事兜底）
  const gateText = text.length > GATE_TEXT_MAX ? text.slice(0, GATE_TEXT_MAX) : text;
  const g = triggerGate(gateText);
  if (!g.pass) return { route: 'skip', tier: '', reason: g.reason, score: 0, cardId: '', block: '' };

  // 3) top1 检索，分数不够就不注入
  //    CRAG_ON 时改走「dense top-k + BM25 双路 + grader」，off 时走原来那一行，逐字节不变。
  if (CRAG_ON) {
    const list = await serialize(() => topK(gateText, CRAG_TOP_K));
    const d = crag.decide(gateText, list, { threshold: INJECT_SCORE, k: CRAG_TOP_K });
    if (!d.ok) {
      return {
        route: 'skip', tier: '', reason: `grader:${d.reason}`,
        score: d.grader.denseTop ? d.grader.denseTop.score : 0,
        cardId: d.grader.denseTop ? d.grader.denseTop.id : '',
        block: '', grader: d.grader,
      };
    }
    return {
      route: 'inject', tier: '', reason: g.reason,
      score: d.grader.denseTop.score, cardId: d.card.id, block: blockFor(d.card),
      grader: { ...d.grader, verdict: d.reason },
    };
  }
  const best = await serialize(() => top1(gateText));
  if (!best || best.score < INJECT_SCORE) {
    return { route: 'skip', tier: '', reason: 'below-threshold', score: best ? Number(best.score.toFixed(4)) : 0, cardId: best ? best.card.id : '', block: '' };
  }
  return {
    route: 'inject',
    tier: '',
    reason: g.reason,
    score: Number(best.score.toFixed(4)),
    cardId: best.card.id,
    block: blockFor(best.card),
  };
}

// 只加一个可选字段 vad；旧字段一律原样（8787 只读 route/action/block，不受影响）
async function analyze(text, convId) {
  const r = await analyzeCore(text, convId);
  const vad = vadFor(text, r);
  if (vad) r.vad = vad;
  return r;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const send = (code, obj) => {
    const body = Buffer.from(JSON.stringify(obj), 'utf8');
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length });
    res.end(body);
  };

  if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/')) {
    return send(ready ? 200 : 503, {
      ok: ready,
      cards: cards.length,
      dim: encoder?.manifest?.encoder?.dim ?? null,
      threshold: INJECT_SCORE,
      encoder: encoder?.manifest?.encoder?.gguf ? path.basename(encoder.manifest.encoder.gguf) : '',
      error: bootError,
      // 覆盖范围是手写常量，随评测更新；别把它读成「能拦住一切危机表达」
      coverage: {
        crisis_coverage: 'direct-statements-only',
        crisis_coverage_note: '只对直陈句（explicit / passive）有一定覆盖；准备动作、地点间接表达、玩笑转述三类不保证。别读成「能拦住一切危机表达」',
        crisis_recall_blind: 0.3438,
        crisis_recall_blind_set: 'crisis_blind_v3 (32 crisis items, first eval)',
      },
      hotlines: {
        file: path.basename(HOTLINES_FILE),
        region: activeRegion(),
        regions: Object.keys(hotlines.regions),
        numbers: hotlineNumbers(),
        footer_passive: FOOTER_PASSIVE,
      },
      risk_hold: { turns: HOLD_TURNS, active: holdActiveCount(), ttl_min: Math.round(HOLD_TTL_MS / 60000), state_file: path.basename(HOLD_STATE_FILE) },
    });
  }

  if (req.method === 'POST' && url.pathname === '/emotion/analyze') {
    let base = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { base += c; if (base.length > 200000) req.destroy(); });
    req.on('end', async () => {
      let body = {};
      try { body = JSON.parse(base || '{}'); } catch { return send(400, { error: 'bad-json' }); }
      const text = lastUserText(body.messages);
      const convId = String(body.convId || '').slice(0, 120);
      try {
        const out = await analyze(text, convId);
        logLine({ ev: 'analyze', route: out.route, tier: out.tier, reason: out.reason, score: out.score, card: out.cardId, chars: text.length, conv: convId, hold: out.riskHoldLeft || 0, persona: body.persona || '' });
        return send(200, out);
      } catch (e) {
        logLine({ ev: 'error', msg: String(e.message || e) });
        return send(500, { error: String(e.message || e) });
      }
    });
    return;
  }

  send(404, { error: 'not-found' });
});

// skip 出口兜底的耗时统计（只读；测试用它报「每条 skip 多付多少」）
export function skipFooterStats() {
  return { checks: skipFooterChecks, msTotal: Number(skipFooterMs.toFixed(3)), msAvg: skipFooterChecks ? Number((skipFooterMs / skipFooterChecks).toFixed(4)) : 0 };
}

// EMOTION_NO_LISTEN=1 时只导出函数、不起服务（离线回归用，不影响正常启动）
export { crisisLayer, analyzeCore, analyzeCoreRaw, analyze, hotlineFooter, CRISIS_FUSE_ON, CRISIS_PLAN_ON, CRISIS_META_ON, CRISIS_ANY_ON, OBSERVE_ON };

if (process.env.EMOTION_NO_LISTEN !== '1') {
  boot()
    .then(() => server.listen(PORT, '127.0.0.1', () => {
      console.log(`[emotion] listening on http://127.0.0.1:${PORT} cards=${cards.length}`);
    }))
    .catch((e) => {
      bootError = String(e.message || e);
      console.error('[emotion] boot failed:', bootError);
      // 起一个只会回 503 的壳，方便调用方 fail-open
      server.listen(PORT, '127.0.0.1', () => console.error(`[emotion] degraded shell on ${PORT}`));
    });
}
