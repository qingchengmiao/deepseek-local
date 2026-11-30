#!/usr/bin/env node
// 漂移检查：仓库（deepseek-app）顶层 *.mjs 与运行树（DeepSeekLocal\...\resources\app）
// 同名文件逐文件 SHA256 比对。只读：只 readdirSync + readFileSync，不写文件、不碰运行树、不碰 dist。
//
// 为什么按「两侧并集」比，而不是按仓库清单比：
//   2026-11-30 实测 local-llm.mjs —— 运行树 11-28 被直改（错误信息保留 name+message 截 300），
//   仓库侧从未入库。只按仓库清单比，运行态里多出来的改动整块看不见。
//
// 判定规则：
//   diff>0、或出现已知项之外的单侧文件 → exit 1（有漂移）
//   emotion-http.mjs 是唯一的已知单侧项：8789 情绪服务，从仓库目录跑，运行树里本来就没有。
//     它不进 same/diff 统计，但每次都比对并打印一行（hash 前 8 + size + mtime + 比对时间），
//     这样它哪天悄悄变了也能从输出里看出来——不静默跳过，也不当成漂移报警。
//   目录读不到 → exit 2
//
// 用法：node _tools/drift-check.mjs [--repo <dir>] [--run <dir>] [--quiet]

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO = path.resolve(HERE, '..');
const DEFAULT_RUN =
  'C:\\Users\\Administrator\\AppData\\Local\\DeepSeekLocal\\app\\DeepSeek-win32-x64\\resources\\app';

// 唯一允许只在单边存在的文件。key 是文件名，value 是打印出来的理由。
// 它不进 same/diff/repo-only 统计，但每次都比对并单独打一行（见 main 里「仅仓库」那条）。
const KNOWN_REPO_ONLY = new Map([
  ['emotion-http.mjs', '8789 情绪服务，从仓库目录跑；运行树里本来就没有'],
]);

function parseArgs(argv) {
  const out = { repo: DEFAULT_REPO, run: DEFAULT_RUN, quiet: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--quiet') out.quiet = true;
    else if (a === '--repo') out.repo = path.resolve(argv[++i] || '');
    else if (a.startsWith('--repo=')) out.repo = path.resolve(a.slice('--repo='.length));
    else if (a === '--run') out.run = path.resolve(argv[++i] || '');
    else if (a.startsWith('--run=')) out.run = path.resolve(a.slice('--run='.length));
    else if (a === '-h' || a === '--help') {
      console.log('用法：node _tools/drift-check.mjs [--repo <dir>] [--run <dir>] [--quiet]');
      process.exit(0);
    }
  }
  return out;
}

function listMjs(dir) {
  const map = new Map();
  for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!d.isFile() || !d.name.endsWith('.mjs')) continue;
    map.set(d.name, path.join(dir, d.name));
  }
  return map;
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function stamp(ms) {
  const d = new Date(ms);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function side(file) {
  const st = fs.statSync(file);
  return { size: st.size, mtime: st.mtimeMs, hash: sha256(file) };
}

function fmtSide(label, s) {
  return `${label} ${s.size} B ${stamp(s.mtime)} ${s.hash.slice(0, 8)}`;
}

function main() {
  const { repo, run, quiet } = parseArgs(process.argv.slice(2));
  const comparedAt = new Date().toISOString();

  let repoFiles;
  let runFiles;
  try {
    repoFiles = listMjs(repo);
  } catch (e) {
    console.error(`仓库目录读不到：${repo}（${e.message}）`);
    process.exit(2);
  }
  try {
    runFiles = listMjs(run);
  } catch (e) {
    console.error(`运行树目录读不到：${run}（${e.message}）`);
    process.exit(2);
  }

  if (!quiet) {
    console.log(`仓库  ：${repo}`);
    console.log(`运行树：${run}`);
  }

  const names = [...new Set([...repoFiles.keys(), ...runFiles.keys()])].sort();
  let same = 0;
  let diff = 0;
  let repoOnly = 0;
  let runOnly = 0;
  const knownRepoOnly = [];
  const failures = [];

  for (const name of names) {
    const rp = repoFiles.get(name);
    const np = runFiles.get(name);

    if (rp && np) {
      const a = side(rp);
      const b = side(np);
      if (a.hash === b.hash) {
        same++;
        continue;
      }
      diff++;
      failures.push(name);
      console.log(`DIFF     ${name}`);
      console.log(`         ${fmtSide('仓库 ', a)}`);
      console.log(`         ${fmtSide('运行树', b)}`);
      continue;
    }

    if (rp && !np) {
      repoOnly++;
      const reason = KNOWN_REPO_ONLY.get(name);
      if (reason) {
        knownRepoOnly.push(name);
        const s = side(rp);
        console.log(`仅仓库   ${name}  ${fmtSide('仓库', s).trim()} ｜ 运行树无（${reason}）｜ 比对 ${comparedAt}`);
      } else {
        failures.push(name);
        console.log(`REPO-ONLY ${name}  只在仓库：${fmtSide('', side(rp)).trim()}`);
      }
      continue;
    }

    runOnly++;
    failures.push(name);
    console.log(`RUN-ONLY ${name}  只在运行树：${fmtSide('', side(np)).trim()}`);
  }

  const repoOnlyLabel =
    repoOnly > 0 && knownRepoOnly.length === repoOnly
      ? `repo-only=${repoOnly}（已知 ${knownRepoOnly.join('、')}）`
      : `repo-only=${repoOnly}`;

  console.log(`same=${same} diff=${diff} ${repoOnlyLabel} run-only=${runOnly}`);
  if (diff > 0 || runOnly > 0 || repoOnly > knownRepoOnly.length) {
    console.log(`判定：有漂移（${failures.join('、')}）→ exit 1`);
    process.exit(1);
  }
  console.log('判定：无漂移（已知项不计入失败）→ exit 0');
  process.exit(0);
}

main();
