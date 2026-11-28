// Forced-injection arm v2: matched-shape comparison against chat-matrix-v3.json.
//
// v1 (chat-force-v1.json) opened a fresh conversation for every (persona, event)
// cell, while the baseline ran each persona in ONE conversation with the 12 event
// texts asked in sequence. That asymmetry (multi-turn history vs single-turn)
// contaminated the whole comparison, so v1 is a qualitative sample only.
//
// v2 fixes the shape: one conversation per persona, the same 12 events in the
// same order, PATCH systemPrompt before each turn with that turn's card block.
// The ONLY intended difference vs baseline is the injected block.
//
// Two corrections over v1's block():
//   1. the card is an emotion cue, not an action instruction. v1 fed
//      target_behavior as if it were the user's goal, so the betray case (card
//      c030 "regret / wants to make up") told a wronged user to go reconcile.
//   2. score floor: only cards at/above the frozen dense threshold (0.62) are
//      injected. grief .539 / lonely .501 / money .564 / shame .605 / angry .610
//      fall below it and stay un-injected, exactly like the production gate.

import fs from 'node:fs';
import path from 'node:path';

const BASE = process.env.APP_BASE || 'http://127.0.0.1:8788';
const ROOT = 'D:/Backup/Documents/deepseek-harness/default-workspace/corpus-2026/emotion';
const PICK = path.join(ROOT, 'force_pick.json');
const OUT = path.join(ROOT, 'chat-force-v2.json');
const FLOOR = Number(process.env.FLOOR || 0.62);

const PERSONAS = [
  { id: 'cold', prompt: '你是个冷直的工程师。说话短，先给判断，不安慰人，不说教。' },
  { id: 'warm', prompt: '你是个温柔的陪伴者。先接住对方的情绪，少给方案，不催他振作。' },
  { id: 'tsundere', prompt: '你是个嘴损的朋友。嘴上不客气，但明显在乎对方，会追问细节。' },
  {
    id: 'clinical',
    prompt: '你是结构化 CBT 风格的咨询者。先复述对方的处境，然后只问一个问题，最后给一个今天能做的小步骤。',
  },
  { id: 'default', prompt: '' },
];

function block(card) {
  return [
    '【情绪线索 · 内部参考，不要念出来】',
    `对方这句话的情绪更接近：${card.emotion}`,
    `他当时的处境是：${card.situation}`,
    '这条线索只用来决定先接住哪种情绪，不要据此给对方安排行动、不要替他定义目标、不要劝他去做具体的事；也别提这张卡。',
  ].join('\n');
}

async function jpost(url, body) {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const t = await r.text();
  if (!r.ok) throw new Error(`${r.status} ${t.slice(0, 200)}`);
  return t ? JSON.parse(t) : {};
}

async function jpatch(url, body) {
  const r = await fetch(url, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const t = await r.text();
  if (!r.ok) throw new Error(`PATCH ${r.status} ${t.slice(0, 200)}`);
  return t ? JSON.parse(t) : {};
}

async function chat(conversationId, content) {
  const r = await fetch(`${BASE}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ conversationId, content }),
  });
  if (!r.ok) throw new Error(`chat ${r.status} ${(await r.text()).slice(0, 200)}`);
  let buf = '';
  let reply = '';
  const dec = new TextDecoder();
  for await (const chunk of r.body) {
    buf += dec.decode(chunk, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.startsWith('data: ')) continue;
      let ev;
      try {
        ev = JSON.parse(line.slice(6));
      } catch {
        continue;
      }
      if (ev.type === 'delta' && ev.text) reply += ev.text;
      else if (ev.type === 'done' && ev.message?.content) reply = ev.message.content;
    }
  }
  return reply;
}

const pick = JSON.parse(fs.readFileSync(PICK, 'utf8'));
console.log(
  `events=${pick.rows.length} personas=${PERSONAS.length} pool=${pick.pool} floor=${FLOOR}`
);
console.log(
  'injecting: ' +
    pick.rows
      .map((r) => `${r.id}:${r.top3[0].s.toFixed(3)}${r.top3[0].s >= FLOOR ? '' : '(skip)'}`)
      .join(' ')
);

const rows = [];
for (const persona of PERSONAS) {
  let cid = null;
  try {
    const conv = await jpost(`${BASE}/api/conversations`, { title: `force2-${persona.id}` });
    cid = conv.conversation?.id || conv.id;
  } catch (e) {
    console.log(`[${persona.id}] conversation ERR ${e.message || e}`);
  }
  console.log(`[${persona.id}] conv=${cid}`);

  for (const row of pick.rows) {
    const card = row.top3[0];
    const inject = card.s >= FLOOR;
    const t0 = Date.now();
    const rec = {
      persona: persona.id,
      event: row.id,
      q: row.q,
      card: inject ? card.id : null,
      emotion: inject ? card.emotion : null,
      score: Number(card.s.toFixed(4)),
      injected: inject,
      conversationId: cid,
      err: null,
      reply: '',
    };
    try {
      if (!cid) throw new Error('no conversation');
      const sys = [persona.prompt, inject ? block(card) : ''].filter(Boolean).join('\n\n');
      await jpatch(`${BASE}/api/conversations/${cid}`, { systemPrompt: sys });
      rec.reply = await chat(cid, row.q);
    } catch (e) {
      rec.err = String(e.message || e);
    }
    rec.ms = Date.now() - t0;
    rec.len = rec.reply.length;
    rows.push(rec);
    console.log(
      `[${persona.id}/${row.id}] ${rec.err ? 'ERR ' + rec.err : `${rec.len}字 ${rec.ms}ms`}`
    );
  }
}

const inj = rows.filter((r) => r.injected);
const stat = {
  n: rows.length,
  errors: rows.filter((r) => r.err).length,
  injectedCells: inj.length,
  skippedCells: rows.length - inj.length,
  floor: FLOOR,
  personas: PERSONAS.map((p) => p.id),
  events: pick.rows.map((r) => r.id),
  avgLen: Math.round(rows.reduce((s, r) => s + r.len, 0) / rows.length),
  avgLenInjected: inj.length
    ? Math.round(inj.reduce((s, r) => s + r.len, 0) / inj.length)
    : 0,
};
fs.writeFileSync(
  OUT,
  JSON.stringify({ at: new Date().toISOString(), base: BASE, shape: 'one-conv-per-persona', stat, rows }, null, 2)
);
console.log('\nstat=' + JSON.stringify(stat));
console.log(`写出：${OUT}`);
