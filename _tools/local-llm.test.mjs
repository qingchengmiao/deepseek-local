// local-llm.mjs 的失败分支回归测试（2026-11-30 回灌那 5 行的验收）。
//
// 为什么要有这个：运行树那份 local-llm.mjs 在 11-28 被直改过一次，把失败信息从
//   error: "Error"                          ← 只剩名字，排查时等于没有信息
// 改成
//   error: "LlamaLoadError: native binary missing: …"   ← 带 message，截 300
// 那次改动从没入库、也没有测试。这次回灌进仓库，用这个测试把它钉住：
// 以后谁再把 message 丢了，这里会红。
//
// 跑法（沙箱里 node --test 用不了 named pipe，所以直接 node 跑）：
//   node _tools/local-llm.test.mjs
// 通过打一行 PASS，失败打 FAIL 并以 exit 1 退出。

import { register } from 'node:module';

// node-llama-cpp 在本机是真装着的，直接跑会真的去加载原生库（可能成功），
// 所以先挂一个 loader 把它换成必然失败的假实现。
register('./_mock-llama-loader.mjs', import.meta.url);

const { detectBackend } = await import('../local-llm.mjs');

const fails = [];
function check(cond, label, detail = '') {
  if (cond) {
    console.log(`  ok   ${label}`);
  } else {
    console.log(`  FAIL ${label}${detail ? '  → ' + detail : ''}`);
    fails.push(label);
  }
}

const t0 = Date.now();
const r = await detectBackend({ timeoutMs: 5000 });
const ms = Date.now() - t0;

check(r && r.kind === null, '三个后端全失败时 kind 为 null', JSON.stringify(r && r.kind));
check(Array.isArray(r?.tried) && r.tried.length === 3, 'tried 记满三次尝试（cuda/vulkan/cpu）', `tried=${r?.tried?.length}`);
check(r?.tried?.map(t => t.kind).join(',') === 'cuda,vulkan,cpu', '尝试顺序是 cuda → vulkan → cpu', r?.tried?.map(t => t.kind).join(','));

for (const t of r?.tried || []) {
  check(typeof t.error === 'string' && t.error.startsWith('LlamaLoadError: '), `${t.kind} 的 error 带 err.name`, JSON.stringify(t.error));
  check(typeof t.error === 'string' && t.error.includes('native binary missing'), `${t.kind} 的 error 带 err.message`, JSON.stringify(t.error));
  check(t.error !== 'Error: ' && t.error !== 'Error', `${t.kind} 的 error 不是空壳 "Error"`, JSON.stringify(t.error));
  check(typeof t.ok === 'boolean' && t.ok === false, `${t.kind} 标记 ok=false`);
}

console.log('');
console.log(`示例 error：${r?.tried?.[0]?.error ?? '(空)'}`);
console.log(`detectBackend 用时：${ms} ms`);

if (fails.length) {
  console.log(`\nFAIL  ${fails.length} 项没通过`);
  process.exit(1);
}
console.log('\nPASS  local-llm 失败分支保留 name+message（3/3 后端）');
