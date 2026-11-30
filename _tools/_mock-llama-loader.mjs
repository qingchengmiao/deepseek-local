// 测试辅助：把 node-llama-cpp 换成一个必然失败的假实现。
// 目的：验证 local-llm.mjs 的失败分支会把 err.name + err.message 留下来，
// 而不是像 11-28 之前那样只剩一个 "Error"（排查时等于没有信息）。
// 只在 _tools/local-llm.test.mjs 里通过 module.register 注册，不参与运行时代码。

export async function resolve(specifier, context, next) {
  if (specifier === 'node-llama-cpp') {
    return { url: 'test:node-llama-cpp', shortCircuit: true };
  }
  return next(specifier, context);
}

export async function load(url, context, next) {
  if (url === 'test:node-llama-cpp') {
    return {
      format: 'module',
      shortCircuit: true,
      source: [
        'export const LlamaLogLevel = { error: 0 };',
        'export const getLlama = async () => {',
        "  const e = new Error('native binary missing: llama.dll not found (test mock)');",
        "  e.name = 'LlamaLoadError';",
        '  throw e;',
        '};',
      ].join('\n'),
    };
  }
  return next(url, context);
}
