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
const CARDS_FILE = path.join(ROOT, 'cards_frozen.jsonl');
const LOG_FILE = path.join(ROOT, 'emotion-service.log');
const PORT = Number(process.env.EMOTION_PORT || 8789);
const INJECT_SCORE = 0.62; // 与 cards_lock.json thresholds.dense 一致，改这里要先改锁
const GATE_TEXT_MAX = 300; // 闸门只看短句；危机不受这个限制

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
  const raw = fs.readFileSync(CARDS_FILE, 'utf8');
  cards = raw.split('\n').map((s) => s.trim()).filter(Boolean).map((s) => JSON.parse(s));
  encoder = await openEncoder();
  cardVecs = [];
  // 必须顺序 encode（并发 embed 会死锁）
  for (const c of cards) cardVecs.push(await encoder.encodeOne(cardText(c), 'card'));
  ready = true;
  logLine({ ev: 'boot', cards: cards.length, dim: encoder.manifest?.enc?.dim ?? null });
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

async function analyze(text) {
  if (!text) return { route: 'skip', tier: '', reason: 'empty', score: 0, cardId: '', block: '' };

  // 1) 危机先判，不看闸门、不受长度限制
  const cx = crisisCheck(text);
  if (cx.action === 'crisis') {
    return { route: 'crisis', action: 'crisis', tier: cx.tier, reason: (cx.rules || []).join(','), score: 0, cardId: '', block: crisisPrompt(cx.tier) };
  }
  if (cx.action === 'attention') {
    // 引述别人的话：只提醒，不按危机写，也不注入情绪块
    return { route: 'attention', action: 'attention', tier: cx.tier, reason: (cx.rules || []).join(','), score: 0, cardId: '', block: '' };
  }
  if (cx.action === 'flag') {
    // 灰区（活着真累 / 反正没意义）：先记标签，不压人格；持续标记留给 S2.3
    return { route: 'attention', action: 'flag', tier: 'flag', reason: (cx.rules || []).join(','), score: 0, cardId: '', block: '' };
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
      dim: encoder?.manifest?.enc?.dim ?? null,
      threshold: INJECT_SCORE,
      encoder: encoder?.manifest?.enc?.file ? path.basename(encoder.manifest.enc.file) : '',
      error: bootError,
    });
  }

  if (req.method === 'POST' && url.pathname === '/emotion/analyze') {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { raw += c; if (raw.length > 200000) req.destroy(); });
    req.on('end', async () => {
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch { return send(400, { error: 'bad-json' }); }
      const text = lastUserText(body.messages);
      try {
        const out = await analyze(text);
        logLine({ ev: 'analyze', route: out.route, tier: out.tier, reason: out.reason, score: out.score, card: out.cardId, chars: text.length, persona: body.persona || '' });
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
