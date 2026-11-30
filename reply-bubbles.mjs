// reply-bubbles.mjs —— 把一段回复拆成若干「气泡」（纯函数，零依赖、无状态）
//
// 规格（批 1，写死，不许自由发挥）：
//   · 不改内容：不删字、不改字、不换序、不补标点；所有气泡 join 后必须与原文本逐字节相等。
//     （本实现返回的气泡是原文的连续切片，`bubbles.join('') === text` 恒成立；
//      边界空白被移到前一个气泡的末尾，所以 2、3 条开头是干净的，消费方发送前自行 trim。）
//   · 切点优先级：① 空行/换行段落；② 句末 。！？…；；③ 都不行就整段留一条。绝不在句内切。
//   · 数字、路径、URL、代码块、书名号内不切。
//   · 触发条件：总字数 > 90 或 口气数 > 6 才拆；否则原样一条。
//   · 上限 5 条（用户 m38284 定：3 → 5，其余规则不动）；单句本身 > 90 字时允许该气泡超标（over=1），不硬切。
//   · 危机路径（route==='crisis'）或文本含热线号码（12356 / 400-161-9995 / 120）时不拆。
//   · 开关 REPLY_BUBBLES=1，默认 off；off 时一行不走。
//
// 红线：不参与风险判定、不碰 crisisCheck、不读不写任何文件。

const SENT_END = '。！？…；';
const BREATH_SPLIT = /[,，、；;：:。！？!?…\n]+/;
const HOTLINE_RE = /(?:12356|400-161-9995|(?<![0-9])120(?![0-9]))/;

/** 字数：去空白字符数（与 50 轮 bench 的口径一致）。 */
export function countChars(text) {
  return String(text ?? '').replace(/\s+/g, '').length;
}

/** 口气数：「，、；：。！？… 换行」切出的段数（与 50 轮 bench 的口径一致）。 */
export function countBreaths(text) {
  return String(text ?? '')
    .split(BREATH_SPLIT)
    .filter((x) => x.trim().length > 0).length;
}

/** 开关：只认 '1'，其它一律 off。 */
export function bubblesEnabled(env = process.env) {
  return String((env && env.REPLY_BUBBLES) || '') === '1';
}

/** 是否走「不拆」的硬通道。 */
export function isNoSplit({ text, route } = {}) {
  if (route === 'crisis') return true;
  return HOTLINE_RE.test(String(text ?? ''));
}

/** 不允许落切点的区间：代码块、行内代码、书名号、URL、Windows 路径、数字串。 */
function protectedRanges(src) {
  const pats = [
    /```[\s\S]*?```/g,
    /`[^`\n]*`/g,
    /《[^》]*》/g,
    /〈[^〉]*〉/g,
    /https?:\/\/[^\s，。！？；、）》】]+/g,
    /[A-Za-z]:\\[^\s，。！？；、）】]+/g,
    /\b\d+(?:[.:\-]\d+)*\b/g,
  ];
  const out = [];
  for (const re of pats) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(src)) !== null) {
      if (m[0].length === 0) { re.lastIndex++; continue; }
      out.push({ start: m.index, end: m.index + m[0].length });
    }
  }
  return out;
}

function makeBlocked(ranges) {
  return (i) => ranges.some((r) => i >= r.start && i < r.end);
}

/** 段落：按换行切（空行与单换行都算），覆盖 [0, src.length]。 */
function splitParagraphs(src) {
  const out = [];
  let start = 0;
  for (let i = 0; i < src.length; i++) {
    if (src[i] === '\n') {
      out.push({ start, end: i + 1 });
      start = i + 1;
    }
  }
  if (start < src.length) out.push({ start, end: src.length });
  return out.length ? out : [{ start: 0, end: src.length }];
}

/** 把一个区间按句末标点切成句子单元（区间连续、无缝隙）。 */
function splitSentences(src, range, blocked) {
  const out = [];
  let start = range.start;
  for (let i = range.start; i < range.end; i++) {
    if (!SENT_END.includes(src[i])) continue;
    if (blocked(i)) continue;
    let end = i + 1;
    while (end < range.end && SENT_END.includes(src[end])) end++;
    out.push({ start, end });
    start = end;
    i = end - 1;
  }
  if (start < range.end) out.push({ start, end: range.end });
  return out;
}

/** 把纯空白单元并入前一个（区间保持连续）。 */
function foldBlankUnits(src, units) {
  const out = [];
  for (const u of units) {
    const blank = src.slice(u.start, u.end).trim().length === 0;
    if (out.length && blank) {
      out[out.length - 1].end = u.end;
      continue;
    }
    if (out.length) out.push({ start: u.start, end: u.end });
    else out.push({ start: u.start, end: u.end });
  }
  // 第一个单元若是空白，并进第二个
  if (out.length > 1 && src.slice(out[0].start, out[0].end).trim().length === 0) {
    out[1].start = out[0].start;
    out.shift();
  }
  return out;
}

/** 贪心装箱：每个气泡尽量 ≤ maxChars；单句本身超长则独占一格。 */
function packGroups(src, units, maxChars) {
  const groups = [];
  let cur = null;
  for (const u of units) {
    const len = countChars(src.slice(u.start, u.end));
    if (!cur) { cur = { start: u.start, end: u.end, len }; continue; }
    const uSingle = len > maxChars;
    if (uSingle) {
      groups.push(cur);
      cur = { start: u.start, end: u.end, len };
      continue;
    }
    if (cur.len + len <= maxChars) { cur.end = u.end; cur.len += len; continue; }
    groups.push(cur);
    cur = { start: u.start, end: u.end, len };
  }
  if (cur) groups.push(cur);
  return groups;
}

/** 超过上限时合并相邻「最短」的一对，直到条数 = maxBubbles。 */
function mergeToLimit(groups, maxBubbles) {
  const gs = groups.map((g) => ({ ...g }));
  while (gs.length > maxBubbles) {
    let bi = 0;
    let best = Infinity;
    for (let i = 0; i < gs.length - 1; i++) {
      const sum = gs[i].len + gs[i + 1].len;
      if (sum < best) { best = sum; bi = i; }
    }
    gs[bi] = { start: gs[bi].start, end: gs[bi + 1].end, len: best };
    gs.splice(bi + 1, 1);
  }
  return gs;
}

/**
 * 拆气泡。
 * @param {string} text 原文
 * @param {{maxChars?:number, maxBubbles?:number, route?:string}} [opts]
 * @returns {string[]} 与 text 逐字节可拼回的气泡数组
 */
export function splitBubbles(text, opts = {}) {
  const maxChars = Number.isFinite(Number(opts.maxChars)) && Number(opts.maxChars) > 0 ? Number(opts.maxChars) : 90;
  const maxBubbles = Number.isFinite(Number(opts.maxBubbles)) && Number(opts.maxBubbles) > 0 ? Math.floor(Number(opts.maxBubbles)) : 5;
  const src = typeof text === 'string' ? text : String(text ?? '');
  if (!src) return [''];
  if (isNoSplit({ text: src, route: opts.route })) return [src];
  if (countChars(src) <= maxChars && countBreaths(src) <= 6) return [src];

  const blocked = makeBlocked(protectedRanges(src));
  // 空行会切出一个「纯换行」的假段落，先并进相邻段，再谈段落优先
  const paras = foldBlankUnits(src, splitParagraphs(src));

  // ① 段落够了（不多于上限、每段不超长）就直接按段落分
  if (paras.length > 1 && paras.length <= maxBubbles) {
    const lens = paras.map((p) => countChars(src.slice(p.start, p.end)));
    if (lens.every((n) => n <= maxChars)) {
      return shiftEdgeSpace(src, paras.map((p) => src.slice(p.start, p.end)));
    }
  }

  // ② 段落内再按句子切
  const units = foldBlankUnits(src, paras.flatMap((p) => splitSentences(src, p, blocked)));
  if (units.length <= 1) return [src];

  let groups = packGroups(src, units, maxChars);
  if (groups.length > maxBubbles) groups = mergeToLimit(groups, maxBubbles);
  const bubbles = groups.map((g) => src.slice(g.start, g.end));
  if (bubbles.length <= 1) return [src];
  return shiftEdgeSpace(src, bubbles);
}

/** 把 2..n 条开头的空白挪到前一条末尾：join 不变、后续气泡开头干净。 */
function shiftEdgeSpace(src, bubbles) {
  const out = bubbles.slice();
  for (let i = 1; i < out.length; i++) {
    const m = /^\s+/.exec(out[i]);
    if (!m) continue;
    out[i - 1] += m[0];
    out[i] = out[i].slice(m[0].length);
  }
  // 首条开头的空白保留（join 需要）；末尾空白保留在最后一条
  return out;
}

/** 诊断：每条气泡的字数（去空白）与是否超 maxChars。 */
export function describeBubbles(bubbles, maxChars = 90) {
  return bubbles.map((b) => {
    const chars = countChars(b);
    return { chars, over: chars > maxChars ? 1 : 0, text: b.trim() };
  });
}

export const REPLY_BUBBLE_DEFAULTS = Object.freeze({ maxChars: 90, maxBubbles: 5 });
