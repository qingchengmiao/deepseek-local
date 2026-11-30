// emotion-crag.mjs —— CRAG 草案（2026-11-30，未提交，等人审）
//
// 范围：只作用在「卡片检索」这一步。危机判定（crisisCheck）、正则、INJECT_SCORE=0.62 一律不碰。
// 做法：
//   1) 双路召回：dense（bge-small，保留原样）+ BM25（只在 352 张卡的文本上建索引）
//   2) query 改写：只做一次（去口语填充词 + 压重复标点 + 截 60 字），只喂 BM25，dense 不动
//   3) grader：用「分数 + 一致性规则」判，不引模型、不加依赖
//   4) 低于阈值就不注入，返回 skip 并标 grader 原因：low-score / no-hit / disagree
//
// 依赖：零。只用字符串处理。

const STOP_FILL = [
  '那个', '就是', '就是说', '然后', '所以', '其实', '反正', '感觉', '有点儿', '有点', '一下',
  '嗯', '啊', '呢', '吧', '呀', '哦', '额', '唔', '唉', '诶',
];
const PUNCT_RE = /[\s，。！？、；：""''（）()【】\[\]…—~～·,.!?;:'"]+/g;

// 只做一次改写：清填充词、压标点、截断。不改语义、不换词。
export function rewriteOnce(text) {
  let s = String(text || '');
  for (const w of STOP_FILL) s = s.split(w).join('');
  s = s.replace(/(.)\1{3,}/g, '$1$1'); // 「好好好好」→「好好」
  s = s.replace(PUNCT_RE, ' ');
  s = s.replace(/ {2,}/g, ' ').trim();
  return s.slice(0, 60);
}

// 中文不引分词器：单字 + 相邻二元组，够用且稳定。
export function tokenize(s) {
  const clean = String(s || '').replace(PUNCT_RE, '');
  const out = [];
  for (let i = 0; i < clean.length; i++) {
    out.push(clean[i]);
    if (i + 1 < clean.length) out.push(clean.slice(i, i + 2));
  }
  return out;
}

// BM25（k1=1.2, b=0.75），语料 = 卡面文本（situation + target_behavior + trigger_example）
export function buildIndex(cards, textOf) {
  const docs = cards.map((c) => tokenize(textOf(c)));
  const df = new Map();
  let total = 0;
  for (const toks of docs) {
    const seen = new Set(toks);
    total += toks.length;
    for (const t of seen) df.set(t, (df.get(t) || 0) + 1);
  }
  const N = docs.length || 1;
  const avgdl = total / N || 1;
  const tf = docs.map((toks) => {
    const m = new Map();
    for (const t of toks) m.set(t, (m.get(t) || 0) + 1);
    return m;
  });
  return { cards, tf, df, N, avgdl, k1: 1.2, b: 0.75 };
}

const idf = (idx, term) => {
  const d = idx.df.get(term) || 0;
  return Math.log(1 + (idx.N - d + 0.5) / (d + 0.5));
};

export function bm25Search(idx, query, k = 3) {
  const q = [...new Set(tokenize(query))];
  if (!q.length) return [];
  const scores = [];
  for (let i = 0; i < idx.tf.length; i++) {
    const m = idx.tf[i];
    let dl = 0;
    for (const v of m.values()) dl += v;
    let s = 0;
    for (const t of q) {
      const f = m.get(t);
      if (!f) continue;
      s += idf(idx, t) * ((f * (idx.k1 + 1)) / (f + idx.k1 * (1 - idx.b + idx.b * (dl / idx.avgdl))));
    }
    if (s > 0) scores.push({ card: idx.cards[i], raw: s });
  }
  scores.sort((a, b) => b.raw - a.raw);
  return scores.slice(0, k).map((x) => ({ card: x.card, raw: Number(x.raw.toFixed(3)), norm: Number((x.raw / (x.raw + 2.5)).toFixed(4)) }));
}

// grader：阈值 + 一致性规则
//   入参 dense 为 dense top-k（已按分数降序，含 {card, score}），bm 为 BM25 top-k。
//   出参 {ok, reason, card, grader}：ok=false 时上层把 route 落成 skip。
export function grade({ dense, bm, threshold = 0.62, bmMin = 0.30, denseStrong = 0.78, denseOverride = 0.80 }) {
  const d0 = dense[0] || null;
  const b0 = bm[0] || null;
  const densePass = !!d0 && d0.score >= threshold;
  const bmHit = !!b0;
  const bmPass = bmHit && b0.norm >= bmMin;
  const sameEmotion = !!(d0 && b0 && d0.card.emotion === b0.card.emotion);
  const sameId = !!(d0 && b0 && d0.card.id === b0.card.id);

  const grader = {
    denseTop: d0 ? { id: d0.card.id, emotion: d0.card.emotion, score: Number(d0.score.toFixed(4)) } : null,
    bmTop: b0 ? { id: b0.card.id, emotion: b0.card.emotion, raw: b0.raw, norm: b0.norm } : null,
    denseTop3: dense.slice(0, 3).map((x) => ({ id: x.card.id, score: Number(x.score.toFixed(4)) })),
    bmTop3: bm.slice(0, 3).map((x) => ({ id: x.card.id, norm: x.norm })),
    sameEmotion, sameId,
  };

  if (!densePass && !bmPass) return { ok: false, reason: 'low-score', card: null, grader };
  if (!densePass && bmPass) return { ok: false, reason: 'low-score', card: null, grader }; // dense 是主路，它没过就不注入
  if (densePass && !bmHit) {
    if (d0.score >= denseStrong) return { ok: true, reason: 'dense-only-strong', card: d0.card, grader };
    return { ok: false, reason: 'no-hit', card: null, grader };
  }
  if (densePass && bmHit && !bmPass) {
    if (d0.score >= denseStrong) return { ok: true, reason: 'dense-only-strong', card: d0.card, grader };
    return { ok: false, reason: 'no-hit', card: null, grader };
  }
  if (densePass && bmPass && (sameEmotion || sameId)) return { ok: true, reason: sameId ? 'agree-id' : 'agree-emotion', card: d0.card, grader };
  if (densePass && bmPass && !sameEmotion) {
    if (d0.score >= denseOverride) return { ok: true, reason: 'dense-override', card: d0.card, grader };
    // 2026-11-30 回滚记录：曾按 lead 批的窄口径加过 denseRescue=0.65 放行（disagree 时按 dense top1 注入）。
    // 20 条回归里 #8「刚辞职，暂时轻松也有点空」被它放了出来（dense 0.6748 > 0.65，情绪是孤独、卡是迷茫，本该不出）
    // → 误放 0→1，按 lead「误放变 1 立刻回滚、不许调阈值去救」的要求整段删除，阈值不动。
    return { ok: false, reason: 'disagree', card: null, grader };
  }
  return { ok: false, reason: 'low-score', card: null, grader };
}

export function createCrag(cards, textOf) {
  const idx = buildIndex(cards, textOf);
  return {
    index: idx,
    // dense 由调用方算（复用同一份 cardVecs），这里只做 BM25 + grader
    decide(text, dense, opts = {}) {
      const q = rewriteOnce(text);
      const bm = bm25Search(idx, q, opts.k || 3);
      const g = grade({ dense, bm, threshold: opts.threshold });
      return { ...g, query: q, bm };
    },
  };
}
