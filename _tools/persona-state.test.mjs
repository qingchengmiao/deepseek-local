// persona-state.mjs 的回归测试。直接 node 跑（本机沙箱禁 named pipe，node --test 起不来）。
//   node _tools/persona-state.test.mjs
// 五条：半衰期、两次 tick 单调、落盘重读一致、坏 JSON 不崩、clamp。

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createPersonaState, PERSONA_CONST, describeState, suggestTemperature, deltaFromTurn } from '../persona-state.mjs';

let fails = 0;
function check(name, cond, extra = '') {
  if (cond) {
    console.log(`  ok   ${name}${extra ? '  ' + extra : ''}`);
  } else {
    fails++;
    console.log(`  FAIL ${name}${extra ? '  ' + extra : ''}`);
  }
}

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'persona-test-'));
const ps = createPersonaState({ dataDir: root });
const T0 = Date.UTC(2026, 10, 30, 7, 0, 0);

// 1) 30 分钟后情绪幅度减半：先给一个很大的 a，再空跑 30 分钟（delta=0）
{
  await ps.tick('half', { delta: { v: 0, a: 1, d: 0 }, at: T0 });
  const before = ps.snapshot('half', T0).et.a;
  await ps.tick('half', { delta: { v: 0, a: 0, d: 0 }, at: T0 + PERSONA_CONST.HALF_LIFE_MS });
  const after = ps.snapshot('half', T0 + PERSONA_CONST.HALF_LIFE_MS).et.a;
  const ratio = after / before;
  check('30 min 后 a 减半', Math.abs(ratio - 0.5) < 0.02, `ratio=${ratio.toFixed(4)}`);
}

// 2) 同一方向连续两次 tick 单调递增
{
  await ps.tick('mono', { delta: { v: 0.5, a: 0.5, d: 0.5 }, at: T0 });
  const s1 = ps.snapshot('mono', T0).vexp[0];
  await ps.tick('mono', { delta: { v: 0.5, a: 0.5, d: 0.5 }, at: T0 + 1000 });
  const s2 = ps.snapshot('mono', T0 + 1000).vexp[0];
  await ps.tick('mono', { delta: { v: 0.5, a: 0.5, d: 0.5 }, at: T0 + 2000 });
  const s3 = ps.snapshot('mono', T0 + 2000).vexp[0];
  check('两次 tick 单调升', s1 < s2 && s2 < s3, `${s1.toFixed(3)} < ${s2.toFixed(3)} < ${s3.toFixed(3)}`);
}

// 3) 落盘后重读一致（新实例、同目录）
{
  const first = await ps.tick('persist', { delta: { v: 0.2, a: -0.3, d: 0.1 }, at: T0 });
  const again = createPersonaState({ dataDir: root }).snapshot('persist', T0);
  const same = ['v', 'a', 'd'].every(k => Math.abs(first.et[k] - again.et[k]) < 1e-9)
    && first.vexp.every((x, i) => Math.abs(x - again.vexp[i]) < 1e-9)
    && first.turns === again.turns;
  check('落盘重读一致', same, `file=${path.basename(ps.fileOf('persist'))}`);
  const raw = JSON.parse(fs.readFileSync(ps.fileOf('persist'), 'utf8'));
  check('落盘字段齐全', ['vexp', 'et', 'turns', 'updatedAt'].every(k => k in raw), Object.keys(raw).join(','));
  // 规格：vexp 必须是 [v,a,d] 数组，长度 3、全是有限数
  check('vexp 是长度 3 的数组', Array.isArray(raw.vexp) && raw.vexp.length === 3
    && raw.vexp.every(x => Number.isFinite(x)), JSON.stringify(raw.vexp));
}

// 4) 坏 JSON 不崩，当全新处理
{
  await fsp.writeFile(ps.fileOf('broken'), '{ this is not json ');
  let snap = null, crashed = '';
  try { snap = ps.snapshot('broken', T0); } catch (e) { crashed = e.message; }
  check('坏 JSON 不崩', !crashed && snap && snap.turns === 0, crashed || `turns=${snap && snap.turns}`);
  const next = await ps.tick('broken', { delta: { v: 0.1, a: 0.1, d: 0.1 }, at: T0 });
  check('坏 JSON 之后还能写', next.turns === 1, `turns=${next.turns}`);
}

// 5) clamp 到 [-1, 1]
{
  let s = null;
  for (let i = 0; i < 30; i++) s = await ps.tick('clamp', { delta: { v: 1, a: 1, d: -1 }, at: T0 + i * 1000 });
  const inside = s.vexp.every(x => x <= 1 && x >= -1) && ['v', 'a', 'd'].every(k => s.et[k] <= 1 && s.et[k] >= -1);
  check('clamp 在 [-1,1]', inside, `vexp=${JSON.stringify(s.vexp)} et.a=${s.et.a.toFixed(3)}`);
}

// 附：影子输出里不带数字（中性状态故意返回空串，所以这里先把 arousal 顶上去）
{
  let s = null;
  for (let i = 0; i < 3; i++) s = await ps.tick('shadow', { delta: { v: 0.8, a: 1, d: 0.5 }, at: T0 + i * 1000 });
  const line = describeState(s);
  const neutral = describeState({ vexp: [0, 0, 0], et: { v: 0, a: 0, d: 0, at: T0 }, turns: 1 });
  check('中性状态不出声音', neutral === '', JSON.stringify(neutral));
  const sug = suggestTemperature(1.0, s);
  check('影子描述不带数字', line.length > 0 && line.length <= 60 && !/[0-9]/.test(line), line || '(空)');
  check('温度建议可算', Number.isFinite(sug.to) && sug.to >= 0 && sug.to <= 2, `${sug.from} → ${sug.to}`);
  const d = deltaFromTurn({ route: 'inject', tier: 'plan', score: 0.7, reply: '行吧，那就这样', user: '烦死了' });
  check('delta 可按情绪层算', d.v < 0 && d.a !== 0, JSON.stringify(d));
}

await fsp.rm(root, { recursive: true, force: true });
console.log(fails === 0 ? '\nPASS  persona-state（全部通过）' : `\nFAIL  persona-state（${fails} 条失败）`);
process.exit(fails === 0 ? 0 : 1);
