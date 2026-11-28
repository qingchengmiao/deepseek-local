// Forced-injection arm: step 0 of the plan.
// The gate currently rejects 11 of 12 event texts, so we bypass it entirely:
// for every (persona, event) we open a fresh conversation, set the persona +
// the emotion block as the conversation systemPrompt, then send the event text.
// Baseline (no injection) arm is already on disk in chat-matrix-v3.json.

import fs from 'node:fs';
import path from 'node:path';

const BASE = process.env.APP_BASE || 'http://127.0.0.1:8788';
const ROOT = 'D:/Backup/Documents/deepseek-harness/default-workspace/corpus-2026/emotion';
const PICK = path.join(ROOT, 'force_pick.json');
const OUT = path.join(ROOT, process.env.OUT_TAG ? `chat-force-${process.env.OUT_TAG}.json` : 'chat-force-v1.json');

const PERSONAS = [
  {
    id: 'cold',
    prompt: '你是个冷直的工程师。说话短，先给判断，不安慰人，不说教。',
  },
  {
    id: 'warm',
    prompt: '你是个温柔的陪伴者。先接住对方的情绪，少给方案，不催他振作。',
  },
  {
    id: 'tsundere',
    prompt: '你是个嘴损的朋友。嘴上不客气，但明显在乎对方，会追问细节。',
  },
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
    `更想要被怎样接：${card.target_behavior}`,
    '先接住这个情绪，再说事；别说「我感觉到你的情绪」这类话，也别提这张卡。',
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
console.log(`events=${pick.rows.length} personas=${PERSONAS.length} pool=${pick.pool}`);

const rows = [];
for (const persona of PERSONAS) {
  for (const row of pick.rows) {
    const card = row.top3[0];
    const t0 = Date.now();
    let rec = {
      persona: persona.id,
      event: row.id,
      q: row.q,
      card: card.id,
      emotion: card.emotion,
      score: Number(card.s.toFixed(4)),
      err: null,
      reply: '',
    };
    try {
      const conv = await jpost(`${BASE}/api/conversations`, {
        title: `force-${persona.id}-${row.id}`,
      });
      const cid = conv.conversation?.id || conv.id;
      const sys = [persona.prompt, block(card)].filter(Boolean).join('\n\n');
      await jpatch(`${BASE}/api/conversations/${cid}`, { systemPrompt: sys });
      rec.conversationId = cid;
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

const stat = {
  n: rows.length,
  errors: rows.filter((r) => r.err).length,
  personas: PERSONAS.map((p) => p.id),
  events: pick.rows.map((r) => r.id),
  avgLen: Math.round(rows.reduce((s, r) => s + r.len, 0) / rows.length),
};
fs.writeFileSync(OUT, JSON.stringify({ at: new Date().toISOString(), base: BASE, stat, rows }, null, 2));
console.log('\nstat=' + JSON.stringify(stat));
console.log(`写出：${OUT}`);
