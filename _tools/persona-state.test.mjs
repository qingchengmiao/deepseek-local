// persona-state 的直跑测试（不走 node --test：本机沙箱禁 named pipe）。
//   node _tools/persona-state.test.mjs
//
// 2026-11-30 修漂移之后，Δ 会先减本会话累计均值，所以「tick 一次就有情绪」这条不成立了：
// 常数输入按构造推不动状态，第一轮恒为 0。要造出非零状态，必须直接写种子文件。

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createPersonaState, PERSONA_CONST, describeState, styleHintFromState, suggestTemperature, deltaFromTurn,
} from '../persona-state.mjs';

const T0 = Date.UTC(2026, 10, 30, 7, 0, 0);
let checks = 0;
let fails = 0;

function check(name, cond, extra = '') {
  checks++;
  if (cond) {
    console.log('ok    ' + name + (extra ? '  ' + extra : ''));
  } else {
    fails++;
    console.log('FAIL  ' + name + (extra ? '  ' + extra : ''));
  }
}

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'persona-test-'));
const dataDir = path.join(root, 'data');
await fsp.mkdir(path.join(dataDir, 'persona'), { recursive: true });
const P = createPersonaState({ dataDir });

function seed(convId, state) {
  fs.writeFileSync(P.fileOf(convId), JSON.stringify(state));
}

function snapshot(convId, at) {
  return P.snapshot(convId, at);
}

// ---------------------------------------------------------------- 1. 半衰期
// 种子把 et.a 放 0.5、dmean 对齐，再空跑一个半衰期：centered 恒 0，只剩衰减。
seed('half', { vexp: [0, 0, 0], et: { v: 0, a: 0.5, d: 0, at: T0 }, dmean: [0, 0, 0], dn: 5, turns: 5, updatedAt: T0 });
{
  const before = snapshot('half', T0).et.a;
  await P.tick('half', { delta: {}, at: T0 + PERSONA_CONST.HALF_LIFE_MS });
  const after = snapshot('half', T0 + PERSONA_CONST.HALF_LIFE_MS).et.a;
  const ratio = after / before;
  check('30 min 后 a 减半', Math.abs(ratio - 0.5) < 0.02, 'ratio=' + ratio.toFixed(4));
}

// ---------------------------------------------------------------- 2. 常数输入 200 轮不漂移（指挥台验收①）
{
  const conv = 'const200';
  const series = [];
  for (let i = 0; i < 200; i++) {
    const s = await P.tick(conv, { delta: { v: 0, a: -0.08, d: 0 }, at: T0 + i * 1000 });
    series.push(s.et.a);
  }
  const maxAbs = Math.max(...series.map(x => Math.abs(x)));
  check('常数输入 200 轮 max|et.a| < 0.05', maxAbs < 0.05, 'max=' + maxAbs.toFixed(6));

  const tail = series.slice(-20);
  const diffs = tail.slice(1).map((x, i) => x - tail[i]);
  // |diff| < 1e-9 视为 0：均值累加有浮点残差（实测 1e-18/轮），
  // 不该被当成「单向漂移」；真正的漂移是每轮 1e-3 量级。
  const EPS = 1e-9;
  const allNeg = diffs.every(d => d < -EPS);
  const allPos = diffs.every(d => d > EPS);
  const maxDiff = Math.max(...diffs.map(Math.abs));
  check('末尾 20 轮不单向', !allNeg && !allPos, 'max|diff|=' + maxDiff.toExponential(2));
}

// ---------------------------------------------------------------- 3. 中心化之后仍有响应（交替 ±0.5）
{
  const conv = 'alt200';
  const series = [];
  for (let i = 0; i < 200; i++) {
    const a = (i % 2 === 0) ? -0.5 : 0.5;
    const s = await P.tick(conv, { delta: { v: 0, a, d: 0 }, at: T0 + i * 1000 });
    series.push(s.et.a);
  }
  const maxAbs = Math.max(...series.map(x => Math.abs(x)));
  check('交替输入有响应（|et.a| > 0.01）', maxAbs > 0.01, 'max=' + maxAbs.toFixed(4));
  // 这是人为造的最坏输入（每轮反向 ±0.5）：累计均值追不上方波，Σcentered 不是 0，
  // 实测 200 轮爬到 0.2336，约按 log(n) 慢涨。钉一个 200 轮的上界，防止它变成指数。
  check('交替输入 200 轮内不越 0.3', maxAbs <= 0.3, 'max=' + maxAbs.toFixed(4));
  const last = snapshot(conv, T0 + 199000);
  check('vexp 始终在 [-1,1]', last.vexp.every(x => x <= 1 && x >= -1), JSON.stringify(last.vexp));
}

// ---------------------------------------------------------------- 4. 落盘重读一致 + 字段齐全
{
  const conv = 'persist';
  const first = await P.tick(conv, { delta: { v: 0.2, a: 0.4, d: -0.1 }, at: T0 });
  const again = P.snapshot(conv, T0);
  check('落盘重读一致', again.vexp.every((x, i) => Math.abs(x - first.vexp[i]) < 1e-9)
    && Math.abs(again.et.a - first.et.a) < 1e-9, 'file=' + path.basename(P.fileOf(conv)));
  const raw = JSON.parse(fs.readFileSync(P.fileOf(conv), 'utf8'));
  check('落盘字段齐全',
    Object.prototype.hasOwnProperty.call(raw, 'vexp') && Object.prototype.hasOwnProperty.call(raw, 'et')
    && Object.prototype.hasOwnProperty.call(raw, 'dmean') && Object.prototype.hasOwnProperty.call(raw, 'dn')
    && Object.prototype.hasOwnProperty.call(raw, 'turns') && Object.prototype.hasOwnProperty.call(raw, 'updatedAt'),
    Object.keys(raw).join(','));
  check('vexp 是长度 3 的数组',
    Array.isArray(raw.vexp) && raw.vexp.length === 3 && raw.vexp.every(x => Number.isFinite(x)),
    JSON.stringify(raw.vexp));
  check('dmean 是长度 3 的数组',
    Array.isArray(raw.dmean) && raw.dmean.length === 3 && raw.dmean.every(x => Number.isFinite(x)),
    JSON.stringify(raw.dmean));
}

// ---------------------------------------------------------------- 5. 坏 JSON 不崩
{
  const conv = 'broken';
  fs.writeFileSync(P.fileOf(conv), '{ this is not json ');
  const s = snapshot(conv, T0);
  check('坏 JSON 不崩', s.turns === 0, 'turns=' + s.turns);
  const after = await P.tick(conv, { delta: { v: 0, a: 0.1, d: 0 }, at: T0 + 1000 });
  check('坏 JSON 之后还能写', after.turns === 1, 'turns=' + after.turns);
}

// ---------------------------------------------------------------- 6. clamp
{
  const conv = 'clamp';
  seed(conv, { vexp: [9, -9, 0.5], et: { v: 9, a: -9, d: 0.2, at: T0 }, dmean: [0, 0, 0], dn: 3, turns: 3, updatedAt: T0 });
  const s = snapshot(conv, T0);
  check('clamp 在 [-1,1]', s.vexp.every(x => x <= 1 && x >= -1) && s.et.a === -1,
    'vexp=' + JSON.stringify(s.vexp) + ' et.a=' + s.et.a.toFixed(3));
}

// ---------------------------------------------------------------- 7. 影子描述
{
  const neutral = snapshot('nobody', T0);
  check('中性状态不出声音', describeState(neutral) === '', JSON.stringify(describeState(neutral)));

  seed('warm', { vexp: [0, 0, 0], et: { v: 0.4, a: 0.45, d: 0.1, at: T0 }, dmean: [0, 0, 0], dn: 5, turns: 5, updatedAt: T0 });
  const line = describeState(snapshot('warm', T0));
  check('影子描述不带数字', line.length > 0 && line.length <= 60 && !/[0-9]/.test(line), line);
}

// ---------------------------------------------------------------- 8. 温度换算
{
  seed('temp', { vexp: [0, 0, 0], et: { v: 0, a: 0.45, d: 0, at: T0 }, dmean: [0, 0, 0], dn: 5, turns: 5, updatedAt: T0 });
  const sug = suggestTemperature(1, snapshot('temp', T0));
  check('suggestTemperature 随 arousal 变', sug.to === 1.11 && Math.abs(sug.arousal - 0.45) < 1e-9,
    sug.from + ' → ' + sug.to + ' arousal=' + sug.arousal);
  const zero = suggestTemperature(1, snapshot('nobody', T0));
  check('中性时温度不动', zero.to === zero.from, zero.from + ' → ' + zero.to);
}

// ---------------------------------------------------------------- 9. Δ 折算
{
  const d = deltaFromTurn({ route: 'inject', score: 0.4, reply: '嗯。', user: '算了' });
  check('delta 可按情绪层算', d.v < 0 && Number.isFinite(d.a) && Number.isFinite(d.d), JSON.stringify(d));
  const calm = deltaFromTurn({ reply: '好', user: '行' });
  check('delta 无信号时幅度小', Math.abs(calm.v) <= 0.2 && Math.abs(calm.a) <= 0.15, JSON.stringify(calm));
}

// ---------------------------------------------------------------- 10. 常量块 + 可见情绪（默认 off）
{
  check('ALPHA 是 0.97', PERSONA_CONST.ALPHA === 0.97, 'ALPHA=' + PERSONA_CONST.ALPHA);
  check('BETA 是 0.15', PERSONA_CONST.BETA === 0.15, 'BETA=' + PERSONA_CONST.BETA);
  check('VEXP_DIM 是 3', PERSONA_CONST.VEXP_DIM === 3, 'VEXP_DIM=' + PERSONA_CONST.VEXP_DIM);
  check('LAMBDA 等于 ln2/1800 秒（换算成每毫秒）',
    Math.abs(PERSONA_CONST.LAMBDA - Math.LN2 / 1800 / 1000) < 1e-18,
    'LAMBDA=' + PERSONA_CONST.LAMBDA);
  check('HALF_LIFE_MS 是 1800000', PERSONA_CONST.HALF_LIFE_MS === 1800000, 'HL=' + PERSONA_CONST.HALF_LIFE_MS);

  check('中性状态不出风格提示', styleHintFromState(snapshot('nobody', T0)) === '',
    JSON.stringify(styleHintFromState(snapshot('nobody', T0))));

  seed('hint', { vexp: [0, 0.5, 0], et: { v: 0.4, a: 0.45, d: 0.1, at: T0 }, dmean: [0, 0, 0], dn: 5, turns: 5, updatedAt: T0 });
  const hint = styleHintFromState(snapshot('hint', T0));
  check('风格提示非空且 ≤60 字', hint.length > 0 && hint.length <= 60, hint);
  check('风格提示不带数字', !/[0-9]/.test(hint), 'digits=' + (hint.match(/[0-9]/g) || []).join(''));
  check('风格提示不写「我心情」', !hint.includes('我心情'), hint);

  // off 不含人格提示：源码级守卫（进程里跑不了 on，只能钉代码形状）
  const serverSrc = fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  check('server.mjs 有 PERSONA_VISIBLE 守卫',
    /if \(PERSONA_VISIBLE\) \{\s*\n\s*const hint = styleHintFromState\(personaSnap\);/.test(serverSrc),
    'guard');
  check('PERSONA_VISIBLE 默认 off（只在 === \'1\' 时为真）',
    /const PERSONA_VISIBLE = process\.env\.PERSONA_VISIBLE === '1';/.test(serverSrc), 'default');
  check('persona-state.mjs 里没有 vad 字段名',
    !/vad/i.test(fs.readFileSync(new URL('../persona-state.mjs', import.meta.url), 'utf8')), 'vad=0');
}

await fsp.rm(root, { recursive: true, force: true }).catch(() => {});

console.log('');
console.log((fails === 0 ? 'PASS  persona-state（全部通过）' : `FAIL  persona-state（${fails} 项没过）`) + `  断言数=${checks}`);
process.exit(fails === 0 ? 0 : 1);
