// persona-seed.mjs —— 冷启动人格画像（只读，不注入）
//
// 规格（用户 2026-11-30 18:2x 定）：
//   · 窗口：会话前 8–12 条用户消息；有效信号 ≥6 条即提前收口。
//   · 全规则，不引模型：断言度、自指与自责、被动受制、提问、感叹与语气词、书面/口语混排、明说偏好。
//   · 落盘 DATA/persona-seed/<convId>.json：
//       {ver:1, at, n, v0, a0, d0, traits:{assertive,warm,blunt,playful}, conf, src}
//   · PERSONA_SEED=on 才写；PERSONA_SEED_SHADOW=1 只写不注入；两者都不给 → 一个字节不写。
//   · conf 每 20 轮减半；3 轮后经历权重 > seed；conf<0.4 退回锚点中性初值，不猜。
//
// 红线（写进代码，不做协商）：
//   1) seed 只描述「这个人说话的样子」，不覆盖 core-anchor.v1.json，不改 identity/hard_lines/judgment。
//   2) seed 不参与风险判定、不改 crisisCheck 的行为；危机链路的判断永远先于任何风格参数。
//   3) 锚点禁止后台自动重校准：任何改动走人审 + 版本号 + diff。本文件不动锚点。

import fs from 'node:fs';
import path from 'node:path';

export const SEED_CONST = {
  VER: 1,
  WINDOW_MAX: 12, // 最多看 12 条用户消息
  WINDOW_MIN_SIGNALS: 6, // 有效信号 ≥6 条即停
  CONF_HALF_LIFE_TURNS: 20, // conf 每 20 轮减半
  SEED_LEAD_TURNS: 3, // 3 轮之后经历权重超过 seed
  CONF_FLOOR: 0.4, // 低于此值退回锚点中性初值
  MIN_CHARS: 2, // 少于 2 字的消息不计入窗口
};

const clamp01 = (x) => (Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : 0);
const clamp1 = (x) => (Number.isFinite(x) ? Math.min(1, Math.max(-1, x)) : 0);

// ---- 词表（全部字面匹配，便于审计） ----

const RE_ASSERT = /我觉得|我认为|我要|我想|我就要|我不|就得|必须|一定|肯定|绝对|说白了|说真的|直接说|别废话|听我的|就这|不用商量/g;
const RE_SOFT = /可能|应该|也许|大概|好像|似乎|不一定|看情况|随缘|随便|都行|都成|不一定|不太确定|不太懂|无所谓/g;
const RE_SELF = /我/g;
const RE_BLAME = /我错了|是我不对|我的问题|怪我|我太笨|我蠢|我不行|我没用|我不配|我搞砸|我废/g;
const RE_PASSIVE = /被|让|逼|只能|没办法|不得不|只好|轮不到|由不得|没得选|被迫/g;
const RE_PREF = /喜欢|讨厌|烦|受不了|恶心|最爱|不喜欢|受够了|偏爱|腻了/g;
const RE_POS = /开心|高兴|舒服|爽|谢谢|感谢|不错|挺好|真好|喜欢|放心|踏实/g;
const RE_NEG = /累|烦|难受|气死|生气|痛苦|崩溃|恶心|难受|无聊|空虚|失望/g;
const RE_PARTICLE = /啊|吧|呢|嘛|呀|哦|噢|哈|咯|呗|啦|嘿|唉|唉呀/g;
const RE_WRITTEN = /因此|从而|综上所述|基于|鉴于|倘若|此外|然而|并且|以及|由于|综上|换言之|本质上|客观地说/g;
const RE_SPOKEN = /咋|啥|贼|老|整|挺|蛮|特|超|巨|就|还|反正|其实|直接|压根|压根|甭|得劲|靠谱|搞|弄/g;
const RE_ORDER = /别|快去|去做|拿过来|给我|闭嘴|算了|走吧|来|上/g;
const RE_JOKE = /笑死|绝了|草|牛|好家伙|离谱|蚌埠|离谱|666|233|哈哈|嘿嘿/g;

function countMatches(text, re) {
  const m = text.match(re);
  return m ? m.length : 0;
}

// ---- 单条消息的特征 ----

export function featuresOf(text) {
  const t = String(text || '');
  const chars = t.replace(/\s/g, '').length;
  const q = countMatches(t, /[？?]/g);
  const ex = countMatches(t, /[！!]/g);
  const f = {
    chars,
    assert: countMatches(t, RE_ASSERT),
    soft: countMatches(t, RE_SOFT),
    self: countMatches(t, RE_SELF),
    blame: countMatches(t, RE_BLAME),
    passive: countMatches(t, RE_PASSIVE),
    pref: countMatches(t, RE_PREF),
    pos: countMatches(t, RE_POS),
    neg: countMatches(t, RE_NEG),
    particle: countMatches(t, RE_PARTICLE),
    written: countMatches(t, RE_WRITTEN),
    spoken: countMatches(t, RE_SPOKEN),
    order: countMatches(t, RE_ORDER),
    joke: countMatches(t, RE_JOKE),
    q,
    ex,
  };
  // 「有效信号」= 至少带一处可判语义的痕迹（不是仅一个「嗯」「哦」）
  f.signals =
    (f.assert ? 1 : 0) +
    (f.soft ? 1 : 0) +
    (f.blame ? 1 : 0) +
    (f.passive ? 1 : 0) +
    (f.pref ? 1 : 0) +
    (f.particle ? 1 : 0) +
    (f.written ? 1 : 0) +
    (f.q ? 1 : 0) +
    (f.ex ? 1 : 0) +
    (chars >= 12 ? 1 : 0);
  return f;
}

// ---- 汇总 → 三维初值 + 四个特质 ----

export function aggregate(feats) {
  const list = (feats || []).filter((f) => f && f.chars >= SEED_CONST.MIN_CHARS);
  const n = list.length;
  const sum = (k) => list.reduce((a, f) => a + (f[k] || 0), 0);
  const A = sum('assert');
  const S = sum('soft');
  const B = sum('blame');
  const PS = sum('passive');
  const PR = sum('pref');
  const PO = sum('pos');
  const NE = sum('neg');
  const PA = sum('particle');
  const W = sum('written');
  const SP = sum('spoken');
  const OR = sum('order');
  const JK = sum('joke');
  const SR = sum('self');
  const Q = sum('q');
  const EX = sum('ex');

  const base = {
    ver: SEED_CONST.VER,
    n,
    traits: { assertive: 0.5, warm: 0.5, blunt: 0.5, playful: 0.5 },
    v0: 0,
    a0: 0,
    d0: 0,
    conf: 0,
    src: {},
  };
  if (!n) return base;

  const d = 2 * n; // 每条约两处才算满分，避免一句话定人格
  const traits = {
    // 断言：说「我要/我觉得/就得」多，说「可能/应该/随便」少
    assertive: clamp01(0.5 + (A - S) / d),
    // 暖：语气词 + 正性词，减去自责与负性
    warm: clamp01(0.5 + (PA + PO - NE - B) / d),
    // 直：命令式 + 感叹 + 断言，减去软词
    blunt: clamp01(0.5 + (OR + EX + A - S) / d),
    // 爱玩：玩笑 + 语气词，减去书面词
    playful: clamp01(0.5 + (JK + PA * 0.5 - W * 0.5) / d),
  };

  // 三维初值（与 persona-dims 同量纲：[-1,1]）
  const v0 = clamp1((PO - NE) / d);
  const a0 = clamp1((EX + PA * 0.4 - W * 0.3) / d);
  const d0 = clamp1((A + PR * 0.3 - PS) / d);

  // 置信度：信号条数决定，6 条封顶 1.0
  const conf = clamp01(n / SEED_CONST.WINDOW_MIN_SIGNALS);

  return {
    ver: SEED_CONST.VER,
    n,
    traits,
    v0: round4(v0),
    a0: round4(a0),
    d0: round4(d0),
    conf: round4(conf),
    src: {
      assert: A,
      soft: S,
      self: SR,
      blame: B,
      passive: PS,
      pref: PR,
      pos: PO,
      neg: NE,
      particle: PA,
      written: W,
      spoken: SP,
      order: OR,
      joke: JK,
      q: Q,
      ex: EX,
    },
  };
}

function round4(x) {
  return Math.round(Number(x) * 10000) / 10000;
}

// 3 轮之后经历压过 seed；conf 每 20 轮减半；跌破 0.4 返回 null（退回锚点中性，不猜）
export function seedWeightAt(turns, conf) {
  const t = Math.max(0, Number(turns) || 0);
  const c = clamp01(Number(conf) || 0);
  const over = Math.max(0, t - SEED_CONST.SEED_LEAD_TURNS);
  const decayed = c * Math.pow(0.5, over / SEED_CONST.CONF_HALF_LIFE_TURNS);
  if (decayed < SEED_CONST.CONF_FLOOR) return null;
  return round4(decayed);
}

// ---- 落盘：PERSONA_SEED=on 写；SHADOW=1 只写影子；都不给就不写 ----

export function createPersonaSeed({ dataDir, mode, CONST = SEED_CONST, log = () => {} } = {}) {
  const m = mode || 'off';
  const dir = dataDir ? path.join(dataDir, 'persona-seed') : null;
  const shadowFile = dataDir ? path.join(dataDir, 'persona-seed-shadow.jsonl') : null;
  const windows = new Map(); // convId -> { feats: [], signals, closed, snap }

  const ready = () => Boolean(dataDir) && (m === 'on' || m === 'shadow');

  function fileOf(convId) {
    return dir ? path.join(dir, String(convId) + '.json') : null;
  }

  // 收一条用户消息；达到窗口或信号门槛就收口并落盘
  function observe(convId, userText) {
    if (!ready() || !convId) return null;
    let w = windows.get(convId);
    if (!w) {
      w = { feats: [], signals: 0, closed: false, snap: null };
      windows.set(convId, w);
    }
    if (w.closed) return w.snap;

    const f = featuresOf(userText);
    if (f.chars < CONST.MIN_CHARS) return null;

    w.feats.push(f);
    w.signals += f.signals ? 1 : 0;

    const enough = w.feats.length >= CONST.WINDOW_MIN_SIGNALS && w.signals >= CONST.WINDOW_MIN_SIGNALS;
    const full = w.feats.length >= CONST.WINDOW_MAX;
    if (!enough && !full) return null;

    return finalize(convId);
  }

  function finalize(convId) {
    const w = windows.get(convId);
    if (!w) return null;
    const snap = aggregate(w.feats);
    snap.ver = CONST.VER;
    snap.at = Date.now();
    // 收口后不再训练，避免「越聊越像自己」把冷启动变成在线学习
    w.closed = true;
    w.snap = snap;
    write(convId, snap);
    return snap;
  }

  function write(convId, snap) {
    if (m === 'shadow') {
      try {
        const line = {
          conv: String(convId),
          n: snap.n,
          v0: snap.v0,
          a0: snap.a0,
          d0: snap.d0,
          traits: snap.traits,
          conf: snap.conf,
          t: new Date(snap.at).toISOString(),
        };
        fs.appendFileSync(shadowFile, JSON.stringify(line) + '\n');
      } catch (e) {
        log('[persona-seed] 影子写失败：' + (e && e.message));
      }
      return;
    }
    if (m !== 'on') return;
    try {
      fs.mkdirSync(dir, { recursive: true });
      const target = fileOf(convId);
      const tmp = target + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(snap, null, 2));
      fs.renameSync(tmp, target);
    } catch (e) {
      log('[persona-seed] 落盘失败：' + (e && e.message));
    }
  }

  function snapshot(convId) {
    const w = windows.get(convId);
    if (!w) {
      // on 模式下允许从磁盘读回（进程重启后仍然生效）
      if (m === 'on' && dir) {
        try {
          const raw = JSON.parse(fs.readFileSync(fileOf(convId), 'utf8'));
          return normalize(raw);
        } catch {
          return null;
        }
      }
      return null;
    }
    return w.snap ? normalize(w.snap) : null;
  }

  function normalize(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const t = raw.traits && typeof raw.traits === 'object' ? raw.traits : {};
    return {
      ver: CONST.VER,
      n: Number(raw.n) || 0,
      at: Number(raw.at) || 0,
      v0: Number(raw.v0) || 0,
      a0: Number(raw.a0) || 0,
      d0: Number(raw.d0) || 0,
      traits: {
        assertive: clamp01(Number(t.assertive)),
        warm: clamp01(Number(t.warm)),
        blunt: clamp01(Number(t.blunt)),
        playful: clamp01(Number(t.playful)),
      },
      conf: clamp01(Number(raw.conf) || 0),
      src: raw.src && typeof raw.src === 'object' ? raw.src : {},
    };
  }

  return { mode: m, dir, shadowFile, fileOf, observe, finalize, snapshot, windows };
}

export const PERSONA_SEED_CONST = SEED_CONST;
