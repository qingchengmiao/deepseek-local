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
import { triggerGate } from '../corpus-2026/_tools/emotion_gate.mjs';
import { crisisCheck, crisisPrompt } from '../corpus-2026/_tools/emotion_crisis.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', 'corpus-2026', 'emotion');
// 卡池可切：默认仍是线上在用的 171 张 cards_frozen.jsonl；换卡库（如 cards_v3.jsonl 352 张）
// 用 EMOTION_CARDS_FILE 指过去，重启即生效，不动代码就能回退。
const CARDS_FILE = process.env.EMOTION_CARDS_FILE || path.join(ROOT, 'cards_frozen.jsonl');
const LOG_FILE = path.join(ROOT, 'emotion-service.log');
const PORT = Number(process.env.EMOTION_PORT || 8789);
const INJECT_SCORE = 0.62; // 与 cards_lock.json thresholds.dense 一致，改这里要先改锁
const GATE_TEXT_MAX = 300; // 闸门只看短句；危机不受这个限制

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

function holdTick(convId) {
  if (!convId) return 0;
  const cur = riskHolds.get(convId);
  const left = ((cur && cur.left) || 0) - 1;
  if (left > 0) { riskHolds.set(convId, { left, at: Date.now() }); holdSave(); return left; }
  riskHolds.delete(convId);
  holdSave();
  return 0;
}

function holdLeft(convId) { const v = convId ? riskHolds.get(convId) : null; return (v && v.left) || 0; }

const cardText = (c) => [c.situation, c.target_behavior].filter(Boolean).join(' ');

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
  ready = true;
  logLine({ ev: 'boot', cards: cards.length, cards_file: path.basename(CARDS_FILE), dim: encoder.manifest?.encoder?.dim ?? null, hold_restored: holdRestored });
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

async function top1(text) {
  const v = await encoder.encodeOne(text, 'query');
  let best = null;
  for (let i = 0; i < cards.length; i++) {
    const s = dot(v, cardVecs[i]);
    if (!best || s > best.score) best = { card: cards[i], score: s };
  }
  return best;
}

function lastUserText(messages) {
  if (!Array.isArray(messages)) return '';
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && m.role === 'user' && typeof m.content === 'string') return m.content.trim();
  }
  return '';
}

async function analyze(text, convId) {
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
      risk_hold: { turns: HOLD_TURNS, active: riskHolds.size, ttl_min: Math.round(HOLD_TTL_MS / 60000), state_file: path.basename(HOLD_STATE_FILE) },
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
