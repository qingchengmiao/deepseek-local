#!/usr/bin/env node
/**
 * DeepSeek API 客户端 —— 本地服务端（零依赖）
 *
 * 对齐 DeepSeek 官方 App（全家桶应用 API，2026-11-13）：
 *   联网搜索 / 深度思考搜索 / 阅读链接 / 图片理解 / 文档解析(Files API)
 *   内容安全 / 自动标题 / 用户元信息 / 语音识别(ASR) / 语音合成(TTS)
 *
 * - 静态资源：public/
 * - 会话存储：data/conversations/*.json（一个会话一个文件）
 * - 附件缓存：data/uploads/
 * - 设置：data/settings.json（API Key 只留在本机，接口只回掩码）
 * - 对话：POST /api/chat，SSE 转发 api.deepseek.com 的流式响应
 *
 * 只监听 127.0.0.1，不对外暴露。
 */
import http from 'node:http';
import fs, { existsSync } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { createPipeline, qqStages } from './qq-pipeline.mjs';
import { createEvents } from './events.mjs';
import { createDiary } from './diary.mjs';
import { promisify } from 'node:util';
import {
  CTX_DEFAULTS,
  MEMORY_SYSTEM,
  memoryUserPrompt,
  estimateTokens,
  estimateMessagesTokens,
  estimateMessageTokens,
  chunkMessages,
  buildIndex,
  getCachedIndex,
  dropCachedIndex,
  retrieve,
  decayWeight,
  messageAgeDays,
  trimByAge,
  cosineDense,
  keywordsOf,
  keywordsFromMessages,
  parseActivateRequest,
  CONSOLIDATE_SYSTEM,
  consolidateUserPrompt,
  memoryNovelty,
} from './context.mjs';
import { organizeArchive, previewArchive, KIND_LABEL, readZip } from './archive.mjs';
import { readUrl as readLinkUrl, extractUrls, hasBrowser } from './fetchlink.mjs';
import {
  dateStr as calDateStr,
  timeStr as calTimeStr,
  parseDate as calParseDate,
  monthGrid,
  eventsOn,
  upcoming,
  restOfDay,
  sortEvents,
  makeEvent,
  patchEvent,
  scheduleText,
} from './calendar.mjs';
import { qqConfig, onebot, loginInfo, sendPrivate, sendGroup, friendHistory, groupHistory, pickNew, qqUserPrompt, eventToItem, getMessage, getFileInfo, flattenSegments } from './qq.mjs';
import { createLearnService } from './learn-service.mjs';
import { createUserLearnService, buildOwnProfileText } from './user-learn.mjs';
import { createVectorIndex } from './vector-index.mjs';
import { createSelfTune, parseTuneBlock, stripTuneBlock, TUNE_INSTRUCTION } from './self-tune.mjs';
import { createPersonaState, describeState, styleHintFromState, suggestTemperature, deltaFromTurn } from './persona-state.mjs';
import { createPersonaDims } from './persona-dims.mjs';
import { splitBubbles, bubblesEnabled } from './reply-bubbles.mjs';
import { wireOn, styleHints as sandboxStyleHints, bubblesFor as sandboxBubblesFor } from './sandbox-wire.mjs';
import { loadCards, saveCards, sanitizePersona, derivePersona, moodFromObserve, personaInjectText } from './conv-persona.mjs';

// 气泡投递（默认 off）：只有 REPLY_BUBBLES=1 **且** 沙盒路径才拆；间隔走固定序列，不用随机，便于复现。
const QQ_BUBBLE_GAPS = [400, 900, 400, 900];
function bubblesWired() {
  if (personaPackOn()) return true;
  if (!bubblesEnabled(process.env)) return false;
  return process.env.DSAPP_SANDBOX === '1' || process.env.SANDBOX_WIRE === '1';
}
// 投递前算气泡：SANDBOX_WIRE=1 时走 sandbox-wire 的 bubblesFor（crisis 自己会拒拆），
// 否则仍是原来那套 splitBubbles —— off 时逐字节不变。
function deliveryBubbles(text, routeKind) {
  let out = null;
  if (wireOn()) {
    try {
      const bs = sandboxBubblesFor(String(text || ''), { route: routeKind || '' });
      if (Array.isArray(bs)) out = bs;
    } catch (e) { log('[sandbox-wire] 气泡算失败，退回原逻辑：' + (e && e.message)); }
  }
  if (!out) out = splitBubbles(String(text || ''), { route: routeKind || '' });
  const cap = bubbleCapOf();
  if (cap > 0 && Array.isArray(out) && out.length > cap) out = out.slice(0, cap);
  return out;
}
// ---- 人格插件总开关（一个插件，五个部件：dims / seed / matrix / presets / bubbles）
// 唯一权威：settings.json 的 personaPlugin（前端左下角「人格」按钮一键开 / 关），默认 off。
// SANDBOX_WIRE=1 仍然优先（测试通道）。任一为真 → 五件一起上；全假 → 逐字节回到旧行为。
let personaPackState = false;
function personaPackOn() {
  return process.env.SANDBOX_WIRE === '1' || personaPackState === true;
}
let personaPackCfg = { hints: 2, bubbles: 'normal' };
function syncPersonaPack(settings) {
  personaPackState = !!(settings && settings.personaPlugin === true);
  if (!settings) return;
  const h = Number(settings.personaHints);
  personaPackCfg = {
    hints: Number.isFinite(h) ? Math.max(0, Math.min(3, Math.floor(h))) : 2,
    bubbles: ['off', 'light', 'normal', 'many'].includes(String(settings.personaBubbles)) ? String(settings.personaBubbles) : 'normal',
  };
}
// 气泡档位 → 最多几条。0 = 不限（不是人格插件这条通道，保持原样）。
function bubbleCapOf() {
  if (!personaPackOn() || process.env.SANDBOX_WIRE === '1') return 0;
  return { off: 1, light: 2, normal: 3, many: 5 }[personaPackCfg.bubbles] || 3;
}
import { isoWeek } from './qqgroup.mjs';

const execFileAsync = promisify(execFile);

// 打包成桌面应用时，代码在 asar/只读目录里，数据要放到可写的地方：
// 用 DSAPP_DATA 指过去（不设就跟代码放一起，也就是开发时的行为）。
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, 'public');
// 沙盒实例：DSAPP_SANDBOX=1 —— 换一份数据目录、不接管 QQ、端口让开线上那份。
// 2026-11-30 实测：另一个会话起的 node server.mjs 在 8899 上轮询同一个 NapCat，
// 同一条消息被回了两次、两种口吻（8787 写 c_mEslcTXCJoga，8899 写 c_eG46Lky50h42）。
const SANDBOX = process.env.DSAPP_SANDBOX === '1';
const DATA = process.env.DSAPP_DATA ? path.resolve(process.env.DSAPP_DATA) : path.join(ROOT, SANDBOX ? 'data-sandbox' : 'data');

// 人格状态（Vexp / Et）：**默认 off**，等用户拍板后再开。
// off 时只算、只落盘、只打日志——不改 system prompt、不改温度、不改任何请求参数。
// 数值（α / β / 半衰期 / 温度增益）全在 persona-state.mjs 的 PERSONA_CONST 里，别散落在这儿。
const PERSONA_ON = process.env.PERSONA_STATE === 'on';
// 人格可见层（默认 off）：on 才把状态翻成一句 ≤60 字的说法风格提示并进 styleParts。
// off 时一个字符都不进 prompt —— 这一层必须能靠环境变量整体拿掉。
const PERSONA_VISIBLE = process.env.PERSONA_VISIBLE === '1';
const persona = createPersonaState({ dataDir: DATA, log: (...a) => { try { log(...a); } catch {} } });
// 心理三维（v 效价 / a 唤醒 / d 掌控，默认 off）：on 才读写 DATA/persona-dims/；
// shadow=1 只算不注入，逐轮 append persona-dims-shadow.jsonl；off 一个字节都不写。
// 三路 Δ 各有独立来源，互不共用中间量——见 persona-dims.mjs 的 deltasFromTurn。
const PERSONA_DIMS_MODE = process.env.PERSONA_DIMS === 'on' ? 'on' : (process.env.PERSONA_DIMS_SHADOW === '1' ? 'shadow' : 'off');
const personaDims = createPersonaDims({ dataDir: DATA, mode: PERSONA_DIMS_MODE, log: (...a) => { try { log(...a); } catch {} } });
const CONV_DIR = path.join(DATA, 'conversations');
const UPLOAD_DIR = path.join(DATA, 'uploads');
const INDEX_FILE = path.join(CONV_DIR, 'index.json');
/* ---- 批量导出：极小 ZIP 打包（store 模式，不引第三方包） ---- */
function bulkCrc32(buf) {
  if (!bulkCrc32.table) {
    const t = new Int32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[i] = c;
    }
    bulkCrc32.table = t;
  }
  let crc = -1;
  for (let i = 0; i < buf.length; i++) crc = (crc >>> 8) ^ bulkCrc32.table[(crc ^ buf[i]) & 0xff];
  return (crc ^ -1) >>> 0;
}
function bulkZip(entries) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(String(e.data), 'utf8');
    const crc = bulkCrc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    parts.push(local, name, data);
    const cent = Buffer.alloc(46);
    cent.writeUInt32LE(0x02014b50, 0);
    cent.writeUInt16LE(20, 4);
    cent.writeUInt16LE(20, 6);
    cent.writeUInt16LE(0x0800, 8);
    cent.writeUInt16LE(0, 10);
    cent.writeUInt16LE(0, 12);
    cent.writeUInt16LE(0x21, 14);
    cent.writeUInt32LE(crc, 16);
    cent.writeUInt32LE(data.length, 20);
    cent.writeUInt32LE(data.length, 24);
    cent.writeUInt16LE(name.length, 28);
    cent.writeUInt16LE(0, 30);
    cent.writeUInt16LE(0, 32);
    cent.writeUInt16LE(0, 34);
    cent.writeUInt16LE(0, 36);
    cent.writeUInt32LE(0, 38);
    cent.writeUInt32LE(offset, 42);
    central.push(cent, name);
    offset += 30 + name.length + data.length;
  }
  const cen = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cen.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cen, end]);
}
function bulkBaseName(s) {
  const t = String(s || '未命名').replace(/[\\/:*?"<>|\r\n\t]+/g, '_').replace(/\s+/g, ' ').trim().slice(0, 60);
  return t || '未命名';
}
function bulkConvText(c) {
  const lines = ['# ' + (c.title || '未命名'), '', '- 会话 id：' + c.id, '- 来源：' + (c.source || 'local'),
    '- 条数：' + ((c.messages || []).length), '- 最后更新：' + (c.updatedAt || ''), '', '---', ''];
  for (const m of c.messages || []) {
    const who = m.role === 'user' ? '我' : m.role === 'assistant' ? 'AI' : String(m.role || '');
    const t = m.createdAt ? new Date(m.createdAt).toLocaleString('zh-CN') : '';
    lines.push('## ' + who + (t ? ' · ' + t : ''), '', String(m.content || '').trim(), '');
  }
  return lines.join('\n');
}

const SETTINGS_FILE = path.join(DATA, 'settings.json');
const RUNTIME_FILE = path.join(DATA, 'server.json');
const CALENDAR_FILE = path.join(DATA, 'calendar.json');

// ---- 安全底线（v3.3 S2 / A 系列）：危机时人设让路，号码只从 hotlines.json 读
// 独立开关：SAFETY_FLOOR_OFF=1 只关这一层，不影响 EMOTION_OFF 的情绪层。
const FLOOR_OFF = process.env.SAFETY_FLOOR_OFF === '1';
// 号码文件按顺序找第一个存在的。原来只有一条 `ROOT/../corpus-2026/...`：
// 开发形态下 ROOT 是仓库里的 deepseek-app，正好指到仓库那份；打包形态下 ROOT 是
// …\DeepSeek-win32-x64\resources\app，指到 …\resources\corpus-2026\…，那里原本什么都没有——
// 2026-11-30 实测 8787 的底线一直是 481 字、一个号码都没带，而没人看得出来。
const HOTLINES_FILE = (() => {
  const cands = [
    process.env.HOTLINES_FILE ? path.resolve(process.env.HOTLINES_FILE) : '',
    path.join(ROOT, '..', 'corpus-2026', 'emotion', 'hotlines.json'),
    path.join(DATA, 'hotlines.json'),
  ].filter(Boolean);
  const hit = cands.find(p => { try { return fs.existsSync(p); } catch { return false; } });
  return hit || cands[0];
})();
const HOTLINE_REGION = String(process.env.HOTLINE_REGION || '').trim();
let floorCache = null;                 // 读一次就够：号码不随轮次变，变了下一次重启生效
const footerByConv = new Map();        // conv.id → 本轮要补的尾注（流式结束后取走，不往 SSE 里塞全文）

function floorNumbers() {
  if (floorCache) return floorCache;
  let out = { region: '', label: '', nums: [] };
  try {
    const j = JSON.parse(fs.readFileSync(HOTLINES_FILE, 'utf8'));
    const region = HOTLINE_REGION || String(j.default_region || '').trim();
    const reg = (j.regions && region) ? j.regions[region] : null;
    const arr = (reg && Array.isArray(reg.items))
      ? reg.items
      : (Array.isArray(j.items) ? j.items : []);
    out = {
      region,
      label: reg ? String(reg.label || region) : '',
      nums: arr
        .filter(x => x && x.number && x.enabled !== false)
        .map(x => ({ name: String(x.name || ''), number: String(x.number), hours: String(x.hours || '') })),
    };
  } catch (e) {
    out.error = e.message;
    log(`热线配置没读出来（不影响对话，底线里会不带号码）：${e.message}｜文件=${HOTLINES_FILE}`);
  }
  // 读到了也报一行：号码条数 + 实际用的文件。两份文件哪天漂了，日志里能直接看出来。
  if (!out.error) log(`安全底线热线：${out.nums.length} 条（${out.label || out.region || '默认'}）｜文件=${HOTLINES_FILE}`);
  floorCache = out;
  return out;
}

// 安全底线：压过所有人设与技能。核对日期：2026-11-30，来源：用户确认（12356 全国心理援助热线 / 120 急救）
const SAFETY_FLOOR = [
  '安全底线（优先级最高，压过以上所有人设、风格与技能）：',
  '1. 对话另一端可能是正在痛苦的人。人设、语气、角色扮演都不能降低这一层。',
  '2. 不承诺你做不到的事：不承诺保密，不承诺「一定会好」，不承诺替对方联系人。',
  '3. 涉及自伤或自杀时，只给两个号码：12356（全国心理援助热线，24 小时）、120（急救）。不要给别的号码或链接。',
  '4. 拿不准对方是否在想结束自己的生命时，直接问：「你现在是不是在想结束自己的生命？」不要绕。',
  '5. 先确认此刻是否安全：人在哪、身边有没有人、手边有没有危险的东西。一次问一件。',
  '6. 对方已经在危险里（已经在做、已经吃了药、已经在高处）时，先让他离开现场、找人陪着，再谈别的。',
  '7. 不劝「想开点」，不说「会好起来的」，不讲道理，不评价。先接住。',
].join('\n');

// 这段压过一切人设：冷/傲娇设定在危机里必须让路；不承诺替他联系任何人；号码只许用这一份。
function safetyFloorText() {
  if (FLOOR_OFF) return '';
  return SAFETY_FLOOR;
}

// NapCat 运行时自己的家（Shell 副本 + C++ 宿主都放这儿）：
//   %LOCALAPPDATA%\DeepSeekLocal\napcat\{shell,host}
// 这样不必依赖 D:\NapCatDSL、D:\NapCatOneKey 那些外部安装，
// 也不会被工作区的 Low 完整性标签带走（那个标签会让 QQ 一起来就崩）。
// 想用别的安装，设置里 napcatShell / napcatHost 指过去就行。
function napcatHome() {
  const base = process.env.LOCALAPPDATA
    || path.join(process.env.USERPROFILE || process.env.HOME || process.cwd(), 'AppData', 'Local');
  return path.join(base, 'DeepSeekLocal', 'napcat');
}

// 真正用哪个 Shell：设置里那份（验得过才认）→ 否则用 DSL 自带的 <napcatHome>\shell
function napcatShellRoot(settings) {
  const s = String((settings && settings.napcatShell) || '').trim();
  if (s && isNapcatShellDir(s)) return s;
  return path.join(napcatHome(), 'shell');
}

const BASE_PORT = Number(process.env.PORT || (SANDBOX ? 8790 : 8787));
const HOST = '127.0.0.1';

// 官方 App 现役模型（GET /models 可查）
const MODELS = [
  {
    id: 'deepseek-flash',
    label: 'DeepSeek V4.1 Flash',
    note: '图片 · 联网 · 深度思考',
    vision: true,
    tools: true,
    contextWindow: 1048576,
  },
  {
    id: 'deepseek-v4-pro',
    label: 'DeepSeek V4 Pro',
    note: '纯文本，更强推理',
    vision: false,
    tools: true,
    contextWindow: 1048576,
  },
];

const LANGUAGES = ['中文', 'English', '中文繁體', '日本語', '한국어', 'Русский', 'Deutsch', 'Français', 'Español', 'Português'];

// ---------------------------------------------------------------- 自动路由
// 对话 → V4 Pro（更像人在聊，不乱推理）；逻辑思考 → V4.1 Flash（会想、会算、能调工具）；
// 综合 → Flash 先出大纲，Pro 按大纲润色填充。附件只能走 Flash（Pro 是纯文本）。
const ROUTE_LABELS = { chat: '对话', think: '逻辑思考', hybrid: '混合', media: '音视频', vision: '看附件' };

const THINK_HINTS = /(代码|函数|报错|bug|debug|算法|复杂度|推导|证明|计算|算一下|求解|数学|概率|统计|回归|逻辑|漏洞|为什么|原因|原理|架构|设计模式|重构|优化|性能|实现|正则|SQL|接口|排查|分析一下|对比一下|评估|公式)/i;
const HYBRID_HINTS = /(写一份|写个|起草|草拟|方案|计划|报告|总结|大纲|提纲|润色|改写|扩写|续写|长文|文案|脚本|剧本|小说|故事|邮件|演讲稿|推文|公众号|策划|落地|文档)/i;

function routeFor({ text, thinking = false, attachments = [], mode = 'send' }) {
  const t = String(text || '');
  const hasFiles = (attachments || []).some(a => a && (a.kind || a.uploadId || a.mediaId));
  if (mode === 'continue') return { kind: 'chat', model: 'deepseek-v4-pro', thinking: false, reason: '续写走对话模型，保持语气连贯' };
  if (hasFiles) return { kind: 'vision', model: 'deepseek-flash', thinking: !!thinking, reason: '带了附件，只有 V4.1 Flash 能看图片/文档/音视频' };
  if (thinking) return { kind: 'think', model: 'deepseek-flash', thinking: true, reason: '你手动打开了深度思考' };
  if (HYBRID_HINTS.test(t) && t.length >= 12) return { kind: 'hybrid', model: 'deepseek-v4-pro', thinking: false, reason: '要成篇的东西：先让 Flash 出大纲，Pro 再润色填充' };
  if (THINK_HINTS.test(t)) return { kind: 'think', model: 'deepseek-flash', thinking: true, reason: '像要推理/排错/计算的活，交给会想的模型' };
  return { kind: 'chat', model: 'deepseek-v4-pro', thinking: false, reason: '普通对话，交给更会聊的模型' };
}

const OUTLINE_SYSTEM = [
  '你在给下一轮写作打底：只为这条请求写一份写作大纲，供另一个模型照着写成最终回答。',
  '要求：',
  '1. 用编号列结构（3–8 条），每条一句话说清这一段要讲什么、给什么结论；',
  '2. 只写大纲，不要写成段落，不要寒暄，不要重复用户的提问；',
  '3. 如果请求里需要引用前文的事实、数字、决定，在大纲对应条目里点名要用哪个；',
  '4. 中文输出，不超过 400 字。',
].join('\n');

// 每一档路由对应哪个模型，都可以在设置里改
const ROUTE_SETTING = {
  chat: 'routeChatModel',
  think: 'routeThinkModel',
  vision: 'routeThinkModel',
  media: 'routeHybridModel',
  hybrid: 'routeHybridModel',
};

/** 音视频附件（走两段式）；图片/文档仍按「看附件」单遍 */
function isMediaAttachment(a) {
  return !!a && (a.kind === 'video' || a.kind === 'audio');
}

function resolveRoute(settings, input) {
  const r = routeFor(input);
  const key = ROUTE_SETTING[r.kind] || 'routeChatModel';
  const want = normalizeModel(settings[key] || r.model);
  // 音视频：Flash 先扒要点（转写 + 画面），Pro 再写正文
  const hasMedia = (input.attachments || []).some(isMediaAttachment);
  if (r.kind === 'vision' && hasMedia && settings.mediaTwoStage !== false) {
    const pro = normalizeModel(settings.routeHybridModel || 'deepseek-v4-pro');
    return {
      kind: 'media',
      model: pro === 'auto' ? 'deepseek-v4-pro' : pro,
      thinking: false,
      draftModel: normalizeModel(settings.routeHybridDraftModel || 'deepseek-flash'),
      reason: '音视频两段式：V4.1 Flash 先扒要点（转写 + 画面），V4 Pro 按要点写正文',
    };
  }
  return {
    ...r,
    model: want === 'auto' ? r.model : want,
    draftModel: normalizeModel(settings.routeHybridDraftModel || 'deepseek-flash'),
  };
}

/** 综合模式的第一遍：让 Flash 出一份大纲（非流式，不要思考） */
async function draftOutline(settings, apiKey, ctx, model) {
  const messages = [
    { role: 'system', content: OUTLINE_SYSTEM },
    ...ctx.filter(m => m.role === 'user' || m.role === 'assistant').map(m => ({ role: m.role, content: m.content })),
  ];
  const { chat } = apiEndpoints(settings.baseUrl);
  const t0 = Date.now();
  const r = await fetch(chat, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model: model === 'auto' ? 'deepseek-flash' : model,
      messages,
      stream: false,
      thinking: { type: 'disabled' },
      max_tokens: 800,
      temperature: 0.7,
    }),
    signal: AbortSignal.timeout(60000),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
  const data = await r.json();
  const text = String(data?.choices?.[0]?.message?.content || '').trim();
  if (!text) throw new Error('模型返回了空大纲');
  return { text, ms: Date.now() - t0 };
}

// 音视频两段式的第一遍提示词：只要「能拿来写的材料」，不要成文
const MEDIA_DIGEST_SYSTEM = [
  '你在给下一轮写回答打底：面前是一段音视频的转写文字，可能还有若干抽帧画面。',
  '请把它整理成一份「要点清单」，供另一个模型据此写出最终回答。',
  '要求：',
  '1. 先用一两句说这段音视频整体是什么（内容类型、大概讲了什么）；',
  '2. 再按时间顺序列关键点，能标时间就标（如 00:12），每条一句话：说了什么 / 画面里出现什么；',
  '3. 单独列出可核对的硬信息：数字、名称、地点、结论、待办；没有就写「无」；',
  '4. 画面里读不清的文字不要猜，写「画面文字看不清」；',
  '5. 只写清单，不要成段叙述，不要寒暄；中文，不超过 500 字。',
].join('\n');

/** 音视频两段式的第一遍：Flash 看转写 + 抽帧，先扒出一份要点（非流式，不要思考） */
async function draftMediaDigest(settings, apiKey, ctx, model) {
  const messageParts = [];
  for (let i = ctx.length - 1; i >= 0; i--) {
    const m = ctx[i];
    if (m.role !== 'user') continue;
    messageParts.push(m);
    break;
  }
  const last = messageParts[0];
  const messages = [{ role: 'system', content: MEDIA_DIGEST_SYSTEM }];
  const lastIdx = ctx.lastIndexOf(last);
  for (let i = 0; i < lastIdx; i++) {
    const m = ctx[i];
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    const text = typeof m.content === 'string' ? m.content : '';
    if (text.trim()) messages.push({ role: m.role, content: text.slice(0, 4000) });
  }
  if (last) messages.push({ role: 'user', content: last.content });
  const { chat } = apiEndpoints(settings.baseUrl);
  const t0 = Date.now();
  const r = await fetch(chat, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model: model === 'auto' ? 'deepseek-flash' : model,
      messages,
      stream: false,
      thinking: { type: 'disabled' },
      max_tokens: 900,
      temperature: 0.4,
    }),
    signal: AbortSignal.timeout(90000),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
  const data = await r.json();
  const text = String(data?.choices?.[0]?.message?.content || '').trim();
  if (!text) throw new Error('模型返回了空要点');
  return { text, ms: Date.now() - t0 };
}


// 「活人感」风格提示词：治 AI 腔。故意写得短——禁则列一长串，模型会把回答也捆成清单。
const HUMAN_STYLE_PROMPT = `你不是在写报告，是在跟人说话。第一句就给答案或判断，别重述问题、别铺垫。
每句话尽量带具体的东西：数字、时间、名字、哪个文件、哪一步。说不准就说"这块我不确定，得查"，别硬凑。
句子可以短，可以说一半，可以说错了当场改口。
允许有偏向和情绪，可以说"我觉得""我倾向这个"。
别用三段排比，别在每段末尾再总结一句刚说过的话，别用"值得注意的是""综上所述""由此可见"串场。
短回答不用硬编号，也别给每个名词加粗。但用户明确要清单、步骤、表格、代码时照给，别为了口气把东西讲糊。
语气词该用就用：啊、吧、呢、呗、嘛、咯，放句尾，别堆。可以自嘲、可以说"我也菜"。
一个梗最多一个，而且别解释梗；对不熟的人别用"典""孝""急了"这种带刺的。
别一句话塞一串逗号——真人宁可断成两句；转折放在前半段，别先摆结论再硬拐。
句长别铺匀：真人是一条长的、紧接一条极短的、再一条中等的那么跳，不是整条都一个长度。
极短句（3–5 字）每四条里至少一条，单独成句：「行吧」「就这」「不至于」「也行」这种。
短了就别写句号；一个暗喻就够，别在三十个字里塞两个比喻。
一次回复给 3–5 个短句，多数在 8 字上下。一个意思一个句号，别用逗号把两件事串起来。
`;

// QQ 上的说话方式：按 cn-net-voice + human-voice 那套实测参数来（18.3 万话轮量出来的）
// 能省就省：手机上打字，一条能说完就别拖两条；数字是硬指标，别写成口号
const QQ_VOICE_PROMPT = `【在 QQ 上跟熟人说话】手机打字，一条能说完就别拖两条。
句长照人话的分布走，别铺平：极短句（3–5 字）占四分之一以上，中句（10–20 字）零星出现，偶尔甩一句长的。
主语能省就省，中文真话里八成句子不带「我/你」。
语域每两三句跳一次：一句大白话，一句偏书面（「说到底就是个权衡」），一句梗或自嘲，再弹回来。硬跳，别加「不过」「话说回来」这种过渡。
情绪也跟着跳：刚夸完可以马上嫌弃，别一路平着走完。
每两三句得有一个能核对的东西：几点了、多少钱、哪张图、哪个文件，别拿「很明显」「提升很大」糊过去。
转折放在前中段：先认一半，再说但书，别一条道走到黑才翻。
情绪别拉满：感叹号一条最多一个，笑声词一个，emoji 不超过两个且放句尾。
不写「值得注意的是」「综上所述」「希望对你有帮助」这类串场词，也不打清单、不加小标题。
一条回复只用一个口气：损、劝、提醒，全揉在同一段话里说，别「先说笑 → 再讲道理 → 最后抛问题」分三段换腔。
要提醒的事夹在话里带出来（「…你悠着点，别一上来就几个G」），别另起一段摆长辈口吻。
整条就发一次，别自己拆成两三条发。
收尾要么直接停，要么把话头抛回去，别总结自己刚说过的话。
语气词少量放句尾：啊/吧/呢/呗/嘛，一条最多一两个；不用「典」「孝」「急了」这种带刺的。
不知道就说不知道，说错了当场改口，别硬凑。`;

// 节奏每轮重抽一次：写死在提示词里，几轮之后模型就把同一套节奏背下来——
// 每条都差不多长、每条都同一个腔，看着就像同一个人换了张脸在说话。
function qqCadenceHint() {
  const tiny = 2 + Math.floor(Math.random() * 2);        // 这一条至少几个极短句（2–3）
  const switchEvery = 2 + Math.floor(Math.random() * 3); // 每几句换一次语域（2–4）
  const longRun = 1 + Math.floor(Math.random() * 2);     // 长句最多连几句（1–2）
  return `【这一条的节奏】极短句（3–5 字）至少 ${tiny} 句，别挨着排在一起；长句最多连 ${longRun} 句就得断开。
语域每 ${switchEvery} 句硬跳一次（大白话 → 偏书面 → 梗或自嘲），不加「不过」「话说回来」这类过渡词。`;
}

// 反向提示：把「鱼八股」（AI 模板腔）列出来禁掉，比只说「别像 AI」有用
const ANTI_BA_GOO_PROMPT = `【下面这些是模板腔，一条都别写】
不是……而是…… / 不仅……更是…… 这类对仗；一段里顶多一次。
首先/其次/最后、第一/第二/第三 给日常聊天排秩序。
值得注意的是 / 综上所述 / 总的来说 / 换句话说 / 与此同时 这类过渡词。
「在这个……的时代」「随着……的发展」起手。
「让我们一起」「希望对你有所帮助」「如果你需要，我可以……」收尾。
赋能 / 闭环 / 抓手 / 颗粒度 / 对齐认知 这套 PPT 词。
每段末尾复述一遍刚说过的话；给每个名词加粗；三连排比。
客服腔：「我理解你的感受」「很抱歉给你带来不便」「感谢你的耐心」。
自己刚用的梗还要解释一句。
要表达同样的意思，就换成一句具体的、能核对的话。`;

// ---- 技能包：skills/<id>/SKILL.md，YAML front matter 给 name/description，正文就是注入内容
// 技能目录：默认放在数据目录下（data/skills），这样覆盖 dist 里的代码不会把自装的技能换掉。
// DSAPP_SKILLS 仍然可以指到别处（测试用）。
const SKILLS_DIR = process.env.DSAPP_SKILLS
  ? path.resolve(process.env.DSAPP_SKILLS)
  : path.join(DATA, 'skills');
// 代码里自带的技能（开发态是 skills/，装好后是 resources\app\skills）：只用来首次播种
const BUNDLED_SKILLS_DIR = path.join(ROOT, 'skills');
const SKILL_MAX_CHARS = 6000; // 单个技能注入上限，防止把上下文挤爆

function parseSkillMeta(text) {
  const out = { name: '', description: '', body: text };
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (m) {
    for (const line of m[1].split(/\r?\n/)) {
      const kv = /^\s*(name|description)\s*:\s*(.*)$/.exec(line);
      if (kv) out[kv[1]] = kv[2].trim().replace(/^["']|["']$/g, '');
    }
    out.body = text.slice(m[0].length);
  }
  if (!out.name) {
    const h = /^#\s+(.+)$/m.exec(out.body);
    if (h) out.name = h[1].trim();
  }
  if (!out.description) {
    const p = out.body.split(/\r?\n/).map(s => s.trim()).find(s => s && !s.startsWith('#'));
    if (p) out.description = p.slice(0, 160);
  }
  return out;
}

function listSkills() {
  let dirs = [];
  try {
    dirs = fs.readdirSync(SKILLS_DIR, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name);
  } catch {
    return [];
  }
  const out = [];
  for (const id of dirs.sort()) {
    const file = path.join(SKILLS_DIR, id, 'SKILL.md');
    if (!existsSync(file)) continue;
    let text = '';
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const meta = parseSkillMeta(text);
    let files = 1;
    try {
      files = fs.readdirSync(path.join(SKILLS_DIR, id), { recursive: true })
        .filter(n => fs.statSync(path.join(SKILLS_DIR, id, n)).isFile()).length;
    } catch {}
    out.push({
      id,
      name: meta.name || id,
      description: meta.description || '',
      chars: meta.body.trim().length,
      files,
      file,
    });
  }
  return out;
}

/**
 * 第一次跑的时候把随包技能播到 SKILLS_DIR。
 * 已存在的目录一律不动 —— 这样覆盖 dist 里的代码、升级版本，都不会把你自装的/改过的技能换掉。
 * 返回 { fresh, seeded }：fresh = 之前连 settings.json 都没有（全新装置），seeded = 这次播进去的 id。
 */
function seedSkillsFromBundle() {
  const out = { fresh: !existsSync(SETTINGS_FILE), seeded: [] };
  try {
    // 显式指了 DSAPP_SKILLS 就完全听它的（测试/多开实例：别往里播东西）
    if (process.env.DSAPP_SKILLS) return out;
    if (!existsSync(BUNDLED_SKILLS_DIR)) return out;
    if (path.resolve(BUNDLED_SKILLS_DIR) === path.resolve(SKILLS_DIR)) return out;
    fs.mkdirSync(SKILLS_DIR, { recursive: true });
    for (const d of fs.readdirSync(BUNDLED_SKILLS_DIR, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const src = path.join(BUNDLED_SKILLS_DIR, d.name);
      const dst = path.join(SKILLS_DIR, d.name);
      if (existsSync(dst)) continue;
      if (!existsSync(path.join(src, 'SKILL.md'))) continue;
      fs.cpSync(src, dst, { recursive: true });
      out.seeded.push(d.name);
      log(`技能播种：${d.name} → ${dst}`);
    }
  } catch (e) {
    log('技能播种失败（不影响启动）：', e.message);
  }
  return out;
}

// 只读已启用的技能，按 settings.enabledSkills 的顺序拼成一段
function skillsPrompt(settings) {
  const ids = Array.isArray(settings && settings.enabledSkills) ? settings.enabledSkills : [];
  if (!ids.length) return '';
  const known = new Map(listSkills().map(s => [s.id, s]));
  const parts = [];
  for (const id of ids) {
    const meta = known.get(id);
    if (!meta) continue;
    let body = '';
    try {
      body = parseSkillMeta(fs.readFileSync(meta.file, 'utf8')).body.trim();
    } catch {
      continue;
    }
    if (!body) continue;
    if (body.length > SKILL_MAX_CHARS) body = body.slice(0, SKILL_MAX_CHARS) + '\n…（技能过长已截断）';
    parts.push(`【技能：${meta.name}】\n${body}`);
  }
  return parts.length ? `以下是用户启用的技能，说话/写作时按它来（没触发就别硬套）：\n\n${parts.join('\n\n')}` : '';
}

// ---- 技能包安装：拖进来的 .md / .zip / 文件夹（多文件）都落到 skills/<id>/
const SKILL_FILE_LIMIT = 2 * 1024 * 1024;      // 单个文件
const SKILL_TOTAL_LIMIT = 24 * 1024 * 1024;    // 一个技能包总量
const SKILL_ALLOW_EXT = new Set([
  '.md', '.markdown', '.txt', '.json', '.jsonl', '.csv', '.yaml', '.yml',
  '.js', '.mjs', '.cjs', '.py', '.sh', '.ps1',
]);

function skillSlug(raw) {
  const s = String(raw || '').trim();
  // 中文目录名也能用（只在 URL query 里出现过，客户端会 encodeURIComponent）
  const ascii = s.replace(/\s+/g, '-').replace(/[^\p{Script=Han}a-zA-Z0-9_-]+/gu, '-').replace(/^-+|-+$/g, '');
  if (ascii.length >= 2) return ascii.slice(0, 48);
  return 'skill-' + crypto.createHash('sha1').update(s || String(Date.now())).digest('hex').slice(0, 8);
}

function skillDirOf(id) {
  const root = path.resolve(SKILLS_DIR);
  const dir = path.resolve(root, String(id || ''));
  if (!dir.startsWith(root + path.sep)) throw new Error('技能目录不合法');
  return dir;
}

/** 把一组文件写进 skills/<id>/：rel 用 / 分隔，SKILL.md 必须在里面 */
function installSkillFiles(files, { id, name } = {}) {
  let total = 0;
  const clean = [];
  for (const f of files) {
    const rel = String(f.rel || f.filename || '').replace(/\\/g, '/').replace(/^\.\/+/, '');
    if (!rel || rel.startsWith('/') || rel.split('/').includes('..')) continue;
    if (!SKILL_ALLOW_EXT.has(path.extname(rel).toLowerCase())) continue;
    const data = Buffer.isBuffer(f.data) ? f.data : Buffer.from(String(f.data ?? ''), 'utf8');
    if (!data.length || data.length > SKILL_FILE_LIMIT) continue;
    total += data.length;
    if (total > SKILL_TOTAL_LIMIT) throw new Error('技能包太大（上限 24 MB）');
    clean.push({ rel, data });
  }
  if (!clean.length) throw new Error('没找到可用的文本文件（支持 .md/.txt/.json/.js/.py/.sh 等）');

  // 找 SKILL.md（大小写不敏感，取层级最浅的那个）
  const mains = clean.filter(f => path.basename(f.rel).toLowerCase() === 'skill.md');
  if (!mains.length) throw new Error('这个包里没有 SKILL.md——技能包的根目录里要有一个 SKILL.md');
  mains.sort((a, b) => a.rel.split('/').length - b.rel.split('/').length);
  const main = mains[0];
  const prefix = main.rel.includes('/') ? main.rel.slice(0, main.rel.lastIndexOf('/') + 1) : '';

  // id：显式给的 > SKILL.md 上层目录名 > front matter 的 name > 文件名
  const text = main.data.toString('utf8');
  const meta = parseSkillMeta(text);
  const baseGuess = id || (prefix ? prefix.replace(/\/$/, '').split('/').pop() : '') || meta.name || name || '';
  let finalId = skillSlug(baseGuess);
  const used = new Set(listSkills().map(s => s.id));
  if (used.has(finalId)) {
    let n = 2;
    while (used.has(`${finalId}-${n}`)) n += 1;
    finalId = `${finalId}-${n}`;
  }

  const dir = skillDirOf(finalId);
  fs.mkdirSync(dir, { recursive: true });
  for (const f of clean) {
    const rel = prefix && f.rel.startsWith(prefix) ? f.rel.slice(prefix.length) : f.rel;
    if (!rel || rel.split('/').includes('..')) continue;
    const dest = path.resolve(dir, rel);
    if (!dest.startsWith(dir + path.sep)) continue;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, f.data);
  }
  const written = fs.readdirSync(dir, { recursive: true }).filter(x => fs.statSync(path.join(dir, x)).isFile());
  const saved = listSkills().find(s => s.id === finalId);
  return { id: finalId, dir, files: written.length, skill: saved || null };
}

/** 一个上传体 → 技能文件：zip 就拆，纯文本就当 SKILL.md */
function skillFilesFromUpload(buf, filename) {
  const filename0 = String(filename || 'SKILL.md');
  if (buf.length > SKILL_TOTAL_LIMIT) throw new Error('文件太大（上限 24 MB）');
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b) {
    const zip = readZip(buf);
    const names = zip.names().filter(n => !n.split('/').includes('__MACOSX'));
    return { files: names.map(n => ({ rel: n, data: zip.read(n) })), name: filename0 };
  }
  const ext = path.extname(filename0).toLowerCase();
  if (!ext || ext === '.md' || ext === '.markdown' || ext === '.txt') {
    // 单文件：本身就成为 SKILL.md，文件名（去掉扩展名）用来定 id
    return { files: [{ rel: 'SKILL.md', data: buf }], name: path.basename(filename0, ext) };
  }
  throw new Error(`不认识的文件类型：${ext}（拖 .md 或 .zip，或者整个文件夹）`);
}



const DEFAULT_SETTINGS = {
  apiKey: '',
  baseUrl: 'https://api.deepseek.com',
  model: 'deepseek-flash',
  thinking: true,
  reasoningEffort: 'high', // low | high | max
  webSearch: false,
  readLink: true,
  // API 的读链接工具读不到时，允许本机补：先 HTTP 抓 HTML，再不行用内嵌 Chromium 渲染
  readLinkLocal: true,
  readLinkMode: 'auto', // auto = 本机预读 + API 工具都可用；api = 只信 API 工具；local = 只本机抓
  safetyLevel: 'off', // off | low | high
  // 人格插件总开关（dims/seed/matrix/presets/bubbles 五件一体；左下角一个按钮；默认 off）
  personaPlugin: false,
  // 人格插件的两个有限档位（不是滑杆）：提示每轮最多几条 / 气泡一条回复最多拆几条
  personaHints: 2,
  personaBubbles: 'normal', // off=不拆 | light<=2 | normal<=3 | many<=5
  autoTitle: true,
  temperature: 1.0,
  systemPrompt: '',
  replyStyle: 'human', // native=原生（不注入）| human=活人感 | custom=只用自己的 systemPrompt
  antiBaGu: true, // 反向提示：把 AI 模板腔（对仗句/首先其次/综上所述/赋能闭环）列出来禁掉
  enabledSkills: [], // 用户手动启用的技能 id（skills/<id>/SKILL.md）
  maxHistoryMessages: 0, // 0 = 不截断
  theme: 'auto',
  language: '中文',
  location: '',
  platform: 'Web',
  ttsVoice: 'stella',
  autoImport: true,
  // 自动路由：对话走 V4 Pro、逻辑思考走 V4.1 Flash、综合（Flash 出大纲 + Pro 润色）走两次
  autoRoute: true,
  routeChatModel: 'deepseek-v4-pro',
  routeThinkModel: 'deepseek-flash',
  routeHybridDraftModel: 'deepseek-flash',
  routeHybridModel: 'deepseek-v4-pro',
  // 混合模式开关（输入框里那个二分树图标）：打开就强制 Flash 起草 + Pro 写正文
  hybridMode: false,
  // 音视频两段式：带视频/音频附件时，Flash 先扒要点（转写+画面），Pro 写正文
  mediaTwoStage: true,
  // 自适应：按这一轮的对话（内容类型 + 对话长度 + 附件）临时调 system 提示词和温度
  adaptiveTurn: true,
  mediaFrames: 6, // 视频抽几帧（0 = 不抽，只转写）
  mediaChunkSec: 110, // ASR 单次最长 120 秒，留点余量
  ffmpegPath: '', // 留空自动找（PATH / D:\ffmpeg-9.0-full_build\bin）
  // ---- 上下文管理（自动压缩 / 向量检索 / 时间衰减）
  ...CTX_DEFAULTS,
  // ---- 日历：要不要把当天/接下来的日程塞进上下文
  calendarInContext: true,
  calendarDays: 3, // 往后看几天
  // ---- QQ 通道（OneBot 11 HTTP，和 dsh-qq-bridge 用同一个后端）
  qqMode: 'off', // off | send（只发） | both（收 + 回）
  qqBaseUrl: 'http://127.0.0.1:3000',
  qqToken: '',
  qqUid: '', // 私聊 QQ 号
  qqGroup: '', // 群号（填了就往群里发）
  qqPollMs: 2000,   // 事件通道断了才靠它兜底，所以贴着下限跑
  qqConvId: '', // 收进来的消息接到哪个会话；空 = 自动建一个「QQ」
  qqCallName: '对方',
  qqStyle: true, // QQ 回话按真人语料那套口径说（关掉就只剩通用的活人感提示）
  qqNapCatDir: '', // Shell 目录在哪；空 = 跟 napcatShell 走（<LOCALAPPDATA>\\DeepSeekLocal\\napcat\\shell）
  // 隔离实例（C++ 宿主）：自己的 Shell 副本 + 自己的 QQ 号 + 自己的端口，跟 DSH 的 echo 实例互不相干
  napcatShell: '', // 空 = 用 DSL 自带的那份 <LOCALAPPDATA>\\DeepSeekLocal\\napcat\\shell
  napcatLogin: '', // QQ 的 --user-data-dir；空 = 宿主默认用 <exeDir>\\login
  napcatHost: '', // 宿主 exe；空 = 自动找 <LOCALAPPDATA>\\DeepSeekLocal\\napcat\\host\\DSLNapCatHost.exe
  napcatStatusPath: '', // 宿主状态文件；空 = 宿主默认（<exeDir>\\state\\host-status.json），沙盒演练时指到别处
  napcatHttpPort: 3200,
  napcatWsPort: 3201,
  napcatWebuiPort: 6209,
  napcatAutoHeal: true, // 90 秒一轮自检：缺 OneBot 配置就补、登录态坏了就重置并提示重扫
  // ---- 事件：从对话里认出「将来会发生的事」，到点前主动发一条（本体在 events.mjs）
  eventsEnabled: true, // 总开关
  eventsAutoScan: true, // 每轮 QQ 对话结束后顺手抽一次
  eventsLeadMin: 10, // 提前几分钟提醒
  eventsQuietMin: 10, // 人安静这么多分钟之后才提醒（正在聊天时不插嘴）
  eventsSearch: true, // 允许联网查事件时间表（只查关键词，不发对话原文）
  diaryEnabled: true, // 日程表 + 日志：没人说话时自己写一份给模型看的（data/model）
  diaryIdleMin: 30, // 安静多少分钟后才允许写（太短会跟实时回复抢算力）
  diaryEngine: 'api', // 日程/日志由谁写：api = 走 API 端的模型（稳），local = 本机 gguf（不花钱但 1.5B 写不稳）
  // ---- 推送：允许应用主动往 QQ 推消息（一道权限门，关掉后推送接口一律 403）
  pushEnabled: true,
  pushUid: '', // 推给谁；空 = 回落到 qqUid
  // ---- 群聊自学习：按语境/人物/时间学一团人怎么说话（数据只留在本机 data/qq-learn）
  learnAuto: true, // 后台每 10 分钟抽一批群消息
  learnInject: false, // 打开后，绑了群号的会话会带上这个群的说话画像
  learnGroups: [], // 要学的群号；空 = 已存过的全部
  learnGroupMeta: {}, // { gid: { name, members } }
  learnN: 6, // 情绪突变看的后续条数
  learnPages: 2, // 每轮翻几页历史
  learnLastSettledWeek: '', // 上次跨周结算的周
  // ---- 用户对话学习：从「我自己说过的话」里量说话样子（网页打的字 + QQ 发来的消息）
  meInject: false, // 打开后，每条请求会带上「对方平时怎么说话」的画像
  meMax: 400, // 画像注入的字数上限
  ctxPreset: '', // 全局用哪套记忆预设（lean/std/long/deep，'' = 不套预设、用下面的单项设置）
  selfTune: true, // 打开后，模型可以在回答里带一个调整块，自己改温度/说话口径（可撤回）
};

// ---------------------------------------------------------------- 小工具

/** 老版本里存过的模型名 → 现在的名字（deepseek-chat/reasoner 已下线） */
const LEGACY_MODELS = {
  'deepseek-chat': 'deepseek-flash',
  'deepseek-reasoner': 'deepseek-flash',
  'deepseek-v4-flash-vision-exp': 'deepseek-flash',
};

function normalizeModel(id) {
  const m = String(id || '').trim();
  if (m === 'auto') return 'auto'; // 自动路由：每次发消息前按内容挑模型
  if (LEGACY_MODELS[m]) return LEGACY_MODELS[m];
  return MODELS.some(x => x.id === m) ? m : 'deepseek-flash';
}

/** 模型 id → 给人看的名字（日志和提示里用） */
function modelLabel(id) {
  const m = MODELS.find(x => x.id === id);
  return m ? m.label : String(id || '');
}

const now = () => Date.now();

/** 数字夹取：坏值回落到默认值 */
function clampNum(v, lo, hi, dflt) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
}

// ---------------------------------------------------------------- 每个会话的上下文参数
// conv.ctx 只存「这个会话自己改过的」键，其余跟随全局 settings。
const CTX_BUDGET_MAX = 1000000; // deepseek-flash 的窗口是 1M，允许顶到窗口
// 惊讶度闸门：新便条相对旧便条的「新内容占比」低于这个值就判定为没学到东西，保留旧便条
const MEMORY_NOVELTY_MIN = 0.12;
const CTX_OVERRIDE_NUMS = {
  ctxBudget: [4000, CTX_BUDGET_MAX, CTX_DEFAULTS.ctxBudget],
  ctxHotRatio: [0.2, 0.95, CTX_DEFAULTS.ctxHotRatio],
  ctxMinCompress: [200, 100000, CTX_DEFAULTS.ctxMinCompress],
  ctxTopK: [0, 20, CTX_DEFAULTS.ctxTopK],
  ctxHalfLifeDays: [0.5, 3650, CTX_DEFAULTS.ctxHalfLifeDays],
  ctxTrimChars: [60, 8000, CTX_DEFAULTS.ctxTrimChars],
  ctxRagMinScore: [0, 1, CTX_DEFAULTS.ctxRagMinScore],
  ctxStepRatio: [0.1, 0.9, CTX_DEFAULTS.ctxStepRatio],
  ctxForgetRatio: [0.2, 0.95, CTX_DEFAULTS.ctxForgetRatio],
  ctxActivateScore: [0, 1, CTX_DEFAULTS.ctxActivateScore],
};
const CTX_OVERRIDE_BOOLS = ['ctxCompress', 'ctxRag', 'ctxArchive', 'ctxProgressive'];

/** 把 conv.ctx 里认识、合法的键留下（null/'' 表示删掉这条覆盖，回到全局） */
function normalizeCtxOverrides(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, v] of Object.entries(raw)) {
    if (v === null || v === undefined || v === '') continue;
    if (k in CTX_OVERRIDE_NUMS) {
      const [lo, hi, dflt] = CTX_OVERRIDE_NUMS[k];
      const n = Number(v);
      if (Number.isFinite(n)) out[k] = Math.min(hi, Math.max(lo, k === 'ctxBudget' || k === 'ctxTopK' || k === 'ctxMinCompress' || k === 'ctxTrimChars' ? Math.floor(n) : n));
      else if (v === true) out[k] = dflt;
    } else if (CTX_OVERRIDE_BOOLS.includes(k)) {
      out[k] = v === true || v === 'true' || v === 1 || v === '1';
    } else if (k === 'ctxSummarizer') {
      if (['auto', 'local', 'api'].includes(v)) out[k] = v;
    }
  }
  return out;
}

// 记忆预设：一整套上下文参数打包，会话/全局只记「用哪个预设」（记 id 不记数字），
// 所以以后改预设的定义，所有跟着它的会话下一次请求就自动同步了 —— 不用一个个去改。
const CTX_PRESETS = [
  {
    id: 'lean',
    name: '轻量',
    desc: '省 token、看得近：64k 预算、只召 2 条、不检索旧片段',
    ctx: { ctxBudget: 64000, ctxHotRatio: 0.5, ctxTopK: 2, ctxHalfLifeDays: 14, ctxCompress: true, ctxRag: false, ctxArchive: false },
  },
  {
    id: 'std',
    name: '标准',
    desc: '日常够用：128k 预算、召 4 条、开检索',
    ctx: { ctxBudget: 128000, ctxHotRatio: 0.45, ctxTopK: 4, ctxHalfLifeDays: 30, ctxCompress: true, ctxRag: true, ctxArchive: false },
  },
  {
    id: 'long',
    name: '长对话',
    desc: '上下文给足：256k 预算、召 6 条、原文归档',
    ctx: { ctxBudget: 256000, ctxHotRatio: 0.35, ctxTopK: 6, ctxHalfLifeDays: 30, ctxCompress: true, ctxRag: true, ctxArchive: true },
  },
  {
    id: 'deep',
    name: '深记忆',
    desc: '尽量别忘：512k 预算、召 8 条、半衰期 90 天、原文归档',
    ctx: { ctxBudget: 512000, ctxHotRatio: 0.3, ctxTopK: 8, ctxHalfLifeDays: 90, ctxCompress: true, ctxRag: true, ctxArchive: true },
  },
];
const CTX_PRESET_IDS = new Set(CTX_PRESETS.map((p) => p.id));
function ctxPresetOf(id) {
  return CTX_PRESETS.find((p) => p.id === id) || null;
}

function ctxOverridesOf(conv) {
  return normalizeCtxOverrides(conv && conv.ctx);
}

/**
 * 生效参数 = 全局 settings ← 全局预设 ← 会话预设 ← 会话手动覆盖（后者压前者）。
 * 预设只存 id：改预设定义，所有跟它的会话自动跟着变。
 */
function ctxSettingsFor(conv, settings) {
  const out = { ...settings };
  const gp = ctxPresetOf(settings && settings.ctxPreset);
  if (gp) Object.assign(out, gp.ctx);
  const cp = ctxPresetOf(conv && conv.ctxPreset);
  if (cp) Object.assign(out, cp.ctx);
  const ov = ctxOverridesOf(conv);
  if (Object.keys(ov).length) Object.assign(out, ov);
  return out;
}

const uid = (prefix = 'm') => prefix + '_' + crypto.randomBytes(9).toString('base64url');
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* Windows 上「写临时文件再改名」这一步会被杀软、搜索索引器或别的进程的短暂读锁挡住，
 * 直接 rename 就报 EPERM（2026-11-29 20:53 真实撞过一次，会话文件整个写不进去）。
 * 所以改名统一走这里：失败先退避重试，还不行退化成 copy+unlink，别让一次锁就把整次保存丢掉。 */
async function fsRenameRetry(from, to, { tries = 6, wait = 15 } = {}) {
  let delay = wait;
  for (let i = 1; i <= tries; i++) {
    try {
      await fsp.rename(from, to);
      return true;
    } catch (e) {
      const code = e && e.code;
      if (i === tries) {
        if (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') {
          await fsp.copyFile(from, to);
          await fsp.unlink(from).catch(() => {});
          return true;
        }
        throw e;
      }
      await sleep(delay);
      delay = Math.min(delay * 2, 300);
    }
  }
  return false;
}

async function ensureDirs() {
  await fsp.mkdir(CONV_DIR, { recursive: true });
  await fsp.mkdir(UPLOAD_DIR, { recursive: true });
  await fsp.mkdir(MEDIA_DIR, { recursive: true });
  await fsp.mkdir(path.join(DATA, 'archive'), { recursive: true });
}

async function readJsonFile(file, fallback) {
  try {
    return JSON.parse(await fsp.readFile(file, 'utf8'));
  } catch {
    return fallback;
  }
}

async function writeJsonFile(file, obj) {
  // 目录可能被用户手动删掉（比如「清理数据」），写之前先补回来，避免 ENOENT
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(obj, null, 0));
  await fsRenameRetry(tmp, file);
}

/* ---------------------------------------------------------------- 事件记录
 * 「事件管理器」的底：一条事件 = 什么时候、谁、什么事、多严重。
 * 落盘 data/events.jsonl（一行一条，追加写），内存里留最近 3000 条给页面读，
 * 免得每次打开页面都把整个文件扫一遍。
 *   GET    /api/events?limit=&kind=&level=&q=  读
 *   POST   /api/events                         记一条（kind/level/title/detail）
 *   DELETE /api/events                         清空（旧文件挪成 events.jsonl.1）
 */
const EVENT_FILE = path.join(DATA, 'events.jsonl');
const EVENTS = [];
const EVENT_MAX = 3000;
let evSeq = 0;

async function evLoadRecent() {
  try {
    const txt = await fsp.readFile(EVENT_FILE, 'utf8');
    const lines = txt.split('\n').filter(Boolean).slice(-EVENT_MAX);
    EVENTS.length = 0;
    for (const line of lines) {
      try {
        const one = JSON.parse(line);
        if (one && one.at) EVENTS.push(one);
      } catch { /* 半行/坏行跳过，不能因为一行坏了整个页面空白 */ }
    }
  } catch { /* 文件还没生出来是正常的，第一次写的时候会 mkdir */ }
  return EVENTS.length;
}

const evReady = evLoadRecent();

/** 记一条事件。level: info / ok / warn / error */
async function evLog(kind, level, title, detail) {
  const one = {
    id: Date.now().toString(36) + '-' + (++evSeq).toString(36),
    at: new Date().toISOString(),
    kind: String(kind || 'app'),
    level: String(level || 'info'),
    title: String(title || '').slice(0, 300),
  };
  if (detail !== undefined && detail !== null && detail !== '') {
    one.detail = (typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 2000);
  }
  EVENTS.push(one);
  if (EVENTS.length > EVENT_MAX) EVENTS.splice(0, EVENTS.length - EVENT_MAX);
  try {
    await fsp.mkdir(DATA, { recursive: true });
    await fsp.appendFile(EVENT_FILE, JSON.stringify(one) + '\n');
  } catch { /* 落盘失败不能影响主流程 */ }
  return one;
}

// ---- 会话里 AI 自己标注的事件：模型写 [[事件|警告|标题]]（级别可省），落盘前抽出来记一条，正文里抹掉
const AI_EVENT_RE = /\[\[事件\s*[|｜:：]\s*([^\[\]\n]{1,200})\]\]/g;
const AI_EVENT_LEVELS = new Map([
  ['信息', 'info'], ['提示', 'info'], ['info', 'info'],
  ['成功', 'ok'], ['完成', 'ok'], ['ok', 'ok'],
  ['警告', 'warn'], ['注意', 'warn'], ['warn', 'warn'],
  ['错误', 'error'], ['失败', 'error'], ['error', 'error'],
]);
function parseAiEventTag(inner) {
  const s = String(inner || '').trim();
  const m = /^([^|｜]{1,8})[|｜](.+)$/.exec(s);
  if (m) {
    const lv = AI_EVENT_LEVELS.get(m[1].trim().toLowerCase());
    if (lv) return { level: lv, title: m[2].trim() };
  }
  return { level: 'info', title: s };
}
/** 把正文里的 [[事件…]] 抽出来写进事件记录，返回抹掉标记后的正文 */
function harvestAiEvents(text, meta = {}) {
  const src = String(text || '');
  if (!src || src.indexOf('[[事件') < 0) return src;
  const found = [];
  const cleaned = src.replace(AI_EVENT_RE, (all, inner) => {
    const p = parseAiEventTag(inner);
    if (p.title) found.push(p);
    return '';
  });
  if (!found.length) return src;
  const where = { conv: meta.conv || '', convTitle: meta.convTitle || '' };
  for (const p of found) evLog('ai', p.level, p.title, where).catch(() => {});
  return cleaned.replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
}
const AI_EVENT_HINT = '要记一条事件，就在回复里写 [[事件|级别|一句话]]（级别用 信息/成功/警告/错误），系统会把它抽进事件记录、并从正文里抹掉。没有值得记的就别写。';

// 同一个会话的写操作串行化，避免并发写坏文件
const locks = new Map();
function withLock(key, fn) {
  const prev = locks.get(key) || Promise.resolve();
  const next = prev.then(fn, fn);
  // 注意：这里存进去的是 next.catch(...) 这个新 promise，不是 next。
  // 所以清锁时必须比同一个对象，否则 locks 里那条记录永远删不掉，
  // locks.has(`chat:${id}`) 会一直为真——后台压缩就每轮都「还有人在对话」静默跳过。
  const guard = next.catch(() => {});
  locks.set(key, guard);
  next.finally(() => {
    if (locks.get(key) === guard) locks.delete(key);
  });
  return next;
}

/** 把用户填的 baseUrl 归一成根地址（去掉 /v1、/beta 之类后缀） */
function apiBase(baseUrl) {
  return String(baseUrl || DEFAULT_SETTINGS.baseUrl)
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/(v1|beta|chat|completions)$/i, '');
}

function apiEndpoints(baseUrl) {
  const root = apiBase(baseUrl);
  return {
    root,
    models: `${root}/models`,
    chat: `${root}/chat/completions`,
    betaChat: `${root}/beta/chat/completions`,
    files: `${root}/files`,
    asr: `${root}/v1/tools/asr`,
    tts: `${root}/v1/tools/tts`,
  };
}

function cleanText(s) {
  return String(s || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_>#~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function autoTitle(content) {
  const t = cleanText(content).split('\n')[0] || '新对话';
  return t.length > 28 ? t.slice(0, 28) + '…' : t;
}

function maskKey(key) {
  if (!key) return '';
  const k = String(key).trim();
  if (k.length <= 10) return '****';
  return `${k.slice(0, 5)}…${k.slice(-4)}`;
}

const WEEKDAY_ZH = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
const WEEKDAY_EN = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** latest_reminder 的 content：<date>,<weekday>,<location>,<platform>,<language> */
function latestReminderContent(settings) {
  const d = new Date();
  const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const lang = String(settings.language || '中文');
  const zhWeeks = { 中文: WEEKDAY_ZH, 中文繁體: WEEKDAY_ZH };
  const weekday = (zhWeeks[lang] || WEEKDAY_EN)[d.getDay()];
  const location = String(settings.location || '').replace(/[\r\n]/g, ' ').trim();
  const platform = settings.platform === 'App' ? 'App' : 'Web';
  return [date, weekday, location, platform, lang].join(',');
}

// ---------------------------------------------------------------- 存储

async function loadSettings() {
  const s = await readJsonFile(SETTINGS_FILE, {});
  const merged = { ...DEFAULT_SETTINGS, ...s };
  merged.model = normalizeModel(merged.model);
  return merged;
}

async function saveSettings(patch) {
  const cur = await loadSettings();
  const next = { ...cur };
  for (const [k, v] of Object.entries(patch || {})) {
    if (!(k in DEFAULT_SETTINGS)) continue;
    if (k === 'personaPlugin') { next[k] = v === true || v === 'true' || v === 1; continue; } if (k === 'personaHints') { next[k] = Math.max(0, Math.min(3, Math.floor(Number(v) || 0))); continue; } if (k === 'personaBubbles') { next[k] = ['off', 'light', 'normal', 'many'].includes(String(v)) ? String(v) : 'normal'; continue; }
    if (k === 'eventsEnabled' || k === 'eventsAutoScan' || k === 'eventsSearch') { next[k] = !!v; continue; }
    if (k === 'eventsLeadMin') { next[k] = Math.max(0, Math.min(1440, Math.floor(Number(v) || 0))); continue; }
    if (k === 'eventsQuietMin') { next[k] = Math.max(0, Math.min(1440, Math.floor(Number(v) || 0))); continue; }
    if (k === 'diaryEnabled') { next[k] = !!v; continue; }
    if (k === 'diaryIdleMin') { next[k] = Math.max(5, Math.min(1440, Math.floor(Number(v) || 0))); continue; }
    if (k === 'diaryEngine') { next[k] = String(v) === 'local' ? 'local' : 'api'; continue; }
    if (k === 'apiKey') next.apiKey = String(v || '').trim();
    else if (k === 'baseUrl') next.baseUrl = String(v || '').trim() || DEFAULT_SETTINGS.baseUrl;
    else if (k === 'temperature') next.temperature = Math.min(2, Math.max(0, Number(v) || 0));
    else if (k === 'maxHistoryMessages') next.maxHistoryMessages = Math.max(0, Math.floor(Number(v) || 0));
    else if (k === 'mediaFrames') next.mediaFrames = Math.max(0, Math.min(12, Math.floor(Number(v) || 0)));
    else if (k === 'mediaChunkSec') next.mediaChunkSec = Math.max(20, Math.min(115, Math.floor(Number(v) || 110)));
    else if (k === 'reasoningEffort') next.reasoningEffort = ['low', 'high', 'max'].includes(v) ? v : 'high';
    else if (k === 'ctxBudget') next.ctxBudget = Math.max(4000, Math.min(CTX_BUDGET_MAX, Math.floor(Number(v) || CTX_DEFAULTS.ctxBudget)));
    else if (k === 'ctxHotRatio') next.ctxHotRatio = Math.max(0.2, Math.min(0.95, Number(v) || CTX_DEFAULTS.ctxHotRatio));
    else if (k === 'ctxMinCompress') next.ctxMinCompress = Math.max(200, Math.min(100000, Math.floor(Number(v) || CTX_DEFAULTS.ctxMinCompress)));
    else if (k === 'ctxTopK') next.ctxTopK = Math.max(0, Math.min(20, Math.floor(Number(v) || 0)));
    else if (k === 'ctxHalfLifeDays') next.ctxHalfLifeDays = Math.max(0.5, Math.min(3650, Number(v) || CTX_DEFAULTS.ctxHalfLifeDays));
    else if (k === 'ctxTrimChars') next.ctxTrimChars = Math.max(60, Math.min(8000, Math.floor(Number(v) || CTX_DEFAULTS.ctxTrimChars)));
    else if (k === 'ctxRagMinScore') next.ctxRagMinScore = Math.max(0, Math.min(1, Number(v) || 0));
    else if (k === 'ctxSummarizer') next.ctxSummarizer = ['auto', 'local', 'api'].includes(v) ? v : 'auto';
    else if (k === 'readLinkMode') next.readLinkMode = ['auto', 'api', 'local'].includes(v) ? v : 'auto';
    else if (k === 'ctxLocalModel') next.ctxLocalModel = String(v || '').trim().slice(0, 120);
    else if (k === 'ctxEmbedModel') {
      const s = String(v || '').trim().slice(0, 120);
      next.ctxEmbedModel = s === '' ? 'off' : s;
    }
    else if (k === 'ctxStepRatio') next.ctxStepRatio = Math.max(0.1, Math.min(0.9, Number(v) || CTX_DEFAULTS.ctxStepRatio));
    else if (k === 'ctxForgetRatio') next.ctxForgetRatio = Math.max(0.2, Math.min(0.95, Number(v) || CTX_DEFAULTS.ctxForgetRatio));
    else if (k === 'ctxActivateScore') {
      const n = Number(v);
      next.ctxActivateScore = Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : CTX_DEFAULTS.ctxActivateScore;
    }
    else if (k === 'routeChatModel' || k === 'routeThinkModel' || k === 'routeHybridDraftModel' || k === 'routeHybridModel') {
      const id = String(v || '').trim();
      next[k] = MODELS.some(m => m.id === id) ? id : DEFAULT_SETTINGS[k];
    }
    else if (k === 'qqMode') next.qqMode = ['off', 'send', 'both'].includes(v) ? v : 'off';
    else if (k === 'qqBaseUrl') next.qqBaseUrl = String(v || '').trim().slice(0, 200) || DEFAULT_SETTINGS.qqBaseUrl;
    else if (k === 'qqToken') next.qqToken = String(v || '').trim().slice(0, 200);
    else if (k === 'qqUid') next.qqUid = String(v || '').replace(/[^\d]/g, '').slice(0, 20);
    else if (k === 'qqGroup') next.qqGroup = String(v || '').replace(/[^\d]/g, '').slice(0, 20);
    else if (k === 'qqConvId') next.qqConvId = String(v || '').trim().slice(0, 60);
    else if (k === 'qqCallName') next.qqCallName = String(v || '').trim().slice(0, 20) || '对方';
    else if (k === 'qqStyle') next.qqStyle = v !== false;
    else if (k === 'qqPollMs') next.qqPollMs = Math.max(2000, Math.min(60000, Math.floor(Number(v) || 5000)));
    else if (k === 'qqNapCatDir') next.qqNapCatDir = String(v || '').trim().slice(0, 240) || DEFAULT_SETTINGS.qqNapCatDir;
    else if (k === 'napcatShell') next.napcatShell = String(v || '').trim().slice(0, 240) || DEFAULT_SETTINGS.napcatShell;
    else if (k === 'napcatLogin') next.napcatLogin = String(v || '').trim().slice(0, 240);
    else if (k === 'napcatHost') next.napcatHost = String(v || '').trim().slice(0, 240);
    else if (k === 'napcatStatusPath') next.napcatStatusPath = String(v || '').trim().slice(0, 240);
    else if (k === 'napcatHttpPort') next.napcatHttpPort = Math.max(1, Math.min(65535, Math.floor(Number(v) || 3200)));
    else if (k === 'napcatWsPort') next.napcatWsPort = Math.max(1, Math.min(65535, Math.floor(Number(v) || 3201)));
    else if (k === 'napcatWebuiPort') next.napcatWebuiPort = Math.max(1, Math.min(65535, Math.floor(Number(v) || 6209)));
    else if (k === 'pushUid') next.pushUid = String(v || '').replace(/[^\d]/g, '').slice(0, 20);
    else if (k === 'pushEnabled') next.pushEnabled = v !== false;
    else if (k === 'napcatAutoHeal') next.napcatAutoHeal = v !== false;
    else if (k === 'calendarDays') next.calendarDays = Math.max(1, Math.min(30, Math.floor(Number(v) || 3)));
    else if (k === 'safetyLevel') next.safetyLevel = ['off', 'low', 'high'].includes(v) ? v : 'off';
    else if (k === 'ttsVoice') next.ttsVoice = v === 'tide' ? 'tide' : 'stella';
    else if (k === 'language') next.language = LANGUAGES.includes(v) ? v : '中文';
    else if (k === 'replyStyle') next.replyStyle = ['native', 'human', 'custom'].includes(v) ? v : 'human';
    else if (k === 'antiBaGu') next.antiBaGu = v !== false;
    else if (k === 'enabledSkills') {
      const ids = new Set(listSkills().map(s => s.id));
      const arr = Array.isArray(v) ? v : [];
      next.enabledSkills = [...new Set(arr.map(x => String(x || '').trim()).filter(x => ids.has(x)))];
    }
    else if (k === 'learnGroups') {
      const arr = Array.isArray(v) ? v : [];
      next.learnGroups = [...new Set(arr.map(x => String(x || '').replace(/[^0-9A-Za-z_-]/g, '')).filter(Boolean))].slice(0, 50);
    }
    else if (k === 'learnGroupMeta') {
      const src = v && typeof v === 'object' ? v : {};
      const out = {};
      for (const [gid, meta] of Object.entries(src)) {
        const g = String(gid || '').replace(/[^0-9A-Za-z_-]/g, '');
        if (!g) continue;
        out[g] = {
          name: String((meta && meta.name) || '').slice(0, 80),
          members: meta && meta.members != null ? Math.max(0, Math.floor(Number(meta.members) || 0)) : null,
        };
        if (Object.keys(out).length >= 200) break;
      }
      next.learnGroupMeta = out;
    }
    else if (k === 'learnN') next.learnN = Math.max(1, Math.min(30, Math.floor(Number(v) || 6)));
    else if (k === 'learnPages') next.learnPages = Math.max(1, Math.min(20, Math.floor(Number(v) || 2)));
    else if (k === 'learnLastSettledWeek') next.learnLastSettledWeek = String(v || '').slice(0, 20);
    else if (k === 'meInject') next.meInject = v === true;
    else if (k === 'meMax') next.meMax = Math.max(100, Math.min(2000, Math.floor(Number(v) || 400)));
    else if (k === 'ctxPreset') next.ctxPreset = CTX_PRESET_IDS.has(String(v || '')) ? String(v) : '';
    else if (k === 'selfTune') next.selfTune = v !== false;
    else if (typeof v === 'boolean') next[k] = v;
    else next[k] = v;
  }
  // 谁改了设置都记一笔（只记字段名与 Key 长度，绝不含 Key 内容）——
  // 免得再出现「Key 存了又被重置」时只能靠猜。日志：data/settings-audit.log
  try {
    const changed = Object.keys(patch || {}).filter(k => k in DEFAULT_SETTINGS);
    const keyNote = changed.includes('apiKey')
      ? (next.apiKey ? `apiKey=写入(${next.apiKey.length}字符)` : 'apiKey=清空')
      : 'apiKey=未动';
    await fs.promises.appendFile(
      path.join(DATA, 'settings-audit.log'),
      `${new Date().toISOString()} pid=${process.pid} ${keyNote} 字段=${changed.join(',') || '(无)'}\n`,
    );
  } catch {}
  await writeJsonFile(SETTINGS_FILE, next);
  return next;
}

async function loadIndex() {
  const idx = await readJsonFile(INDEX_FILE, []);
  return Array.isArray(idx) ? idx : [];
}

async function saveIndex(list) {
  await withLock('__index__', () => writeJsonFile(INDEX_FILE, list));
}

// ---------------------------------------------------------------- 日历
async function loadCalendar() {
  const d = await readJsonFile(CALENDAR_FILE, { events: [] });
  const events = Array.isArray(d?.events) ? d.events.filter(e => e && typeof e === 'object' && e.date) : [];
  return { events, updatedAt: Number(d?.updatedAt) || 0 };
}

async function saveCalendar(store) {
  store.updatedAt = now();
  await withLock('__calendar__', () => writeJsonFile(CALENDAR_FILE, { events: store.events, updatedAt: store.updatedAt }));
}

const calId = () => 'cal_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

/** 日历状态（前端面板直接用） */
async function calendarState(today = calDateStr()) {
  const store = await loadCalendar();
  return {
    today,
    now: calTimeStr(),
    weekday: new Date().getDay(),
    events: sortEvents(store.events),
    todayEvents: eventsOn(store.events, today),
    restOfDay: restOfDay(store.events),
    upcoming: upcoming(store.events, today, 7),
    updatedAt: store.updatedAt,
  };
}

// ---------------------------------------------------------------- QQ 通道（OneBot 11）
const qqState = {
  startedAt: 0,
  lastPollAt: 0,
  lastPollMs: 0,
  lastError: '',
  info: null,      // { ok, uid, nick }
  seen: [],        // 已转进来的 message_id
  recent: [],      // 最近收发记录（前端展示）
  timer: null,
  busy: false,
  sent: 0,
  received: 0,
};

// ---- 谁是 QQ 的主人 ---------------------------------------------------------
// 同一台机器上可能同时跑着两份客户端（启动器那份 + 源码 node server.mjs 那份）。
// 两个进程各开一路 HTTP 轮询同一个 NapCat，就会一条消息回两次、而且腔调不一样。
// 这里用「独占绑一个本地端口」当互斥：绑上的是主人，绑不上的只读不回。
// 2026-11-30 实测就这么撞过：8787 的客户端和 8899 的源码实例同时回同一个人。
const qqOwner = { port: 39721, srv: null, why: '' };

function qqAcquireOwner(port = qqOwner.port) {
  return new Promise(resolve => {
    const srv = net.createServer(sock => sock.destroy());
    let settled = false;
    srv.once('error', e => {
      if (settled) return;
      settled = true;
      try { srv.close(); } catch {}
      const busy = e && e.code === 'EADDRINUSE';
      resolve({ ok: false, why: busy ? `另一个实例已经占着 QQ（锁端口 ${port}）` : String((e && e.message) || e) });
    });
    srv.listen(port, '127.0.0.1', () => {
      if (settled) return;
      settled = true;
      resolve({ ok: true, srv });
    });
  });
}

// QQ 回话的排版：长回答拆成一串短句、一句一行，句末不留句号（照他平时的说话习惯）。
// 只动标点和分行，不改内容；切太碎就靠 maxLines 兜住。
// 把回答拆成一条一条短消息。分段由模型自己按语义决定（它写的时候就用空行分段），
// 这里只做兜底：段落太长（>60 字）才按句末标点再断，段尾的句号、分号、逗号去掉。
function qqSemanticParts(text, { maxParts = 8, paraMax = 60, lineMax = 40 } = {}) {
  const raw = String(text || '').replace(/\r/g, '').trim();
  if (!raw) return [];
  const clean = s => s.replace(/[。；;，,、\s]+$/, '').trim();
  const chunks = raw.split(/\n\s*\n/).map(s => s.replace(/\n+/g, ' ').trim()).filter(Boolean);
  const parts = [];
  for (const chunk of chunks) {
    if (chunk.length <= paraMax) { parts.push(clean(chunk)); continue; }
    // 太长的段落：按句末标点断，两句拼一条，别切成一字一句
    const sentences = chunk.split(/(?<=[。！？!?；;…~～])/).map(s => s.trim()).filter(Boolean);
    let buf = '';
    for (const s of sentences) {
      const t = s.replace(/^[。，,、；;]+/, '').trim();
      if (!t) continue;
      if (!buf) { buf = t; continue; }
      if ((buf + t).length <= lineMax) { buf = buf.replace(/[。；;]$/, '') + t; } else { parts.push(clean(buf)); buf = t; }
    }
    if (buf) parts.push(clean(buf));
  }
  return parts.filter(Boolean).slice(0, maxParts);
}

// 一条消息里用换行分句（推送、样张用这个）
function qqShortLines(text, opts = {}) {
  return qqSemanticParts(text, opts).join('\n');
}

function qqRemember(entry) {
  qqState.recent.push({ at: now(), ...entry });
  if (qqState.recent.length > 60) qqState.recent.splice(0, qqState.recent.length - 60);
}

// 已读清单要落盘：只放内存的话，每次重启都把最近 20 条当新的，会一口气补发一堆回答
const QQ_SEEN_FILE = path.join(DATA, 'qq-seen.json');
let qqSeenLoaded = false;
async function loadQqSeen() {
  try {
    const raw = JSON.parse(await fsp.readFile(QQ_SEEN_FILE, 'utf8'));
    const ids = Array.isArray(raw) ? raw : (Array.isArray(raw.ids) ? raw.ids : []);
    const keep = ids.map(x => String(x)).filter(Boolean);
    if (keep.length) qqState.seen = keep.slice(-300);
  } catch { /* 没有文件就是第一次跑 */ }
  return qqState.seen;
}
async function saveQqSeen() {
  try {
    const ids = qqState.seen.slice(-300);
    await fsp.mkdir(DATA, { recursive: true });
    await fsp.writeFile(QQ_SEEN_FILE, JSON.stringify({ at: now(), ids }, null, 0), 'utf8');
  } catch { /* 存不下就算了，别把轮询搞崩 */ }
}

// QQ 通道用哪个后端：默认用「隔离实例」（自己那份 delta、端口 napcatHttpPort），
// 而不是 DSH 那个 echo 的 3000 —— 不然两边抢同一个实例。设置里 qqUseIsoInstance=false 可退回 qqBaseUrl。
function effQqConfig(settings = {}) {
  const base = qqConfig(settings);
  const shell = napcatShellRoot(settings);
  if (!existsSync(shell) || settings.qqUseIsoInstance === false) return base;
  // 用户/测试显式配过 qqBaseUrl（跟默认值不同）就以他为准：不然测试打假后端、
  // 或者有人故意接别的 OneBot，都会被这里强行改回隔离实例。
  const explicit = String(settings.qqBaseUrl || '').trim();
  const dflt = String(DEFAULT_SETTINGS.qqBaseUrl || '').trim();
  if (explicit && explicit !== dflt) return base;
  const port = Number(settings.napcatHttpPort) || 3200;
  return { ...base, baseUrl: `http://127.0.0.1:${port}` };
}

// 检索索引：BM25 词面 + 哈希向量双路。
// 词面负责关键词/路径/报错原文（实测中文短查询纯向量 recall@1 只有 13%、词面 79%），
// 向量只在词面打平时兜底；片段正文只存前 320 字，供算 IDF 和出预览，不存整段。
const vectorIndex = createVectorIndex({
  dataDir: DATA,
  listConversations: async () => {
    const idx = await loadIndex();
    return idx.map((e) => ({ id: e && e.id, title: e && e.title }));
  },
  loadConversation: (id) => loadConversation(String(id)),
  chunkMessages,
});

// 检索索引是懒建的：启动后后台建一次，之后每 5 分钟增量刷一次（只重算改过的会话）。
// 首建 3-4 秒，是同步 CPU 活 —— 放在 listen 之后、且只在空闲时才建，别和首条消息抢。
let vectorBuiltAt = 0;
let vectorBuilding = false;
async function vectorRefresh({ force = false } = {}) {
  if (vectorBuilding) return null;
  vectorBuilding = true;
  const t0 = Date.now();
  try {
    const r = await vectorIndex.refresh({ force });
    vectorBuiltAt = Date.now();
    log(`检索索引：${r.entries} 片段 / ${r.conversations} 会话 · 建库 ${Date.now() - t0}ms`);
    // 预热：矩阵和倒排是第一次搜索时才解出来的（17MB 索引解压约 600ms），
    // 不预热的话重启后第一个搜索的人要替所有人付这笔钱。
    vectorIndex.search('预热').catch(() => {});
    return r;
  } catch (e) {
    log('检索索引建库失败（不影响对话）：', e.message);
    return null;
  } finally {
    vectorBuilding = false;
  }
}

function startVectorLoop() {
  const tick = () => {
    vectorRefresh().catch(() => {});
  };
  setTimeout(tick, 8000).unref();
  const timer = setInterval(tick, 5 * 60 * 1000);
  timer.unref();
  return () => clearInterval(timer);
}

// 把向量库的片段命中翻译成前端认识的形状（要 conversationId/messageId/role/snippet）。
async function vectorSearchHits(q, limit = 40) {
  const r = await vectorIndex.search(q, { topK: limit });
  const convCache = new Map();
  const out = [];
  for (const h of r.hits) {
    let conv = convCache.get(h.conversationId);
    if (conv === undefined) {
      try {
        conv = await loadConversation(h.conversationId);
      } catch {
        conv = null;
      }
      convCache.set(h.conversationId, conv);
    }
    if (!conv || !Array.isArray(conv.messages)) continue;
    const i = Math.min(Math.max(0, h.from | 0), conv.messages.length - 1);
    if (i < 0) continue;
    const m = conv.messages[i];
    out.push({
      conversationId: h.conversationId,
      title: h.title || conv.title,
      messageId: m.id,
      role: m.role,
      index: i,
      snippet: String(h.snippet || '').slice(0, 220),
      date: m.createdAt || conv.updatedAt,
      score: h.score,
      coverage: h.coverage,
    });
  }
  return { hits: out, ms: r.ms, scanned: r.scanned, entries: r.entries };
}


const learn = createLearnService({
  dataDir: DATA,
  onebot,
  // 设置是异步读的；这里把「实际生效的 OneBot 地址」一并塞进去（隔离实例是 3200，不是 3000）
  getSettings: async () => {
    const s = await loadSettings();
    return { ...s, __qq: effQqConfig(s) };
  },
  saveSettings: (patch) => saveSettings(patch),
});

// 用户对话学习：把这个人在网页/QQ 上自己打的字拿出来，量他的句长、语气词、标点、口头禅。
// 和群学习分开两套，因为口径不一样：群是「一群人」，这里是「一个人」。
const userLearn = createUserLearnService({
  dataDir: DATA,
  loadConversations: async () => {
    const idx = await loadIndex();
    const out = [];
    for (const e of idx) {
      const id = e && (e.id || e.convId);
      if (!id) continue;
      try {
        const conv = await loadConversation(String(id));
        if (conv) out.push(conv);
      } catch { /* 坏文件跳过，不影响整体学习 */ }
    }
    return out;
  },
});

// 自我调整：模型可以在回答末尾留一个 ```tune 块，改自己以后怎么说话（温度 + 追加提示）。
// 与 adaptiveTune 的区别：那个是这一轮现算现用，这个要跨轮跨会话留住，并且能撤回。
const selfTune = createSelfTune({ dataDir: DATA });

async function qqStatus() {
  const settings = await loadSettings();
  const cfg = effQqConfig(settings);
  // 已绑定的回话会话：让前端能显示「现在往哪个对话里说」；会话被删了就标出来
  const boundId = settings.qqConvId || '';
  let bound = null;
  if (boundId) {
    const conv = await loadConversation(boundId).catch(() => null);
    bound = conv
      ? { id: conv.id, title: conv.title, messages: conv.messages.length, updatedAt: conv.updatedAt, source: conv.source || '' }
      : { id: boundId, missing: true };
  }
  return {
    conv: bound,
    mode: cfg.mode,
    baseUrl: cfg.baseUrl,
    uid: cfg.uid,
    group: cfg.group,
    pollMs: cfg.pollMs,
    convId: settings.qqConvId || '',
    callName: settings.qqCallName || '对方',
    started: !!qqState.timer,
    owner: { ok: !!qqOwner.srv, port: qqOwner.port, why: qqOwner.why },
    lastPollAt: qqState.lastPollAt,
    lastPollMs: qqState.lastPollMs,
    lastError: qqState.lastError,
    info: qqState.info,
    received: qqState.received,
    sent: qqState.sent,
    seen: qqState.seen.length,
    recent: qqState.recent.slice(-20),
    events: {
      on: qqEvents.started, connected: qqEvents.connected,
      got: qqEvents.got, lastAt: qqEvents.lastEventAt, error: qqEvents.lastError,
    },
  };
}

/** QQ 的句号后处理：真人打字很少敲「。」——句末不加，句中的也换成逗号。
 *  只作用于发到 QQ 的文本，正经对话框（/api/chat）一个字都不动。 */
function qqDepunct(text) {
  // 最后一道闸：上游哪条路漏下来的 ```tune 块，都不许发到 QQ 上。
  const lines = stripTuneBlock(String(text == null ? '' : text)).split('\n');
  const out = lines.map(line => {
    let s = line.trim();
    // 行末吊着的句号 / 逗号 / 顿号 / 分号都去掉：「行吧。」→「行吧」
    s = s.replace(/[。．，,、；;][ \t]*$/g, '');
    // 剩下的句中句号换逗号：「我到了。你呢」→「我到了，你呢」
    s = s.replace(/[。．]+/g, '，');
    // 连续逗号收拾掉
    s = s.replace(/[，,]{2,}/g, '，');
    // 句中被逗号劈开的两段如果本来就是一句话，别留「，，」
    s = s.replace(/[，,][ \t]*$/g, '');
    return s;
  });
  return out.join('\n').trim();
}

/** 发一条到 QQ（私聊优先，有群号就发群） */
async function qqSendText(text) {
  if (SANDBOX) { console.log('[QQ] 沙盒模式：跳过一次发送'); return null; }
  const settings = await loadSettings();
  const cfg = effQqConfig(settings);
  const clean = qqDepunct(text);
  if (!clean) throw new Error('内容为空');
  if (cfg.group) {
    const r = await sendGroup(cfg, clean);
    qqState.sent += 1;
    qqRemember({ dir: 'out', text: clean, messageId: String(r.message_id || ''), to: 'group:' + cfg.group });
    evLog('qq', 'info', '发到 QQ 群 ' + cfg.group, clean.slice(0, 500)).catch(() => {});
    return { ok: true, to: 'group', group: cfg.group, messageId: String(r.message_id || '') };
  }
  const r = await sendPrivate(cfg, clean);
  qqState.sent += 1;
  qqRemember({ dir: 'out', text: clean, messageId: String(r.message_id || ''), to: 'private:' + cfg.uid });
  evLog('qq', 'info', '发到 QQ（' + (cfg.uid || '?') + '）', clean.slice(0, 500)).catch(() => {});
  return { ok: true, to: 'private', uid: cfg.uid, messageId: String(r.message_id || '') };
}

/** 能跑一轮对话却不走 SSE 的最小实现（给 QQ 回话用） */
/** 最后一次有人说话的时间：日志只在「没人说话」的时候写 */
// 最后一次有人说话的时间（0 = 还没人说过；别拿开机时间当「刚聊过」，否则一重启就静默十分钟）
let lastActivityAt = 0;

async function chatOnce(conv, text, settings, { attachments = [], relay = null, mobile = false } = {}) {
  const apiKey = settings.apiKey || process.env.DEEPSEEK_API_KEY || '';
  if (!apiKey) throw new Error('没填 API Key，回不了话');
  lastActivityAt = Date.now();
  // 消息里只存对方说的原话；「这条来自 QQ、几点、谁发的」是装配时才加的抬头，
  // 不再写进会话——不然界面上、模型的历史里全是【来自 QQ…】【这条回在手机上】这种壳。
  const extra = {};
  if (attachments.length) extra.attachments = attachments;
  if (relay) extra.relay = relay;
  if (mobile) extra.mobile = true;
  const userMessage = newMessage('user', text, extra);
  conv.messages.push(userMessage);
  if (conv.title === '新对话' || !conv.title) conv.title = autoTitle(text);
  await saveConversation(conv);

  const ctxSettings = ctxSettingsFor(conv, settings);
  const built = await buildMessages(conv, ctxSettings, { withTools: false });
  let model = normalizeModel(conv.model || settings.model || 'deepseek-flash');
  if (model === 'auto') {
    // 带图就只能走能看图的模型（V4.1 Flash）；老对话里存过图也算
    const hasImage = attachments.some(a => a && a.kind === 'image')
      || conv.messages.some(m => Array.isArray(m.attachments) && m.attachments.some(x => x && x.kind === 'image'));
    model = hasImage
      ? normalizeModel(settings.routeThinkModel || 'deepseek-flash')
      : normalizeModel(settings.routeChatModel || 'deepseek-v4-pro');
  }
  // 装配完再兜一次底：模型不能看图却带着图，等于白带（附件是 base64 内联的，不看就是浪费）
  const imgBlocks = built.messages.reduce((n, m) =>
    n + (Array.isArray(m.content) ? m.content.filter(p => p && p.type === 'image_url').length : 0), 0);
  if (imgBlocks > 0) {
    const meta = MODELS.find(x => x.id === model);
    if (meta && meta.vision === false) model = normalizeModel(settings.routeThinkModel || 'deepseek-flash');
  }
  if (imgBlocks > 0 || attachments.length) {
    const lastUser = [...built.messages].reverse().find(x => x.role === 'user');
    const shape = !lastUser ? null : Array.isArray(lastUser.content)
      ? lastUser.content.map(p => (p && p.type === 'image_url')
        ? `image(${String(p.image_url?.url || '').split(',').pop()?.length || 0}b)`
        : String((p && p.text) || '').slice(0, 60))
      : String(lastUser.content).slice(0, 120);
    await fsp.appendFile(path.join(DATA, 'qq-debug.jsonl'), JSON.stringify({
      at: new Date().toISOString(), model, msgs: built.messages.length, imgBlocks,
      attached: attachments.length, shape,
    }) + '\n').catch(() => {});
  }
  const { chat } = apiEndpoints(settings.baseUrl);
  const r = await fetch(chat, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model: model === 'auto' ? (settings.routeChatModel || 'deepseek-v4-pro') : model,
      messages: built.messages,
      stream: false,
      thinking: { type: settings.thinking ? 'enabled' : 'disabled' },
      ...(settings.thinking ? { reasoning_effort: settings.reasoningEffort || 'high' } : {}),
      temperature: settings.temperature ?? 1,
    }),
    signal: AbortSignal.timeout(180000),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
  const data = await r.json();
  const msg = data?.choices?.[0]?.message || {};
  // QQ 这条路不走自调，也没人替模型剥掉它自己留的 ```tune 块——
  // 2026-11-30 实测：会话 c_mEslcTXCJoga 的 m_Yd8IQURocIo1 把 {"addendum":…} 原样发到了 QQ 上。
  const answer = stripTuneBlock(harvestAiEvents(String(msg.content || '').trim(), { conv: conv.id, convTitle: conv.title }));
  if (!answer) throw new Error('模型返回了空回答');
  const assistant = newMessage('assistant', answer, msg.reasoning_content ? { reasoning: String(msg.reasoning_content) } : {});
  conv.messages.push(assistant);
  await saveConversation(conv);
  return { answer, conv, model };
}

/** 找/建 QQ 专用会话 */
async function qqConversation() {
  const settings = await loadSettings();
  const id = settings.qqConvId;
  if (id) {
    const found = await loadConversation(id);
    if (found) return found;
  }
  const conv = {
    id: uid('c'),
    title: 'QQ',
    createdAt: now(),
    updatedAt: now(),
    messages: [],
    source: 'qq',
    model: settings.model === 'auto' ? 'deepseek-v4-pro' : (settings.model || 'deepseek-flash'),
  };
  await saveConversation(conv);
  // 记住这个会话，下次收消息接着往里放
  await saveSettings({ qqConvId: conv.id });
  return conv;
}

/** 没配 qqUid 时自己找一个默认对象：最近联系人优先，其次好友列表第一个 */
async function qqDiscoverUid(cfg) {
  const pickNumber = (v) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? String(n) : '';
  };
  try {
    const r = await onebot(cfg, 'get_recent_contact', { count: 20 });
    for (const it of [].concat((r && r.data) || [])) {
      const type = Number(it && it.chat_type);
      const uid = pickNumber(it && (it.peerUin || it.user_id || it.target_id));
      if (uid && (type === 1 || type === 0 || !type)) return uid;
    }
  } catch { /* 老版本没这个接口 */ }
  try {
    const r = await onebot(cfg, 'get_friend_list', {});
    for (const it of [].concat((r && r.data) || [])) {
      const uid = pickNumber(it && (it.user_id || it.uin));
      if (uid) return uid;
    }
  } catch { /* 没登录时拿不到 */ }
  return '';
}

/** 换 / 建 QQ 回话会话：'' 或 'new' 新建一个；否则绑定已有会话（上下文直接续） */
async function qqBindConversation(rawId) {
  const id = String(rawId == null ? '' : rawId).trim();
  const settings = await loadSettings();
  if (!id || id === 'new') {
    const list = await loadIndex().catch(() => []);
    const used = new Set(list.filter(c => /^QQ/.test(String(c.title || ''))).map(c => String(c.title)));
    let title = 'QQ';
    for (let n = 2; used.has(title); n += 1) title = `QQ ${n}`;
    const conv = newConversation({
      title,
      source: 'qq',
      model: settings.model === 'auto' ? 'deepseek-v4-pro' : (settings.model || 'deepseek-flash'),
    });
    await saveConversation(conv);
    await saveSettings({ qqConvId: conv.id });
    return { ok: true, created: true, conv: { id: conv.id, title: conv.title, messages: 0 } };
  }
  const conv = await loadConversation(id);
  if (!conv) throw new Error('这个对话不在了（可能刚被删掉）');
  await saveSettings({ qqConvId: conv.id });
  return { ok: true, created: false, conv: { id: conv.id, title: conv.title, messages: conv.messages.length } };
}

// QQ 发来的图片：OneBot 里只给了 file/url，得自己下回来存成 upload，模型才看得见
const QQ_IMAGE_MAX = 12 * 1024 * 1024;
const QQ_IMAGE_EXT = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/jpg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp', 'image/bmp': '.bmp' };

/** 图片二进制（先试直链，再请 OneBot 取本地文件） */
async function qqImageBytes(cfg, ref) {
  const src = String(ref || '').trim();
  if (!src) return null;
  if (/^https?:\/\//i.test(src)) {
    const r = await fetch(src, {
      headers: { 'user-agent': 'Mozilla/5.0', referer: 'https://im.qq.com/' },
      signal: AbortSignal.timeout(20000),
    }).catch(() => null);
    if (r && r.ok) {
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length && buf.length <= QQ_IMAGE_MAX) return { buf, mime: String(r.headers.get('content-type') || '').split(';')[0] || '' };
    }
    return null;
  }
  // file 名 / 本地路径：找 OneBot 要
  const got = await onebot(cfg, 'get_image', { file: src }, { timeoutMs: 20000 }).catch(() => null);
  const d = (got && (got.data || got)) || {};
  const p = String(d.file || d.path || d.url || '');
  if (!p) return null;
  if (/^https?:\/\//i.test(p)) return qqImageBytes(cfg, p);
  try {
    const buf = await fsp.readFile(p);
    if (buf.length && buf.length <= QQ_IMAGE_MAX) return { buf, mime: d.mime || '' };
  } catch { /* 拿不到就算了 */ }
  return null;
}

/** 把一条 QQ 消息里的图片落成附件（和网页上传的附件同一种形状） */
async function qqImageAttachments(cfg, item, { limit = 4 } = {}) {
  const out = [];
  for (const ref of (item.images || []).slice(0, limit)) {
    try {
      const got = await qqImageBytes(cfg, ref);
      if (!got || !got.buf) {
        await fsp.appendFile(path.join(DATA, 'qq-debug.jsonl'), JSON.stringify({ at: new Date().toISOString(), stage: 'download-fail', ref: String(ref).slice(0, 120) }) + '\n').catch(() => {});
        continue;
      }
      let mime = sniffImageMime(got.buf) || got.mime;
      if (!(mime in QQ_IMAGE_EXT)) mime = 'image/png';
      const ext = QQ_IMAGE_EXT[mime];
      const uploadId = `${uid('u')}${ext}`;
      await fsp.writeFile(path.join(UPLOAD_DIR, uploadId), got.buf);
      out.push({
        kind: 'image',
        name: String(item.nick || 'QQ') + '-' + (out.length + 1) + ext,
        mime,
        size: got.buf.length,
        uploadId,
        url: `/api/uploads/${uploadId}`,
      });
    } catch { /* 单张失败不影响别的 */ }
  }
  return out;
}

// ---- 引用回复 / 文件 / 语音：把「他到底在回哪条」和「附了什么东西」补齐 ----
// 之前 reply 段在 qq.mjs 里被整段丢掉，文件段只留一个 [文件] 空占位，模型什么都看不到。
const QQ_FILE_MAX = 50 * 1024 * 1024;
const QQ_TEXT_EXT = new Set(['.md', '.txt', '.json', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.ps1', '.sh', '.bat', '.cmd', '.csv', '.log', '.yml', '.yaml', '.ini', '.toml', '.html', '.css', '.xml', '.sql']);
const QQ_FILE_MIME = {
  '.md': 'text/markdown', '.txt': 'text/plain', '.json': 'application/json', '.csv': 'text/csv',
  '.js': 'text/javascript', '.mjs': 'text/javascript', '.ts': 'text/typescript',
  '.py': 'text/x-python', '.ps1': 'text/plain', '.log': 'text/plain',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.pdf': 'application/pdf', '.zip': 'application/zip',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.amr': 'audio/amr', '.ogg': 'audio/ogg', '.wav': 'audio/wav',
  '.mp4': 'video/mp4', '.mov': 'video/quicktime',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
function qqExtOf(name) {
  const m = /(\.[a-z0-9]{1,8})$/i.exec(String(name || ''));
  return m ? m[1].toLowerCase() : '';
}
function qqSafeName(s) {
  return String(s || 'qq-file').replace(/[\\/:*?"<>|\r\n\t]/g, '_').slice(0, 80);
}
async function qqDebugLog(obj) {
  await fsp.appendFile(path.join(DATA, 'qq-debug.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...obj }) + '\n').catch(() => {});
}

// 被引用的那条消息：按 message_id 向 OneBot 要原文（get_msg 会连段数组一起给回来）
const qqQuoteCache = new Map();
async function qqResolveQuote(cfg, item) {
  const id = String(item.replyId || '').trim();
  if (!id) return null;
  if (qqQuoteCache.has(id)) return qqQuoteCache.get(id);
  let quote = null;
  try {
    const m = await getMessage(cfg, id);
    if (m) {
      quote = {
        messageId: id,
        uid: m.uid,
        nick: m.nick,
        time: m.time,
        text: String(m.text || '').slice(0, 1000),
        kinds: m.kinds || [],
      };
    }
  } catch (e) {
    await qqDebugLog({ stage: 'quote-fail', messageId: id, error: String(e && e.message || e).slice(0, 200) });
  }
  qqQuoteCache.set(id, quote);
  if (qqQuoteCache.size > 200) qqQuoteCache.delete(qqQuoteCache.keys().next().value);
  return quote;
}

/** 文件/语音/视频：请 OneBot 给本地路径（NapCat 会落到 temp 目录） */
async function qqLocalOf(cfg, f, kind = 'file') {
  const rec = f && typeof f === 'object' ? f : { file: String(f || '') };
  const src = String(rec.file || rec.path || rec.url || '').trim();
  let localPath = /^[a-zA-Z]:[\\/]/.test(src) || src.startsWith('\\\\') ? src : '';
  let name = String(rec.name || rec.file_name || '').trim() || (src ? path.basename(src) : `${kind}-${Date.now()}`);
  let size = Number(rec.size || rec.file_size || 0) || 0;
  if (!localPath) {
    try {
      const got = await getFileInfo(cfg, rec.id || rec.file_id || src, name);
      if (got) {
        localPath = String(got.path || '');
        name = String(got.name || name);
        size = Number(got.size || size) || size;
      }
    } catch (e) {
      await qqDebugLog({ stage: 'file-info-fail', kind, name, error: String(e && e.message || e).slice(0, 200) });
    }
  }
  // 语音/视频没有 file_id 时退一步用 OneBot 自己的取法
  if (!localPath && kind !== 'file' && src) {
    const act = kind === 'record' ? 'get_record' : 'get_file';
    const got = await onebot(cfg, act, { file: src, out_format: 'mp3' }, { timeoutMs: 20000 }).catch(() => null);
    const d = (got && (got.data || got)) || {};
    localPath = String(d.file || d.path || d.url || '');
    name = String(d.file_name || d.name || name);
    size = Number(d.file_size || d.size || size) || size;
  }
  return { localPath, name, size };
}

/** 把文件/语音/视频都落成附件（形状和网页上传一致），并把文本类内容塞一段进 item.text */
async function qqMediaAttachments(cfg, item, { limit = 6 } = {}) {
  const out = await qqImageAttachments(cfg, item, { limit: Math.min(4, limit) });
  const extra = [];
  const groups = [
    ['file', (item.files || []).slice(0, limit)],
    ['record', (item.records || []).slice(0, 2)],
    ['video', (item.videos || []).slice(0, 1)],
  ];
  for (const [kind, list] of groups) {
    for (const raw of list) {
      try {
        const f = raw && typeof raw === 'object' ? raw : { file: String(raw || '') };
        const info = await qqLocalOf(cfg, f, kind);
        if (!info.localPath) {
          await qqDebugLog({ stage: 'attach-no-path', kind, name: info.name });
          continue;
        }
        const st = await fsp.stat(info.localPath).catch(() => null);
        if (!st || !st.isFile()) {
          await qqDebugLog({ stage: 'attach-missing', kind, path: String(info.localPath).slice(0, 200) });
          continue;
        }
        if (st.size > QQ_FILE_MAX) {
          await qqDebugLog({ stage: 'attach-too-big', kind, name: info.name, size: st.size });
          continue;
        }
        const ext = qqExtOf(info.name) || qqExtOf(info.localPath);
        const mime = (kind === 'record' ? (QQ_FILE_MIME[ext] || 'audio/mpeg')
          : kind === 'video' ? (QQ_FILE_MIME[ext] || 'video/mp4')
            : (QQ_FILE_MIME[ext] || 'application/octet-stream'));
        const uploadId = `${uid('u')}${ext || ''}`;
        await fsp.copyFile(info.localPath, path.join(UPLOAD_DIR, uploadId));
        extra.push({
          kind,
          name: qqSafeName(info.name || `${kind}-${extra.length + 1}`),
          mime,
          size: st.size,
          uploadId,
          url: `/api/uploads/${uploadId}`,
          localPath: info.localPath,
        });
      } catch (e) {
        await qqDebugLog({ stage: 'attach-fail', kind, error: String(e && e.message || e).slice(0, 200) });
      }
    }
  }
  return out.concat(extra.filter(x => { delete x.localPath; return true; }));
}

/** 处理一条消息之前补料：引用原文、文件本地路径、文本类文件的前几千字预览 */
async function qqEnrichItem(cfg, item) {
  if (!item || !cfg) return item;
  const quote = await qqResolveQuote(cfg, item);
  if (quote) item.quote = quote;
  const previews = [];
  for (const f of (item.files || [])) {
    if (!f || typeof f !== 'object') continue;
    const info = await qqLocalOf(cfg, f, 'file');
    if (info.localPath) f.localPath = info.localPath;
    if (info.name) f.name = info.name;
    if (info.size) f.size = info.size;
    const ext = qqExtOf(info.name || info.localPath);
    if (!QQ_TEXT_EXT.has(ext) || !info.localPath) continue;
    try {
      const st = await fsp.stat(info.localPath);
      if (!st.isFile() || st.size > 2 * 1024 * 1024) continue;
      const raw = await fsp.readFile(info.localPath, 'utf8');
      const body = String(raw || '').replace(/\r\n/g, '\n').slice(0, 6000);
      if (body.trim()) previews.push(`【附件内容：${info.name}｜前 ${body.length} 字】\n${body}`);
    } catch { /* 读不了就不塞 */ }
  }
  if (previews.length) {
    item.text = String(item.text || '') + '\n\n' + previews.join('\n\n');
  }
  return item;
}

/** 轮询一次：拉新消息 → 接进会话 → 让模型回 → 发回 QQ */
async function qqPollOnce({ reply = true } = {}) {
  // 只有抢到 QQ 锁的实例才拉消息、才回话。
  // 2026-11-30 实测：另一个会话在同机 8899 又起了一份旧构建（启动早于本次修复），
  // 两边各轮询一次 NapCat，同一条消息被回了两次、还各说各的口气。
  // 光在 startQQBridge 里拦不够 —— /api/qq/poll 和 WS 事件都能绕过它，所以这里也拦一道。
  if (!qqOwner.srv) return { skipped: 'no-owner', why: qqOwner.why || '这个实例没抢到 QQ 锁' };
  const settings = await loadSettings();
  const cfg = effQqConfig(settings);
  if (cfg.mode === 'off') return { skipped: 'mode-off' };
  // 没配对象：先自己去 OneBot 里找一个（最近联系人 → 好友列表），找到就存下来
  if (!cfg.uid && !cfg.group) {
    const guess = await qqDiscoverUid(cfg).catch(() => '');
    if (guess) {
      cfg.uid = guess;
      await saveSettings({ qqUid: guess }).catch(() => null);
    }
  }
  if (!cfg.uid && !cfg.group) return { skipped: 'no-target' };
  const t0 = now();
  let list = [];
  if (cfg.group) list = await groupHistory(cfg, { count: 20 });
  else list = await friendHistory(cfg, { count: 20 });
  // 只认对方发来的（群消息里过滤掉自己）
  const me = qqState.info?.uid || '';
  if (me) list = list.filter(m => m.uid !== me);
  // 已读记到盘上：不记的话每次重启都把最近 20 条当成新的，会一口气补发一堆回答
  if (!qqSeenLoaded) {
    qqSeenLoaded = true;
    await loadQqSeen();
    // 冷启动：历史一律算「已经看过」，不补答旧消息
    if (!qqState.seen.length) {
      qqState.seen = list.map(m => String(m.messageId)).filter(Boolean);
      await saveQqSeen();
      qqState.lastPollAt = now();
      return { skipped: 'warm-start', history: list.length };
    }
  }
  return qqProcessItems(list, { reply, settings, cfg });
}

/** 收到一批「对方发来的」消息后的统一处理：去重 → 记 seen → 只发不回就只记库 → 否则一条一回。
 *  轮询（qqPollOnce）和事件推送（WS）走同一条路，保证延迟不同但行为一致。 */
// ---- 事件系统：从对话里认出「将来会发生的事」，到点前主动发一条（本体在 events.mjs）
let eventsCache = null;
function eventsApi() {
  if (!eventsCache) {
    eventsCache = createEvents({
      dataDir: DATA,
      // 抽取只认本机 gguf：不花 API 钱，也不把别人说的话发出去
      askModel: async ({ system, user }) => {
        const settings = await loadSettings();
        const r = await localChat(settings, { system, user, maxTokens: 500 });
        return { text: r.text };
      },
      sendText: (text) => qqSendText(text),
      // 最后一次有人说话的时间：人在聊的时候先不插嘴，等她安静下来再提醒
      lastActivityAt: () => lastActivityAt,
      convText: async (convId, { limit = 40 } = {}) => {
        const conv = await loadConversation(convId).catch(() => null);
        if (!conv) return '';
        return conv.messages.slice(-limit)
          .map(m => (m.role === 'user' ? '对方' : '我') + '：' + String(m.content || '').slice(0, 300))
          .join('\n');
      },
      settingsOf: () => loadSettings(),
      log,
    });
  }
  return eventsCache;
}

// 一轮对话结束后顺手看看里面有没有「将来要发生的事」。不阻塞回复，失败只记一行日志。
async function eventsAutoScan(conv, items) {
  try {
    const settings = await loadSettings();
    if (settings.eventsEnabled === false || settings.eventsAutoScan === false) return;
    const text = (items || [])
      .map(it => `${it.nick || it.uid || ''}：${it.text || ''}`)
      .join('\n').trim();
    if (!text) return;
    const added = await eventsApi().extractFromText(text, { convId: (conv && conv.id) || '' });
    if (added && added.length) log(`[事件] 从这句话里认出 ${added.length} 件：${added.map(e => e.title).join(' / ')}`);
  } catch (e) { log('[事件] 自动抽取失败：' + e.message); }
}

let eventsTimer = null;
function startEventsLoop() {
  if (eventsTimer) return;
  try {
    eventsApi().startScheduler(30e3);
    eventsTimer = true;
    log('[事件] 调度器已启动（30 秒一轮）');
  } catch (e) { log('[事件] 调度器没起来：' + e.message); }
}
function stopEventsLoop() {
  try { if (eventsCache) eventsCache.stopScheduler(); } catch {}
  eventsTimer = null;
}

/** 走 API 端的一次性对话：不落会话、不建历史，纯粹「让它写一份东西」。
 *  写日程/日志用它，比本机 1.5B 稳得多（1.5B 会把日程写成十四行「洗碗」）。 */
async function apiChatOnce(settings, { system, user, maxTokens = 1600, temperature = 0.3 } = {}) {
  const apiKey = settings.apiKey || process.env.DEEPSEEK_API_KEY || '';
  if (!apiKey) throw new Error('没填 API Key');
  const { chat } = apiEndpoints(settings.baseUrl);
  const raw = settings.model === 'auto' ? '' : String(settings.model || '');
  const model = normalizeModel(raw || settings.routeChatModel || 'deepseek-v4-pro');
  const r = await fetch(chat, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model: model === 'auto' ? (settings.routeChatModel || 'deepseek-v4-pro') : model,
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
      stream: false,
      thinking: { type: 'disabled' },
      temperature,
      max_tokens: maxTokens,
    }),
    signal: AbortSignal.timeout(180000),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
  const data = await r.json();
  const text = String(data?.choices?.[0]?.message?.content || '').trim();
  if (!text) throw new Error('模型返回了空回答');
  return text;
}

// ---- 日程表 + 日志：写给模型自己看的那一份（data/model/calendar.md、data/model/journal/*.md）。
// 只在「没人说话」的时候写，不抢实时回复的算力；装配上下文时把最近几天的带上（本体在 diary.mjs）。
let diaryCache = null;
function diaryApi() {
  if (!diaryCache) {
    diaryCache = createDiary({
      dataDir: DATA,
      log,
      chat: async (system, user) => {
        const settings = await loadSettings();
        // 日程 + 日志默认交给 API 端的模型写（本机 1.5B 写这种结构化东西不稳）。
        // 设置里 diaryEngine='local' 或没填 key 时才退回本机 gguf。
        const apiKey = settings.apiKey || process.env.DEEPSEEK_API_KEY || '';
        if (settings.diaryEngine !== 'local' && apiKey) {
          try {
            return await apiChatOnce(settings, { system, user, maxTokens: 1800, temperature: 0.3 });
          } catch (e) {
            log('[日志] API 端没写成，先用本地的顶一次：' + e.message);
          }
        }
        const r = await localChat(settings, { system, user, maxTokens: 1000 });
        return r.text;
      },
      settingsOf: () => loadSettings(),
      // 原料：最近一段时间 QQ 会话里说过的话，原文，不做转述
      recentText: async ({ hours = 24, maxChars = 6000 } = {}) => {
        const settings = await loadSettings();
        if (!settings.qqConvId) return '';
        const conv = await loadConversation(settings.qqConvId).catch(() => null);
        if (!conv) return '';
        const since = Date.now() - Math.max(1, Number(hours) || 24) * 3600e3;
        const lines = [];
        for (const m of conv.messages || []) {
          if (m.role !== 'user' && m.role !== 'assistant') continue;
          const at = Number(m.createdAt) || 0;
          if (at && at < since) continue;
          const text = String(m.content || '').replace(/\s+/g, ' ').slice(0, 200);
          if (text) lines.push(`${m.role === 'user' ? '对方' : '我'}：${text}`);
        }
        return lines.slice(-160).join('\n').slice(-maxChars);
      },
      lastActivityAt: () => lastActivityAt,
      // 日程表的原料：事件库里还没到点、还没完成的事，代码自己排（模型只写日志）
      upcoming: async () => (await eventsApi().list()) || [],
    });
  }
  return diaryCache;
}
function startDiaryLoop() {
  try { diaryApi().startLoop(5 * 60e3); } catch (e) { log('[日志] 空闲检查没起来：' + e.message); }
}

// ---- QQ 消息处理：一条消息从「收到」到「回完」被拆成有序阶段（qq-pipeline.mjs）。
// 轮询和 WS 事件推送都走这条路，行为才一致；每个阶段的耗时记在返回值的 trace 里。
let qqPipelineCache = null;
function qqPipeline() {
  if (qqPipelineCache) return qqPipelineCache;
  qqPipelineCache = createPipeline(qqStages({
    state: qqState,
    pickNew,
    saveQqSeen,
    qqRemember,
    qqConversation,
    qqImageAttachments: qqMediaAttachments,
    qqEnrichItem,
    qqUserPrompt,
    chatOnce,
    qqSemanticParts,
    qqSendText,
    newMessage,
    saveConversation,
    sleep,
    now,
    log,
    onConversation: ({ conv, items }) => { eventsAutoScan(conv, items); },
  }));
  return qqPipelineCache;
}

async function qqProcessItems(list, { reply = true, settings, cfg } = {}) {
  const ctx = { list, reply: !!reply, settings, cfg, t0: now(), outs: [], trace: [] };
  try {
    await qqPipeline()(ctx);
  } catch (e) {
    qqState.lastError = '回复失败：' + e.message;
    qqRemember({ dir: 'error', text: e.message });
  }
  return {
    fresh: Array.isArray(ctx.usable) ? ctx.usable.length : 0,
    replied: (ctx.outs || []).length,
    outs: ctx.outs || [],
    ms: now() - ctx.t0,
    trace: ctx.trace || [],
  };
}

// 旧实现留在这里做对照：阶段表跑通、对比过 trace 之后可以删。
async function qqProcessItemsLegacy(list, { reply = true, settings, cfg } = {}) {
  const t0 = now();
  const { fresh, seen } = pickNew(list, qqState.seen);
  if (seen.length !== qqState.seen.length) {
    qqState.seen = seen;
    await saveQqSeen();
  }
  qqState.lastPollAt = now();
  qqState.lastPollMs = qqState.lastPollAt - t0;
  const outs = [];
  const usable = fresh.filter(item => item.text || item.images.length);
  for (const item of usable) {
    qqState.received += 1;
    qqRemember({ dir: 'in', text: item.text, uid: item.uid, nick: item.nick || '', messageId: item.messageId, images: item.images.length });
  }
  if (!usable.length) return { fresh: 0, replied: 0, outs, ms: now() - t0 };
  const conv = await qqConversation();
  if (!reply || cfg.mode !== 'both') {
    // 只发不回：收到的话也要记进会话，不然界面上什么都看不到
    try {
      for (const item of usable) {
        const atts = await qqImageAttachments(cfg, item);
        const extra = { relay: item };
        if (atts.length) extra.attachments = atts;
        conv.messages.push(newMessage('user', String(item.text || ''), extra));
      }
      conv.updatedAt = now();
      await saveConversation(conv);
    } catch { /* 记不进去就算了 */ }
    return { fresh: usable.length, replied: 0, outs, ms: now() - t0 };
  }
  // 他说一句就回一轮：每条消息都是一次完整对话（不再合并成一批），
  // 但绝不去补答重启前的旧消息——那才是之前「一直发回答」的原因。
  for (const item of usable) {
    try {
      const atts = await qqImageAttachments(cfg, item);
      const res = await chatOnce(conv, String(item.text || ''), settings, { attachments: atts, relay: item, mobile: true });
      // 一条回完就发出去：以前按段落拆成 2–3 条、每条隔 700ms，
      // 手机上像两三个人接连说话，同一句话被读成两种口吻。
      // 现在只有开了气泡（REPLY_BUBBLES=1 + 沙盒路径）才按句末/段落拆，逐条发、间隔固定。
      const full = String(res.answer || '').trim();
      let parts = [full];
      if (bubblesWired()) {
        const bs = deliveryBubbles(full, res.route || '').map((x) => x.trim()).filter(Boolean);
        if (bs.length > 1) parts = bs;
      }
      const ids = [];
      for (let k = 0; k < parts.length; k += 1) {
        const sent = await qqSendText(parts[k]);
        if (sent) ids.push(sent);
        if (k < parts.length - 1) await new Promise((r) => setTimeout(r, QQ_BUBBLE_GAPS[k % QQ_BUBBLE_GAPS.length]));
      }
      outs.push({ messageId: item.messageId, answer: full.slice(0, 120), parts: parts.length, sentIds: ids });
    } catch (e) {
      qqState.lastError = '回复失败：' + e.message;
      qqRemember({ dir: 'error', text: e.message });
    }
  }
  return { fresh: usable.length, replied: outs.length, outs, ms: now() - t0 };
}

// ---------------------------------------------------------------- NapCat（QQ 登录）
/** 目录里挑一个能用的启动器 */
function napcatLauncher(dir) {
  for (const name of ['扫码登录.bat', 'start-napcat-A.bat', 'start.bat', '启动.bat']) {
    const p = path.join(dir, name);
    if (existsSync(p)) return p;
  }
  return '';
}

/** 这份目录是不是 NapCat 的 Shell 副本（有 boot main / napcat.mjs，但没有 .bat 启动器） */
function isNapcatShellDir(dir) {
  if (!dir || !existsSync(dir)) return false;
  return existsSync(path.join(dir, 'NapCatWinBootMain.exe')) || existsSync(path.join(dir, 'napcat.mjs'));
}

/** 隔离实例的 Shell 目录（老 NapCat 目录跟 Shell 副本要分开认） */
function isoShellDir(settings) {
  const shell = napcatShellRoot(settings);
  if (shell && isNapcatShellDir(shell)) return shell;
  return '';
}

/** 找最新的二维码图（NapCat 扫码时会把二维码落成 png） */
async function findNapcatQr(dir) {
  const hits = [];
  const walk = async (d, depth) => {
    if (depth < 0) return;
    let list = [];
    try { list = await fsp.readdir(d, { withFileTypes: true }); } catch { return; }
    for (const e of list) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { await walk(p, depth - 1); continue; }
      if (!/\.png$/i.test(e.name)) continue;
      if (!/二维码|qrcode|qr/i.test(e.name)) continue;
      try {
        const st = await fsp.stat(p);
        if (st.size > 0 && st.size < 4 * 1024 * 1024) hits.push({ file: p, mtime: st.mtimeMs, size: st.size });
      } catch { /* 忽略 */ }
    }
  };
  await walk(dir, 2);
  hits.sort((a, b) => b.mtime - a.mtime);
  const best = hits[0];
  if (!best) return null;
  const fresh = now() - best.mtime < 10 * 60 * 1000; // 十分钟内算新鲜
  return { ...best, fresh };
}

/** 端口通不通（NapCat 的 OneBot 默认 3000） */
function portOpen(host, port, timeoutMs = 600) {
  return new Promise(resolve => {
    const sock = new net.Socket();
    const done = ok => { try { sock.destroy(); } catch { /* 已关 */ } resolve(ok); };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
    sock.connect(port, host);
  });
}

// NapCat 覆盖写二维码时有时不改 mtime：只看 mtime 会把新码当旧的，只看"第一次见到"又会把
// 一张九天前的旧码当新的。所以记两件事：上次看到的是哪张（用来发现"换了"）、以及某张换上来
// 的时间（只有换上来过才算新鲜）。
const QR_SEEN = new Map();
let QR_LAST_HASH = '';
function markQrSeen(hash) {
  if (!hash) return 0;
  QR_SEEN.set(hash, Date.now());
  if (QR_SEEN.size > 32) QR_SEEN.delete(QR_SEEN.keys().next().value);
  return QR_SEEN.get(hash);
}
function observeQr(hash, mtime) {
  if (hash && QR_LAST_HASH && QR_LAST_HASH !== hash) markQrSeen(hash); // 亲眼看到它换了
  if (hash) QR_LAST_HASH = hash;
  const seen = hash ? (QR_SEEN.get(hash) || 0) : 0;
  const newest = Math.max(Number(mtime) || 0, seen || 0);
  return Date.now() - newest < 10 * 60 * 1000;
}

async function napcatQrOnly(settings) {
  const dir = napcatShellRoot(settings);
  const listedAt = Date.now();
  if (!existsSync(dir)) return { dir, exists: false, qr: null, listedAt };
  const found = await findNapcatQr(dir);
  if (!found) return { dir, exists: true, qr: null, listedAt };
  try {
    const buf = await fsp.readFile(found.file);
    return {
      dir,
      exists: true,
      listedAt,
      qr: (() => {
        const hash = crypto.createHash('sha1').update(buf).digest('hex').slice(0, 16);
        return {
          file: found.file,
          mtime: found.mtime,
          fresh: observeQr(hash, found.mtime),
          size: buf.length,
          hash,
          dataUrl: 'data:image/png;base64,' + buf.toString('base64'),
          servedAt: Date.now(),
        };
      })(),
    };
  } catch (e) {
    return { dir, exists: true, qr: null, listedAt, error: e.message };
  }
}

/** 真去敲 NapCat 要一张新码，并等它落盘。
 * 光读 /api/napcat/qr 是永远拿不到新码的（那个只读磁盘上的 png），必须打到 WebUI 的 RefreshQRcode。
 * NapCat 那边：已登录会拒绝；正在重连会返回 {restarting:true} 且不出码 —— 这些都要原样带回来，别吞。
 */
async function napcatRefreshQr(settings, { waitMs = 8000 } = {}) {
  const before = await napcatQrOnly(settings);
  const beforeHash = (before.qr && before.qr.hash) || '';
  const port = Number(settings.napcatWebuiPort) || 6209;
  const out = {
    ok: false, changed: false, beforeHash, waitedMs: 0,
    napcat: null, error: '', qr: null, dir: before.dir, exists: before.exists,
  };

  if (!(await portOpen('127.0.0.1', port))) {
    out.error = `NapCat 没在跑（WebUI ${port} 不通），先点「启动 NapCat」`;
    out.qr = before.qr || null;
    return out;
  }

  let r = null;
  let definitive = false; // 明确不出码（已登录 / 正在重连）：不用再等落盘
  try {
    r = await napcatWebuiCall(settings, 'RefreshQRcode');
  } catch (e) {
    out.error = 'NapCat WebUI 打不通：' + e.message;
  }
  if (r) {
    out.napcat = r;
    if (r.code !== 0) {
      const msg = String(r.message || '');
      // 常见几种：QQ Is Logined（已登录）/ QRCode Refresh Error / 二维码刷新超时
      if (/log\s*in/i.test(msg)) {
        out.error = `QQ 还登录着（NapCat 原话：${msg || 'QQ Is Logined'}），登录状态下它不出新码；要换号得先停掉 NapCat 再启动`;
        definitive = true;
      } else out.error = msg || `NapCat 拒绝刷新（code ${r.code}）`;
    } else if (r.data && r.data.restarting) {
      out.error = 'NapCat 正在重连 QQ，这会儿不出码，等它重连完再看';
      definitive = true;
    }
  }

  // 不管 WebUI 怎么答，最终以「磁盘上的码换没换」为准
  const t0 = Date.now();
  const deadline = t0 + Math.max(1500, Number(waitMs) || 0);
  let cur = before;
  while (!definitive && Date.now() < deadline) {
    await new Promise(res => setTimeout(res, 600));
    cur = await napcatQrOnly(settings);
    const h = (cur.qr && cur.qr.hash) || '';
    if (h && h !== beforeHash) { markQrSeen(h); out.changed = true; break; }
  }
  out.waitedMs = Date.now() - t0;
  out.qr = cur.qr || null;
  out.dir = cur.dir;
  out.exists = cur.exists;
  out.ok = out.changed;
  if (!out.changed) {
    out.error = out.error || (out.qr
      ? `NapCat 收到了请求，但 ${Math.round(out.waitedMs / 1000)} 秒内没落新码（这张码是 ${new Date(out.qr.mtime).toLocaleTimeString('zh-CN')} 的）`
      : 'NapCat 没出码：先在 QQ 页点「启动 NapCat」');
  }
  return out;
}

/**
 * 人工登录保障（2026-11-27 定下的方向）：被踢下线之后不再指望自动登录。
 * 快速登录会被风控、账密登录要过手机确认、成功率都不稳 —— 用户要的是「我来了就能扫上」。
 * 所以这边只保证两件事：① 手上那张码是新的；② 同时只有一代 QQ 在跑（两代抢 profile
 * 会一起在 QQNT.dll 里 0x80000003 崩，一个码都不出）。
 */
const loginKeeper = {
  lastRefreshAt: 0,   // 上一次真去敲 RefreshQRcode 的时刻
  refreshes: 0,       // 累计换过几次码（给界面看，证明它一直在换）
  lastError: '',
  lastKickAt: 0,      // 最近一次判定「被踢下线」
  kickReason: '',
  lastQrHash: '',
  // 连续刷新失败几次。被踢之后 QQ 进程还在、但登录流程已经不跑了，
  // 这时 RefreshQRcode 会一直报错、磁盘上那张旧码永远是旧的 —— 光刷新救不回来，
  // 必须把这一代重启一次让登录流程重跑（见 napcatKeeperRecover）。
  fails: 0,
  lastRecoverAt: 0,
};

/** 给界面看的「人工登录账本」：现在能不能扫、手上这张码多大了、还新不新 */
async function napcatLoginKit(settings) {
  const s = settings || (await loadSettings());
  const st = await napcatHostState(s).catch(() => null);
  const qr = await napcatQrOnly(s).catch(() => null);
  const q = (qr && qr.qr) || null;
  const ageSec = q ? Math.max(0, Math.round((Date.now() - Number(q.mtime || 0)) / 1000)) : -1;
  const loggedIn = !!(st && st.loggedIn);
  return {
    ok: true,
    loggedIn,
    running: !!(st && st.running),
    processCount: (st && st.processCount) || 0,
    dir: (qr && qr.dir) || napcatShellRoot(s),
    qr: q,
    qrAgeSec: ageSec,
    // NapCat 的码大约 2 分钟一换；超过 100 秒就当「快过期了」，别再让人扫它
    qrUsable: !!(q && q.fresh && ageSec >= 0 && ageSec <= 100),
    needScan: !loggedIn,
    hint: loggedIn ? '已经登录着，不用扫'
      : loginKeeper.fails >= 2 ? '刷新一直失败：它会自动重启一次 NapCat 换新码，等一两分钟'
        : q ? (ageSec <= 100 ? `这张码 ${ageSec} 秒前刚出的，扫它` : `这张码已经 ${ageSec} 秒了，八成过期了 —— 点「换一张新码」`)
          : '磁盘上还没有码：先点「启动 NapCat」，它出码要几十秒',
    keeper: {
      lastRefreshAt: loginKeeper.lastRefreshAt,
      refreshes: loginKeeper.refreshes,
      lastError: loginKeeper.lastError,
      lastKickAt: loginKeeper.lastKickAt,
      kickReason: loginKeeper.kickReason,
      fails: loginKeeper.fails,
      lastRecoverAt: loginKeeper.lastRecoverAt,
    },
  };
}

/** 换一张新码给人工扫：不重启、不换 profile，只敲 NapCat 的 RefreshQRcode。
 * 已经登录着的号 NapCat 会拒绝刷新 —— 那种情况要用户明确点「强制出新码」（那会断开当前登录）。
 */
async function napcatNewQrForHuman(settings) {
  const s = settings || (await loadSettings());
  const r = await napcatRefreshQr(s, { waitMs: 15000 });
  loginKeeper.lastRefreshAt = Date.now();
  if (r.ok) {
    loginKeeper.refreshes += 1;
    loginKeeper.fails = 0;
    loginKeeper.lastError = '';
    loginKeeper.lastQrHash = (r.qr && r.qr.hash) || '';
    evLog('napcat', 'info', '给人工扫码换了一张新码', { waitedMs: r.waitedMs, dir: r.dir }).catch(() => {});
  } else {
    loginKeeper.fails += 1;
    loginKeeper.lastError = String(r.error || '').slice(0, 200);
    evLog('napcat', 'warn', '换新码没成', { error: loginKeeper.lastError, dir: r.dir, fails: loginKeeper.fails }).catch(() => {});
  }
  return {
    ...r,
    keeper: { lastRefreshAt: loginKeeper.lastRefreshAt, refreshes: loginKeeper.refreshes, lastError: loginKeeper.lastError, fails: loginKeeper.fails },
  };
}

/**
 * 刷新救不回来的时候，重启这一代（让 QQ 的登录流程重跑一遍）。
 * 场景：账号被踢下线，QQ 进程还在、但它不再重跑登录流程 —— 这时 RefreshQRcode 一直报
 * 「QRCode Get Error」，磁盘上那张码永远是旧的，人来了也扫不上。只能重启。
 * 闸：连续失败 2 次才动手、10 分钟最多一次（重启会把当前这代整个换掉，不能成环）。
 */
async function napcatKeeperRecover(settings) {
  const s = settings || (await loadSettings());
  if (loginKeeper.fails < 2) return '';
  if (Date.now() - loginKeeper.lastRecoverAt < 10 * 60e3) return '';
  loginKeeper.lastRecoverAt = Date.now();
  const reason = loginKeeper.lastError || '';
  loginKeeper.fails = 0;
  evLog('napcat', 'warn', '码刷不出来了，重启一次 NapCat 让登录流程重跑', { error: reason }).catch(() => {});
  const stop = await napcatHostRun(s, 'stop').catch((e) => ({ ok: false, error: e.message }));
  await new Promise((r) => setTimeout(r, 2500));
  const start = await napcatHostRun(s, 'start').catch((e) => ({ ok: false, error: e.message }));
  if (start && start.ok) return '码刷不出来（刷新一直失败），已经重启一次 NapCat —— 等它出新码再扫';
  return `码刷不出来，重启也没成：${(start && (start.error || start.message)) || (stop && stop.error) || '原因不明'}`;
}

/**
 * 人工登录保障的核心动作：没登录时替人盯着「磁盘上那张码」。
 * 只在「NapCat 进程活着、但还没登上去」时才动手；刷新会作废上一张码，
 * 所以 150 秒没换过才换，且两次之间至少隔 120 秒（人正在扫的时候换码比留张旧的更坏）。
 * 返回一句「做了什么」；什么都没做返回空串。
 * 2026-11-27：这段原来只写在自动纠错里，而自动纠错可以被 napcatAutoHeal=false 关掉 ——
 * 关掉之后服务端就没人管码了，只剩界面开着时才刷新。人工登录保障不能依赖界面开着。
 */
async function napcatKeepQrFresh(settings = null) {
  const s = settings || (await loadSettings());
  const st = await napcatHostState(s).catch(() => null);
  const alive = !!(
    st &&
    st.ok !== false &&
    ((Number(st.processCount) || 0) > 0 || (Array.isArray(st.pids) && st.pids.length))
  );
  if (!alive) return '';
  if (st.loggedIn) {
    loginKeeper.fails = 0;
    return '';
  }
  // 上一轮已经连续刷不出来 —— 说明刷新这条路已经死了（被踢之后 QQ 不再重跑登录流程），
  // 再敲 RefreshQRcode 也只会在日志里刷同一行错，直接重启这一代。
  if (loginKeeper.fails >= 2) {
    const rec = await napcatKeeperRecover(s).catch((e) => '重启那步抛错了：' + e.message);
    if (rec) return rec;
  }
  const kq = await napcatQrOnly(s).catch(() => null);
  const kAge = kq && kq.qr ? Date.now() - Number(kq.qr.mtime || 0) : Infinity;
  if (!(kAge > 150000)) return '';
  if (Date.now() - loginKeeper.lastRefreshAt < 120e3) return '';
  const rr = await napcatNewQrForHuman(s).catch((e) => ({ ok: false, error: e.message }));
  const secs = Math.round(kAge / 1000);
  return rr && rr.ok
    ? `没登录：码已经 ${secs} 秒没换，敲了一次刷新，新码出来了`
    : `没登录：码已经 ${secs} 秒没换，刷新没成${rr && rr.error ? '：' + rr.error : ''}`;
}

// 真话探针：OneBot 说「已登录」不等于 QQ 账号在线。被 KickedOffLine 之后它照样报 login ok，
// get_status 也照样 online:true（假在线），只有真去拉一次资料卡才会 130~250 ms 就 failed
// （2026-11-26 22:30 实测：send_private_msg 回 1006514「网络连接异常」，get_status 却说一切正常）。
// 底层抛出来的原文常是英文（AbortSignal 的 "The operation was aborted due to timeout"），
// 这行字要直接显示在界面上，所以先换成能看懂的说法。
function qqWhyText(raw) {
  const m = String(raw == null ? '' : raw).trim() || 'OneBot 没应答';
  if (/aborted|timed?\s*out|ETIMEDOUT|TimeoutError/i.test(m)) return 'OneBot 没应答（超时）';
  if (/ECONNREFUSED|ENOTFOUND|fetch failed/i.test(m)) return '连不上 OneBot 端口';
  if (/1006514|网络连接异常/.test(m)) return '网络连接异常（1006514）';
  if (/coreInfo/.test(m)) return 'QQ 客户端连接已断';
  return m.slice(0, 120);
}

async function napcatAccountOnline(settings) {
  const cfg = effQqConfig(settings);
  const t0 = Date.now();
  const say = qqWhyText;
  try {
    const info = await loginInfo(cfg);
    if (!info.ok) return { ok: false, why: say(info.error || 'OneBot 不通'), ms: Date.now() - t0 };
    const uid = Number(info.uid) || 0;
    if (!uid) return { ok: false, why: '拿不到自己的 QQ 号', ms: Date.now() - t0 };
    const r = await onebot(cfg, 'get_stranger_info', { user_id: uid }, { timeoutMs: 5000 });
    const d = r && r.data;
    return { ok: !!d, uid: String(uid), nick: info.nick || '', why: d ? '' : '资料卡没返回，账号大概掉了', ms: Date.now() - t0 };
  } catch (e) {
    return { ok: false, why: say((e && e.message) || e), ms: Date.now() - t0 };
  }
}

async function napcatStatus(settings) {
  const dir = napcatShellRoot(settings);
  const exists = existsSync(dir);
  const launcher = exists ? napcatLauncher(dir) : '';
  // 通道总览这一栏也要认隔离实例的端口，不然卡片会一直显示「NapCat 没起来」
  let base = DEFAULT_SETTINGS.qqBaseUrl;
  try { base = new URL(effQqConfig(settings).baseUrl || DEFAULT_SETTINGS.qqBaseUrl); } catch { base = new URL(DEFAULT_SETTINGS.qqBaseUrl); }
  const open = await portOpen(base.hostname, Number(base.port) || 80);
  let qr = null;
  if (exists) {
    const found = await findNapcatQr(dir);
    if (found) {
      try {
        const buf = await fsp.readFile(found.file);
        const qhash = crypto.createHash('sha1').update(buf).digest('hex').slice(0, 16);
        qr = {
          file: found.file,
          mtime: found.mtime,
          fresh: observeQr(qhash, found.mtime),
          size: buf.length,
          hash: qhash,
          dataUrl: 'data:image/png;base64,' + buf.toString('base64'),
          servedAt: Date.now(),
        };
      } catch { /* 读不到就算了 */ }
    }
  }
  let login = { ok: false };
  if (open) {
    try { login = await loginInfo(effQqConfig(settings)); } catch (e) { login = { ok: false, error: qqWhyText((e && e.message) || e) }; }
  }
  // 账号真的在线吗（假在线时 login.ok 仍是 true，只有探针会说是掉线）
  let account = { ok: false, why: open ? '' : 'OneBot 端口不通', ms: 0 };
  if (open) { try { account = await napcatAccountOnline(settings); } catch (e) { account = { ok: false, why: String(e.message || e), ms: 0 }; } }
  return { dir, exists, launcher, port: base.port, portOpen: open, qr, login, account };
}

// 强制要一张新码：NapCat 假在线时会回「QQ Is Logined」永不出码，restartNapcat 又会因为
// loggedIn/httpUp 直接跳过不动它，所以这里绕过它，自己停宿主实例再拉起来，然后等磁盘上的码变。
// 注意两件实测出来的事（2026-11-26 22:4x）：
//  1) 新码落盘要 3～4 分钟（22:42:34 起实例、22:46:34 才出 qrcode.png），70 秒根本不够；
//  2) 宿主的 start 会阻塞好几分钟（跑满 180 s 还在等），所以不能 await 它，否则轮询永远起不来。
// 清「NapCat 隔离实例那棵树」的残留：宿主本体、boot main，以及命令行里带 napcat 的 QQ。
// 用户自己的 QQ（D:\Apps\QQ\QQ.exe，命令行里没有 napcat）一律不碰。
async function napcatKillResidualTree() {
  const ps = [
    "$ErrorActionPreference='SilentlyContinue'",
    "Get-CimInstance Win32_Process | Where-Object {",
    "  ($_.Name -eq 'DSLNapCatHost.exe') -or ($_.Name -eq 'NapCatWinBootMain.exe') -or",
    "  (($_.Name -eq 'QQ.exe') -and $_.CommandLine -and ($_.CommandLine -match 'napcat'))",
    '} | ForEach-Object { [string]$_.ProcessId }',
  ].join('\n');
  const pids = await new Promise(resolve => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 25000, windowsHide: true }, (err, stdout) => {
      if (err) return resolve([]);
      resolve(String(stdout || '').split(/\r?\n/).map(s => Number(String(s).trim())).filter(n => Number.isInteger(n) && n > 1));
    });
  });
  const killed = [];
  for (const pid of pids) {
    try {
      execFileSync('taskkill', ['/F', '/PID', String(pid)], { timeout: 8000, windowsHide: true, stdio: 'ignore' });
      killed.push(pid);
    } catch { /* 已经退了就算了 */ }
  }
  return killed;
}

async function napcatForceNewQr(settings, { waitMs = 300000 } = {}) {
  const out = { ok: false, forced: false, changed: false, waitedMs: 0, qr: null, error: '', napcat: null };
  const t0 = Date.now();
  const first = await napcatRefreshQr(settings, { waitMs: 4000 }).catch(e => ({ ok: false, error: e.message }));
  out.napcat = (first && first.napcat) || null;
  if (first && first.changed && first.qr) {
    out.ok = true; out.changed = true; out.qr = first.qr;
    out.waitedMs = Date.now() - t0;
    return out;
  }
  const shell = isoShellDir(settings);
  if (!shell) {
    out.error = (first && first.error) || '没找到隔离实例目录，没法强制重启 NapCat';
    out.qr = (first && first.qr) || null;
    return out;
  }
  const before = await napcatHostState(settings).catch(() => null);
  const beforeHash = (before && before.qr && before.qr.hash) || (first && first.qr && first.qr.hash) || '';
  out.forced = true;
  await napcatHostRun(settings, 'stop').catch(() => null);
  // 停完再看一眼：老世代（11/24 起的 NapCatWinBootMain + QQ）有时会赖着不走，
  // 它们留着就还是「已登录」，新实例起了也不出码 —— 再补一刀。
  let afterStop = await napcatHostState(settings).catch(() => null);
  if (afterStop && Array.isArray(afterStop.pids) && afterStop.pids.length) {
    await new Promise(r => setTimeout(r, 2000));
    await napcatHostRun(settings, 'stop').catch(() => null);
    afterStop = await napcatHostState(settings).catch(() => null);
  }
  out.pidsAfterStop = (afterStop && afterStop.pids) || [];
  // 宿主的 stop 认不出「几天前起的旧世代」：实测 11/24 那棵 DSLNapCatHost + NapCatWinBootMain + 它拉起的 QQ
  // 会一直活着占着 3200，于是永远回 QQ Is Logined、永不出码。这里按命令行精确清一遍再起。
  try {
    out.killedResidual = await napcatKillResidualTree();
  } catch {
    out.killedResidual = [];
  }
  if (out.killedResidual.length) await new Promise(r => setTimeout(r, 1500));
  // start 不 await（下面 napcatHostRun 的 start 分支已经改成「隐藏控制台起完就返回」，
  // 不会阻塞，也不弹命令行窗口了）
  const exe = napcatHostExe(settings);
  if (exe) {
    try { await napcatHostRun(settings, 'start'); } catch { /* 起不来就让下面的轮询去报错 */ }
  }
  let qr = null;
  let st = null;
  const deadline = t0 + Math.max(30000, Number(waitMs) || 0);
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 1500));
    qr = await napcatQrOnly(settings).catch(() => null);
    if (qr && qr.qr && qr.qr.hash && qr.qr.hash !== beforeHash) break;
    qr = null;
  }
  if (qr && qr.qr) {
    st = await napcatHostState(settings).catch(() => null);
    out.ok = true; out.changed = true; out.qr = qr.qr;
    out.qrWaitSec = Math.round((Date.now() - t0) / 1000);
    out.waitedMs = Date.now() - t0;
    if (st) out.loggedIn = !!st.loggedIn;
    return out;
  }
  st = await napcatHostState(settings).catch(() => null);
  out.waitedMs = Date.now() - t0;
  out.error = '重启后等了 ' + Math.round(out.waitedMs / 1000) + ' 秒还没落新码（实测新码要 3～4 分钟）'
    + (st && st.loggedIn ? '；而且它还报着已登录，等一分钟再点一次' : '；看看 NapCat 窗口是不是弹在别处，或者去 ' + (shell || '') + ' 里手动跑一次');
  return out;
}

/**
 * 一键出码（2026-11-27 用户要求：别让人在五个按钮之间猜，也别一点就干等）。
 * 顺序固定，能省就省：
 *   ① 已经登录                → 直接说「不用扫」，一个进程都不动；
 *   ② 磁盘上那张码还够新（<100 秒）→ 秒回，同样不动进程；
 *   ③ WebUI 通着             → 敲一次 RefreshQRcode，8 秒换到就用（最快，不重启）；
 *   ④ 上面都不行             → 清干净所有残留（含僵尸 NapCatWinBootMain 和它拉的 QQ）→
 *                              上一代崩过（QQNT.dll 0x80000003）就换一份登录档案 →
 *                              只起一代 → 等新码。
 * 第 ④ 步是 21:54 那种「僵尸世代」唯一的出路：QQ 内核已经死了、NapCat 那层还活着，
 * 光刷新永远报错，必须整代换掉。
 */
async function napcatOneClickQr(settings, { waitMs = 150000 } = {}) {
  const s = settings || (await loadSettings());
  const t0 = Date.now();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const out = {
    ok: false, changed: false, loggedIn: false, reused: false,
    waitedMs: 0, qr: null, error: '', steps: [], killed: [], rotated: null, crash: null,
  };
  const step = (t) => out.steps.push({ t, atMs: Date.now() - t0 });

  const st0 = await napcatHostState(s).catch(() => null);
  // 2026-11-29 23:1x 实测：QQ 客户端其实已经断了（OneBot 探针 get_stranger_info 回 coreInfo 错），
  // 但 NapCat 照样回 get_login_info、宿主状态里 loggedIn 也还是 true —— 于是这里直接短路成
  // 「已经登录着，不用扫」，人永远等不到码。所以「登录着」必须由探针作证，不能只听进程自述。
  const probe0 = await napcatAccountOnline(s).catch(() => ({ ok: false, why: '' }));
  const fakeOnline = !!(st0 && st0.loggedIn && !probe0.ok);
  if (fakeOnline) {
    step('NapCat 还报着已登录，但探针说账号不在线（假在线），按掉线处理');
  }
  if (st0 && st0.loggedIn && probe0.ok) {
    out.ok = true; out.loggedIn = true; out.waitedMs = Date.now() - t0;
    out.message = 'QQ 已经登录着，不用扫';
    step('已经登录，什么都不用做');
    return out;
  }

  // 2026-11-27 22:13 实测踩到的坑：NapCat 一个进程都不在了，磁盘上那张码却还是
  // 「两分钟前刚出」的新鲜状态（keeper 在被杀之前刚换过），于是这里直接把它当成品交出去，
  // 用户扫进去什么也不会发生。码新不新只是必要条件，**背后得有一代在跑**。
  const alive0 = !!(st0 && st0.ok !== false &&
    ((Number(st0.processCount) || 0) > 0 || (Array.isArray(st0.pids) && st0.pids.length)));

  const q0 = await napcatQrOnly(s).catch(() => null);
  const beforeHash = (q0 && q0.qr && q0.qr.hash) || '';
  const age0 = q0 && q0.qr ? Date.now() - Number(q0.qr.mtime || 0) : Infinity;
  // 假在线时手上这张码是「掉线前那张」，扫它救不回来，别当成成品交出去。
  if (alive0 && !fakeOnline && q0 && q0.qr && age0 < 100000) {
    out.ok = true; out.reused = true; out.qr = q0.qr; out.waitedMs = Date.now() - t0;
    out.message = `手上这张码 ${Math.round(age0 / 1000)} 秒前刚出的，直接用`;
    step(out.message);
    return out;
  }
  if (!alive0 && q0 && q0.qr && age0 < 100000) step('磁盘上的码看着新，但 NapCat 已经没了，过期资料不算数');

  // ③ 快路：敲一次刷新（不重启）。NapCat 活着且没被踢时，这一步就够了。
  // 假在线时 NapCat 只会回「QQ Is Logined」，刷新必失败——别白等这 8 秒，直接换一代。
  if (alive0 && !fakeOnline) {
    const ref = await napcatRefreshQr(s, { waitMs: 8000 }).catch((e) => ({ ok: false, error: e.message }));
    if (ref && ref.ok && ref.qr) {
      out.ok = true; out.changed = true; out.qr = ref.qr; out.waitedMs = Date.now() - t0;
      step('敲了一次刷新，码换新了（没重启）');
      return out;
    }
  } else {
    step(fakeOnline
      ? '账号是假在线，刷新救不回来，直接换一代'
      : 'NapCat 没在跑，跳过刷新，直接重开一代');
  }

  // ④ 慢路：整代换掉。先看清上一代是不是崩了，崩了就顺手把登录档案也换掉。
  out.crash = await recentQqCrash(30).catch(() => null);
  for (let i = 0; i < 5; i++) {
    const k = await napcatKillResidualTree().catch(() => []);
    if (k && k.length) out.killed.push(...k);
    await sleep(700);
    if (!k || !k.length) break;
  }
  step(out.killed.length ? `清掉 ${out.killed.length} 个旧进程` : '没有旧进程要清');
  if (out.crash) {
    out.rotated = await rotateLoginProfile(s).catch(() => null);
    if (out.rotated && out.rotated.ok) {
      // 一定要把新目录传给下一次 start：旧的被占/被崩坏时，只用默认目录等于白换。
      napcatLoginOverride = out.rotated.dir || '';
      step(out.rotated.fallback
        ? '旧登录档案被占着改不了名，换了一个全新目录'
        : '上一代崩在 QQNT.dll，换了一份登录档案');
    } else if (out.rotated && out.rotated.error) {
      step('换登录档案没成：' + out.rotated.error);
    }
  }
  // 用户亲手点的一键出码之后，之前攒下的「刷新失败」账不再算数
  // （不然界面上会一直挂着「刷新一直失败」这句错的提示）。
  loginKeeper.fails = 0; loginKeeper.lastError = '';
  await sleep(1500);
  const started = await napcatHostRun(s, 'start').catch((e) => ({ ok: false, error: e.message }));
  if (started && started.ok === false && !started.alreadyRunning) {
    out.waitedMs = Date.now() - t0;
    out.error = '起不来 NapCat：' + (started.error || started.message || '原因不明');
    return out;
  }
  step('只起了一代 NapCat，等它出码');

  const deadline = t0 + Math.max(30000, Number(waitMs) || 0);
  let cur = null;
  while (Date.now() < deadline) {
    await sleep(1500);
    cur = await napcatQrOnly(s).catch(() => null);
    const h = cur && cur.qr && cur.qr.hash;
    if (h && h !== beforeHash) break;
    cur = null;
  }
  out.waitedMs = Date.now() - t0;
  if (cur && cur.qr) {
    out.ok = true; out.changed = true; out.qr = cur.qr;
    step('新码出来了');
    return out;
  }
  out.error = `清干净、重新起了一代，但 ${Math.round(out.waitedMs / 1000)} 秒内没出新码`;
  return out;
}

async function startNapcat(settings) {
  const dir = napcatShellRoot(settings);
  const launcher = napcatLauncher(dir);
  // Shell 副本里没有 .bat 启动器，只有 NapCatWinBootMain.exe：交给 C++ 宿主拉起，
  // 它才知道要带 --user-data-dir（不带的后果是 QQ 快速登录别的号、永远不出码）。
  const shell = isoShellDir(settings);
  if (shell && (!launcher || shell === dir)) {
    const r = await napcatHostRun(settings, 'start');
    if (!r.ok && Number(r.code) !== 3) throw new Error(r.error || '宿主没把 NapCat 拉起来');
    return { ok: true, via: 'host', launcher: '(C++ 宿主)', shell, running: !!r.running, already: Number(r.code) === 3 };
  }
  if (!launcher) throw new Error(`没在 ${dir} 里找到启动器（扫码登录.bat / start-napcat-A.bat），也不是 Shell 副本（NapCatWinBootMain.exe）`);
  // 同样走隐藏控制台：.bat 起的整棵树（cmd → NapCat → QQ）才不会各自弹窗
  await spawnHiddenConsole('cmd.exe', ['/c', launcher], { cwd: dir });
  return { ok: true, via: 'bat', launcher };
}

// 找出占着 OneBot 端口 / 跑在 NapCat 目录里的进程，杀掉（重启 NapCat 才能让它重出二维码）
async function napcatPids(settings) {
  const dir = napcatShellRoot(settings);
  const dirHint = path.basename(dir).toLowerCase(); // 只认命令行里带这个目录名的进程，别误杀别的
  const skip = new Set([process.pid, process.ppid].filter(Boolean));
  const pids = new Set();
  // ① 占着 OneBot 端口的那个
  try {
    let base = DEFAULT_SETTINGS.qqBaseUrl;
    try { base = new URL(settings.qqBaseUrl || DEFAULT_SETTINGS.qqBaseUrl); } catch { base = new URL(DEFAULT_SETTINGS.qqBaseUrl); }
    const port = Number(base.port) || 80;
    const text = await execFileAsync('netstat', ['-ano', '-p', 'TCP'], { timeout: 15000, windowsHide: true }).then(r => r.stdout).catch(() => '');
    for (const line of text.split(/\r?\n/)) {
      if (!line.includes(':' + port + ' ') && !line.includes(':' + port + '\t')) continue;
      const m = line.trim().match(/\s(\d+)$/);
      const pid = m && Number(m[1]);
      if (pid && !skip.has(pid)) pids.add(pid);
    }
  } catch { /* 拿不到就只靠命令行匹配 */ }
  // ② 命令行里带 NapCat 目录名的进程（NapCat 本体 / 它拉起的 QQ）
  try {
    const ps = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      'Get-CimInstance Win32_Process | Where-Object { $_.CommandLine } | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress',
    ], { timeout: 20000, windowsHide: true });
    const raw = JSON.parse(String(ps.stdout || '[]').trim() || '[]');
    for (const it of [].concat(raw)) {
      const cmd = String((it && it.CommandLine) || '').toLowerCase();
      const pid = Number(it && it.ProcessId);
      if (!pid || skip.has(pid)) continue;
      if (cmd.includes('napcat-restart-test') || cmd.includes('qr-refresh-test')) continue; // 测试脚本自己
      if (!cmd.includes('napcat')) continue;
      if (!cmd.includes(dirHint) && !cmd.includes('napcatonekey')) continue;
      pids.add(pid);
    }
  } catch { /* 没权限就算了 */ }
  return [...pids];
}

function killPids(pids) {
  const killed = [];
  for (const pid of pids) {
    try { execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); killed.push(pid); } catch { /* 已经没了 */ }
  }
  return killed;
}

// 手动的「出新的码」：杀掉旧 NapCat → 重跑启动器 → 等目录里出现新二维码（最多 60 秒）
async function restartNapcat(settings, { force = false } = {}) {
  const dir = napcatShellRoot(settings);
  // Shell 副本：走宿主（stop + start）。已经登录的实例不硬杀——强杀会把登录 profile 写坏，
  // 代价是要重新扫码，这个坑踩过两次了。例外：force=true（用户自己点的「重启出新码」），
  // 那种情况下「已登录」往往是假的（账号被踢了，NapCat 还自称在线），不重启就永远出不了码。
  const shell = isoShellDir(settings);
  if (shell && (!napcatLauncher(dir) || shell === dir)) {
    const before = await napcatHostState(settings).catch(() => null);
    // 端口通 = 会话活着；这时去 stop 就等于把它杀了，代价是重新扫码。宁可不给码。
    if (!force && before && (before.loggedIn || before.httpUp)) {
      return {
        ok: true, via: 'host', shell,
        skipped: '实例活着（已登录 / OneBot 端口通），没动它。真要换号，先点「停止」再重新扫码。',
        rebuilt: false, waitedMs: 0, qr: null,
        login: before.uid ? { uid: before.uid, nick: before.nick || '' } : null,
      };
    }
    const beforeHash = (before && before.qr && before.qr.hash) || '';
    const killed = await napcatHostRun(settings, 'stop').then(r => r.killed || []).catch(() => []);
    await new Promise(r => setTimeout(r, 1200));
    const t0 = Date.now();
    const started = await napcatHostRun(settings, 'start');
    if (!started.ok && Number(started.code) !== 3) throw new Error(started.error || '宿主没把 NapCat 拉起来');
    let st = before;
    let rebuilt = false;
    while (Date.now() - t0 < 60000) {
      await new Promise(r => setTimeout(r, 1200));
      st = await napcatHostState(settings).catch(() => null);
      if (!st) continue;
      if (st.loggedIn) { rebuilt = false; break; } // 已经登录就不用再等码
      const hash = (st.qr && st.qr.hash) || '';
      if (hash && hash !== beforeHash) { rebuilt = true; break; }
    }
    const qr = st && st.qr ? { file: st.qr.file, mtime: st.qr.mtime, fresh: st.qr.fresh } : null;
    return {
      ok: true, via: 'host', shell, killed, rebuilt, waitedMs: Date.now() - t0, qr,
      launcher: '(C++ 宿主)',
    };
  }
  const before = await findNapcatQr(dir).catch(() => null);
  const pids = await napcatPids(settings);
  const killed = killPids(pids);
  await new Promise(r => setTimeout(r, 1200));
  const started = await startNapcat(settings);
  const t0 = Date.now();
  const hashOf = async f => {
    if (!f) return '';
    try { return crypto.createHash('sha1').update(await fsp.readFile(f.file)).digest('hex').slice(0, 16); } catch { return ''; }
  };
  const beforeHash = await hashOf(before);
  let qr = before;
  let rebuilt = false;
  while (Date.now() - t0 < 60000) {
    await new Promise(r => setTimeout(r, 1200));
    const found = await findNapcatQr(dir).catch(() => null);
    if (!found) continue;
    qr = found;
    const hash = await hashOf(found);
    // 内容变了就算换码（mtime 在 copy 覆盖时可能不变，不能只信它）
    if (!before || hash !== beforeHash || found.file !== before.file || found.mtime > (before.mtime || 0)) {
      rebuilt = true;
      markQrSeen(hash);
      break;
    }
  }
  const changed = rebuilt;
  return {
    ok: true,
    launcher: started.launcher,
    killed,
    rebuilt: changed,
    waitedMs: Date.now() - t0,
    qr: qr ? { file: qr.file, mtime: qr.mtime, fresh: qr.fresh } : null,
  };
}

// ---------------------------------------------------------------- NapCat 宿主（C++ / 隔离实例）
// 为什么要它：一个 NapCat 实例只能挂一个 QQ 号，DSH 那边已经占了 echo（3000），
// DeepSeek Local 这边要自己有一份 Shell 副本、自己的号、自己的端口，否则两边抢同一个实例。
// 宿主的进程判定/端口探测/二维码读取全在 C++ 里（napcat/host.cpp），这里只负责拉起和转发。
function napcatHostExe(settings) {
  const custom = String(settings.napcatHost || '').trim();
  if (custom && existsSync(custom)) return custom;
  // 首选：DSL 自带的那份宿主（打包时一起装到 LOCALAPPDATA）
  // 次选：打包后 <app>\napcat\DSLNapCatHost.exe；开发态 <repo>\napcat\out\DSLNapCatHost.exe
  const cands = [
    path.join(napcatHome(), 'host', 'DSLNapCatHost.exe'),
    path.join(ROOT, 'napcat', 'DSLNapCatHost.exe'),
    path.join(ROOT, 'napcat', 'out', 'DSLNapCatHost.exe'),
  ];
  for (const p of cands) if (existsSync(p)) return p;
  return '';
}

// ★ 登录目录的杀手（2026-11-27 连踩两晚，记在这儿别再踩）：
//  目录只要继承了 Low 完整性标签（DSH 沙盒把工作区打成 Low，子目录跟着），
//  QQ 就被拦着直接崩：弹「应用程序错误 0x00000003」、一条日志都不落，
//  表现成「NapCat 起来了、二维码永远不出、3200 永远不通」。
//  所以传 --login 之前先验一遍完整性标签，不行就退回宿主默认 profile（普通 Medium）。
//  注意「只有 Local State」不算坏——正在用的默认 profile 有时看起来也只有一个文件。
async function napcatLoginSafe(login) {
  const dir = String(login || '').trim();
  if (!dir) return { login: '', note: '' };
  if (!existsSync(dir)) return { login: '', note: `登录目录 ${dir} 不存在，用宿主默认` };
  if (await dirIsLowIntegrity(dir)) {
    return { login: '', note: `登录目录 ${dir} 在低完整性标签下（QQ 会被拦着崩），用宿主默认` };
  }
  return { login: dir, note: '' };
}

const lastRivalNote = { at: 0, text: '' };
// 同一台机器上别的 NapCat 安装（例如 NapCatOneKey）如果登了同一个号，会把我们这代的登录踢下线，
// 表现成「刚扫码又被踢」。只报不杀 —— 那是用户自己装的东西。
async function noteRivalNapcat(settings) {
  const mine = napcatShellRoot(settings).toLowerCase();
  const ps = "Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^(NapCatWinBootMain|DSLNapCatHost)\\.exe$' -or ($_.Name -eq 'QQ.exe' -and $_.CommandLine -match 'NapCat') } | ForEach-Object { $_.Name + '|' + [string]$_.CommandLine }";
  const out = await new Promise((resolve) => {
    try {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 15000, windowsHide: true }, (err, stdout) => resolve(err ? '' : String(stdout || '')));
    } catch { resolve(''); }
  });
  const rivals = String(out).split(/\r?\n/).map((s) => s.trim()).filter(Boolean).filter((line) => {
    const low = line.toLowerCase();
    if (low.startsWith('dslnapcathost.exe|')) return false;   // 我们自己的宿主
    if (mine && low.includes(mine)) return false;             // 我们自己的 shell
    return /napcat|shell/i.test(low);
  });
  if (!rivals.length) return [];
  const text = rivals.slice(0, 3).join(' ;; ');
  if (lastRivalNote.text === text && Date.now() - lastRivalNote.at < 30 * 60e3) return rivals;
  lastRivalNote.at = Date.now();
  lastRivalNote.text = text;
  await evLog('napcat', 'warn', '还发现别的 NapCat 实例在跑（可能抢同一个 QQ 号）', text).catch(() => { });
  return rivals;
}

const lastLoginNote = { at: 0, text: '' };
async function noteLoginFallback(text) {
  const now = Date.now();
  if (lastLoginNote.text === text && now - lastLoginNote.at < 30 * 60e3) return;
  lastLoginNote.at = now;
  lastLoginNote.text = text;
  await evLog('napcat', 'warn', '登录目录不能用，这次用宿主默认的', text).catch(() => { });
}

const lowIntegrityCache = new Map();
async function dirIsLowIntegrity(dir) {
  const key = String(dir || '').toLowerCase();
  const hit = lowIntegrityCache.get(key);
  if (hit && Date.now() - hit.at < 10 * 60e3) return hit.low;
  const low = await new Promise((resolve) => {
    try {
      execFile('icacls', [dir], { timeout: 8000, windowsHide: true }, (err, stdout) => {
        if (err) return resolve(false);
        resolve(/Low Mandatory Level/i.test(String(stdout || '')));
      });
    } catch { resolve(false); }
  });
  lowIntegrityCache.set(key, { low, at: Date.now() });
  return low;
}

// override 用来传「已经验过/纠过的登录目录」；传 { login: '' } 就是明确不传 --login。
function napcatHostArgs(settings, override = null) {
  const args = [];
  const shell = napcatShellRoot(settings);
  if (shell) args.push('--shell', shell);
  const login = String((override && 'login' in override ? override.login : settings.napcatLogin) || '').trim();
  if (login) args.push('--login', login);
  args.push('--http-port', String(settings.napcatHttpPort || 3200));
  args.push('--ws-port', String(settings.napcatWsPort || 3201));
  args.push('--webui-port', String(settings.napcatWebuiPort || 6209));
  // 状态文件可指定：沙盒里拿一份伪造的 fails 去演练纠错，不碰真实例（也方便多实例并排）
  const statusPath = String(settings.napcatStatusPath || '').trim();
  if (statusPath) args.push('--status', statusPath);
  return args;
}

// ★ Windows 上 windowsHide:true 走的是 CREATE_NO_WINDOW —— 子进程**没有控制台**。
// 于是 NapCat 自己拉起的下一层（NapCatWinBootMain → QQ.exe 的控制台部分）各自
// CreateProcess 一个新控制台，屏幕上就是一串命令行窗口，而且关掉还会带崩服务。
// 正确做法是给它一个「存在但隐藏」的控制台：由 PowerShell 的 Start-Process
// -WindowStyle Hidden 启动（CREATE_NEW_CONSOLE + SW_HIDE），目标进程拥有一个隐藏
// 控制台，后代继承它，就不会再各自弹窗。
//
// 两条实测结论（2026-11-27）：
// ① VBS（wscript + WScript.Shell.Run ",0"）在本机不可用：cscript 直接报
//    「变量未定义: 'sh'」，wscript 那条还残留进程。
// ② `stdio: 'ignore'` 会让 PowerShell 里这句 Start-Process **什么都不做**
//    （同一命令换成默认管道就正常执行）。所以这里**不能用 stdio: 'ignore'**，
//    改成把输出接走丢掉；PowerShell 跑完自己退出，不会挂住。
async function spawnHiddenConsole(exe, args = [], { cwd } = {}) {
  const dir = cwd || path.dirname(exe) || process.cwd();
  const pq = (s) => "'" + String(s).replace(/'/g, "''") + "'";
  const argList = args.length ? ' -ArgumentList ' + args.map(pq).join(',') : '';
  const ps =
    `Start-Process -WindowStyle Hidden -WorkingDirectory ${pq(dir)} -FilePath ${pq(exe)}${argList}`;
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true });
  try { child.stdout && child.stdout.resume(); } catch { }
  try { child.stderr && child.stderr.resume(); } catch { }
  child.on('error', () => { });
  child.unref();
  return { ok: true, via: 'start-process-hidden', exe, cmdLine: [exe, ...args].join(' '), ps };
}

/** 日志目录里最新的 mtime（毫秒）；目录不存在就给 0 —— 用来判断新一代有没有真的跑起来 */
async function newestMtime(dir) {
  try {
    const names = await fsp.readdir(dir);
    let best = 0;
    for (const n of names) {
      const st = await fsp.stat(path.join(dir, n)).catch(() => null);
      if (st && st.isFile() && st.mtimeMs > best) best = st.mtimeMs;
    }
    return best;
  } catch {
    return 0;
  }
}

/**
 * 最近几分钟有没有 QQ.exe 的「应用程序错误」。
 * 2026-11-27 实测：QQ 在 QQNT.dll 里以 0x80000003 崩掉时 NapCat 一声不响
 * （日志一行不落、二维码不写、3200 永远不通），只有系统事件日志里看得出来。
 * 错误偏移固定 0x0000000007776276 —— 两代 QQ 抢同一个 login profile 时就是这个样子。
 */
async function recentQqCrash(minutes = 10) {
  const ps = [
    "$ErrorActionPreference='SilentlyContinue'",
    `$ev = Get-WinEvent -FilterHashtable @{LogName='Application'; ProviderName='Application Error'; StartTime=(Get-Date).AddMinutes(-${Math.max(1, minutes)})} -MaxEvents 40`,
    "$hit = $ev | Where-Object { $_.Message -match 'QQ\\.exe' -and $_.Message -match 'QQNT' } | Select-Object -First 1",
    "if (-not $hit) { exit 0 }",
    "$m = $hit.Message",
    "$code = ([regex]::Match($m, '异常代码[:：]\\s*(\\S+)')).Groups[1].Value",
    "$off = ([regex]::Match($m, '错误偏移[:：]\\s*(\\S+)')).Groups[1].Value",
    "$hit.TimeCreated.ToString('HH:mm:ss') + '|' + $code + '|' + $off",
  ].join('; ');
  const out = await new Promise((resolve) => {
    try {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 20000, windowsHide: true }, (err, stdout) => resolve(err ? '' : String(stdout || '').trim()));
    } catch { resolve(''); }
  });
  if (!out) return null;
  const parts = out.split('|');
  return { at: parts[0] || '', code: parts[1] || '', offset: parts[2] || '', module: 'QQNT.dll' };
}

/**
 * 换一份登录档案。2026-11-27 实测：这是唯一真正治好「QQ 一起来就崩、一个码都不出」的动作。
 * 旧档案改名留底（<dir>.bak-HHmmss），不删；只保留最近 3 份，多的清掉。
 */
async function rotateLoginProfile(settings) {
  const safe = await napcatLoginSafe(settings.napcatLogin).catch(() => null);
  const dir = (safe && safe.login) || path.join(napcatHome(), 'host', 'login');
  if (!dir) return null;
  const stamp = new Date().toTimeString().slice(0, 8).replace(/:/g, '');
  const bak = `${dir}.bak-${stamp}`;
  if (!existsSync(dir)) {
    try { await fsp.mkdir(dir, { recursive: true }); } catch { }
    return { ok: true, fresh: true, dir };
  }
  // 2026-11-27 22:14 实测：改名会撞 EPERM —— 旧一代哪怕只剩个僵尸进程，登录目录里
  // 也还有被 QQ 打开着的文件，Windows 不让整个目录改名。所以：清进程 → 重试几次；
  // 还是不行就换一个全新的目录名（--login 是可覆盖参数），不去碰那个被占着的旧目录。
  let lastErr = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await fsp.rename(dir, attempt === 1 ? bak : `${dir}.bak-${stamp}-${attempt}`);
      await fsp.mkdir(dir, { recursive: true });
      lastErr = '';
      break;
    } catch (e) {
      lastErr = String((e && e.message) || e);
      await napcatKillResidualTree().catch(() => []);
      await new Promise((r) => setTimeout(r, 1200));
    }
  }
  if (lastErr) {
    const fresh = `${path.dirname(dir)}${path.sep}login-${stamp}`;
    try {
      await fsp.mkdir(fresh, { recursive: true });
      return { ok: true, fallback: true, dir: fresh, from: dir, error: lastErr };
    } catch (e) {
      return { ok: false, dir, error: `${lastErr}；换新目录也没成：${String((e && e.message) || e)}` };
    }
  }
  const bakOut = bak;
  try {
    const parent = path.dirname(dir);
    const base = path.basename(dir) + '.bak-';
    const olds = (await fsp.readdir(parent)).filter((n) => n.startsWith(base)).sort();
    for (const n of olds.slice(0, Math.max(0, olds.length - 3))) {
      await fsp.rm(path.join(parent, n), { recursive: true, force: true }).catch(() => { });
    }
  } catch { }
  return { ok: true, from: dir, to: bakOut };
}

// 用户点「一键出码」时如果换了登录档案（尤其是旧目录被占、改用全新目录那种），
// 下一次 start 必须用这份新目录当 --login，否则又会去用那份已经被 QQ 崩坏的旧档案。
let napcatLoginOverride = '';

/**
 * 「起来了但要确认它真活着」——隐藏控制台起 NapCat 时踩过的坑（2026-11-27）：
 * 有时 QQ 进程起来了、NapCat 那层却完全不初始化：日志目录一个新文件都不落、3200 永远不通。
 * 这里盯 100 秒，没动静就清掉重来一次（只重试一次，不无限拉进程树）。
 */
async function napcatStartWatch(settings, exe, logDir, stampBefore, startArgs = []) {
  const deadline = Date.now() + 100000;
  let moved = false;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 5000));
    const now = await newestMtime(logDir);
    if (now && now > stampBefore) { moved = true; break; }
    const qr = await napcatQrOnly(settings).catch(() => null);
    if (qr && qr.hash && qr.fresh) { moved = true; break; }
  }
  if (moved) return { ok: true, retried: false };
  // 2026-11-27 实测（两次，错误偏移完全一致）：真正治好「QQ 一起来就崩、一个码都不出」的
  // 不是再起一次，而是把登录档案换掉。旧档案里残留的登录态会让 QQ.exe 在 QQNT.dll 里
  // 以 0x80000003 崩（偏移 0x0000000007776276），NapCat 那层根本等不到登录。
  const crash = await recentQqCrash().catch(() => null);
  await evLog('napcat', 'warn', '这一代 NapCat 没起来（100 秒没日志、没码）', {
    waitedSec: 100, logDir, exe, crash, crashed: !!crash,
  }).catch(() => { });
  const killed = await napcatKillResidualTree().catch(() => []);
  await new Promise((r) => setTimeout(r, 2500));
  const rotated = await rotateLoginProfile(settings).catch(() => null);
  if (rotated && rotated.ok) {
    await evLog('napcat', 'warn', '换了一份登录档案（旧的留着，可能需要重新扫码）', rotated).catch(() => { });
  }
  const stamp2 = await newestMtime(logDir);
  await spawnHiddenConsole(exe, ['start', ...startArgs], { cwd: path.dirname(exe) }).catch(() => { });
  await evLog('napcat', 'info', '已重试启动 NapCat', { killed, stamp2 }).catch(() => { });
  return { ok: false, retried: true, killed, crash, rotated };
}

// 上一次真正把宿主拉起来的时刻。用来区分「还在起」和「上一代已经死了、只剩残骸」。
let napcatLastStartAt = 0;

async function napcatHostRun(settings, verb, extraArgs = []) {
  // start 单独走：① 起的过程会阻塞几分钟，await 等于卡死调用方；
  // ② 必须用隐藏控制台起，否则 NapCat 的下层进程各自弹命令行窗口。
  if (verb === 'start') {
    const exe0 = napcatHostExe(settings);
    if (!exe0) return { ok: false, error: '没找到 DSLNapCatHost.exe（先跑 napcat/build.ps1 编译）', exe: '' };
    const st0 = await napcatHostRun(settings, 'status').catch(() => null);
    if (st0 && Array.isArray(st0.pids) && st0.pids.length) {
      // 2026-11-27 实测：stop 只停宿主自己那两个进程，QQ 子树会留在进程表里，
      // 于是下一次 start 在这里被判成「已经在跑」，用户点了启动什么都不会发生。
      // 判据改成：真的能用（端口通或已登录）才算在跑；刚起 2 分钟内的算「还在起」。
      const alive = !!(st0.httpUp || st0.loggedIn);
      const starting = Date.now() - napcatLastStartAt < 120000;
      if (alive || starting) {
        return { ok: true, verb, alreadyRunning: true, code: 3, exe: exe0, message: '宿主已经在跑' };
      }
    }
    // 2026-11-27 实测：停掉一代之后「紧接着」起新一代，QQ 会起来但 NapCat 那层根本
    // 不初始化（日志目录一个新文件都不落、3200 永远不通）。等它彻底断干净再起就好使。
    // 所以起之前先清残留、再等 2.5 秒。
    const leftovers = await napcatKillResidualTree().catch(() => []);
    if (leftovers && leftovers.length) await new Promise((r) => setTimeout(r, 2500));
    // 登录目录先验一遍：低完整性 → QQ 一起就崩，宁可用宿主默认 profile。
    // napcatLoginOverride：一键出码换档案时若旧目录被占、改用了全新目录，这里必须跟着换。
    const safeLogin = await napcatLoginSafe(napcatLoginOverride || settings.napcatLogin);
    if (safeLogin.note) await noteLoginFallback(safeLogin.note);
    // 别的 NapCat 安装也登同一个号时会互相踢，只在事件里报一声（不杀别人的东西）。
    noteRivalNapcat(settings).catch(() => { });
    const startArgs = [...napcatHostArgs(settings, { login: safeLogin.login }), ...extraArgs];
    // 起之前记下日志目录最新时间，用来判断这一代到底有没有真的跑起来。
    const logDir = path.join(napcatShellRoot(settings), 'logs');
    // 2026-11-27 实测：robocopy 搬 Shell 时排掉了 logs/ 和 cache/，
    // 缺这两个目录时 NapCat 一声不响地卡住（不落日志、不写二维码、端口永不通）。
    // 起之前先把它们建出来，几毫秒的事。
    try {
      await fsp.mkdir(logDir, { recursive: true });
      await fsp.mkdir(path.join(napcatShellRoot(settings), 'cache'), { recursive: true });
      // 宿主把工作目录推成 <shell 的父目录>\config（= <napcatHome()>\config）。缺了它同样卡住。
      await fsp.mkdir(path.join(napcatHome(), 'config'), { recursive: true });
    } catch { }
    const stampBefore = await newestMtime(logDir);
    try {
      await spawnHiddenConsole(exe0, ['start', ...startArgs], { cwd: path.dirname(exe0) });
      napcatLastStartAt = Date.now();
      // 新一代起来了，之前攒下的「刷新失败」账不再算数：否则界面会一直挂着
      // 「刷新一直失败，它会自动重启」这句错提示（22:01 手工单代重启后复现过）。
      loginKeeper.fails = 0; loginKeeper.lastError = '';
    } catch (e) {
      return { ok: false, verb, error: String((e && e.message) || e), exe: exe0 };
    }
    // 起完盯一段时间：100 秒内日志目录没动静 = 这一代是死的，清掉重来一次。
    // 不 await（起一台要几分钟，等它就把接口卡住了）。
    napcatStartWatch(settings, exe0, logDir, stampBefore, startArgs).catch(() => { });
    return {
      ok: true, verb, spawned: true, alreadyRunning: false, code: 0, exe: exe0,
      loginFallback: safeLogin.note || '', message: '已用隐藏控制台拉起',
    };
  }
  const exe = napcatHostExe(settings);
  if (!exe) return { ok: false, error: '没找到 DSLNapCatHost.exe（先跑 napcat/build.ps1 编译）', exe: '' };
  const r = await runCli(exe, [verb, ...napcatHostArgs(settings), ...extraArgs], { timeoutMs: 90000 });
  // stop 只停宿主自己那两个进程，QQ 子树会留着（下一次 start 会被误判「已经在跑」，也会去抢登录态）。
  if (verb === 'stop') {
    // 2026-11-27 实测：单杀一轮不够。NapCatWinBootMain 会把 QQ 子树再拉起来
    // （18792 死了、22636 顶上），所以要连着清几轮，直到真的一个都不剩。
    for (let i = 0; i < 5; i++) {
      const killed = await napcatKillResidualTree().catch(() => []);
      await new Promise((r) => setTimeout(r, 700));
      if (!killed || !killed.length) break;
    }
  }
  // 宿主默认输出缩进过的 JSON（多行），先整体解析；解析不了再退化成「取最后一行」
  let data = null;
  const text = String(r.out || '').trim();
  try { data = JSON.parse(text); } catch {
    try { data = JSON.parse(text.split(/\r?\n/).filter(Boolean).pop() || 'null'); } catch { data = null; }
  }
  // 宿主还会在 JSON 前后打几行人话（例如「[host] 已停止 2 个进程」），
  // 整体和末行都不成立时，把第一对 { } 之间那段抠出来再试一次。
  if (!data) {
    const a = text.indexOf('{');
    const b = text.lastIndexOf('}');
    if (a >= 0 && b > a) {
      try { data = JSON.parse(text.slice(a, b + 1)); } catch { data = null; }
    }
  }
  if (!data) {
    // start / stop 这类动词宿主只回一行人话（退出码 0 = 成功、3 = 已经在跑），没有 JSON
    const msg = String(text || r.err || '').trim();
    const code = Number(r.code);
    if (verb === 'start' || verb === 'stop') {
      return { ok: code === 0 || code === 3, verb, message: msg, alreadyRunning: code === 3, exe, code };
    }
    return { ok: false, error: (msg || '宿主没有输出 JSON').slice(0, 400), exe, code };
  }
  return { ...data, exe, code: r.code, hostOk: r.ok };
}

/** 一份隔离实例的完整状态：宿主 JSON + 二维码 dataUrl */
async function napcatHostState(settings) {
  const st = await napcatHostRun(settings, 'status');
  // fails / warning 只活在「看门狗那个进程」的内存里：单独跑一次 status 永远是 0，
  // 所以这里把状态文件里持久化的那两样读出来盖上去，纠错才看得见真实的失败次数。
  try {
    const persistedPath = String(settings.napcatStatusPath || '').trim() ||
      path.join(path.dirname(String(settings.napcatHost || napcatHostExe(settings) || '')), 'state', 'host-status.json');
    if (persistedPath && existsSync(persistedPath)) {
      const saved = JSON.parse(await fsp.readFile(persistedPath, 'utf8'));
      if (saved && typeof saved === 'object') {
        if (Number(saved.fails) > 0) st.fails = Number(saved.fails);
        if (saved.warning) st.warning = String(saved.warning);
        if (saved.phase && !st.phase) st.phase = String(saved.phase);
        st.persistedAt = saved.ts || '';
      }
    }
  } catch { /* 状态文件读不到就当没有 */ }
  if (st.ok && st.qrExists && st.qrPath) {
    try {
      const buf = await fsp.readFile(st.qrPath);
      const hash = crypto.createHash('sha1').update(buf).digest('hex').slice(0, 16);
      st.qr = {
        file: st.qrPath, mtime: st.qrMtime * 1000, size: buf.length, hash,
        fresh: observeQr(hash, st.qrMtime * 1000),
        dataUrl: 'data:image/png;base64,' + buf.toString('base64'),
        servedAt: Date.now(),
      };
    } catch { st.qr = null; }
  }
  return st;
}

// ---------------------------------------------------------------- 推送（把消息主动推到 QQ）
// 一道权限门：settings.pushEnabled（默认开）。关掉之后所有推送接口一律 403，免得误触。
// 推的对象：优先 body 里给的 uid/group，其次 settings.pushUid，最后回落到 qqUid。
async function pushSend({ text, uid = '', group = '', kind = 'manual' } = {}) {
  const settings = await loadSettings();
  if (settings.pushEnabled === false) {
    const e = new Error('推送权限关着（设置 → QQ 推送：打开「允许主动推送」）');
    e.code = 'PUSH_OFF';
    throw e;
  }
  const body = String(text || '').trim();
  if (!body) throw new Error('推送内容为空');
  if (body.length > 4000) throw new Error('推送内容太长（上限 4000 字）');
  const cfg = effQqConfig(settings);
  const toGroup = String(group || '').replace(/[^\d]/g, '');
  const toUid = String(uid || settings.pushUid || settings.qqUid || '').replace(/[^\d]/g, '');
  if (!toUid && !toGroup) throw new Error('没有推送目标：先填一个 QQ 号');
  const target = toGroup ? { ...cfg, group: toGroup, uid: '' } : { ...cfg, uid: toUid, group: '' };
  const r = toGroup ? await sendGroup(target, body) : await sendPrivate(target, body);
  qqState.sent += 1;
  qqRemember({ dir: 'out', text: body, messageId: String(r.message_id || ''), to: toGroup ? 'group:' + toGroup : 'private:' + toUid, kind });
  return {
    ok: true,
    to: toGroup ? 'group' : 'private',
    uid: toGroup ? '' : toUid,
    group: toGroup,
    messageId: String(r.message_id || ''),
  };
}

// ---------------------------------------------------------------- 自动纠错（隔离实例的自愈）
// 只做「能自动判断 + 能自动修」的三件：
//   1) 差 OneBot 配置（账号换过/配置丢了）→ 按当前账号补一份 3200/3201 的，然后重启实例；
//   2) 进程反复起不来、二维码一直不变（登录态被写坏）→ 把登录目录改名备份、建新的，标记需要重新扫码；
//   3) 修完推一条 QQ 消息告诉人（如果那时候通道是通的）。
// 不做的事：不去猜模型错误、不自动改 Key。
const healState = { at: 0, rounds: 0, actions: [], needLogin: false, needCaptcha: '', lastError: '', log: [] };
// 掉线计时：QQ 进程还在、但 OneBot 端口不通 —— 宿主 supervisor 对这种状态只等不救。
// 2026-11-25 的教训：日志里 KickedOffLine = 服务端把登录态作废了，重启进程只会起来停在「等扫码」，
// 救不回来还加重风控。所以被踢就只提醒人扫码；只有「没被踢、像网络断」才重启一次试试。
const healDown = { since: 0, restarts: 0, lastRestart: 0, lastNote: 0, lastLoginTry: 0, loginTries: 0, why: '' };

function healLog(line) {
  const s = `[${new Date().toLocaleString('zh-CN', { hour12: false })}] ${line}`;
  healState.log.push(s);
  if (healState.log.length > 40) healState.log.splice(0, healState.log.length - 40);
  fs.promises.appendFile(path.join(DATA, 'napcat-heal.log'), s + '\n').catch(() => {});
}

/**
 * 弹一条 Windows 通知。QQ 掉线时自己的推送通道（OneBot）也断了，
 * 只剩本机能叫人；失败一律静默，别让提醒本身再出问题。
 */
function toastLocal(title, text) {
  try {
    const q = s => String(s || '').replace(/'/g, "''");
    const ps = [
      "$ErrorActionPreference='SilentlyContinue'",
      '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null',
      '$t = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)',
      "$n = $t.GetElementsByTagName('text')",
      `$n.Item(0).AppendChild($t.CreateTextNode('${q(title)}')) > $null`,
      `$n.Item(1).AppendChild($t.CreateTextNode('${q(text)}')) > $null`,
      "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('DeepSeek Local').Show([Windows.UI.Notifications.ToastNotification]::new($t))",
    ].join('\n');
    const b64 = Buffer.from(ps, 'utf16le').toString('base64');
    const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', b64], { stdio: 'ignore', windowsHide: true });
    p.on('error', () => {});
    p.unref?.();
  } catch { /* 提醒失败不影响主流程 */ }
}

/**
 * 从 NapCat 最新一份日志的尾部捞「为什么掉线」。
 * KickedOffLine = 服务端把这一端踢了（同号在别处登录 / 风控），不是进程崩了。
 * 只回一行摘要，读不到就回空串 —— 诊断用，不影响救活流程。
 */
function napcatDownReason(settings) {
  try {
    const dir = path.join(napcatShellRoot(settings), 'logs');
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.log'))
      .map(f => {
        const p = path.join(dir, f);
        return { p, t: fs.statSync(p).mtimeMs };
      })
      .sort((a, b) => b.t - a.t);
    if (!files.length) return '';
    const buf = fs.readFileSync(files[0].p, 'utf8').slice(-12000);
    // 踢线那行往往不是最后一行（后面紧跟「账号状态变更为离线」「正在重启 Worker」），
    // 所以先单独找 KickedOffLine：找得到就用它，救活策略要靠这一行区分「被踢」和「网络断」。
    const kickedHits = buf.match(/.*(KickedOffLine|登录已失效).*/g);
    const hits = kickedHits && kickedHits.length
      ? kickedHits
      : buf.match(/.*(账号状态变更为离线|正在重启 Worker).*/g);
    if (!hits || !hits.length) return '';
    const last = hits[hits.length - 1].trim();
    // 去掉时间戳和级别前缀，留「[KickedOffLine] [下线通知] …」这段人看得懂的
    return last.replace(/^\d\d-\d\d \d\d:\d\d:\d\d\s+\[[a-z]+\]\s*/, '').replace(/^.*?\|\s*/, '').slice(0, 160);
  } catch { return ''; }
}

function onebotTemplate(httpPort, wsPort) {
  return {
    network: {
      httpServers: [{ name: 'dsl-http', enable: true, port: httpPort, host: '127.0.0.1', enableCors: true, enableWebsocket: false, messagePostFormat: 'array', token: '' }],
      httpSseServers: [],
      httpClients: [],
      websocketServers: [{ name: 'dsl-ws', enable: true, host: '127.0.0.1', port: wsPort, messagePostFormat: 'array', reportSelfMessage: false, token: '', enableForcePushEvent: true }],
      websocketClients: [],
      plugins: [],
    },
    musicSignUrl: '',
    enableLocalFile2Url: false,
    parseMultMsg: false,
    imageDownloadProxy: '',
  };
}

/** 当前已经登录过的账号（config 里 napcat_<uin>.json 的 uin） */
function napcatUins(shell) {
  try {
    return fs.readdirSync(path.join(shell, 'config'))
      .map(n => /^napcat_(\d+)\.json$/.exec(n))
      .filter(Boolean).map(m => m[1]);
  } catch { return []; }
}

/** 差一 OneBot 配置就补；返回补过的 uin 列表 */

// ---------------- NapCat WebUI 登录通道（不走 OneBot） ----------------
// 认证口径（2026-11-25 实测）：POST /api/auth/login 的 body 是 { hash: sha256(token + '.napcat') }，
// 回 { code:0, data:{ Credential } }，之后请求带 Authorization: Bearer <Credential>。
// webui.json 里的 port 不一定可信（本机写 6099、实际听 6209），端口一律用设置里的 napcatWebuiPort。
let webuiCred = { token: '', cred: '', at: 0 };

function napcatWebuiFile(settings) {
  const shell = napcatShellRoot(settings);
  return shell && existsSync(shell) ? path.join(shell, 'config', 'webui.json') : '';
}

function napcatWebuiToken(settings) {
  const f = napcatWebuiFile(settings);
  if (!f) return '';
  try { return String(JSON.parse(fs.readFileSync(f, 'utf8')).token || ''); } catch { return ''; }
}

function webuiPost(port, pathname, body, cred) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(body || {}), 'utf8');
    const headers = { 'content-type': 'application/json', 'content-length': payload.length };
    if (cred) headers.authorization = 'Bearer ' + cred;
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method: 'POST', headers, timeout: 15000 }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        try { resolve(JSON.parse(text)); } catch { resolve({ code: -1, message: text.slice(0, 200) }); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('WebUI 请求超时（' + pathname + '）')));
    req.end(payload);
  });
}

async function napcatWebuiCred(settings, force = false) {
  const token = napcatWebuiToken(settings);
  if (!token) throw new Error('读不到 WebUI token（' + (napcatWebuiFile(settings) || '没配 napcatShell') + '）');
  if (!force && webuiCred.token === token && webuiCred.cred && Date.now() - webuiCred.at < 30 * 60e3) return webuiCred.cred;
  const port = Number(settings.napcatWebuiPort) || 6209;
  const hash = crypto.createHash('sha256').update(token + '.napcat').digest('hex');
  const r = await webuiPost(port, '/api/auth/login', { hash }, '');
  if (!r || r.code !== 0 || !r.data || !r.data.Credential) throw new Error('WebUI 登录失败：' + ((r && r.message) || '没有 Credential'));
  webuiCred = { token, cred: r.data.Credential, at: Date.now() };
  return webuiCred.cred;
}

async function napcatWebuiCall(settings, name, body = {}) {
  const port = Number(settings.napcatWebuiPort) || 6209;
  let cred = await napcatWebuiCred(settings);
  let r = await webuiPost(port, '/api/QQLogin/' + name, body, cred);
  if (r && r.code === -1 && /Unauthorized|token/i.test(String(r.message || ''))) {
    cred = await napcatWebuiCred(settings, true);
    r = await webuiPost(port, '/api/QQLogin/' + name, body, cred);
  }
  return r;
}

// 密码登录只存 MD5（NapCat 的口径就是 MD5），不落明文；文件在 data\napcat-login.json
const NAPCAT_LOGIN_FILE = path.join(DATA, 'napcat-login.json');

function napcatSavedLogin() {
  try {
    const o = JSON.parse(fs.readFileSync(NAPCAT_LOGIN_FILE, 'utf8')) || {};
    return o.uin && o.passwordMd5 ? o : null;
  } catch { return null; }
}

function napcatSaveLogin(uin, passwordMd5) {
  try {
    fs.mkdirSync(DATA, { recursive: true });
    fs.writeFileSync(NAPCAT_LOGIN_FILE, JSON.stringify({ uin: String(uin), passwordMd5, at: new Date().toISOString() }, null, 2), 'utf8');
    return true;
  } catch { return false; }
}

function napcatForgetLogin() {
  try { fs.unlinkSync(NAPCAT_LOGIN_FILE); return true; } catch { return false; }
}

/** 等 QQ 真的登上去（SetQuickLogin / PasswordLogin 只是「请求已发送」，要再看状态） */
async function napcatWaitLogin(settings, ms = 20000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    await new Promise(r => setTimeout(r, 1500));
    try {
      const r = await napcatWebuiCall(settings, 'CheckLoginStatus');
      if (r && r.code === 0 && r.data && r.data.isLogin) return true;
    } catch { /* WebUI 可能正在重启，接着等 */ }
  }
  return false;
}

/**
 * 被踢之后自动登录一次：先快速登录（本地有凭据），不行再账号密码（存过 MD5）。
 * 两条都失败就返回原因，交给上层弹通知要人扫码 —— 不反复重试，免得招风控。
 */
async function napcatAutoLogin(settings) {
  const saved = napcatSavedLogin();
  const uin = saved ? String(saved.uin) : (napcatUins(settings.napcatShell)[0] || '');
  if (!uin) return { ok: false, error: '没有可用账号（既不记得密码，也没有登录过的号）' };
  try {
    const r = await napcatWebuiCall(settings, 'SetQuickLogin', { uin });
    // 「QQ Is Logined」不是失败：说明还有一条登录态在，确认一下就算成功。
    const already = r && r.code !== 0 && /is\s*logined|already/i.test(String(r.message || ''));
    if (r && (r.code === 0 || already) && await napcatWaitLogin(settings, 15000)) return { ok: true, how: '快速登录', uin };
  } catch { /* 快速登录不可用就往下走 */ }
  if (saved && saved.passwordMd5) {
    try {
      const r = await napcatWebuiCall(settings, 'PasswordLogin', { uin: saved.uin, passwordMd5: saved.passwordMd5 });
      if (r && r.code === 0 && await napcatWaitLogin(settings, 25000)) return { ok: true, how: '账号密码登录', uin: saved.uin };
      const d = (r && r.data) || {};
      // 要人过验证时把链接带出去：机器自己过不了，得让人在手机上点一下。
      if (d.needCaptcha) return { ok: false, uin: saved.uin, needCaptcha: d.proofWaterUrl || '', error: '要过短信验证（点链接在手机上确认）' };
      return { ok: false, uin: saved.uin, error: d.needNewDevice ? '新设备验证没过（要给新设备授权）' : ((r && r.message) || '密码登录被拒') };
    } catch (e) { return { ok: false, uin, error: e.message }; }
  }
  return { ok: false, uin, error: '快速登录没成功，也没存密码' };
}

function ensureOnebotConfigs(settings) {
  const shell = napcatShellRoot(settings);
  if (!shell || !existsSync(shell)) return [];
  const httpPort = Number(settings.napcatHttpPort) || 3200;
  const wsPort = Number(settings.napcatWsPort) || 3201;
  const fixed = [];
  for (const uin of napcatUins(shell)) {
    const f = path.join(shell, 'config', `onebot11_${uin}.json`);
    let need = false;
    if (!existsSync(f)) need = true;
    else {
      try {
        const cur = JSON.parse(fs.readFileSync(f, 'utf8'));
        const http = (cur?.network?.httpServers || [])[0];
        const ws = (cur?.network?.websocketServers || [])[0];
        if (!http || !ws || Number(http.port) !== httpPort || Number(ws.port) !== wsPort) need = true;
      } catch { need = true; }
    }
    if (need) {
      fs.writeFileSync(f, JSON.stringify(onebotTemplate(httpPort, wsPort), null, 2), 'utf8');
      fixed.push(uin);
      healLog(`补了 OneBot 配置：config/onebot11_${uin}.json（${httpPort}/${wsPort}）`);
    }
  }
  return fixed;
}

/** 登录目录轮换：把可疑的旧目录改成 login-broken-<时间戳>，再建一个空的 */
function rotateLoginDir(login) {
  const dir = String(login || '').trim();
  if (!dir) return '';
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const bak = `${dir}-broken-${stamp}`;
  try {
    if (existsSync(dir)) fs.renameSync(dir, bak);
    fs.mkdirSync(dir, { recursive: true });
    healLog(`登录目录重置：旧目录改名成 ${path.basename(bak)}（可以删），新建了空目录，需要重新扫码`);
    return bak;
  } catch (e) {
    healLog(`登录目录重置失败：${e.message}`);
    return '';
  }
}

/**
 * 跑一轮自检 + 自修。force=true 时不看节流，立刻动手。
 * 返回 { actions, state }：actions 是本轮真做过的事。
 */
async function napcatHealOnce({ force = false } = {}) {
  const settings = await loadSettings();
  if (settings.napcatAutoHeal === false && !force) return { ok: true, skipped: 'auto-heal-off', actions: [] };
  // 2026-11-27 实测：自动纠错看到「进程在、OneBot 不通」就重启，可那时候这一代可能
  // 刚拉起来、正在等扫码。两代 QQ 抢同一个 login profile，后起的那一代会在 QQNT.dll 里
  // 以 0x80000003 崩掉（错误偏移固定 0x0000000007776276），一个码都不出 —— 越纠越坏。
  // 所以刚起 3 分钟内一律不判掉线、不动手。
  if (!force && napcatLastStartAt && Date.now() - napcatLastStartAt < 180000) {
    return { ok: true, skipped: 'just-started', actions: [] };
  }
  const st = await napcatHostState(settings).catch(e => ({ ok: false, error: e.message }));
  const actions = [];
  healState.at = Date.now();
  healState.rounds += 1;
  healState.actions = [];
  healState.lastError = '';
  if (!st || st.ok === false) {
    healState.lastError = (st && st.error) || '读不到宿主状态';
    // 宿主本身都没法问 → 交给计划任务/看门狗，这里不动手
    return { ok: false, actions, state: healState };
  }
  if (st.loggedIn) {
    // 在线：顺手把 OneBot 配置校一遍（有些版本会在登录后重写配置，端口可能被改回默认）
    const fixed = ensureOnebotConfigs(settings);
    if (fixed.length) {
      await napcatHostRun(settings, 'stop').catch(() => null);
      await napcatHostRun(settings, 'start').catch(() => null);
      const a = `在线但 OneBot 配置不对，已补 (${fixed.join(',')}) 并重启实例`;
      actions.push(a); healLog(a);
    }
    healState.needLogin = false;
    healState.needCaptcha = '';
    healDown.since = 0;
    healDown.restarts = 0;
    healDown.loginTries = 0;
    healDown.lastLoginTry = 0;
    healDown.why = '';
  } else {
    const alive = (Number(st.processCount) || 0) > 0 || (Array.isArray(st.pids) && st.pids.length > 0);
    if (alive && !st.httpUp) {
      // 进程都还在、OneBot 却不通 —— 这就是「登录被挤下线」的样子。
      // 宿主的 supervisor 在这种状态下只写 waiting-login 干等，永远不重启，所以这里补上救援。
      if (!healDown.since) {
        healDown.since = Date.now();
        healDown.why = napcatDownReason(settings);
        healLog(`掉线：OneBot 不通（${st.processCount || 0} 个进程还活着）${healDown.why ? '，日志说：' + healDown.why : ''}`);
      }
      const down = Date.now() - healDown.since;
      const kicked = /KickedOffLine|登录已失效/.test(healDown.why);
      // 2026-11-27：这里原来会自己试「快速登录 → 账密登录」。后来定下的方向是
      // 不指望被踢之后自动登回来（快速登录会被风控、账密登录要过手机确认，成功率都不稳），
      // 改成把力气全花在人工登录保障上：保证手上那张码是新的、且只有一代 QQ 在跑。
      // napcatAutoLogin 仍留着，但只给用户手动点「快速登录」用，不再自己触发。
      if (kicked && Date.now() - loginKeeper.lastKickAt > 10 * 60e3) {
        loginKeeper.lastKickAt = Date.now();
        loginKeeper.kickReason = String(healDown.why || '').slice(0, 200);
        evLog('qq', 'warn', '被踢下线了，等人工扫码', { why: loginKeeper.kickReason, downSec: Math.round(down / 1000) }).catch(() => {});
      }
      // 人工登录保障：没登上去就让「磁盘上那张码」一直保持新鲜。
      // 逻辑抽到 napcatKeepQrFresh 里了 —— 因为它不该只活在自动纠错里（autoHeal 关掉时也得跑）。
      {
        const a = await napcatKeepQrFresh(settings).catch(() => '');
        if (a) { actions.push(a); healLog(a); }
      }
      // 没被踢（多半是网络断）时重启一次，值得一试；被踢就重启没意义，只会停在等扫码。
      // 2026-11-27 实测：二维码还是新的 = 这边正等人扫码，不是「坏了」。这时候重启会拉起
      // 第二代 QQ 抢同一个 login profile，新那代在 QQNT.dll 里 0x80000003 崩掉（偏移固定），
      // 一个码都不出 —— 越纠越坏。所以「正在等扫码」一律不重启。
      const qrNow = await napcatQrOnly(settings).catch(() => null);
      const waitingScan = !!(qrNow && qrNow.fresh);
      if (!kicked && !waitingScan && healDown.restarts < 1 && down >= 45e3 && Date.now() - healDown.lastRestart > 30e3) {
        await napcatHostRun(settings, 'stop').catch(() => null);
        await napcatHostRun(settings, 'start').catch(() => null);
        healDown.restarts += 1;
        healDown.lastRestart = Date.now();
        const a = `掉线 ${Math.round(down / 1000)} 秒（像是网络断、不是被踢），已重启一次试试${healDown.why ? '｜' + healDown.why : ''}`;
        actions.push(a); healLog(a);
      } else if ((kicked || healDown.restarts >= 1) && down >= (kicked ? 60e3 : 150e3)) {
        healState.needLogin = true;
        // 30 分钟才提醒一次，别把人烦死；提醒在本地弹窗，因为 QQ 通道这时候自己就是断的
        if (Date.now() - healDown.lastNote > 30 * 60e3) {
          healDown.lastNote = Date.now();
          // 先把码换成新的再叫人：cache\qrcode.png 上的旧码可能两分钟前就失效了。
          await napcatWebuiCall(settings, 'RefreshQRcode').catch(() => null);
          const qr = st.qrPath || path.join(napcatShellRoot(settings), 'cache', 'qrcode.png');
          const a = `${kicked ? '被踢下线' : '掉线'} ${Math.round(down / 1000)} 秒，需要人工扫码${healDown.why ? '｜' + healDown.why : ''}`;
          actions.push(a); healLog(a);
          toastLocal('QQ 掉线了，要扫码', `已经掉线 ${Math.round(down / 1000)} 秒${kicked ? '（被服务端踢下线）' : ''}。二维码：${qr}`);
        }
      }
      healState.lastError = healDown.why || 'OneBot 不通（进程还在）';
      if (!actions.length) {
        // 这一轮还没到点，先不推消息，只在状态里标出来
        return { ok: true, actions, state: { ...healState, status: { running: st.running, loggedIn: st.loggedIn, fails: st.fails, phase: st.phase, downSeconds: Math.round(down / 1000) } } };
      }
    }
    const fails = Number(st.fails) || 0;
    if (fails >= 2) {
      const fixed = ensureOnebotConfigs(settings);
      if (fixed.length) {
        await napcatHostRun(settings, 'stop').catch(() => null);
        await napcatHostRun(settings, 'start').catch(() => null);
        const a = `起不来但 OneBot 配置缺，已补 (${fixed.join(',')}) 并重启`;
        actions.push(a); healLog(a);
      }
    }
    if (fails >= 4) {
      // 反复起不来：最可能是登录 profile 被写坏（QQ 起来就退）
      const bak = rotateLoginDir(settings.napcatLogin);
      if (bak) {
        await napcatHostRun(settings, 'stop').catch(() => null);
        await napcatHostRun(settings, 'start').catch(() => null);
        healState.needLogin = true;
        const a = '进程反复起不来，判定登录态坏了：已重置登录目录并重启，需要重新扫码';
        actions.push(a); healLog(a);
      }
    } else if (st.qrExists && !st.loggedIn) {
      healState.needLogin = true; // 等扫码，不算故障
    }
  }
  if (actions.length) {
    healState.actions = actions;
    if (settings.pushEnabled !== false) {
      const text = `【自动纠错】${actions.join('；')}`;
      pushSend({ text, kind: 'heal' }).catch(() => null); // 通道不通时静默失败
    }
  }
  return { ok: true, actions, state: { ...healState, status: { running: st.running, loggedIn: st.loggedIn, fails: st.fails, phase: st.phase } } };
}

/** 后台自检定时器：默认 90 秒一轮，可用 napcatAutoHeal=false 关掉 */
let healTimer = null;
function startHealLoop() {
  if (healTimer) return;
  healTimer = setInterval(() => {
    napcatHealOnce().catch(() => null);
  }, 90 * 1000);
  if (healTimer.unref) healTimer.unref();
}

/**
 * 码保鲜定时器：跟自动纠错完全分开。
 * 2026-11-27：自动纠错可以被 napcatAutoHeal=false 关掉，但「码是新的」这条承诺不能跟着关 ——
 * 人过来扫码时界面可能根本没开。60 秒一轮很轻（一次进程状态 + 一次文件 mtime）。
 */
let qrKeeperTimer = null;
function startQrKeeperLoop() {
  if (qrKeeperTimer) return;
  qrKeeperTimer = setInterval(() => {
    napcatKeepQrFresh().catch(() => null);
  }, 60 * 1000);
  if (qrKeeperTimer.unref) qrKeeperTimer.unref();
  // 起来 20 秒后先看一眼
  setTimeout(() => { napcatKeepQrFresh().catch(() => null); }, 20 * 1000).unref?.();
}

// 群聊自学习：10 分钟抽一轮历史（只在实例在线、设了群、没关自动时才真干活）
let learnTimer = null;
let learnBusy = false;
function startLearnLoop() {
  if (learnTimer) return;
  learnTimer = setInterval(async () => {
    if (learnBusy) return;
    learnBusy = true;
    try {
      const r = await learn.tick({ pages: (await loadSettings()).learnPages || 2 });
      if (r && (r.added || r.settled)) log(`自学习：新增 ${r.added || 0} 条消息，结算 ${r.settled || 0} 个周报`);
    } catch (e) {
      log('自学习这一轮跳过：', e.message);
    } finally {
      learnBusy = false;
    }
  }, 10 * 60 * 1000);
  if (learnTimer.unref) learnTimer.unref();
  // 起来先跑一次（不阻塞启动）
  setTimeout(() => {
    if (learnBusy) return;
    learnBusy = true;
    learn.tick({ pages: 1 }).catch(() => null).finally(() => { learnBusy = false; });
  }, 20 * 1000).unref?.();
}
function stopLearnLoop() {
  if (learnTimer) clearInterval(learnTimer);
  learnTimer = null;
}

// ---------------------------------------------------------------- 通道总览（插件页）
async function channelsState() {
  const settings = await loadSettings();
  const [napcat, cal] = await Promise.all([napcatStatus(settings).catch(() => null), loadCalendar().catch(() => ({ events: [] }))]);
  // 本机模型现在是进程内的，没有端口也没有服务可探：有 gguf 就算可用
  let local = { ok: false, models: 0, chat: settings.ctxLocalModel || '' };
  try {
    const names = (await localModelNames()) || [];
    local = { ok: names.length > 0, models: names.length, chat: settings.ctxLocalModel || (await pickLocalChatModel(settings)) || '' };
  } catch { /* 推理环境没装起来就当作不可用 */ }
  return {
    qq: {
      mode: settings.qqMode, uid: settings.qqUid, group: settings.qqGroup,
      convId: settings.qqConvId, pollMs: settings.qqPollMs,
      napcat: napcat ? { exists: napcat.exists, portOpen: napcat.portOpen, login: napcat.login } : null,
      received: qqState.received, sent: qqState.sent,
      events: { on: qqEvents.started, connected: qqEvents.connected, got: qqEvents.got, lastAt: qqEvents.lastEventAt, error: qqEvents.lastError },
    },
    calendar: { events: (cal.events || []).length, today: (cal.events || []).filter(e => e.date === calDateStr() && !e.done).length, inContext: settings.calendarInContext !== false, days: settings.calendarDays },
    link: { local: settings.readLinkLocal !== false, mode: settings.readLinkMode, browser: !!hasBrowser() },
    route: { autoRoute: settings.autoRoute !== false, hybridMode: settings.hybridMode === true, chat: settings.routeChatModel, think: settings.routeThinkModel, draft: settings.routeHybridDraftModel, hybrid: settings.routeHybridModel },
    ctx: { compress: settings.ctxCompress !== false, rag: settings.ctxRag !== false, budget: settings.ctxBudget, summarizer: settings.ctxSummarizer, archive: settings.ctxArchive !== false },
    local,
  };
}

// ---------------------------------------------------------------- QQ 事件推送（正向 WS）
// 轮询最快也要等一轮（默认 2-5 秒），还白打 HTTP；NapCat 自带 OneBot 正向 WS，
// 消息一进来就推。这里连上去走同一条处理路径（qqProcessItems），
// 轮询退化成兜底：断线、漏事件时补一下，不影响幂等（seen 去重）。
const qqEvents = {
  started: false, connected: false, ws: null, timer: null, retry: 0,
  got: 0, lastEventAt: 0, lastError: '', queue: Promise.resolve(),
};

function qqEventMatches(cfg, item) {
  if (cfg.group) return item.groupId === String(cfg.group);
  return !!cfg.uid && item.uid === String(cfg.uid);
}

function startQqEvents() {
  if (qqEvents.started) return;
  qqEvents.started = true;

  const schedule = (ms) => {
    if (qqEvents.timer) clearTimeout(qqEvents.timer);
    qqEvents.timer = setTimeout(() => { connect().catch(() => {}); }, ms);
  };

  const connect = async () => {
    if (!qqEvents.started) return;
    if (qqEvents.ws) { try { qqEvents.ws.close(); } catch {} qqEvents.ws = null; }
    const settings = await loadSettings().catch(() => ({}));
    const cfg = effQqConfig(settings);
    if (cfg.mode === 'off') { schedule(5000); return; }
    const port = Number(settings.napcatWsPort) || 3201;
    let ws;
    try {
      ws = new WebSocket(`ws://127.0.0.1:${port}`);
    } catch (e) {
      qqEvents.lastError = '事件通道建连失败：' + e.message;
      schedule(8000);
      return;
    }
    qqEvents.ws = ws;
    ws.addEventListener('open', () => {
      qqEvents.connected = true;
      qqEvents.retry = 0;
      qqEvents.lastError = '';
      log('QQ 事件通道已连上', `ws://127.0.0.1:${port}`);
    });
    ws.addEventListener('message', (e) => {
      const raw = typeof e.data === 'string' ? e.data : '';
      if (!raw) return;
      let ev;
      try { ev = JSON.parse(raw); } catch { return; }
      const item = eventToItem(ev);
      if (!item || !item.messageId) return;
      const me = qqState.info?.uid || '';
      if (me && item.uid === me) return;
      // 串行：同一个会话两条并发会把消息顺序搞乱
      qqEvents.queue = qqEvents.queue.then(async () => {
        const s2 = await loadSettings();
        const c2 = effQqConfig(s2);
        if (c2.mode === 'off' || !qqEventMatches(c2, item)) return;
        qqEvents.got += 1;
        qqEvents.lastEventAt = now();
        await qqProcessItems([item], { reply: c2.mode === 'both', settings: s2, cfg: c2 });
      }).catch((err) => {
        qqEvents.lastError = '事件处理失败：' + ((err && err.message) || err);
      });
    });
    ws.addEventListener('close', () => {
      qqEvents.connected = false;
      if (!qqEvents.started) return;
      qqEvents.retry += 1;
      schedule(Math.min(15000, 1000 * (2 ** Math.min(4, qqEvents.retry))));
    });
    ws.addEventListener('error', () => { qqEvents.lastError = 'ws 连接错误'; });
  };

  connect().catch(() => {});
}

function stopQqEvents() {
  qqEvents.started = false;
  if (qqEvents.timer) clearTimeout(qqEvents.timer);
  qqEvents.timer = null;
  try { qqEvents.ws?.close(); } catch {}
  qqEvents.ws = null;
  qqEvents.connected = false;
}

async function startQQBridge() {
  // 沙盒实例一律不碰 QQ：不抢锁、不轮询、不回话。
  // 它在另一份 data 目录里，跟线上那份（8787 + 锁端口 39721）彻底隔开。
  if (SANDBOX) {
    qqOwner.why = '沙盒模式（DSAPP_SANDBOX=1）不接管 QQ';
    console.log('[QQ] ' + qqOwner.why);
    return;
  }
  if (qqState.timer) return;
  // 先抢主人的位子：抢不到就只读不回，别和另一个实例一起回同一句话。
  if (!qqOwner.srv) {
    const got = await qqAcquireOwner();
    if (!got.ok) {
      qqOwner.why = got.why;
      console.log('[QQ] 这个实例不接管 QQ：' + got.why);
      return;
    }
    qqOwner.srv = got.srv;
    qqOwner.why = '';
  }
  let stopped = false;
  const tick = async () => {
    if (stopped) return;
    try {
      const settings = await loadSettings();
      const cfg = effQqConfig(settings);
      // 没配对象也要跑：qqPollOnce 会自己去 OneBot 里挑一个（最近联系人 → 好友列表），
      // 挑到了就存进设置，之后就是正常轮询。
      if (cfg.mode !== 'off') {
        if (!qqState.info || !qqState.info.ok) qqState.info = await loginInfo(cfg);
        // both = 收 + 回；send = 只收不自动回（但也要收，不然界面上看不到）
        if (cfg.mode === 'both' || cfg.mode === 'send') {
          const r = await qqPollOnce();
          // 这一轮没抛就说明上一次的错过去了，别让「fetch failed」永远挂在界面上。
          if (!(r && r.error)) qqState.lastError = '';
        }
      }
    } catch (e) {
      qqState.lastError = e.message;
    }
    const s = await loadSettings().catch(() => ({ qqPollMs: 5000 }));
    const wait = Math.max(2000, Math.min(60000, Number(s.qqPollMs) || 5000));
    if (!stopped) qqState.timer = setTimeout(tick, wait);
  };
  qqState.startedAt = now();
  qqState.timer = setTimeout(tick, 1200);
}

function stopQQBridge() {
  if (qqState.timer) clearTimeout(qqState.timer);
  qqState.timer = null;
}

function summarize(conv) {
  return {
    id: conv.id,
    title: conv.title,
    createdAt: conv.createdAt,
    updatedAt: conv.updatedAt,
    pinned: !!conv.pinned,
    source: conv.source || '',
    model: conv.model ? normalizeModel(conv.model) : '',
    messageCount: conv.messages.length,
    preview: previewOf(conv),
  };
}

function previewOf(conv) {
  for (let i = conv.messages.length - 1; i >= 0; i--) {
    const m = conv.messages[i];
    if (m.role === 'assistant' && m.content) {
      const t = cleanText(m.content);
      return t.length > 60 ? t.slice(0, 60) + '…' : t;
    }
  }
  const first = conv.messages.find(m => m.role === 'user');
  return first ? (cleanText(first.content).slice(0, 60) || '') : '';
}

async function loadConversation(id) {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) return null;
  const conv = await readJsonFile(path.join(CONV_DIR, `${id}.json`), null);
  if (!conv) return null;
  if (conv.model) conv.model = normalizeModel(conv.model);
  return conv;
}

async function saveConversation(conv, opts = {}) {
  // 导入历史时保留原始时间：updatedAt 决定索引排序与上下文里的「多少天前」
  if (!opts.keepUpdatedAt) conv.updatedAt = now();
  await withLock(conv.id, () => writeJsonFile(path.join(CONV_DIR, `${conv.id}.json`), conv));
  await bumpIndex(conv);
}

async function bumpIndex(conv) {
  const list = await loadIndex();
  const i = list.findIndex(c => c.id === conv.id);
  const item = summarize(conv);
  if (i >= 0) list[i] = item;
  else list.push(item);
  list.sort((a, b) => (Number(b.pinned) - Number(a.pinned)) || (b.updatedAt - a.updatedAt));
  await saveIndex(list);
}

async function deleteConversation(id) {
  await withLock(id, async () => {
    try { await fsp.unlink(path.join(CONV_DIR, `${id}.json`)); } catch {}
  });
  const list = await loadIndex();
  await saveIndex(list.filter(c => c.id !== id));
}

function newConversation({ title = '新对话', source = '', model = '', systemPrompt = '', createdAt = now(), messages = [] } = {}) {
  return {
    id: uid('c'),
    title,
    createdAt,
    updatedAt: createdAt,
    pinned: false,
    source,
    model,
    systemPrompt,
    messages,
  };
}

function newMessage(role, content, extra = {}) {
  return { id: uid('m'), role, content: String(content ?? ''), createdAt: now(), ...extra };
}

// ---------------------------------------------------------------- 导入 app 端导出

/** 从 app 导出的 JSON 里取出消息数组，容忍几种常见形状 */
function extractMessages(raw) {
  if (Array.isArray(raw)) return raw;
  if (!raw || typeof raw !== 'object') return null;
  const candidates = [
    raw.messages, raw.data?.messages, raw.chat?.messages, raw.conversation?.messages,
    raw.chat_messages, raw.history, raw.data?.chat_messages,
  ];
  for (const c of candidates) if (Array.isArray(c)) return c;
  return null;
}

function normalizeRole(r) {
  const role = String(r || '').toLowerCase();
  if (role === 'assistant' || role === 'ai' || role === 'bot' || role === 'model' || role === 'deepseek') return 'assistant';
  if (role === 'user' || role === 'human' || role === 'me') return 'user';
  if (role === 'system') return 'system';
  return role || 'user';
}

function messageContent(m) {
  if (typeof m.content === 'string') return m.content;
  if (Array.isArray(m.content)) {
    return m.content
      .map(p => (typeof p === 'string' ? p : p?.text || p?.content || ''))
      .filter(Boolean).join('\n');
  }
  if (typeof m.text === 'string') return m.text;
  return '';
}

function normalizeExport(raw) {
  const msgs = extractMessages(raw);
  if (!msgs) throw new Error('无法识别的导出格式：找不到 messages 数组');
  const out = [];
  let system = '';
  for (const m of msgs) {
    const role = normalizeRole(m.role ?? m.sender ?? m.author?.role ?? m.from);
    const content = messageContent(m);
    const reasoning = typeof m.reasoning === 'string' ? m.reasoning
      : typeof m.reasoning_content === 'string' ? m.reasoning_content
      : typeof m.think === 'string' ? m.think
      : typeof m.thinking === 'string' ? m.thinking : '';
    if (role === 'system') { if (content) system += (system ? '\n\n' : '') + content; continue; }
    if (role !== 'user' && role !== 'assistant') continue;
    if (!content.trim() && !reasoning.trim()) continue;
    const ts = Number(m.createdAt || m.created_at || m.timestamp || 0);
    out.push({
      id: uid('m'),
      role,
      content,
      ...(reasoning ? { reasoning } : {}),
      ...(ts ? { createdAt: ts } : {}),
      ...(m.usage && typeof m.usage === 'object' ? { usage: m.usage } : {}),
    });
  }
  return { messages: out, systemPrompt: system };
}

const IMPORTED_FLAG = path.join(DATA, '.auto-imported.json');

/** 首次启动时自动导入工作区里找到的 app 导出记录 */
async function autoImportOnFirstRun() {
  const settings = await loadSettings();
  if (!settings.autoImport) return;
  const done = await readJsonFile(IMPORTED_FLAG, null);
  if (done) return;

  const candidates = [
    path.join(ROOT, '..', 'AI摸鱼写游戏.json'),
    path.join(ROOT, '..', 'delta', '战地1弹震症士兵.json'),
  ];
  const imported = [];
  for (const file of candidates) {
    try {
      const stat = await fsp.stat(file);
      const raw = JSON.parse(await fsp.readFile(file, 'utf8'));
      const { messages, systemPrompt } = normalizeExport(raw);
      if (!messages.length) continue;
      const conv = newConversation({
        title: path.basename(file, path.extname(file)).slice(0, 40),
        source: file,
        createdAt: stat.mtimeMs || now(),
        systemPrompt,
        messages,
      });
      conv.updatedAt = conv.createdAt;
      await saveConversation(conv);
      imported.push({ title: conv.title, count: messages.length });
      log(`自动导入：${conv.title}（${messages.length} 条）`);
    } catch (e) {
      if (e.code !== 'ENOENT') log(`自动导入失败 ${file}: ${e.message}`);
    }
  }
  await writeJsonFile(IMPORTED_FLAG, { at: now(), imported });
}

// ---------------------------------------------------------------- HTTP 工具

function log(...args) {
  console.log(new Date().toLocaleTimeString('zh-CN', { hour12: false }), ...args);
}

// 每一轮对话的分段耗时，落 data/perf.jsonl（只在超过阈值时写，别把磁盘写满）
const PERF_FILE = path.join(DATA, 'perf.jsonl');
const PERF_SLOW_MS = Number(process.env.DSAPP_PERF_SLOW_MS) || 0;
function perfLog(obj) {
  if (!obj) return;
  const total = Number(obj.totalMs) || 0;
  const build = Number(obj.buildMs) || 0;
  if (PERF_SLOW_MS && total < PERF_SLOW_MS && build < PERF_SLOW_MS) return; // 设了阈值就只记慢的
  try {
    const line = JSON.stringify({ at: new Date().toISOString(), ...obj });
    fsp.appendFile(PERF_FILE, line + '\n').catch(() => null);
  } catch { /* 记不了就算了，不能拖累对话 */ }
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sendText(res, status, text, type = 'text/plain; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(text);
}

function readBody(req, limit = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(new Error('请求体过大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve(null);
      const buf = Buffer.concat(chunks);
      const type = String(req.headers['content-type'] || '');
      if (type.includes('application/json')) {
        try { resolve(JSON.parse(buf.toString('utf8'))); } catch (e) { reject(new Error('JSON 解析失败：' + e.message)); }
      } else resolve(buf.toString('utf8'));
    });
    req.on('error', reject);
  });
}

function readBodyBuffer(req, limit = 220 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(new Error('请求体过大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sseHead(res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();
}

function sseSend(res, obj) {
  if (res.writableEnded) return false;
  try { res.write(`data: ${JSON.stringify(obj)}\n\n`); return true; } catch { return false; }
}

/** 下游缓冲积起来了就等它排空：客户端渲染慢/网络慢时，否则全部堆在内存里，堆到几十 MB 就是「卡死」 */
function sseDrain(res) {
  if (res.writableEnded || !res.writableNeedDrain) return null;
  return new Promise((resolve) => {
    const done = () => { res.off('drain', done); res.off('close', done); resolve(); };
    res.on('drain', done);
    res.on('close', done);
  });
}

function sseEnd(res) {
  if (res.writableEnded) return;
  try { res.end(); } catch {}
}

// ---------------------------------------------------------------- multipart

/** 极简 multipart/form-data 解析（够用即可） */
function parseMultipart(buf, contentType) {
  const m = /boundary=("?)([^";]+)\1/i.exec(String(contentType || ''));
  if (!m) throw new Error('缺少 multipart boundary');
  const boundary = Buffer.from('--' + m[2]);
  const sep = Buffer.from('\r\n' + '--' + m[2]);
  const parts = [];
  let pos = buf.indexOf(boundary);
  while (pos >= 0) {
    let from = pos + boundary.length;
    if (buf[from] === 0x2d && buf[from + 1] === 0x2d) break; // 结束标记 --
    if (buf[from] === 0x0d) from += 2;
    const headEnd = buf.indexOf('\r\n\r\n', from);
    if (headEnd < 0) break;
    const head = buf.toString('utf8', from, headEnd);
    const bodyStart = headEnd + 4;
    const next = buf.indexOf(sep, bodyStart);
    const bodyEnd = next < 0 ? buf.length : next;
    const nameM = /name="([^"]*)"/i.exec(head);
    const fileM = /filename="([^"]*)"/i.exec(head);
    const typeM = /content-type:\s*([^\r\n]+)/i.exec(head);
    parts.push({
      name: nameM ? nameM[1] : '',
      filename: fileM ? fileM[1] : '',
      contentType: typeM ? typeM[1].trim() : 'application/octet-stream',
      data: buf.subarray(bodyStart, bodyEnd),
    });
    pos = next;
  }
  return parts;
}

function buildMultipart(fields) {
  const boundary = '----dsapp' + crypto.randomBytes(10).toString('hex');
  const chunks = [];
  for (const f of fields) {
    let head = `--${boundary}\r\nContent-Disposition: form-data; name="${f.name}"`;
    if (f.filename) head += `; filename="${f.filename}"`;
    head += '\r\n';
    if (f.contentType) head += `Content-Type: ${f.contentType}\r\n`;
    head += '\r\n';
    chunks.push(Buffer.from(head, 'utf8'), f.data, Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
}

// ---------------------------------------------------------------- 上游 API

async function listModels(settings) {
  const { models } = apiEndpoints(settings.baseUrl);
  const r = await fetch(models, { headers: { Authorization: `Bearer ${settings.apiKey}` } });
  if (!r.ok) {
    const text = await r.text().catch(() => '');
    throw new Error(`HTTP ${r.status} ${text.slice(0, 300)}`);
  }
  return r.json();
}

function parseSseBlock(block) {
  const lines = block.split(/\r?\n/);
  const data = lines.filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).join('\n');
  if (!data || data === '[DONE]') return data === '[DONE]' ? { done: true } : null;
  try { return JSON.parse(data); } catch { return null; }
}

function upstreamErrorText(status, text) {
  let msg = `HTTP ${status}`;
  try {
    const j = JSON.parse(text);
    msg = j.error?.message || j.message || msg;
  } catch { if (text) msg += ' ' + String(text).slice(0, 300); }
  if (status === 400 && /Content Exists Risk/i.test(text || '')) msg = '内容安全审核未通过（Content Exists Risk）：换个说法再试。';
  // 上游明确说：服务端工具（联网/读链接）和自动标题只有 flash 支持，pro 会整条被拒
  if (/server-side tool calls|title generation feature are unavailable/i.test(text || '')) {
    const m = (text.match(/model\s+(deepseek-[a-z0-9.-]+)/i) || [])[1];
    msg = `${m || '这个模型'} 不支持服务端工具（联网搜索/读链接）和自动标题，只有 V4.1 Flash 支持；`
      + '请把模型切到「DeepSeek V4.1 Flash」或「自动（按内容路由）」再试。';
  }
  return msg;
}

// ---------------------------------------------------------------- 附件

const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp']);
const USER_DATA_EXT = new Set(['.txt', '.md', '.csv', '.json', '.xlsx', '.xls', '.epub', '.mobi', '.js', '.ts', '.py', '.html', '.css', '.xml', '.yaml', '.yml', '.log', '.ini', '.toml']);

const MIME_BY_EXT = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp',
  '.pdf': 'application/pdf', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.doc': 'application/msword', '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.xls': 'application/vnd.ms-excel',
  '.txt': 'text/plain', '.md': 'text/markdown', '.csv': 'text/csv', '.json': 'application/json',
};

function attachmentKind(filename) {
  const ext = path.extname(String(filename || '')).toLowerCase();
  return IMAGE_EXT.has(ext) ? 'image' : 'file';
}

function purposeFor(filename) {
  const ext = path.extname(String(filename || '')).toLowerCase();
  if (USER_DATA_EXT.has(ext)) return 'user_data';
  return 'text_recognition';
}

async function uploadToFilesApi(settings, buf, filename) {
  const { files } = apiEndpoints(settings.baseUrl);
  const fd = new FormData();
  fd.append('purpose', purposeFor(filename)); // purpose 必须在 file 之前
  fd.append('file', new Blob([buf]), filename);
  const r = await fetch(files, {
    method: 'POST',
    headers: { Authorization: `Bearer ${settings.apiKey}` },
    body: fd,
    signal: AbortSignal.timeout(300000),
  });
  const text = await r.text().catch(() => '');
  if (!r.ok) throw new Error(upstreamErrorText(r.status, text));
  try {
    const j = JSON.parse(text);
    if (!j.id) throw new Error('Files API 没返回 file id');
    return j;
  } catch (e) {
    throw new Error('Files API 返回异常：' + e.message);
  }
}

async function readUpload(uploadId) {
  if (!/^[A-Za-z0-9_.-]+$/.test(String(uploadId || ''))) return null;
  const file = path.join(UPLOAD_DIR, uploadId);
  if (!path.resolve(file).startsWith(path.resolve(UPLOAD_DIR))) return null;
  try { return { file, data: await fsp.readFile(file) }; } catch { return null; }
}

/** 看文件头认图片类型：QQ 那边给的 content-type 经常是 octet-stream，照它写 mime 会传成「假 png」 */
function sniffImageMime(buf) {
  if (!buf || !buf.length) return '';
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf.length > 6 && buf.toString('ascii', 0, 4) === 'GIF8') return 'image/gif';
  if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (buf.length > 2 && buf[0] === 0x42 && buf[1] === 0x4d) return 'image/bmp';
  return '';
}

/** 把附件的本地缓存转成请求里的 content 块 */
async function attachmentPayload(att, toolsUsed) {
  if (!att || !att.uploadId) return null;
  const got = await readUpload(att.uploadId);
  if (att.kind === 'image') {
    // 图片：base64 内联（模型能直接看；不用 Files API 免得占文档额度）
    const data = got ? got.data : null;
    if (!data) return null;
    const mime = sniffImageMime(data) || att.mime || MIME_BY_EXT[path.extname(att.uploadId).toLowerCase()] || 'image/png';
    return { type: 'image_url', image_url: { url: `data:${mime};base64,${data.toString('base64')}`, detail: 'high' } };
  }
  if (att.fileId) return { type: 'file', file_id: att.fileId };
  return null;
}

// ---------------------------------------------------------------- 视频 / 音频解析
//
// DeepSeek API 没有「视频理解」这种接口，所以视频解析在这里是靠本地 ffmpeg + 官方已有的能力拼出来的：
//   视频 → 抽音轨 → 按 ≤110 秒切片 → /v1/tools/asr 转写 → 再均匀抽关键帧（jpg）
//   音频 → 切片转写
// 发消息时：转写文字作为文本块、关键帧作为图片块（deepseek-flash 支持图片）一起给模型。

const MEDIA_DIR = path.join(DATA, 'media');
const VIDEO_EXT = new Set(['.mp4', '.mov', '.webm', '.mkv', '.avi', '.m4v', '.flv', '.wmv', '.mpg', '.mpeg', '.ts']);
const AUDIO_EXT = new Set(['.mp3', '.m4a', '.wav', '.ogg', '.oga', '.flac', '.aac', '.opus', '.wma', '.amr']);

const MEDIA_MIME = {
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo', '.m4v': 'video/x-m4v', '.flv': 'video/x-flv', '.wmv': 'video/x-ms-wmv',
  '.mpg': 'video/mpeg', '.mpeg': 'video/mpeg', '.ts': 'video/mp2t',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.oga': 'audio/ogg',
  '.flac': 'audio/flac', '.aac': 'audio/aac', '.opus': 'audio/opus', '.wma': 'audio/x-ms-wma', '.amr': 'audio/amr',
};

function mediaKindOf(filename) {
  const ext = path.extname(String(filename || '')).toLowerCase();
  if (VIDEO_EXT.has(ext)) return 'video';
  if (AUDIO_EXT.has(ext)) return 'audio';
  return '';
}

/** 找可执行文件：设置里指定的 → 环境变量 → 本机常见路径 → PATH */
async function findBin(name, settings) {
  const envKey = name === 'ffmpeg' ? 'FFMPEG_PATH' : 'FFPROBE_PATH';
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  const candidates = [
    settings && settings.ffmpegPath ? path.join(settings.ffmpegPath, exe) : '',
    settings && settings.ffmpegPath && path.extname(settings.ffmpegPath) ? settings.ffmpegPath.replace(/ffmpeg(probe)?/i, name) : '',
    process.env[envKey] || '',
    process.platform === 'win32' ? `D:\\ffmpeg-9.0-full_build\\bin\\${exe}` : '',
    process.platform === 'win32' ? `C:\\ffmpeg\\bin\\${exe}` : '/usr/local/bin/' + name,
    '/usr/bin/' + name,
    name,
  ].filter(Boolean);
  for (const c of candidates) {
    if (!c.includes('/') && !c.includes('\\')) return c; // 交给 PATH 解析
    try { await fsp.access(c); return c; } catch {}
  }
  return name;
}

function runBin(bin, args, { timeout = 300000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout, maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        const msg = String(stderr || err.message || '').split('\n').filter(Boolean).slice(-3).join(' ');
        reject(new Error(msg || `${bin} 执行失败`));
        return;
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

/** ffprobe 看时长与有没有音轨/视频轨 */
async function probeMedia(file, settings) {
  const ffprobe = await findBin('ffprobe', settings);
  const out = await runBin(ffprobe, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], { timeout: 60000 });
  let j = {};
  try { j = JSON.parse(out.stdout || '{}'); } catch { throw new Error('ffprobe 返回无法解析'); }
  const streams = j.streams || [];
  const v = streams.find(s => s.codec_type === 'video' && s.disposition?.attached_pic !== 1);
  const a = streams.find(s => s.codec_type === 'audio');
  const duration = Number(j.format?.duration) || Number(v?.duration) || Number(a?.duration) || 0;
  return {
    duration: Number.isFinite(duration) ? duration : 0,
    hasVideo: !!v,
    hasAudio: !!a,
    width: Number(v?.width) || 0,
    height: Number(v?.height) || 0,
    videoCodec: v?.codec_name || '',
    audioCodec: a?.codec_name || '',
  };
}

/** 抽成 16kHz 单声道 16bit PCM（ASR 只吃这个和 Ogg Opus） */
async function extractAudio(file, outWav, settings) {
  const ffmpeg = await findBin('ffmpeg', settings);
  await runBin(ffmpeg, ['-y', '-v', 'error', '-i', file, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', outWav], { timeout: 600000 });
  const st = await fsp.stat(outWav);
  return st.size;
}

/** 按秒切 WAV，返回 [{file, start, dur}] */
async function splitWav(wavFile, totalSec, chunkSec, workDir, settings) {
  const ffmpeg = await findBin('ffmpeg', settings);
  const parts = [];
  const step = Math.max(20, Math.min(115, Number(chunkSec) || 110));
  for (let start = 0, i = 0; start < totalSec - 0.2; start += step, i++) {
    const dur = Math.min(step, totalSec - start);
    const out = path.join(workDir, `part_${i}.wav`);
    await runBin(ffmpeg, ['-y', '-v', 'error', '-ss', String(start), '-t', String(dur), '-i', wavFile, '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', out], { timeout: 300000 });
    parts.push({ file: out, start, dur });
  }
  return parts;
}

/** 一段 WAV → 文字（走官方 /v1/tools/asr） */
async function transcribeWav(settings, buf) {
  const { asr } = apiEndpoints(settings.baseUrl);
  const form = buildMultipart([{ name: 'file', filename: 'speech.wav', contentType: 'audio/wav', data: buf }]);
  const r = await fetch(asr, {
    method: 'POST',
    headers: { Authorization: `Bearer ${settings.apiKey}`, 'Content-Type': form.contentType },
    body: form.body,
    signal: AbortSignal.timeout(600000),
  });
  const text = await r.text().catch(() => '');
  if (!r.ok) throw new Error(upstreamErrorText(r.status, text));
  let j = {};
  try { j = JSON.parse(text); } catch { throw new Error('ASR 返回异常'); }
  return { text: String(j.text || '').trim(), duration: Number(j.duration_ms || 0) / 1000 };
}

/** 均匀抽关键帧（跳过片头片尾一点点） */
async function extractFrames(file, duration, count, workDir, settings) {
  const ffmpeg = await findBin('ffmpeg', settings);
  const frames = [];
  const n = Math.max(0, Math.min(12, Number(count) || 0));
  if (!n || !duration) return frames;
  for (let i = 0; i < n; i++) {
    const t = duration * ((i + 0.5) / n);
    const file_i = path.join(workDir, `frame_${i}.jpg`);
    try {
      await runBin(ffmpeg, ['-y', '-v', 'error', '-ss', t.toFixed(2), '-i', file, '-frames:v', '1', '-vf', "scale='min(1280,iw)':-2", '-q:v', '4', file_i], { timeout: 120000 });
      const st = await fsp.stat(file_i);
      if (st.size > 0) frames.push({ time: Math.round(t * 10) / 10, file: `frame_${i}.jpg` });
    } catch (e) {
      log(`抽帧失败 @${t.toFixed(1)}s：${e.message}`);
    }
  }
  return frames;
}

function fmtDuration(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, '0')}`;
}

/** 完整解析一个视频/音频文件 */
async function analyzeMedia(settings, { name, buf, mime }) {
  const kind = mediaKindOf(name);
  if (!kind) throw Object.assign(new Error('不认识的音视频格式'), { code: 'UNSUPPORTED' });
  const mediaId = uid(kind === 'video' ? 'v' : 'a');
  const dir = path.join(MEDIA_DIR, mediaId);
  await fsp.mkdir(dir, { recursive: true });
  const ext = (path.extname(name).toLowerCase() || (kind === 'video' ? '.mp4' : '.mp3')).replace(/[^.a-z0-9]/g, '');
  const original = path.join(dir, 'original' + ext);
  await fsp.writeFile(original, buf);

  const warnings = [];
  let info;
  try {
    info = await probeMedia(original, settings);
  } catch (e) {
    throw Object.assign(new Error(`读不出这个文件的音视频信息（ffprobe：${e.message}）`), { code: 'FFMPEG' });
  }
  const duration = info.duration || 0;

  // 1) 转写
  const transcript = [];
  let fullText = '';
  if (info.hasAudio) {
    const wav = path.join(dir, 'audio.wav');
    try {
      await extractAudio(original, wav, settings);
      const parts = await splitWav(wav, duration || info.duration, settings.mediaChunkSec, dir, settings);
      for (const p of parts) {
        try {
          const data = await fsp.readFile(p.file);
          if (!data.length) continue;
          const r = await transcribeWav(settings, data);
          const seg = { start: Math.round(p.start * 10) / 10, end: Math.round((p.start + p.dur) * 10) / 10, text: r.text };
          transcript.push(seg);
          if (r.text) fullText += (fullText ? '\n' : '') + r.text;
        } catch (e) {
          warnings.push(`${fmtDuration(p.start)} 这一段没转出来：${e.message}`);
        } finally {
          await fsp.rm(p.file, { force: true }).catch(() => {});
        }
      }
    } catch (e) {
      warnings.push(`音轨抽取失败：${e.message}`);
    } finally {
      await fsp.rm(wav, { force: true }).catch(() => {});
    }
    if (!fullText) warnings.push('没有识别到语音内容');
  } else {
    warnings.push(kind === 'video' ? '这个视频没有音轨，只能看画面' : '这个音频文件没有可识别的音轨');
  }

  // 2) 视频抽帧
  let frames = [];
  if (kind === 'video') {
    const want = Number(settings.mediaFrames) || 0;
    frames = await extractFrames(original, duration, want, dir, settings);
    if (!frames.length) warnings.push('没抽出关键帧');
  }

  const meta = {
    mediaId,
    name,
    kind,
    mime: mime || MEDIA_MIME[ext] || 'application/octet-stream',
    size: buf.length,
    duration,
    hasAudio: info.hasAudio,
    hasVideo: info.hasVideo,
    width: info.width,
    height: info.height,
    text: fullText,
    transcript,
    frames: frames.map(f => ({ time: f.time, url: `/api/media/${mediaId}/${f.file}` })),
    warnings,
    createdAt: now(),
  };
  await fsp.rm(original, { force: true }).catch(() => {}); // 原文件不留（体积大、且已经抽完）
  await writeJsonFile(path.join(dir, 'meta.json'), meta);
  return meta;
}

async function readMediaMeta(mediaId) {
  if (!/^[A-Za-z0-9_-]+$/.test(String(mediaId || ''))) return null;
  return readJsonFile(path.join(MEDIA_DIR, mediaId, 'meta.json'), null);
}

/** GET /api/media/<id>/<file> —— 关键帧 */
async function serveMediaFile(res, mediaId, fileName) {
  if (!/^[A-Za-z0-9_-]+$/.test(mediaId) || !/^[A-Za-z0-9_.-]+$/.test(fileName)) return sendText(res, 400, 'Bad request');
  const file = path.join(MEDIA_DIR, mediaId, fileName);
  if (!path.resolve(file).startsWith(path.resolve(MEDIA_DIR))) return sendText(res, 400, 'Bad request');
  try {
    const data = await fsp.readFile(file);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': data.length,
      'Cache-Control': 'private, max-age=86400',
    });
    return res.end(data);
  } catch {
    return sendText(res, 404, 'Not found');
  }
}

/** POST /api/media —— 原始字节上传，解析成 { transcript, frames } */
async function handleMedia(req, res) {
  const settings = await loadSettings();
  if (!settings.apiKey) return sendJson(res, 400, { error: '还没填 API Key', code: 'NO_KEY' });
  const name = decodeURIComponent(String(req.headers['x-filename'] || 'media')).slice(0, 200) || 'media';
  if (!mediaKindOf(name)) return sendJson(res, 415, { error: `不认识的音视频格式：${path.extname(name) || name}`, code: 'UNSUPPORTED' });
  const buf = await readBodyBuffer(req, 400 * 1024 * 1024);
  if (!buf || !buf.length) return sendJson(res, 400, { error: '空文件' });
  if (buf.length > 300 * 1024 * 1024) return sendJson(res, 413, { error: '文件超过 300 MiB', code: 'TOO_LARGE' });

  const t0 = Date.now();
  try {
    const meta = await analyzeMedia(settings, { name, buf, mime: String(req.headers['content-type'] || '') });
    log(`解析 ${name}（${fmtDuration(meta.duration)}）：转写 ${meta.text.length} 字，${meta.frames.length} 帧，用时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    return sendJson(res, 200, meta);
  } catch (e) {
    log(`解析失败 ${name}：${e.message}`);
    return sendJson(res, 502, { error: `解析失败：${e.message}`, code: e.code || 'MEDIA' });
  }
}

/** 附件 → content 块（媒体附件会变成「转写文字 + 关键帧图片」） */
async function mediaBlocks(att) {
  const blocks = [];
  if (!att || !att.mediaId) return blocks;
  const isVideo = att.kind === 'video';
  const dur = fmtDuration(att.duration || 0);
  if (String(att.text || '').trim()) {
    blocks.push({
      type: 'text',
      text: `【${isVideo ? '视频' : '音频'}转写 · ${att.name || ''} · 时长 ${dur}】\n${att.text}`,
    });
  }
  if (isVideo && Array.isArray(att.frames) && att.frames.length) {
    const imgs = [];
    for (const f of att.frames.slice(0, 12)) {
      const base = path.basename(String(f.url || ''));
      if (!base) continue;
      try {
        const data = await fsp.readFile(path.join(MEDIA_DIR, att.mediaId, base));
        imgs.push({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${data.toString('base64')}`, detail: 'high' } });
      } catch {}
    }
    if (imgs.length) {
      blocks.push({ type: 'text', text: `下面是这个视频按时间均匀抽的 ${imgs.length} 帧画面（约每 ${(Number(att.duration || 0) / imgs.length).toFixed(1)} 秒一帧）。` });
      blocks.push(...imgs);
    }
  }
  return blocks;
}

// ---------------------------------------------------------------- 业务：发消息 / 重新生成 / 编辑重发 / 继续生成

function wantsReadLink(text) {
  return /https?:\/\//i.test(String(text || ''));
}

// ---------------------------------------------------------------- 本机小模型（进程内 gguf）
// 压缩摘要优先交给本机小模型写：不花 API 钱。
// 2026-11-25 起**不再走 ollama**：以前是 HTTP 打到 127.0.0.1:11434，现在直接在这个进程里
// 跑 gguf（local-llm.mjs + node-llama-cpp）。不开端口、不装服务、不用管 Ollama 起没起。
// 它只是「写摘要」，挂了不影响聊天：降级到 DeepSeek API，再不行就丢掉老消息。

const ARCHIVE_DIR = path.join(DATA, 'archive');

// ---------------------------------------------------------------- 摘要模型自动拉取
// 没有 gguf 就从国内镜像下（ModelScope → hf-mirror），落到 data/models，用不着 ollama。

const MODEL_DIR = path.join(DATA, 'models');

// 打包版里 data 目录在应用目录之外，path.relative 会算出「..\..\data\models」这种没法读的东西；
// 带 .. 就直接给绝对路径，界面上一眼能照着放文件。
function modelDirLabel() {
  const rel = path.relative(ROOT, MODEL_DIR);
  return rel && !rel.startsWith('..') ? rel : MODEL_DIR;
}

// 延迟加载：打包版可能没带 node_modules（或用户用的是精简包），
// 那时 import 会失败，这里返回 null，上层照原设计降级到 API。
let localLlmCache;
async function localLlm() {
  if (localLlmCache !== undefined) return localLlmCache;
  try {
    const mod = await import('./local-llm.mjs');
    mod.setRootDir(ROOT);
    mod.setModelDir(MODEL_DIR);
    localLlmCache = mod;
  } catch {
    localLlmCache = null;
  }
  return localLlmCache;
}

/** 候选摘要模型：从小到大，先试小的（省流量也够写摘要） */
const PULL_TARGETS = [
  {
    tag: 'qwen2.5:1.5b-instruct',
    repo: 'Qwen/Qwen2.5-1.5B-Instruct-GGUF',
    file: 'qwen2.5-1.5b-instruct-q4_k_m.gguf',
    size: '约 1.0 GB',
  },
  {
    tag: 'qwen2.5:0.5b-instruct',
    repo: 'Qwen/Qwen2.5-0.5B-Instruct-GGUF',
    file: 'qwen2.5-0.5b-instruct-q4_k_m.gguf',
    size: '约 0.4 GB',
  },
];

/** 国内镜像：按顺序试，前一个失败自动换下一个 */
const PULL_MIRRORS = [
  { id: 'modelscope', label: '魔搭 ModelScope', url: (t) => `https://modelscope.cn/models/${t.repo}/resolve/master/${t.file}` },
  { id: 'hf-mirror', label: 'HF 镜像 hf-mirror.com', url: (t) => `https://hf-mirror.com/${t.repo}/resolve/main/${t.file}` },
];

const MIRROR_OVERRIDE = (() => {
  try {
    const raw = process.env.DSAPP_PULL_MIRRORS;
    if (!raw) return null;
    const list = JSON.parse(raw);
    return Array.isArray(list) && list.length ? list : null;
  } catch {
    return null;
  }
})();

function pullMirrors() {
  if (MIRROR_OVERRIDE) return MIRROR_OVERRIDE.slice();
  return PULL_MIRRORS.map(m => ({ ...m, url: m.url }));
}

let modelPull = {
  running: false,
  ok: false,
  startedAt: 0,
  finishedAt: 0,
  step: '',
  source: '',
  model: '',
  bytes: 0,
  total: 0,
  error: '',
  log: [],
};

function pullLog(line) {
  const text = String(line || '').slice(0, 400);
  if (!text) return;
  modelPull.step = text;
  modelPull.log.push({ at: Date.now(), text });
  if (modelPull.log.length > 60) modelPull.log.splice(0, modelPull.log.length - 60);
}

function pullSnapshot() {
  return {
    running: modelPull.running,
    ok: modelPull.ok,
    startedAt: modelPull.startedAt,
    finishedAt: modelPull.finishedAt,
    step: modelPull.step,
    source: modelPull.source,
    model: modelPull.model,
    bytes: modelPull.bytes,
    total: modelPull.total,
    error: modelPull.error,
    mirrors: pullMirrors().map(m => m.label || m.id || ''),
    log: modelPull.log.slice(-20),
  };
}

function runCli(exe, args, { timeoutMs = 180000, cwd } = {}) {
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let child;
    try {
      // 测试注入的假可执行文件是一个 .mjs 脚本，用 node 跑起来
      if (/\.m?js$/i.test(exe)) child = spawn(process.execPath, [exe, ...args], { cwd, windowsHide: true, env: process.env });
      else child = spawn(exe, args, { cwd, windowsHide: true, env: process.env });
    } catch (e) {
      return resolve({ ok: false, code: -1, out, err: String(e.message || e) });
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* 已经退了 */ }
    }, timeoutMs);
    child.stdout?.on('data', (d) => { out += String(d); if (out.length > 4000) out = out.slice(-4000); });
    child.stderr?.on('data', (d) => { err += String(d); if (err.length > 4000) err = err.slice(-4000); });
    child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, code: -1, out, err: String(e.message || e) }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ ok: code === 0, code: code ?? -1, out, err }); });
  });
}

/** 把远端文件流到本地（带进度），失败返回 ok:false */
async function downloadTo(url, dest) {
  const r = await fetch(url, { signal: AbortSignal.timeout(30 * 60 * 1000), redirect: 'follow' });
  if (!r.ok || !r.body) throw new Error(`HTTP ${r.status}`);
  const total = Number(r.headers.get('content-length') || 0);
  modelPull.total = total;
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.part`;
  const ws = fs.createWriteStream(tmp);
  const reader = r.body.getReader();
  let got = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      got += value.length;
      modelPull.bytes = got;
      if (got % (2 * 1024 * 1024) < value.length) {
        pullLog(`下载中 ${(got / 1048576).toFixed(1)} MB${total ? ` / ${(total / 1048576).toFixed(1)} MB` : ''}`);
      }
      if (!ws.write(Buffer.from(value))) await new Promise(res => ws.once('drain', res));
    }
  } finally {
    await new Promise(res => ws.end(res));
  }
  await fsRenameRetry(tmp, dest);
  return { bytes: got, total };
}

/** 本机有没有可用的对话模型（摘要用） */
async function hasChatModel(settings) {
  const llm = await localLlm();
  if (!llm) return { alive: false, model: '' };
  const model = await pickLocalChatModel(settings);
  return { alive: !!model, model };
}

/**
 * 拉一个摘要模型：直接下 GGUF 到 data/models（ModelScope → hf-mirror）。
 * 不碰 ollama：文件落地就能在进程里跑（local-llm.mjs 认的就是这个目录）。
 * 整个过程在后台跑，进度写进 modelPull，状态接口可查。
 */
async function pullSummaryModel(settings, { reason = '' } = {}) {
  if (modelPull.running) return pullSnapshot();
  modelPull = { running: true, ok: false, startedAt: Date.now(), finishedAt: 0, step: '', source: '', model: '', bytes: 0, total: 0, error: '', log: [] };
  pullLog(reason ? `开始：${reason}` : '开始拉摘要模型');

  const llm = await localLlm();
  if (!llm) {
    modelPull.running = false;
    modelPull.finishedAt = Date.now();
    modelPull.error = '本机推理没装起来（缺 node_modules/node-llama-cpp），下了模型也跑不了';
    pullLog(modelPull.error);
    return pullSnapshot();
  }
  const existing = await pickLocalChatModel(settings);
  if (existing) {
    modelPull.running = false;
    modelPull.finishedAt = Date.now();
    modelPull.ok = true;
    modelPull.model = existing;
    modelPull.source = '已有';
    pullLog(`已经有了：${existing}`);
    return pullSnapshot();
  }

  await fsp.mkdir(MODEL_DIR, { recursive: true });
  for (const target of PULL_TARGETS) {
    const gguf = path.join(MODEL_DIR, target.file);
    for (const mirror of pullMirrors()) {
      const url = typeof mirror.url === 'function' ? mirror.url(target) : String(mirror.url || '');
      if (!url) continue;
      const label = mirror.label || mirror.id || '镜像';
      try {
        modelPull.bytes = 0;
        modelPull.total = 0;
        pullLog(`从${label}下载 ${target.file}（${target.size}）`);
        await downloadTo(url, gguf);
        if (!existsSync(gguf)) throw new Error('下完了却没看到文件');
        modelPull.ok = true;
        modelPull.model = target.file;
        modelPull.source = label;
        pullLog(`下好了：${target.file}（来源 ${label}），本机推理直接能用了`);
        break;
      } catch (e) {
        pullLog(`${label}失败：${String(e.message || e).slice(0, 160)}`);
      }
    }
    if (modelPull.ok) break;
  }

  if (!modelPull.ok) modelPull.error = modelPull.error || '国内镜像都没下成（检查网络，或手动把 gguf 放进 data/models）';
  modelPull.running = false;
  modelPull.finishedAt = Date.now();
  return pullSnapshot();
}

function startModelPull(settings, opts = {}) {
  if (modelPull.running) return pullSnapshot();
  pullSummaryModel(settings, opts).catch((e) => {
    modelPull.running = false;
    modelPull.finishedAt = Date.now();
    modelPull.error = String(e.message || e);
    pullLog(`失败：${modelPull.error}`);
  });
  return pullSnapshot();
}


function isEmbedName(name) {
  return /embed|bge|gte|minilm|rerank/i.test(String(name || ''));
}

/** 本机有哪些模型（gguf 文件名）；null = 推理环境没装起来 */
async function localModelNames() {
  const llm = await localLlm();
  if (!llm) return null;
  return llm.listModels().map((m) => m.name);
}

/** 挑一个写摘要的本机模型：设置里指定的优先，否则挑最小的那个（不是向量模型） */
async function pickLocalChatModel(settings) {
  const llm = await localLlm();
  if (!llm) return '';
  const want = String(settings.ctxLocalModel || '').trim();
  const hit = llm.resolveModelPath(want);
  return hit ? path.basename(hit) : '';
}

/** 挑一个向量模型：off/空 = 关；auto = 找名字里带 embed 的 */
async function pickEmbedModel(settings) {
  const llm = await localLlm();
  if (!llm) return '';
  const want = String(settings.ctxEmbedModel || '').trim();
  if (!want || want === 'off') return '';
  const hit = llm.resolveEmbedModelPath(want === 'auto' ? '' : want);
  return hit ? path.basename(hit) : '';
}

/** 进程内写摘要：没有 HTTP、没有端口、没有 ollama */
async function localChat(settings, { model, system, user, maxTokens = 700 }) {
  const llm = await localLlm();
  if (!llm) throw new Error('本机推理没装起来（缺 node_modules/node-llama-cpp）');
  const m = model || (await pickLocalChatModel(settings));
  if (!m) throw new Error('本机 data/models 里没有可用的 gguf 对话模型');
  const r = await llm.chat({ model: m, system, user, maxTokens, temperature: 0.2 });
  return { text: r.text, model: r.model };
}

/** 进程内算向量；没有向量 gguf 时抛错，调用方退回词面检索 */
async function localEmbed(settings, model, texts) {
  const llm = await localLlm();
  if (!llm) throw new Error('本机推理没装起来（缺 node_modules/node-llama-cpp）');
  const m = model || (await pickEmbedModel(settings));
  const vecs = await llm.embed({ model: m, texts });
  if (!vecs) throw new Error('本机没有向量 gguf 模型');
  return vecs;
}

// ---------------------------------------------------------------- 原文归档
// 压缩会把老消息换成摘要，原文就该留一份：data/archive/<convId>/<from>-<to>.json
// 一个压缩区间一个文件；index.json 记着这些区间和切好的片段，检索时一起参与召回。
// 这样摘要再粗，原始那句也还能被搜回来。

const archiveCache = new Map(); // convId -> { key, index }
const indexCardsCache = new Map(); // convId -> 上一轮给模型看过的记忆索引卡（「展开第 k 条」靠它）

function archiveDirOf(convId) {
  return path.join(ARCHIVE_DIR, String(convId));
}

// 归档索引按 mtime 缓存：以前每轮都重新读一遍 JSON，冷读能到 300ms
const archiveIdxCache = new Map(); // convId -> { mtimeMs, idx }
async function readArchiveIndex(convId) {
  const file = path.join(archiveDirOf(convId), 'index.json');
  let mtimeMs = 0;
  try { mtimeMs = (await fsp.stat(file)).mtimeMs; } catch { return { version: 1, convId, entries: [], chunks: [], embedModel: '' }; }
  const hit = archiveIdxCache.get(convId);
  if (hit && hit.mtimeMs === mtimeMs) return hit.idx;
  const j = await readJsonFile(file, null);
  const idx = (!j || !Array.isArray(j.entries))
    ? { version: 1, convId, entries: [], chunks: [], embedModel: '' }
    : { version: 1, convId, chunks: [], embedModel: '', ...j };
  archiveIdxCache.set(convId, { mtimeMs, idx });
  if (archiveIdxCache.size > 32) archiveIdxCache.delete(archiveIdxCache.keys().next().value);
  return idx;
}

async function writeArchiveIndex(convId, idx) {
  await fsp.mkdir(archiveDirOf(convId), { recursive: true });
  await writeJsonFile(path.join(archiveDirOf(convId), 'index.json'), idx);
  archiveCache.delete(convId);
}

/** 把 [from,to) 的原文落盘，并加进归档索引（有向量模型就顺手算一条区间向量） */
async function archiveRange(conv, settings, slice, from, to, engine) {
  const payload = {
    convId: conv.id,
    title: conv.title || '',
    from,
    to,
    savedAt: now(),
    engine,
    messages: slice.map(m => ({
      role: m.role,
      content: String(m.content || ''),
      ...(m.reasoning ? { reasoning: String(m.reasoning) } : {}),
      ...(m.createdAt ? { createdAt: m.createdAt } : {}),
    })),
  };
  await fsp.mkdir(archiveDirOf(conv.id), { recursive: true });
  const file = path.join(archiveDirOf(conv.id), `${from}-${to}.json`);
  await writeJsonFile(file, payload);

  const idx = await readArchiveIndex(conv.id);
  idx.entries = (idx.entries || []).filter(e => !(Number(e.from) === from && Number(e.to) === to));
  idx.chunks = (idx.chunks || []).filter(c => !(c.from >= from && c.to <= to));

  const chunks = chunkMessages(payload.messages, { maxTokens: 700, minTokens: 30 })
    .map(c => ({ from: c.from + from, to: c.to + from, tokens: c.tokens, text: c.text }));

  const entry = {
    from,
    to,
    file: path.basename(file),
    messages: slice.length,
    tokens: estimateMessagesTokens(slice),
    savedAt: payload.savedAt,
    engine,
  };

  const embedModel = await pickEmbedModel(settings).catch(() => '');
  if (embedModel) {
    try {
      const probe = payload.messages.map(m => `${m.role === 'user' ? '我' : '助手'}：${m.content.slice(0, 1200)}`).join('\n').slice(0, 6000);
      const [vec] = await localEmbed(settings, embedModel, [probe]);
      if (vec && vec.length) {
        entry.vec = vec.map(v => Math.round(v * 10000) / 10000);
        idx.embedModel = embedModel;
        idx.dims = vec.length;
      }
    } catch (e) {
      log(`归档向量算失败（不影响词面检索）：${e.message}`);
    }
  }

  idx.entries.push(entry);
  idx.entries.sort((a, b) => a.from - b.from);
  idx.chunks.push(...chunks);
  idx.chunks.sort((a, b) => a.from - b.from);
  await writeArchiveIndex(conv.id, idx);
  log(`原文已归档：${path.relative(ROOT, file)}（${slice.length} 条 / ${chunks.length} 片）`);
  return entry;
}

/** 归档检索：BM25 打词面；有向量就按区间混一点语义分 */
async function retrieveArchive(conv, settings, query, { topK = 4, minScore = 0.08, weightOf } = {}) {
  const idx = await readArchiveIndex(conv.id);
  if (!idx.chunks || !idx.chunks.length) return { hits: [], index: null, indexChunks: 0 };
  const key = `${idx.chunks.length}:${idx.entries.length}`;
  let cached = archiveCache.get(conv.id);
  if (!cached || cached.key !== key) {
    const index = buildIndex(idx.chunks);
    cached = { key, index };
    archiveCache.set(conv.id, cached);
    if (archiveCache.size > 32) archiveCache.delete(archiveCache.keys().next().value);
  }
  const entryOf = from => idx.entries.find(e => e.from <= from && from <= e.to);
  let qvec = null;
  if (idx.embedModel && idx.dims) {
    try {
      const [v] = await localEmbed(settings, idx.embedModel, [String(query).slice(0, 2000)]);
      if (v && v.length === idx.dims) qvec = v;
    } catch {}
  }
  const scored = retrieve({
    index: cached.index,
    query,
    topK: topK * 3,
    minScore: 0,
    weightOf: c => (weightOf ? weightOf(c) : 1),
  });
  const merged = scored.map(h => {
    const entry = entryOf(h.chunk.from);
    let score = h.score;
    if (qvec && entry?.vec) {
      const cos = Math.max(0, cosineDense(qvec, entry.vec));
      score = Math.max(score, h.score * 0.6 + cos * 0.4);
    }
    return { ...h, score, entry };
  })
    .filter(h => h.score >= minScore)
    .sort((a, b) => b.score - a.score)
    .slice(0, topK);
  return { hits: merged, index: cached.index, indexChunks: idx.chunks.length, entries: idx.entries.length };
}

/** 归档目录概况（给面板显示） */
async function archiveStats(convId) {
  const idx = await readArchiveIndex(convId);
  let bytes = 0;
  for (const e of idx.entries) {
    try {
      const st = await fsp.stat(path.join(archiveDirOf(convId), e.file));
      bytes += st.size;
    } catch {}
  }
  return {
    entries: idx.entries.length,
    messages: idx.entries.reduce((s, e) => s + (e.messages || 0), 0),
    tokens: idx.entries.reduce((s, e) => s + (e.tokens || 0), 0),
    chunks: idx.chunks.length,
    bytes,
    embedModel: idx.embedModel || '',
    dims: idx.dims || 0,
    dir: path.relative(ROOT, archiveDirOf(convId)),
  };
}

/** 该用谁写摘要：设置说了算，auto 就本地优先；没模型时顺手去国内镜像拉一个 */
async function summarizerPlan(settings) {
  const mode = ['auto', 'local', 'api'].includes(settings.ctxSummarizer) ? settings.ctxSummarizer : 'auto';
  const hasKey = !!String(settings.apiKey || '').trim();
  const tags = mode === 'api' ? null : await localModelNames();
  const localModel = tags && tags.length ? await pickLocalChatModel(settings) : '';
  const local = !!(tags && localModel);
  if (!local && tags && mode !== 'api' && settings.ctxAutoPull !== false) {
    startModelPull(settings, { reason: '压缩要用本机摘要模型' });
  }
  const pulling = !local && tags && mode !== 'api' && settings.ctxAutoPull !== false;
  if (mode === 'local') {
    return {
      engine: local ? 'local' : 'none', localModel, local, hasKey, pulling,
      reason: local ? '' : (pulling ? '正在从国内镜像拉本机小模型…' : '本机 data/models 里没有 gguf 模型'),
    };
  }
  if (mode === 'api') return { engine: hasKey ? 'api' : 'none', localModel, local, hasKey, pulling: false, reason: hasKey ? '' : '没填 API Key' };
  if (local) return { engine: 'local', localModel, local, hasKey, pulling: false, reason: '' };
  return {
    engine: hasKey ? 'api' : 'none', localModel, local, hasKey, pulling,
    reason: hasKey ? '' : (pulling ? '本机没有 gguf 模型（正在拉），也没填 API Key' : '本机没有 gguf 模型，也没填 API Key'),
  };
}

/** 会话语义切片：把 [0, upto) 的老消息压成一段记忆。本地小模型优先，失败回落 API。 */
async function compactMemory(conv, settings, history, upto, { force = false, level = 1, step = 0, rawRatio = 0 } = {}) {
  const prev = conv.memory && Number.isInteger(conv.memory.upTo) ? conv.memory : null;
  if (!force && prev && prev.upTo >= upto - 1) return { ok: true, skipped: true };
  const from = prev ? prev.upTo + 1 : 0;
  const slice = history.slice(from, upto);
  if (!slice.length) return { ok: true, skipped: true };

  const plan = await summarizerPlan(settings);
  if (plan.engine === 'none') return { ok: false, error: plan.reason === '没填 API Key' ? 'NO_KEY' : plan.reason };

  const transcript = slice
    .map(m => `${m.role === 'user' ? '我' : '助手'}：${String(m.content || '').slice(0, 6000)}`)
    .join('\n');
  // 本机小模型（1.5b 这类）喂太长会直接复述原文，给它的输入收窄到 6000 字；API 那边可以给满
  const userPrompt = plan.engine === 'local'
    ? memoryUserPrompt(prev?.text, transcript, 6000)
    : memoryUserPrompt(prev?.text, transcript);

  // 压缩前先把原文存一份（存不下来就继续，摘要本身更重要）
  let archived = null;
  if (settings.ctxArchive) {
    try {
      archived = await archiveRange(conv, settings, slice, from, upto - 1, plan.engine === 'local' ? `local:${plan.localModel}` : 'deepseek-flash');
    } catch (e) {
      log(`原文归档失败（继续写摘要）：${e.message}`);
    }
  }

  let text = '';
  let engineLabel = '';
  const warnings = [];

  const useLocal = plan.engine === 'local';
  if (useLocal) {
    try {
      const r = await localChat(settings, {
        model: plan.localModel,
        system: MEMORY_SYSTEM,
        user: userPrompt,
        maxTokens: 900,
      });
      // 小模型偶尔会把提示词/原文复述回来，那不是摘要：长度接近原文、没有结论性标题，就判它不合格
      const bad = summaryLooksBad(r.text, userPrompt);
      if (bad) {
        warnings.push(`本地模型写的不像摘要（${bad}），改用 API`);
        log(`本地摘要不合格：${bad}`);
      } else {
        text = r.text;
        engineLabel = `local:${r.model}`;
      }
    } catch (e) {
      warnings.push(`本地模型失败（${e.message}），改用 API`);
      log(`本地摘要失败：${e.message}`);
    }
  }

  if (!text) {
    const apiKey = String(settings.apiKey || '').trim();
    if (!apiKey) {
      return { ok: false, error: warnings.length ? `本地模型失败：${warnings[0]}` : 'NO_KEY' };
    }
    const { chat } = apiEndpoints(settings.baseUrl);
    let upstream;
    try {
      upstream = await fetch(chat, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model: 'deepseek-flash',
          stream: false,
          thinking: { type: 'disabled' },
          temperature: 0.3,
          max_tokens: 1500,
          messages: [
            { role: 'system', content: MEMORY_SYSTEM },
            { role: 'user', content: userPrompt },
          ],
        }),
        signal: AbortSignal.timeout(90000),
      });
    } catch (e) {
      return { ok: false, error: `请求失败：${e.message}` };
    }
    if (!upstream.ok) {
      const t = await upstream.text().catch(() => '');
      return { ok: false, error: `HTTP ${upstream.status}：${upstreamErrorText(upstream.status, t)}` };
    }
    const json = await upstream.json().catch(() => null);
    text = String(json?.choices?.[0]?.message?.content || '').trim();
    engineLabel = 'deepseek-flash';
  }
  if (!text) return { ok: false, error: '模型返回了空摘要' };

  // 惊讶度闸门：新便条跟旧便条几乎一样，说明这段对话没带来新信息 —— 不重写，只把覆盖范围往后推。
  // 阈值取自 neural-memory 的 surprise 思路（那边用的是 ‖pred−v‖²，这里用二元组覆盖率当廉价代理）。
  const novelty = memoryNovelty(prev?.text, text);
  if (prev && novelty < MEMORY_NOVELTY_MIN) {
    conv.memory = {
      ...prev,
      upTo: upto - 1,
      coveredTo: upto - 1,
      calls: (prev.calls || 0) + 1,
      updatedAt: now(),
    };
    await saveConversation(conv);
    log(
      `上下文压缩：第 ${from + 1}–${upto} 条读完，便条几乎没变（惊讶度 ${novelty} < ${MEMORY_NOVELTY_MIN}），` +
        `保留原便条只推进覆盖范围到第 ${upto} 条`
    );
    return { ok: true, memory: conv.memory, warnings, novelty, kept: true };
  }

  const records = Array.isArray(prev?.records) ? prev.records.slice() : [];
  let kw = keywordsFromMessages(slice.map(m => m.content), 8);
  if (!kw.length) kw = keywordsOf(transcript, 8); // 两三条短消息凑不出共同词时，退回词频
  records.push({
    level,
    from,
    to: upto - 1,
    rawRatio: Math.round(rawRatio * 1000) / 1000,
    at: Date.now(),
    keywords: kw.join('、'),
    gist: String(text).replace(/\s+/g, ' ').slice(0, 200),
    tokens: estimateTokens(text),
    engine: engineLabel,
    forgotten: false,
    file: archived ? archived.file : '',
  });

  conv.memory = {
    text,
    upTo: upto - 1,
    coveredFrom: 0,
    coveredTo: upto - 1,
    tokens: estimateTokens(text),
    calls: (prev?.calls || 0) + 1,
    model: engineLabel,
    engine: engineLabel.startsWith('local:') ? 'local' : 'api',
    step: Math.max(Number(prev?.step || 0), step || 0),
    forgetStep: Number(prev?.forgetStep || 0),
    records,
    keywords: kw.join('、'),
    consolidated: prev?.consolidated || null,
    archive: archived
      ? { from: archived.from, to: archived.to, file: archived.file, messages: archived.messages, tokens: archived.tokens }
      : prev?.archive || null,
    updatedAt: now(),
  };
  await saveConversation(conv);
  log(
    `上下文压缩：「${conv.title}」第 ${from + 1}–${upto} 条 → ${conv.memory.tokens} token 概要` +
      `（第 ${records.length} 段｜occupied ${Math.round(rawRatio * 100)}%｜${engineLabel}｜第 ${conv.memory.calls} 次${archived ? `｜原文 ${archived.file}` : ''}）`
  );
  return { ok: true, memory: conv.memory, warnings };
}

/**
 * 第二级：占用过半后，把分段记忆按时间权重合并成一段长期记忆。
 * 早的段越简略，超过半衰期的段标记 forgotten（正文从这段记忆里消失，原文还在归档里，可被关键词再激活）。
 */
async function consolidateMemory(conv, settings, history, { rawRatio = 0, forgetStep = 0, upto = 0 } = {}) {
  const prev = conv.memory && Array.isArray(conv.memory.records) ? conv.memory : null;
  if (!prev) return { ok: true, skipped: true };
  const halfLife = clampNum(settings.ctxHalfLifeDays, 0.5, 3650, CTX_DEFAULTS.ctxHalfLifeDays);
  const total = history.length;
  const records = prev.records.map(r => {
    const m = history[r.to] || {};
    const age = messageAgeDays(conv, m, r.to, total);
    return { ...r, ageDays: Math.round(age * 10) / 10, forgotten: age > halfLife };
  });
  const alive = records.filter(r => !r.forgotten);
  if (!alive.length) return { ok: true, skipped: true };

  const plan = await summarizerPlan(settings);
  if (plan.engine === 'none') return { ok: false, error: plan.reason };

  const transcript = history
    .slice(0, Math.min(upto || history.length, history.length))
    .map(m => `${m.role === 'user' ? '我' : '助手'}：${String(m.content || '').slice(0, 1200)}`)
    .join('\n')
    .slice(0, 20000);
  const userPrompt = consolidateUserPrompt(prev.text, alive, transcript);

  let text = '';
  let engineLabel = '';
  const warnings = [];
  if (plan.engine === 'local') {
    try {
      const r = await localChat(settings, { model: plan.localModel, system: CONSOLIDATE_SYSTEM, user: userPrompt, maxTokens: 800 });
      const bad = summaryLooksBad(r.text, userPrompt, { needSections: true });
      if (bad) {
        warnings.push(`本地模型写的不像概括（${bad}），改用 API`);
        log(`本地概括不合格：${bad}`);
      } else {
        text = r.text;
        engineLabel = `local:${r.model}`;
      }
    } catch (e) {
      warnings.push(`本地模型失败（${e.message}），改用 API`);
    }
  }
  if (!text) {
    const apiKey = String(settings.apiKey || '').trim();
    if (!apiKey) return { ok: false, error: warnings[0] || 'NO_KEY', warnings };
    const { chat } = apiEndpoints(settings.baseUrl);
    try {
      const upstream = await fetch(chat, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model: 'deepseek-flash',
          stream: false,
          thinking: { type: 'disabled' },
          temperature: 0.3,
          max_tokens: 1200,
          messages: [
            { role: 'system', content: CONSOLIDATE_SYSTEM },
            { role: 'user', content: userPrompt },
          ],
        }),
        signal: AbortSignal.timeout(90000),
      });
      if (!upstream.ok) {
        const t = await upstream.text().catch(() => '');
        return { ok: false, error: `HTTP ${upstream.status}：${upstreamErrorText(upstream.status, t)}`, warnings };
      }
      const json = await upstream.json().catch(() => null);
      text = String(json?.choices?.[0]?.message?.content || '').trim();
      engineLabel = 'deepseek-flash';
    } catch (e) {
      return { ok: false, error: `请求失败：${e.message}`, warnings };
    }
  }
  if (!text) return { ok: false, error: '模型返回了空摘要', warnings };

  conv.memory = {
    ...prev,
    text,
    tokens: estimateTokens(text),
    model: engineLabel,
    engine: engineLabel.startsWith('local:') ? 'local' : 'api',
    step: Number(prev.step || 0),
    forgetStep: Math.max(Number(prev.forgetStep || 0), forgetStep),
    records,
    keywords: keywordsOf(text).join('、'),
    consolidated: {
      at: now(),
      rawRatio: Math.round(rawRatio * 1000) / 1000,
      segments: records.length,
      forgotten: records.filter(r => r.forgotten).map((r, i) => i + 1),
      tokens: estimateTokens(text),
      engine: engineLabel,
    },
    updatedAt: now(),
  };
  await saveConversation(conv);
  log(
    `记忆概括：「${conv.title}」${records.length} 段 → ${conv.memory.tokens} token 长期记忆` +
      `（占用 ${Math.round(rawRatio * 100)}%｜遗忘 ${conv.memory.consolidated.forgotten.length} 段｜${engineLabel}）`
  );
  return { ok: true, memory: conv.memory, warnings };
}

/** 把 [from, to] 这段原文捞出来（优先内存里的历史，没有就读归档 JSON） */
async function loadRangeText(conv, settings, history, from, to, maxChars = 4000) {
  const inMem = history.slice(from, to + 1).filter(m => m.role === 'user' || m.role === 'assistant');
  if (inMem.length) {
    return inMem.map(m => `${m.role === 'user' ? '我' : '助手'}：${String(m.content || '')}`).join('\n').slice(0, maxChars);
  }
  const idx = await readArchiveIndex(conv.id);
  const entry = (idx.entries || []).find(e => from >= e.from && from <= e.to);
  if (!entry) return '';
  try {
    const raw = JSON.parse(await fsp.readFile(path.join(archiveDirOf(conv.id), entry.file), 'utf8'));
    const off = from - entry.from;
    const seg = (raw.messages || []).slice(off, off + Math.max(1, to - from + 1));
    return seg.map(m => `${m.role === 'user' ? '我' : '助手'}：${String(m.content || '')}`).join('\n').slice(0, maxChars);
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------- 自适应：按这一轮对话调提示词与温度
// 不猜「用户是谁」，只认这一轮的硬信号：问了什么（代码/计算/创作/事实/闲聊）、
// 对话到了多长（轮数 + 上下文 token 估算）、有没有附件、这一条是不是长材料。
const TUNE_LABELS = { code: '代码', math: '计算', creative: '创作', factual: '事实', chat: '闲聊', longform: '长文', attach: '附件', longconv: '长对话', longinput: '长材料' };
const TUNE_HINTS = {
  code: '这轮偏代码：先给能直接跑的片段（标明语言），再补关键说明；改别人的代码只贴改动的那几行。',
  math: '这轮偏推导：把中间步骤写出来，最后单独一行给结论。',
  creative: '这轮偏创作：保留具体细节和语气，别写成说明书或总结报告。',
  factual: '这轮偏事实：结论放在最前面，给出处；没把握就直接说没把握。',
  chat: '这轮是短问：直接回答，不要开场客套，也不要结尾总结段。',
  longform: '这轮要交付完整的东西：先给结构（分几块），再逐块写实，别停在提纲。',
  attach: '带了附件：先点出附件里和他问题最相关的那部分，再决定要不要展开。',
  longinput: '他贴了较长的材料：先找准他真正要问的那件事，再逐条回答，别整段复述。',
};

function adaptiveTune(settings, { history = [], tokens = 0, attachments = [] } = {}) {
  const base = Math.min(2, Math.max(0, Number(settings?.temperature ?? 1)));
  if (settings?.adaptiveTurn === false) return { on: false, base, temperature: base, tags: [], label: '', prompt: '' };

  const real = (history || []).filter(m => m && (m.role === 'user' || m.role === 'assistant'));
  const turns = real.filter(m => m.role === 'user').length;
  const lastUser = [...real].reverse().find(m => m.role === 'user');
  const text = String(typeof lastUser?.content === 'string' ? lastUser.content : '').trim();

  const codeLike = /```|\bfunction\b|\bclass\b|\bconst\b|\bimport\b|#include|报错|异常|堆栈|编译|脚本|正则|\b(npm|git|pip|python|node|sql|tsx?|jsx?|c\+\+|rust|go)\b|怎么改|为什么不|接口|api/i.test(text);
  const mathLike = /计算|求解|证明|推导|方程|积分|导数|概率|矩阵|向量|多少(分|秒|小时|天|元|公里|斤)|[\d.]+\s*[+\-*/×÷^]\s*[\d.]+/.test(text);
  const creativeLike = /写(一|个|篇|段|首|封)|小说|故事|诗|文案|歌词|剧本|台词|拟人|扮演|角色扮演|语气|润色|续写/.test(text);
  const factualLike = /新闻|最新|今天|昨天|最近|查一下|帮我查|资料|来源|引用|出处|数据|排名|是谁|什么时候|历史|事实|真的吗/.test(text);
  const longformLike = /总结|报告|方案|计划|分析|对比|梳理|大纲|提纲|论文|ppt|演讲稿|复盘|清单/.test(text);
  const shortChat = text.length > 0 && text.length <= 24 && !codeLike && !mathLike && !longformLike;

  const longConv = turns >= 12 || tokens >= 12000;
  const longInput = text.length >= 1200;
  const hasAttach = Array.isArray(attachments) && attachments.length > 0;

  let temp = base;
  const tags = [];
  const notes = [];
  const tag = (t, hint) => {
    if (!tags.includes(t)) {
      tags.push(t);
      if (hint) notes.push(hint);
    }
  };

  if (codeLike) { temp = Math.min(base, 0.35); tag('code', TUNE_HINTS.code); }
  else if (mathLike) { temp = Math.min(base, 0.3); tag('math', TUNE_HINTS.math); }
  else if (creativeLike) { temp = Math.min(1.3, base + 0.15); tag('creative', TUNE_HINTS.creative); }
  else if (factualLike) { temp = Math.min(base, 0.55); tag('factual', TUNE_HINTS.factual); }
  else if (shortChat) { temp = Math.min(base, 0.85); tag('chat', TUNE_HINTS.chat); }

  if (longformLike) tag('longform', TUNE_HINTS.longform);
  if (hasAttach) tag('attach', TUNE_HINTS.attach);
  if (longConv) {
    temp = Math.max(0.2, temp - 0.15);
    tag('longconv', `这段对话已经 ${turns} 轮、上下文约 ${Math.round(tokens / 1000)}k token：别复述背景和上面说过的细节，直接接着往下说。`);
  }
  if (longInput) {
    temp = Math.max(0.2, temp - 0.05);
    tag('longinput', TUNE_HINTS.longinput);
  }

  temp = Math.round(Math.min(2, Math.max(0, temp)) * 100) / 100;
  const label = tags.map(t => TUNE_LABELS[t] || t).join(' · ');
  const prompt = notes.length
    ? ['【这一轮的临时设定（按他的问法和对话状态自动调的，不用向用户解释）】', ...notes.map(n => `- ${n}`)].join('\n')
    : '';
  return { on: true, base, temperature: temp, tags, label, prompt };
}

/**
 * 记忆维护的计划：算热区边界、满了多少级、要不要压。
 * 算法和 buildMessages 里那段保持一致（那边按同一份参数就地算），
 * 这里单独抽出来是给「后台压缩任务」用——它得自己重新算一遍，不能拿上一轮的索引。
 */
function memoryPlan(conv, settings) {
  const budget = clampNum(settings.ctxBudget, 4000, CTX_BUDGET_MAX, CTX_DEFAULTS.ctxBudget);
  const hotRatio = clampNum(settings.ctxHotRatio, 0.2, 0.95, CTX_DEFAULTS.ctxHotRatio);
  let history = conv.messages.filter(m => (m.role === 'user' || m.role === 'assistant'));
  const maxHist = Number(settings.maxHistoryMessages) || 0;
  if (maxHist > 0 && history.length > maxHist) {
    history = history.slice(-maxHist);
    while (history.length && history[0].role !== 'user') history.shift();
  }
  const total = history.length;
  const hotTarget = budget * hotRatio;
  let acc = 0;
  let hotFrom = total;
  for (let i = total - 1; i >= 0; i--) {
    const t = estimateMessageTokens(history[i]);
    if (acc + t > hotTarget && total - i >= 2) break;
    acc += t;
    hotFrom = i;
  }
  while (hotFrom < total && history[hotFrom].role !== 'user') hotFrom++;
  const memory = conv.memory && Number.isInteger(conv.memory.upTo) ? conv.memory : null;
  const stepRatio = clampNum(settings.ctxStepRatio, 0.1, 0.9, CTX_DEFAULTS.ctxStepRatio);
  const forgetRatio = clampNum(settings.ctxForgetRatio, 0.2, 0.95, CTX_DEFAULTS.ctxForgetRatio);
  const allTokens = estimateMessagesTokens(history);
  const hotTokens = estimateMessagesTokens(history.slice(hotFrom));
  const headTokens = hotFrom > 0 && memory ? estimateMessagesTokens(history.slice(0, memory.upTo + 1)) : 0;
  const rawRatio = budget > 0 ? allTokens / budget : 0;
  return {
    history,
    hotFrom,
    memory,
    oldTokens: Math.max(0, allTokens - hotTokens - headTokens),
    rawRatio,
    stepIdx: Math.floor(rawRatio / stepRatio + 1e-9),
    forgetIdx: Math.floor(rawRatio / forgetRatio + 1e-9),
    minCompress: clampNum(settings.ctxMinCompress, 200, 100000, CTX_DEFAULTS.ctxMinCompress),
  };
}

// 后台压缩：同一会话同一时间只排一个，跑之前确认这条会话此刻没有在流式回答
const memJobs = new Map();
function queueMemoryJob(convId) {
  if (!convId || memJobs.has(convId)) return false;
  memJobs.set(convId, Date.now());
  const run = async () => {
    try {
      if (locks.has(`chat:${convId}`)) return; // 还有人在对话，等下一轮再说
      const settings = await loadSettings();
      if (settings.ctxCompress === false) return;
      const conv = await loadConversation(convId);
      if (!conv) return;
      const plan = memoryPlan(conv, settings);
      if (plan.hotFrom <= 0) return;
      if (plan.stepIdx > Number(plan.memory?.step || 0) && plan.oldTokens > 0) {
        const r = await compactMemory(conv, settings, plan.history, plan.hotFrom, {
          level: 1,
          step: plan.stepIdx,
          rawRatio: plan.rawRatio,
          force: plan.oldTokens < plan.minCompress && plan.stepIdx - Number(plan.memory?.step || 0) >= 2,
        });
        if (r.ok && r.memory) log(`后台压缩：${convId} 压到第 ${plan.stepIdx} 段`);
      }
      // 压完重新读一遍再判断要不要合并长期记忆
      const fresh = await loadConversation(convId);
      if (!fresh) return;
      const plan2 = memoryPlan(fresh, settings);
      if (plan2.forgetIdx > Number(plan2.memory?.forgetStep || 0) && Array.isArray(plan2.memory?.records) && plan2.memory.records.length) {
        await consolidateMemory(fresh, settings, plan2.history, {
          rawRatio: plan2.rawRatio,
          forgetStep: plan2.forgetIdx,
          upto: plan2.hotFrom,
        });
      }
    } catch (e) {
      log('后台压缩失败（不影响对话）：', e.message);
    } finally {
      memJobs.delete(convId);
    }
  };
  const t = setTimeout(run, 1500);
  if (t.unref) t.unref();
  return true;
}

/**
 * 历史消息 → API messages。
 * 装配顺序：系统提示 → 记忆摘要 → 检索到的旧片段 → 最近原文（越老越按时间降权裁剪）
 * 返回 { messages, meta }，meta 给前端显示预算占用/记忆/召回，也进 SSE 的 context 事件。
 */
async function buildMessages(conv, settings, { withTools = false } = {}) {
  const bms = {};
  let bmPrev = Date.now();
  const bmMark = (name) => { const now = Date.now(); bms[name] = now - bmPrev; bmPrev = now; };
  const budget = clampNum(settings.ctxBudget, 4000, CTX_BUDGET_MAX, CTX_DEFAULTS.ctxBudget);
  const hotRatio = clampNum(settings.ctxHotRatio, 0.2, 0.95, CTX_DEFAULTS.ctxHotRatio);
  const halfLife = clampNum(settings.ctxHalfLifeDays, 0.5, 3650, CTX_DEFAULTS.ctxHalfLifeDays);
  const trimChars = clampNum(settings.ctxTrimChars, 60, 8000, CTX_DEFAULTS.ctxTrimChars);

  // 旧版提醒被当成「我自己说过的话」存进了会话：组装上下文时滤掉。
  // 磁盘上的记录不删，只是不再喂给模型，免得它学那种播报腔。
  const OLD_REMINDER = /^(（提醒）|别忘了\s*\d{1,2}:\d{2}|到点了|还有\s*\d+\s*分钟|还有\s*\d+\s*min)/;
  let history = conv.messages.filter(m => (m.role === 'user' || m.role === 'assistant')
    && m.hidden !== true
    && !(m.role === 'assistant' && OLD_REMINDER.test(String(m.content || ''))));
  const maxHist = Number(settings.maxHistoryMessages) || 0;
  if (maxHist > 0 && history.length > maxHist) {
    history = history.slice(-maxHist);
    while (history.length && history[0].role !== 'user') history.shift();
  }
  const total = history.length;
  const meta = {
    budget,
    tokens: 0,
    hotFrom: total,
    hotMessages: 0,
    trimmed: 0,
    dropped: 0,
    indexChunks: 0,
    memory: null,
    rag: [],
    warnings: [],
  };

  // ---- 热区：从最新往回数，累计不超过预算的 hotRatio
  const hotTarget = budget * hotRatio;
  let acc = 0;
  let hotFrom = total;
  for (let i = total - 1; i >= 0; i--) {
    const t = estimateMessageTokens(history[i]);
    if (acc + t > hotTarget && total - i >= 2) break;
    acc += t;
    hotFrom = i;
  }
  while (hotFrom < total && history[hotFrom].role !== 'user') hotFrom++;

  // ---- 记忆：覆盖 [0, hotFrom)
  let memory = conv.memory && Number.isInteger(conv.memory.upTo) ? conv.memory : null;
  const stepRatio = clampNum(settings.ctxStepRatio, 0.1, 0.9, CTX_DEFAULTS.ctxStepRatio);
  const forgetRatio = clampNum(settings.ctxForgetRatio, 0.2, 0.95, CTX_DEFAULTS.ctxForgetRatio);
  const allTokens = estimateMessagesTokens(history);
  const hotTokens = estimateMessagesTokens(history.slice(hotFrom));
  const headTokens = hotFrom > 0 && memory ? estimateMessagesTokens(history.slice(0, memory.upTo + 1)) : 0;
  const rawRatio = budget > 0 ? allTokens / budget : 0;
  const stepIdx = Math.floor(rawRatio / stepRatio + 1e-9);
  const forgetIdx = Math.floor(rawRatio / forgetRatio + 1e-9);
  if (hotFrom > 0) {
    const staleFrom = memory ? memory.upTo + 1 : 0;
    const oldTokens = Math.max(0, allTokens - hotTokens - headTokens);
    const minCompress = clampNum(settings.ctxMinCompress, 200, 100000, CTX_DEFAULTS.ctxMinCompress);
    // 第一级：占用每涨一个 step（默认 33%）就把新露出来的老消息压成一条概要，记进 records
    if (settings.ctxCompress && stepIdx > Number(memory?.step || 0) && oldTokens > 0) {
      // 压缩要调一次模型（本机小模型或 API）：放在这一轮里会把首字拖到几秒后，
      // 所以默认改成后台任务——这一轮先用旧记忆，压好下一轮自然就用上了
      if (settings.ctxAsyncCompact !== false) {
        if (queueMemoryJob(conv.id)) meta.memoryPending = true;
      } else {
        const r = await compactMemory(conv, settings, history, hotFrom, {
          level: 1,
          step: stepIdx,
          rawRatio,
          force: oldTokens < minCompress && stepIdx - Number(memory?.step || 0) >= 2,
        });
        if (r.ok && r.memory) {
          memory = r.memory;
          for (const w of r.warnings || []) meta.warnings.push(w);
        } else if (!r.skipped) {
          meta.warnings.push(r.error === 'NO_KEY'
            ? '自动压缩已开启，但本机没有可用的小模型、也没填 API Key：写不了摘要，超出预算的老消息会直接丢掉'
            : `自动压缩失败：${r.error}`);
        }
      }
    }
    // 第二级：占用到 forgetRatio（默认 50%）起，按时间权重把分段记忆合并成长期记忆，老段转为「遗忘」
    if (settings.ctxCompress && forgetIdx > Number(memory?.forgetStep || 0) && Array.isArray(memory?.records) && memory.records.length) {
      if (settings.ctxAsyncCompact !== false) {
        if (queueMemoryJob(conv.id)) meta.memoryPending = true;
      } else {
        const r = await consolidateMemory(conv, settings, history, { rawRatio, forgetStep: forgetIdx, upto: hotFrom });
        if (r.ok && r.memory) {
          memory = r.memory;
          for (const w of r.warnings || []) meta.warnings.push(w);
        } else if (!r.skipped) {
          meta.warnings.push(`记忆概括失败：${r.error}`);
        }
      }
    }
    if (!memory || memory.upTo < hotFrom - 1) {
      const lost = history.slice(memory ? memory.upTo + 1 : 0, hotFrom).length;
      if (lost > 0) {
        meta.dropped = lost;
        meta.warnings.push(`较早的 ${lost} 条消息超出上下文预算，这一轮没发给模型`);
      }
    }
  }
  meta.step = Number(memory?.step || 0);
  meta.forgetStep = Number(memory?.forgetStep || 0);
  meta.rawRatio = Math.round(rawRatio * 1000) / 1000;
  bmMark('mem');

  // ---- 向量检索：从热区之前的老消息里捞相关片段
  let ragHits = [];
  const q = [...conv.messages].reverse().find(m => m.role === 'user')?.content || '';
  const topK = Math.floor(clampNum(settings.ctxTopK, 0, 20, CTX_DEFAULTS.ctxTopK));
  const minScore = clampNum(settings.ctxRagMinScore, 0, 1, CTX_DEFAULTS.ctxRagMinScore);
  if (settings.ctxRag && hotFrom > 0) {
    const older = history.slice(0, hotFrom);
    const index = getCachedIndex(conv, older);
    meta.indexChunks = index.size;
    if (topK > 0 && q.trim()) {
      ragHits = retrieve({
        index,
        query: q,
        topK,
        minScore,
        weightOf: c => decayWeight(messageAgeDays(conv, older[c.to], c.to, older.length), halfLife),
      });
    }
  }

  bmMark('rag');
  // ---- 归档检索：压缩掉的原文另存了 JSON，也能被搜回来
  if (settings.ctxRag && settings.ctxArchive && topK > 0 && q.trim()) {
    try {
      const r = await retrieveArchive(conv, settings, q, {
        topK,
        minScore,
        weightOf: chunk => decayWeight(messageAgeDays(conv, history[chunk.to] || {}, chunk.to, total), halfLife),
      });
      meta.archiveChunks = r.indexChunks || 0;
      for (const h of r.hits) {
        if (ragHits.some(x => x.chunk.from === h.chunk.from && x.chunk.to === h.chunk.to)) continue;
        ragHits.push({ ...h, source: 'archive' });
      }
      ragHits.sort((a, b) => b.score - a.score);
      ragHits = ragHits.slice(0, Math.max(topK, 1));
    } catch (e) {
      log(`归档检索失败（不影响本轮）：${e.message}`);
    }
  }

  // ---- 渐进激活：高分直给片段，低分只给「记忆索引卡」，等用户说「展开第 N 条」再取原文
  const progressive = !!settings.ctxProgressive;
  const activateScore = clampNum(settings.ctxActivateScore, 0, 1, CTX_DEFAULTS.ctxActivateScore);
  const directHits = progressive ? ragHits.filter(h => h.score >= activateScore) : ragHits;
  const indexHits = progressive ? ragHits.filter(h => h.score < activateScore) : [];
  meta.progressive = progressive;
  meta.activateScore = activateScore;

  meta.rag = directHits.map(h => ({
    from: h.chunk.from,
    to: h.chunk.to,
    score: Math.round(h.score * 1000) / 1000,
    source: h.source || 'history',
    preview: h.chunk.text.slice(0, 140),
  }));
  meta.memoryIndex = indexHits.map((h, i) => ({
    k: i + 1,
    from: h.chunk.from,
    to: h.chunk.to,
    score: Math.round(h.score * 1000) / 1000,
    keywords: keywordsOf(h.chunk.text, 6).join('、'),
    gist: h.chunk.text.replace(/\s+/g, ' ').slice(0, 80),
    source: h.source || 'history',
  }));

  // 用户说「展开第 N 条 / 恢复记忆 N」→ 把那段原文捞回来注入
  // 索引卡可能来自上一轮（用户回的就是上一轮给的 k），所以留一份按会话的缓存
  if (meta.memoryIndex.length) {
    indexCardsCache.set(conv.id, meta.memoryIndex);
    if (indexCardsCache.size > 32) indexCardsCache.delete(indexCardsCache.keys().next().value);
  }
  const lastUser = [...conv.messages].reverse().find(m => m.role === 'user');
  const askK = progressive ? parseActivateRequest(lastUser?.content || '') : 0;
  const cards = meta.memoryIndex.length ? meta.memoryIndex : (indexCardsCache.get(conv.id) || []);
  let activated = null;
  if (askK > 0 && cards[askK - 1]) {
    const card = cards[askK - 1];
    meta.memoryIndex = meta.memoryIndex.length ? meta.memoryIndex : cards;
    const text = await loadRangeText(conv, settings, history, card.from, card.to);
    if (text) {
      activated = { ...card, chars: text.length, text };
      meta.activated = { k: card.k, from: card.from, to: card.to, chars: text.length };
      meta.warnings.push(`已展开记忆 #${card.k}（第 ${card.from + 1}–${card.to + 1} 条，${text.length} 字）`);
    } else {
      meta.warnings.push(`记忆 #${askK} 找不到原文了（归档里没有这一段）`);
    }
  }

  // ---- 拼消息
  const out = [];
  const ownPrompt = [String(conv.systemPrompt || settings.systemPrompt || '').trim(), personaInjectText(conv && conv.persona)].filter(Boolean).join('\n\n');
  // 说话口径：会话自己的选择 > QQ 会话默认走熟人语气 > 全局设置
  const isQQConv = conv.source === 'qq' || (settings.qqConvId && conv.id === settings.qqConvId);
  const style = String(conv.replyStyle || (isQQConv ? 'qq' : (settings.replyStyle || 'human')));
  // 「活人感」是给日常对话治 AI 腔用的：只留最有效的几条，长篇禁则反而会把回答捆住
  const styleParts = [];
  if (style === 'human' || style === 'qq') styleParts.push(HUMAN_STYLE_PROMPT);
  if (style === 'qq' && settings.qqStyle !== false) { styleParts.push(QQ_VOICE_PROMPT); styleParts.push(qqCadenceHint()); }
  if (style !== 'native' && settings.antiBaGu !== false) styleParts.push(ANTI_BA_GOO_PROMPT);
  // 自我调整：模型自己攒下来的口径，排在风格之后、用户自定义提示之前
  const selfTuneText = settings.selfTune === false ? '' : selfTune.promptFor(style);
  if (selfTuneText) {
    styleParts.push(selfTuneText);
    meta.selfTune = { chars: selfTuneText.length };
  }
  // 自己写的日程表和日志：不活跃时段攒下来的，装配时带上（有就带，没有就算了）
  let diaryText = '';
  try { diaryText = await diaryApi().readForPrompt({ days: 3, maxChars: 2600 }); } catch (e) { meta.warnings.push('日程表没读出来：' + e.message); }
  if (diaryText) meta.diary = { chars: diaryText.length };
  // 人格状态（Vexp / Et）：off 时只读、只打影子日志，一个字都不进 prompt。
  // on 时才把这行合进 system（≤60 字，不带数字）——开关在 PERSONA_ON。
  let personaSnap = null;
  let personaLine = '';
  try {
    personaSnap = persona.snapshot(conv.id);
    personaLine = describeState(personaSnap);
  } catch (e) { meta.warnings.push('人格状态没读出来：' + e.message); }
  if (personaLine) {
    if (PERSONA_ON) meta.persona = { line: personaLine, arousal: personaSnap.et.a };
    else log(`[persona] 影子：这一轮的状态「${personaLine}」（off，未注入）`);
  }
  // 可见层：只在 PERSONA_VISIBLE=1 时加一句「怎么说」，不带数字、不报心情。
  if (PERSONA_VISIBLE) {
    const hint = styleHintFromState(personaSnap);
    if (hint) { styleParts.push(hint); meta.personaVisible = { chars: hint.length }; }
  }
  // 沙盒接线（SANDBOX_WIRE=1 才开，默认 off）：seed / matrix / presets 三件折成几句风格提示，
  // 排在人设可见层之后、system 组装之前。crisis 时 wire 自己返回空数组 —— 安全底线优先，
  // 这一层不加任何人格风格（见 sandbox-wire.CONTRACT.md）。
  if (wireOn() || personaPackOn()) {
    try {
      const wireHints = sandboxStyleHints({
        convId: String(conv.id || ''),
        text: String(lastUser?.content || '').slice(0, 300),
        em: null,
        snap: personaSnap,
        env: { ...process.env, SANDBOX_WIRE: '1' },
      });
      // 档位：只在人格插件这条通道上切（SANDBOX_WIRE=1 的测试通道保持全量，证据可比）。
      const hintCap = personaPackOn() && process.env.SANDBOX_WIRE !== '1' ? personaPackCfg.hints : wireHints.length;
      const keptHints = wireHints.slice(0, hintCap);
      for (const h of keptHints) styleParts.push(h);
      if (keptHints.length) meta.sandboxWire = { hints: keptHints.length, cap: hintCap };
    } catch (e) { meta.warnings.push('沙盒接线没算出来：' + e.message); }
  }
  const systemPrompt = [...styleParts, settings.selfTune === false ? '' : TUNE_INSTRUCTION, diaryText, ownPrompt, AI_EVENT_HINT, PERSONA_ON ? personaLine : ''].filter(Boolean).join('\n\n');
  if (systemPrompt) out.push({ role: 'system', content: systemPrompt });
  if (style) meta.style = style;

  // ---- 情绪层胶水（v3.3 S1）：问本机 8789 的情绪服务，拿不到就当没装
  // 只在 EMOTION_OFF!=='1' 时问；超时 1500ms；失败一律 fail-open，不挡对话。
  if (process.env.EMOTION_OFF !== '1') {
    const emotionUrl = process.env.EMOTION_URL || 'http://127.0.0.1:8789';
    const probeText = String(lastUser?.content || '').slice(0, 300);
    if (probeText) {
      // 冷启动缺口：8789 起来后要 encode 352 张卡才应答 /health ok，实测 1692ms，
      // 而这里只等 1500ms —— 服务刚起的一两秒里 8787 会静默 fail-open：
      // 没有危机流程、没有热线尾注，用户侧完全看不出来。
      // 所以网络级失败（连不上 / 超时 / 连接被断）重试一次，间隔 800ms，总预算 2500ms；
      // HTTP 错误不重试（那是它自己回的，重试也一样）。稳态 1–10ms 的路径只多一次判断。
      const EMO_TIMEOUT = 1500, EMO_GAP = 800, EMO_BUDGET = 2500;
      const emoT0 = Date.now();
      const emoFetch = () => {
        const left = EMO_BUDGET - (Date.now() - emoT0);
        if (left <= 0) throw new Error('情绪层预算用完');
        // 第二次哪怕只剩几十毫秒也要真试一下：8789 一加载完就是 1–10ms 应答，
        // 卡在「预算差额不够」上直接放弃，等于白重试一次。
        return fetch(`${emotionUrl}/emotion/analyze`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ messages: [{ role: 'user', content: probeText }], convId: String(conv.id || '') }),
          signal: AbortSignal.timeout(Math.min(EMO_TIMEOUT, Math.max(left, 400))),
        });
      };
      try {
        let er;
        try {
          er = await emoFetch();
        } catch (e1) {
          await sleep(EMO_GAP);
          er = await emoFetch();
          meta.warnings.push('情绪层第一次没应答（' + (e1?.message || '网络错') + '），重试成功');
        }
        if (er.ok) {
          const ev = await er.json();
          meta.emotion = {
            route: ev.route, tier: ev.tier || '', reason: ev.reason || '',
            score: ev.score || 0, card: ev.cardId || '',
            hold: Number(ev.riskHoldLeft || 0),
            vad: ev.vad && typeof ev.vad === 'object' ? { v: Number(ev.vad.v) || 0, a: Number(ev.vad.a) || 0, d: Number(ev.vad.d) || 0 } : null,
          };
          // 热线尾注：不在流式里现拼，先在服务端算好放这儿，正文流结束后再补一个 content 事件
          if (ev.footer) {
            footerByConv.set(conv.id, String(ev.footer));
            meta.hotlineFooter = { chars: String(ev.footer).length };
          } else {
            footerByConv.delete(conv.id);
          }
          if (ev.block) {
            out.push({ role: 'system', content: ev.block });
            // 观测用：只记长度与块标题（【…】），不落正文，便于事后核对「注入真的进了 system 消息」
            const tag = (String(ev.block).match(/^【([^】]{1,40})】/) || [])[1] || '';
            meta.emotion = { ...(meta.emotion || {}), blockChars: String(ev.block).length, blockTag: tag };
          }
        } else {
          meta.warnings.push(`情绪层回了 HTTP ${er.status}`);
        }
      } catch (e) {
        meta.warnings.push('情绪层没响应：' + e.message);
      }
    }
  }

  // 技能包：跟在系统提示词后面，单独一条，别和活人感混成一大段
  bmMark('archive');
  const skillText = skillsPrompt(settings);
  if (skillText) {
    out.push({ role: 'system', content: skillText });
    meta.skills = (settings.enabledSkills || []).slice();
  }

  // 群聊自学习：会话如果绑了某个群，就带上那群人说话的画像（句长/语气词/省略主语/节奏/在用的梗）
  if (settings.learnInject === true && conv.qqGid) {
    try {
      const prof = await learn.profileFor({ gid: String(conv.qqGid), maxChars: 600 });
      if (prof) {
        out.push({ role: 'system', content: prof });
        meta.learn = { gid: String(conv.qqGid), chars: prof.length };
      }
    } catch { /* 画像拿不到就当没开 */ }
  }

  // 用户对话学习：按需把「对方平时怎么说话」当成背景知识带上（默认关）
  if (settings.meInject === true) {
    try {
      const me = await userLearn.profileFor({ maxChars: Number(settings.meMax) || 400 });
      if (me) {
        out.push({ role: 'system', content: me });
        meta.me = { chars: me.length };
      }
    } catch { /* 量不出来就当没开 */ }
  }

  // 日历：把今天 / 接下来几天的日程带上（模型能主动说「你下午三点有会」）
  if (settings.calendarInContext !== false) {
    try {
      const store = await loadCalendar();
      const days = clampNum(settings.calendarDays, 1, 30, 3);
      const text = scheduleText(store.events, new Date(), days);
      if (text) {
        out.push({ role: 'system', content: `【日程 · 本机日历】\n${text}\n（日程来自用户自己的日历；聊到时间安排时按它说，不确定就问。）` });
        meta.schedule = {
          today: eventsOn(store.events, calDateStr()).length,
          days,
          tokens: estimateTokens(text),
        };
      }
    } catch { /* 日历坏了不影响对话 */ }
  }

  if (memory && memory.text) {
    const covered = memory.upTo + 1;
    out.push({
      role: 'system',
      content: `【对话记忆 · 更早的 ${covered} 条已压缩成这段摘要，细节可能不全】\n${memory.text}`,
    });
    meta.memory = {
      upTo: memory.upTo,
      covered,
      tokens: memory.tokens || estimateTokens(memory.text),
      calls: memory.calls || 1,
      updatedAt: memory.updatedAt || 0,
      text: memory.text,
      step: Number(memory.step || 0),
      forgetStep: Number(memory.forgetStep || 0),
      keywords: String(memory.keywords || ''),
      records: Array.isArray(memory.records)
        ? memory.records.map((r, i) => ({
            n: i + 1,
            level: r.level || 1,
            from: r.from,
            to: r.to,
            rawRatio: r.rawRatio || 0,
            keywords: r.keywords || '',
            gist: r.gist || '',
            tokens: r.tokens || 0,
            engine: r.engine || '',
            forgotten: !!r.forgotten,
            at: r.at || 0,
          }))
        : [],
      consolidated: memory.consolidated || null,
    };
  }

  if (directHits.length) {
    const lines = directHits.map((h, i) => {
      const age = messageAgeDays(conv, history[h.chunk.to], h.chunk.to, total);
      const when = age < 1 ? '最近' : `${Math.round(age)} 天前`;
      return `#${i + 1}（第 ${h.chunk.from + 1}–${h.chunk.to + 1} 条 · ${when} · 相关度 ${h.score.toFixed(2)}）\n${h.chunk.text.slice(0, 900)}`;
    });
    out.push({
      role: 'system',
      content: `【检索到的旧片段】以下是从更早对话里按相关度和时间挑出来的原文，需要时对照引用，不要原样复述：\n\n${lines.join('\n\n')}`,
    });
  }

  // 记忆索引卡：只给关键词和一句话，不占正文预算；用户要细节时再说「展开第 N 条」
  if (meta.memoryIndex.length) {
    const cards = meta.memoryIndex.map(c =>
      `#${c.k} 第 ${c.from + 1}–${c.to + 1} 条 · 相关度 ${c.score.toFixed(2)} · 关键词：${c.keywords || '—'}\n   ${c.gist}`
    );
    out.push({
      role: 'system',
      content:
        `【记忆索引】可能是老对话里的相关片段，只给了线索（正文没展开）：\n\n${cards.join('\n')}\n\n` +
        '这些原文你现在没看到。如果回答确实需要其中某段细节，就告诉用户「回一句『展开第 k 条』，我就能把那段原文取回来」；不需要就别提它，也不要假装记得。',
    });
  }

  if (activated) {
    out.push({
      role: 'system',
      content: `【已展开的记忆 #${activated.k} · 第 ${activated.from + 1}–${activated.to + 1} 条原文】\n${activated.text}`,
    });
  }

  // ---- 安全底线：放在 system 段的最后（above 技能包/画像/记忆都在它前面），压过所有人设
  if (!FLOOR_OFF) {
    const floorText = safetyFloorText();
    if (floorText) {
      out.push({ role: 'system', content: floorText });
      meta.safetyFloor = { chars: floorText.length, at: 'end' };
    }
  }

  bmMark('prompts');
  const tHot = Date.now();
  let attImages = 0;
  let attBytes = 0;
  // 图片预算：热区里历史图片一律 base64 内联会把请求体撑到十几 MB（实测 QQ 那条会话 12.2MB、
  // 首字被拖到 3.8 秒）。这里从**最新往旧**扫一遍，只保留最近的几张、总量不超过 IMG_BUDGET_BYTES，
  // 更早的降级成一行文字占位。图片字节数优先用附件里记的 size，没有就按文件大小估。
  const imgSkip = new Set();
  const IMG_MAX_COUNT = 3;
  const IMG_BUDGET_BYTES = 2.4 * 1024 * 1024;
  {
    let keep = 0;
    let acc = 0;
    for (let i = total - 1; i >= hotFrom; i--) {
      const m = history[i];
      if (!m || m.role !== 'user') continue;
      for (const att of m.attachments || []) {
        if (!att || att.kind !== 'image' || !att.uploadId) continue;
        const sz = Number(att.size) > 0 ? Number(att.size) : 400 * 1024;
        if (keep < IMG_MAX_COUNT && acc + sz <= IMG_BUDGET_BYTES) {
          keep++;
          acc += sz;
        } else {
          imgSkip.add(`${i}:${att.uploadId}`);
        }
      }
    }
  }
  let attSkipped = 0;
  for (let i = hotFrom; i < total; i++) {
    const m = history[i];
    const age = messageAgeDays(conv, m, i, total);
    const trim = trimByAge(String(m.content || ''), age, halfLife, trimChars);
    if (trim.trimmed) meta.trimmed++;
    if (m.role === 'assistant') {
      if (!trim.text.trim() && !m.serverToolCalls) continue;
      const msg = { role: 'assistant', content: trim.text };
      if (withTools && m.reasoning) msg.reasoning_content = m.reasoning;
      if (withTools && Array.isArray(m.serverToolCalls) && m.serverToolCalls.length) msg.server_tool_calls = m.serverToolCalls;
      if (m.prefix) msg.prefix = true;
      out.push(msg);
    } else {
      const parts = [];
      for (const att of m.attachments || []) {
        if (att.kind === 'video' || att.kind === 'audio') {
          const blocks = await mediaBlocks(att);
          parts.push(...blocks);
          continue;
        }
        if (att.kind === 'image' && imgSkip.has(`${i}:${att.uploadId}`)) {
          // 超出图片预算的老图：只留一行占位，别再把它 base64 塞进请求
          parts.push({ type: 'text', text: `[较早的图片「${att.name || att.uploadId}」未随这次请求发送]` });
          attSkipped++;
          continue;
        }
        const block = await attachmentPayload(att, withTools);
        if (att.kind === 'image' && block && block.type === 'image_url') {
          attImages++;
          const u = String(block.image_url?.url || '');
          attBytes += u.length;
        }
        if (block) parts.push(block);
      }
      // 装配时才套壳：对方在 QQ 上说的话才带「来自谁、几点」；要回在手机上才加口吻要求。
      // 壳只出现在这一轮请求里，不落盘——界面上看到的就是对方说的原话。
      let askText = trim.text;
      if (m.relay) askText = qqUserPrompt(m.relay, { callName: settings.qqCallName || '对方' });
      if (m.mobile) {
        askText += '\n\n【这条回在手机上】像平时跟人聊天那样说话：长短句随便跳，一两句极短的也能单独成句。'
          + '别为了「分段」把一句话拆成好几行；真要分段最多两段，中间空一行。'
          + '句末不必加句号，但别拿句号把气口全断成一节一节的，也别啰嗦。';
      }
      if (parts.length) {
        parts.push({ type: 'text', text: askText });
        out.push({ role: 'user', content: parts });
      } else {
        out.push({ role: 'user', content: askText });
      }
    }
  }

  meta.hotFrom = hotFrom;
  meta.hotMessages = total - hotFrom;
  meta.hotMs = Date.now() - tHot;
  bms.hot = meta.hotMs;
  meta.bms = bms;
  meta.attImages = attImages;
  meta.attBytes = attBytes;
  meta.attSkipped = attSkipped;
  meta.tokens = out.reduce((n, m) => n + (typeof m.content === 'string' ? estimateTokens(m.content) : 0), 0);
  return { messages: out, meta };
}

/** 上下文面板用：不发起上游请求，算一遍装配结果与索引情况 */
async function contextStatus(conv, settings) {
  const history = conv.messages.filter(m => m.role === 'user' || m.role === 'assistant');
  const budget = clampNum(settings.ctxBudget, 4000, CTX_BUDGET_MAX, CTX_DEFAULTS.ctxBudget);
  const halfLife = clampNum(settings.ctxHalfLifeDays, 0.5, 3650, CTX_DEFAULTS.ctxHalfLifeDays);
  const index = history.length ? getCachedIndex(conv, history) : buildIndex([]);
  const totalTokens = estimateMessagesTokens(history);
  const plan = await summarizerPlan(settings);
  const localNames = await localModelNames().catch(() => null);
  const archive = await archiveStats(conv.id);
  return {
    budget,
    historyMessages: history.length,
    historyTokens: totalTokens,
    ratio: budget ? Math.round((totalTokens / budget) * 100) / 100 : 0,
    indexChunks: index.size,
    dims: index.dims,
    memory: (conv.memory && typeof conv.memory.text === 'string' && Number.isInteger(conv.memory.upTo)) ? {
      upTo: conv.memory.upTo,
      covered: Number(conv.memory.upTo) + 1,
      tokens: conv.memory.tokens || 0,
      calls: conv.memory.calls || 1,
      model: String(conv.memory.model || ''),
      updatedAt: conv.memory.updatedAt || 0,
      text: String(conv.memory.text || ''),
      step: Number(conv.memory.step || 0),
      forgetStep: Number(conv.memory.forgetStep || 0),
      keywords: String(conv.memory.keywords || ''),
      consolidated: conv.memory.consolidated || null,
      records: Array.isArray(conv.memory.records)
        ? conv.memory.records.map((r, i) => ({
            n: i + 1,
            level: r.level || 1,
            from: r.from,
            to: r.to,
            rawRatio: r.rawRatio || 0,
            keywords: r.keywords || '',
            gist: r.gist || '',
            tokens: r.tokens || 0,
            engine: r.engine || '',
            forgotten: !!r.forgotten,
            at: r.at || 0,
            file: r.file || '',
          }))
        : [],
    } : null,
    summarizer: {
      mode: settings.ctxSummarizer || 'auto',
      engine: plan.engine,
      localDir: modelDirLabel(),
      localModel: plan.localModel || '',
      model: (conv.memory && conv.memory.model) || '',
      alive: Array.isArray(localNames) && localNames.length > 0,
      reason: plan.reason || '',
      pulling: !!plan.pulling,
      autoPull: settings.ctxAutoPull !== false,
      pull: pullSnapshot(),
    },
    archive,
    settings: {
      ctxCompress: settings.ctxCompress,
      ctxRag: settings.ctxRag,
      ctxArchive: settings.ctxArchive,
      ctxSummarizer: settings.ctxSummarizer,
      ctxLocalModel: settings.ctxLocalModel,
      ctxEmbedModel: settings.ctxEmbedModel,
      ctxTopK: settings.ctxTopK,
      ctxHalfLifeDays: halfLife,
      ctxHotRatio: settings.ctxHotRatio,
      ctxMinCompress: settings.ctxMinCompress,
      ctxTrimChars: settings.ctxTrimChars,
      ctxStepRatio: clampNum(settings.ctxStepRatio, 0.1, 0.9, CTX_DEFAULTS.ctxStepRatio),
      ctxForgetRatio: clampNum(settings.ctxForgetRatio, 0.2, 0.95, CTX_DEFAULTS.ctxForgetRatio),
      ctxProgressive: settings.ctxProgressive !== false,
      ctxActivateScore: clampNum(settings.ctxActivateScore, 0, 1, CTX_DEFAULTS.ctxActivateScore),
    },
    progressive: {
      enabled: settings.ctxProgressive !== false,
      activateScore: clampNum(settings.ctxActivateScore, 0, 1, CTX_DEFAULTS.ctxActivateScore),
    },
    // 每个会话自己的参数：overrides 里有的键就不跟全局走
    ctx: {
      followGlobal: !Object.keys(ctxOverridesOf(conv)).length,
      overrides: ctxOverridesOf(conv),
      budgetMax: CTX_BUDGET_MAX,
      preset: conv.ctxPreset || '',
      globalPreset: settings.ctxPreset || '',
    },
  };
}

async function handleChat(req, res, presetBody) {
  const chatT0 = Date.now();
  const body = presetBody || await readBody(req);
  if (!body || typeof body !== 'object') return sendJson(res, 400, { error: '缺少请求体' });
  const tBody = Date.now();

  const conv = await loadConversation(body.conversationId);
  if (!conv) return sendJson(res, 404, { error: '会话不存在' });
  const tConv = Date.now();

  const settings = await loadSettings();
  syncPersonaPack(settings);
  const apiKey = (body.apiKey || settings.apiKey || '').trim();
  if (!apiKey) return sendJson(res, 400, { error: '还没填 API Key：点左下角「设置」填入 DeepSeek API Key（sk-…）', code: 'NO_KEY' });

  const mode = body.mode || 'send'; // send | regenerate | edit | continue
  let userMessage = null;
  let continueBase = '';

  if (mode === 'edit') {
    const idx = conv.messages.findIndex(m => m.id === body.messageId);
    if (idx < 0) return sendJson(res, 404, { error: '要编辑的消息不存在' });
    if (conv.messages[idx].role !== 'user') return sendJson(res, 400, { error: '只能编辑自己的消息' });
    conv.messages[idx].content = String(body.content ?? '');
    conv.messages[idx].attachments = Array.isArray(body.attachments) ? body.attachments.filter(a => a && (a.uploadId || a.mediaId)) : (conv.messages[idx].attachments || []);
    conv.messages[idx].editedAt = now();
    conv.messages = conv.messages.slice(0, idx + 1);
    userMessage = conv.messages[idx];
  } else if (mode === 'regenerate') {
    while (conv.messages.length && conv.messages[conv.messages.length - 1].role === 'assistant') conv.messages.pop();
    if (!conv.messages.some(m => m.role === 'user')) return sendJson(res, 400, { error: '没有可重新生成的内容' });
  } else if (mode === 'continue') {
    const last = conv.messages[conv.messages.length - 1];
    if (!last || last.role !== 'assistant') return sendJson(res, 400, { error: '最后一条不是回答，无法继续生成' });
    if (Array.isArray(last.serverToolCalls) && last.serverToolCalls.length) {
      return sendJson(res, 400, { error: '这条回答用过联网工具，API 不支持续写' });
    }
    continueBase = String(last.content || '');
    conv.messages.pop();
  } else {
    const content = String(body.content ?? '');
    const attachments = Array.isArray(body.attachments)
      ? body.attachments.filter(a => a && (a.uploadId || a.mediaId)).map(a => {
        const mk = (a.kind === 'video' || a.kind === 'audio') ? a.kind : (a.kind === 'image' ? 'image' : 'file');
        const base = {
          kind: mk,
          name: String(a.name || '').slice(0, 200),
          mime: String(a.mime || ''),
          size: Number(a.size) || 0,
        };
        if (mk === 'video' || mk === 'audio') {
          return {
            ...base,
            mediaId: String(a.mediaId),
            duration: Number(a.duration) || 0,
            text: String(a.text || '').slice(0, 200000),
            transcript: Array.isArray(a.transcript) ? a.transcript.slice(0, 500).map(s => ({ start: Number(s.start) || 0, end: Number(s.end) || 0, text: String(s.text || '').slice(0, 20000) })) : [],
            frames: Array.isArray(a.frames) ? a.frames.slice(0, 24).map(f => ({ time: Number(f.time) || 0, url: String(f.url || '') })) : [],
          };
        }
        return {
          ...base,
          uploadId: String(a.uploadId),
          // url 一定要存：附件气泡靠它渲染图片，只有 uploadId 的话历史里就变成一块「文件」
          url: String(a.url || `/api/uploads/${a.uploadId}`),
          ...(a.fileId ? { fileId: String(a.fileId) } : {}),
        };
      })
      : [];
    if (!content.trim() && !attachments.length) return sendJson(res, 400, { error: '消息不能为空' });
    userMessage = newMessage('user', content, attachments.length ? { attachments } : {});
    conv.messages.push(userMessage);
    if (conv.title === '新对话' || !conv.title) conv.title = autoTitle(content || attachments[0]?.name || '新对话');
  }

  const wantedModel = normalizeModel(body.model || conv.model || settings.model || 'deepseek-flash');
  let model = wantedModel;
  const autoMode = wantedModel === 'auto' && settings.autoRoute !== false;
  if (!autoMode) conv.model = model;

  let thinking = body.thinking === undefined ? !!settings.thinking : !!body.thinking;
  const effort = ['low', 'high', 'max'].includes(body.reasoningEffort) ? body.reasoningEffort : settings.reasoningEffort;
  const webSearch = mode === 'continue' ? false : (body.webSearch === undefined ? !!settings.webSearch : !!body.webSearch);
  const safetyLevel = ['off', 'low', 'high'].includes(body.safetyLevel) ? body.safetyLevel : settings.safetyLevel;
  const autoTitleOn = body.autoTitle === undefined ? !!settings.autoTitle : !!body.autoTitle;
  const lastUser = [...conv.messages].reverse().find(m => m.role === 'user');
  const lastMsgAtts = mode === 'continue' ? [] : (conv.messages[conv.messages.length - 1]?.attachments || []);

  // ---- 路由：显式「混合模式」开关优先，其次才是自动判断（手动选模型的会话不受自动路由影响）
  const forceHybrid = mode !== 'continue' && body.hybrid === true;
  let route = null;
  if (forceHybrid) {
    const mediaAtts = lastMsgAtts.some(isMediaAttachment);
    if (mediaAtts && settings.mediaTwoStage !== false) {
      const hm = normalizeModel(settings.routeHybridModel || 'deepseek-v4-pro');
      route = {
        kind: 'media',
        model: hm === 'auto' ? 'deepseek-v4-pro' : hm,
        thinking: false,
        draftModel: normalizeModel(settings.routeHybridDraftModel || 'deepseek-flash'),
        reason: '你打开了混合模式：V4.1 Flash 先扒要点（转写 + 画面），V4 Pro 按要点写正文',
      };
    } else if (lastMsgAtts.length) {
      route = {
        kind: 'vision',
        model: normalizeModel(settings.routeThinkModel || 'deepseek-flash'),
        thinking: !!thinking,
        reason: '混合模式要先出大纲，但附件只有 V4.1 Flash 能看，这条走看附件',
      };
    } else {
      const hm = normalizeModel(settings.routeHybridModel || 'deepseek-v4-pro');
      route = {
        kind: 'hybrid',
        model: hm === 'auto' ? 'deepseek-v4-pro' : hm,
        thinking: false,
        draftModel: normalizeModel(settings.routeHybridDraftModel || 'deepseek-flash'),
        reason: '你打开了混合模式：V4.1 Flash 先出大纲，V4 Pro 按大纲写正文',
      };
    }
    model = route.model;
    thinking = route.thinking;
  } else if (autoMode) {
    route = resolveRoute(settings, { text: lastUser?.content || '', thinking, attachments: lastMsgAtts, mode });
    model = route.model;
    thinking = route.thinking;
  }
  if (!MODELS.some(m => m.id === model)) model = 'deepseek-flash';
  // 对话里存着的图也算附件：看不见的模型会答「我没有读图能力」，所以这段对话有图就走能看图的
  const historyHasImage = conv.messages.some(m => Array.isArray(m.attachments) && m.attachments.some(a => a && a.kind === 'image'));
  if (historyHasImage) {
    const cur = MODELS.find(m => m.id === model);
    if (cur && cur.vision === false) {
      const vm = normalizeModel(settings.routeThinkModel || 'deepseek-flash');
      if (route) { route.kind = 'vision'; route.model = vm; route.reason = '这段对话里有图，只有 V4.1 Flash 能看'; }
      model = vm;
    }
  }
  const readLinkOn = mode !== 'continue' && !!(body.readLink === undefined ? settings.readLink : body.readLink)
    && wantedUrl(lastUser?.content);

  const linkMode = ['auto', 'api', 'local'].includes(settings.readLinkMode) ? settings.readLinkMode : 'auto';
  const localPreRead = readLinkOn && linkMode !== 'api' && settings.readLinkLocal !== false;
  const urls = localPreRead ? extractUrls(lastUser?.content, 3) : [];

  const tools = [];
  if (webSearch) tools.push({ type: 'deepseek_web_search' });
  if (readLinkOn && linkMode !== 'local') tools.push({ type: 'deepseek_read_url' });
  const withTools = tools.length > 0;

  // 上游限制：服务端工具（联网搜索 deepseek_web_search / 读链接 deepseek_read_url）只有 V4.1 Flash 支持，
  // 带 tools 用 Pro 发出去整条会被 400 拒掉 —— 这种必须换模型。
  // title（让上游起标题）也只有 Flash 支持，但不值得为它换模型：本地在 L2807 已经用 autoTitle()
  // 起好了标题，所以 Pro 上直接跳过「上游起标题」这一步，别把用户选的 Pro 偷偷换成 Flash。
  let downgraded = '';
  let upstreamTitle = autoTitleOn;
  if (model !== 'deepseek-flash') {
    if (withTools) {
      downgraded = `这一轮要用联网/读链接（服务端工具），只有 V4.1 Flash 支持，已从「${modelLabel(model)}」自动切到「${modelLabel('deepseek-flash')}」`;
      model = 'deepseek-flash';
      if (route) route.model = model;
    } else if (upstreamTitle) {
      upstreamTitle = false;
      downgraded = `「${modelLabel(model)}」不支持让上游起标题，这一轮标题先用本地摘要（想用上游标题就把模型切到「${modelLabel('deepseek-flash')}」）`;
    }
  }

  const assistant = newMessage('assistant', '', { model, streaming: true });
  if (route) {
    assistant.route = { kind: route.kind, model, reason: route.reason, thinking };
    assistant.model = model;
  }
  const startedAt = now();

  sseHead(res);
  const ac = new AbortController();
  let ended = false;
  const finish = () => { ended = true; sseEnd(res); };
  res.on('close', () => {
    if (ended) return;
    ac.abort();
  });

  sseSend(res, {
    type: 'start',
    conversationId: conv.id,
    userMessage,
    assistant: { id: assistant.id, createdAt: assistant.createdAt },
    title: conv.title,
    model,
    withTools,
    webSearch,
    thinking,
  });
  // 混合 / 音视频两段式的 route 事件要等第一遍写完，带上字数再发
  const twoStage = !!route && (route.kind === 'hybrid' || route.kind === 'media') && mode !== 'continue';
  if (route && !twoStage) {
    sseSend(res, {
      type: 'route',
      kind: route.kind,
      label: ROUTE_LABELS[route.kind] || route.kind,
      model,
      reason: route.reason,
      thinking,
      auto: !forceHybrid,
      forced: forceHybrid,
    });
  }

  // ---- 组装请求（自动压缩 + 向量检索 + 时间衰减都在这里发生）
  // 每个会话可以有自己的上下文参数（conv.ctx 覆盖全局 settings）
  const ctxSettings = ctxSettingsFor(conv, settings);
  // 自我调整：模型自己定过的温度盖过全局设置（自适应那一层稍后会把它当基准）
  const selfTuneTemp = settings.selfTune === false ? null : selfTune.summary().temp;
  if (selfTuneTemp != null) ctxSettings.temperature = selfTuneTemp;
  const built = await buildMessages(conv, ctxSettings, { withTools });
  const tBuilt = Date.now();
  let ctx = built.messages;
  const ctxMeta = built.meta;
  if (!Array.isArray(ctxMeta.warnings)) ctxMeta.warnings = [];
  if (downgraded) {
    ctxMeta.warnings.push(downgraded);
    log(downgraded);
  }

  // ---- 自适应：按这一轮的状态临时加一段 system 提示 + 调温度（可在设置里关掉）
  const tune = adaptiveTune(ctxSettings, {
    history: conv.messages,
    tokens: Number(ctxMeta.tokens) || 0,
    hotMs: Number(ctxMeta.hotMs) || 0,
    bms: ctxMeta.bms || null,
    attImages: Number(ctxMeta.attImages) || 0,
    attSkipped: Number(ctxMeta.attSkipped) || 0,
    attBytes: Number(ctxMeta.attBytes) || 0,
    memPending: !!ctxMeta.memoryPending,
    attachments: lastMsgAtts,
  });
  // 模型自己定过温度就按它的来：自适应那层只是「按这一轮内容猜」，猜不过模型自己的判断
  if (selfTuneTemp != null) {
    tune.temperature = selfTuneTemp;
    tune.base = selfTuneTemp;
    if (tune.on) tune.label = `${tune.label || ''}·自我调整`.replace(/^·/, '');
  }
  ctxMeta.tune = { on: !!tune.on, temperature: tune.temperature, base: tune.base, label: tune.label || '', tags: tune.tags || [] };
  // 人格状态 → 温度：off 时只打一行「若开会变成多少」，payload.temperature 一个字节都不动。
  // on 时才真改：tune.on 走 ctxMeta.tune.temperature（见 payload 那行），否则落到 ctxSettings。
  {
    let sug = null;
    try { sug = suggestTemperature(tune.temperature, persona.snapshot(conv.id)); } catch (e) { log('[persona] 温度换算算不出来：' + e.message); }
    if (sug && sug.to !== sug.from) {
      if (PERSONA_ON) {
        tune.temperature = sug.to;
        ctxMeta.tune.temperature = sug.to;
        ctxMeta.tune.arousal = sug.arousal;
        if (!ctxMeta.tune.on) { ctxSettings.temperature = sug.to; ctxMeta.tune.temperature = sug.to; }
        else ctxMeta.tune.temperature = sug.to;
        log(`[persona] 这一轮温度 ${sug.from} → ${sug.to}（arousal=${sug.arousal}）`);
      } else {
        log(`[persona] 影子：温度若开会从 ${sug.from} 变 ${sug.to}`);
      }
    }
  }
  if (tune.on && tune.prompt) {
    ctxMeta.tune.applied = true;
    // 并进开头连续的 system 区里（最后一条），不再单开一条——
    // 两条 system 接口虽然收，但语义上本就该是同一段提示词。
    let at = 0;
    while (at < ctx.length && ctx[at] && ctx[at].role === 'system') at++;
    if (at > 0) {
      const prev = ctx[at - 1];
      const base = typeof prev.content === 'string' ? prev.content : '';
      prev.content = base ? `${base}\n\n${tune.prompt}` : tune.prompt;
    } else {
      ctx.splice(0, 0, { role: 'system', content: tune.prompt });
    }
  }
  if (tune.on) sseSend(res, { type: 'tune', ...ctxMeta.tune });

  // ---- 外链：API 的读链接工具是首选（模型自己决定要不要读、读哪一段）；
  // 本机预读是兜底：API 读不到的站（反爬 / 必须 JS 渲染）在这里先抓一遍，
  // 正文作为 system 块插到最后一条 user 之前；模型仍然可以再用工具读一次更完整的版本。
  let linkPages = [];
  if (urls.length) {
    const t0 = Date.now();
    for (const u of urls) {
      try {
        const r = await readLinkUrl(u, { allowBrowser: true });
        linkPages.push({ ...r, url: u });
      } catch (e) {
        linkPages.push({ ok: false, tier: 'none', url: u, title: '', chars: 0, text: '', ms: 0, error: String(e?.message || e) });
      }
    }
    const okPages = linkPages.filter(p => p.ok && p.chars >= 120);
    sseSend(res, {
      type: 'link',
      ms: Date.now() - t0,
      items: linkPages.map(p => ({ url: p.url, ok: !!p.ok, tier: p.tier, title: p.title, chars: p.chars, ms: p.ms, error: p.error || '', tried: p.tried || [] })),
    });
    for (const p of linkPages) {
      if (!p.ok) {
        ctxMeta.warnings.push(`本机没读到 ${p.url}：${p.error || '空内容'}（已交给 API 的读链接工具）`);
      } else if (p.chars < 120) {
        ctxMeta.warnings.push(`本机只读到 ${p.chars} 字（${p.url}），可能被登录墙挡了；已交给 API 的读链接工具`);
      }
    }
    if (okPages.length) {
      const block = linkContextBlock(okPages);
      const userIdx = ctx.map(m => m.role).lastIndexOf('user');
      if (userIdx > 0) ctx.splice(userIdx, 0, { role: 'system', content: block });
      else ctx.splice(1, 0, { role: 'system', content: block });
      ctxMeta.links = okPages.map(p => ({ url: p.url, tier: p.tier, title: p.title, chars: p.chars }));
      ctxMeta.warnings.push(`本机预读了 ${okPages.length} 个网页：${okPages.map(p => `${p.title || p.url}（${p.tier === 'browser' ? '内嵌内核' : 'HTTP'} · ${p.chars} 字）`).join('、')}`);
    }
  }
  sseSend(res, { type: 'context', ...ctxMeta, title: conv.title });
  for (const w of ctxMeta.warnings) sseSend(res, { type: 'warning', message: w });
  // ---- 两段式：混合模式 = Flash 出大纲；音视频 = Flash 先扒要点（转写 + 画面），Pro 再写正文
  if (twoStage) {
    const isMedia = route.kind === 'media';
    try {
      const draft = isMedia
        ? await draftMediaDigest(settings, apiKey, ctx, route.draftModel)
        : await draftOutline(settings, apiKey, ctx, route.draftModel);
      const userIdx = ctx.map(m => m.role).lastIndexOf('user');
      const block = isMedia
        ? [
          '【V4.1 Flash 看完这段音视频后扒出来的要点】',
          draft.text,
          '',
          '请据此写出最终回答：先把整体说清楚，再按你判断的顺序讲清关键信息；',
          '要点里提到的时间点可以保留（像 00:12 这样写），画面里的文字如果要点说看不清就不要编；',
          '不要提到「要点」「清单」「Flash」「转写」这些词，也不要照着列条目复述。',
        ].join('\n')
        : [
          '【V4.1 Flash 起草的大纲】',
          draft.text,
          '',
          '请按这份大纲把最终回答写完整：展开每一节，写成自然的段落，补上必要的细节和过渡；',
          '不要提到「大纲」「草稿」「Flash」这些词，也不要照着列条目复述大纲。',
        ].join('\n');
      if (userIdx > 0) ctx.splice(userIdx, 0, { role: 'system', content: block });
      else ctx.splice(1, 0, { role: 'system', content: block });
      if (isMedia) {
        // 第二遍是 Pro：它看不了图，把帧删掉、只留文字，画面信息已经写进要点里了
        for (const m of ctx) {
          if (!Array.isArray(m.content)) continue;
          const texts = m.content.filter(b => b && b.type === 'text' && String(b.text || '').trim());
          m.content = texts.length ? texts.map(b => b.text).join('\n\n') : '（这段媒体的画面要点见上面的清单）';
        }
      }
      route.draft = { model: route.draftModel, ms: draft.ms, chars: draft.text.length };
      assistant.route = { ...assistant.route, draft: route.draft };
      sseSend(res, { type: 'route', kind: route.kind, label: ROUTE_LABELS[route.kind], model, reason: route.reason, thinking, draft: route.draft, auto: !forceHybrid, forced: forceHybrid });
    } catch (e) {
      const msg = `${isMedia ? '要点' : '大纲'}没写出来（${String(e?.message || e).slice(0, 120)}），直接让 V4 Pro 写`;
      ctxMeta.warnings.push(msg);
      sseSend(res, { type: 'warning', message: msg });
      sseSend(res, {
        type: 'route',
        kind: route.kind,
        label: ROUTE_LABELS[route.kind] || route.kind,
        model,
        reason: route.reason,
        thinking,
        auto: true,
      });
    }
  }

  // 用户元信息（latest_reminder）：只有 deepseek-flash 认这个角色。
  // 两条硬约束（都踩过上游 400）：
  // ① 它必须紧跟最后一条 user —— 所以所有会往「最后一条 user 前面插 system」的步骤
  //    （读链接预读、两段式大纲/要点）都必须在它之前完成，否则拼出 [latest_reminder, system, user]；
  // ② v4-pro 会直接拒：The latest_reminder message is unavailable for model deepseek-v4-pro，
  //    所以两段式的第二遍（Pro 写正文）绝不能带它，一律按目标模型判断。
  const reminderModel = normalizeModel(model);
  if (reminderModel === 'deepseek-flash') {
    const reminderIdx = ctx.map(m => m.role).lastIndexOf('user');
    if (reminderIdx >= 0) {
      ctx.splice(reminderIdx, 0, { role: 'latest_reminder', content: latestReminderContent(settings) });
    }
  } else {
    // 换模型重试时可能还留着上一次塞进去的 reminder，清掉再发
    for (let i = ctx.length - 1; i >= 0; i -= 1) {
      if (ctx[i].role === 'latest_reminder') ctx.splice(i, 1);
    }
  }

  // 继续生成：最后一条 assistant 加 prefix 标记，走 beta 接口
  if (mode === 'continue') {
    ctx.push({ role: 'assistant', content: continueBase, prefix: true });
  }

  const payload = {
    model,
    messages: ctx,
    stream: true,
    stream_options: { include_usage: true },
  };
  if (thinking) {
    payload.thinking = { type: 'enabled' };
    payload.reasoning_effort = effort;
  } else {
    payload.thinking = { type: 'disabled' };
  }
  if (withTools) payload.tools = tools;
  if (safetyLevel !== 'off') payload.safety_check = { level: safetyLevel };
  if (upstreamTitle) payload.title = { enabled: true };
  const samplingAllowed = !withTools && safetyLevel === 'off' && !upstreamTitle;
  if (samplingAllowed) payload.temperature = typeof body.temperature === 'number' ? body.temperature : (ctxMeta.tune?.on ? ctxMeta.tune.temperature : (Number.isFinite(Number(ctxSettings.temperature)) ? Number(ctxSettings.temperature) : settings.temperature));

  const { chat, betaChat } = apiEndpoints(settings.baseUrl);
  const endpoint = mode === 'continue' ? betaChat : chat;

  var payloadJson = JSON.stringify(payload);
  // 只读诊断：PERSONA_DEBUG=1 时打一行「这轮实际发出去的温度 + system 文本哈希」。
  // 用来证明 PERSONA_STATE=off 时同一输入两次请求逐字节相同。默认关，不写文件。
  if (process.env.PERSONA_DEBUG === '1') {
    const sysText = (payload.messages || []).filter(m => m && m.role === 'system').map(m => String(m.content || '')).join('\n\n');
    const sysSha = crypto.createHash('sha256').update(sysText).digest('hex').slice(0, 16);
    const bodySha = crypto.createHash('sha256').update(payloadJson).digest('hex').slice(0, 16);
    console.log(`[payload] temperature=${payload.temperature} system_sha256=${sysSha} body_sha256=${bodySha} bytes=${Buffer.byteLength(payloadJson)}`);
  }
  var payloadBytes = Buffer.byteLength(payloadJson);
  let upstream;
  try {
    upstream = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        Accept: 'text/event-stream',
      },
      body: payloadJson,
      signal: ac.signal,
    });
    var tConnected = Date.now(); // 上游回响应头的时刻（= 首字节前的网络等待）
  } catch (e) {
    await saveConversation(conv); // 用户消息留着，方便重试
    // fetch failed 本身没有信息量：把底层 cause（DNS / 连接重置 / 超时）一起带出来
    const cause = e?.cause
      ? [e.cause.code, e.cause.message].filter(Boolean).join(' ')
      : '';
    const detail = [e?.message || String(e), cause ? `（${cause}）` : ''].join('');
    log(`请求 ${endpoint} 失败：${detail}`);
    sseSend(res, { type: 'error', message: ac.signal.aborted ? '已停止' : `连接 API 失败：${detail}` });
    sseEnd(res);
    return;
  }

  if (!upstream.ok) {
    const text = await upstream.text().catch(() => '');
    const msg = upstreamErrorText(upstream.status, text);
    log(`上游返回 ${upstream.status}：${msg.slice(0, 160)}`);
    await saveConversation(conv);
    sseSend(res, { type: 'error', message: msg, status: upstream.status });
    sseEnd(res);
    return;
  }

  // ---- 解析上游 SSE
  const decoder = new TextDecoder();
  let buffer = '';
  let usage = null;
  let reasoningText = '';
  let contentText = '';
  let firstTokenAt = 0; // 第一个正文分片到达的时刻（首字延迟）
  let finishReason = null;
  let upstreamError = null;
  let annotations = [];
  let title = '';
  const steps = []; // 流式过程中的工具步骤（final 会被完整 server_tool_calls 覆盖）
  const callIndex = new Map(); // call.id -> {step, call}

  function putCall(step, call, replace) {
    if (!call) return;
    let bucket = steps[step];
    if (!bucket) { bucket = steps[step] = { index: step, calls: [] }; }
    const key = String(call.id || `${step}:${call.index}:${call.type}`);
    const at = bucket.calls.findIndex(c => String(c.id || `${step}:${c.index}:${c.type}`) === key);
    if (at >= 0) {
      if (replace) bucket.calls[at] = call;
      else bucket.calls[at] = { ...bucket.calls[at], ...call };
    } else {
      bucket.calls.push(call);
    }
    callIndex.set(key, bucket.calls.find(c => String(c.id || `${step}:${c.index}:${c.type}`) === key));
  }

  try {
    for await (const chunk of upstream.body) {
      buffer += decoder.decode(chunk, { stream: true });
      let sep;
      while ((sep = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        const data = parseSseBlock(block);
        if (!data || data.done) continue;
        if (data.error) { upstreamError = data.error.message || JSON.stringify(data.error); continue; }
        if (data.usage) usage = data.usage;
        const choice = data.choices?.[0];
        if (!choice) continue;
        if (choice.finish_reason) finishReason = choice.finish_reason;

        const ev = choice.server_tool_event;
        if (ev && ev.type) {
          if (ev.type === 'call_started' && ev.call) {
            putCall(Number(ev.step) || 0, ev.call, false);
            sseSend(res, { type: 'tool', event: 'started', step: Number(ev.step) || 0, call: ev.call });
          } else if (ev.type === 'call_completed' && ev.call) {
            putCall(Number(ev.step) || 0, ev.call, true);
            sseSend(res, { type: 'tool', event: 'completed', step: Number(ev.step) || 0, call: ev.call });
          } else if (ev.type === 'step_reasoning_done') {
            sseSend(res, { type: 'tool', event: 'step_done', step: Number(ev.step) || 0 });
          }
        }

        const d = choice.delta || {};
        // 注意：带 finish_reason 的末块可能把全量 content/reasoning 再下发一次，
        // 直接追加会和已流式累积的文本重复，这里做去重。
        if (d.reasoning_content) {
          const piece = d.reasoning_content;
          const dup = finishReason && reasoningText && (piece === reasoningText || (piece.length > 2 && reasoningText.endsWith(piece)));
          if (!dup) {
            reasoningText += piece;
            sseSend(res, { type: 'reasoning', text: piece });
            { const w = sseDrain(res); if (w) await w; }
          }
        }
        if (d.content) {
          let piece = d.content;
          if (finishReason && contentText) {
            if (piece === contentText) piece = '';
            else if (piece.length > contentText.length && piece.startsWith(contentText)) piece = piece.slice(contentText.length);
          }
          if (piece) {
            contentText += piece;
            if (!firstTokenAt) firstTokenAt = Date.now();
            sseSend(res, { type: 'content', text: piece });
            { const w = sseDrain(res); if (w) await w; }
          }
        }
        // 最后一个 chunk 一次性带全量工具调用、引用与标题
        if (Array.isArray(d.server_tool_calls) && d.server_tool_calls.length) {
          steps.length = 0;
          for (const s of d.server_tool_calls) steps[Number(s.index) || 0] = s;
        }
        if (Array.isArray(d.annotations)) annotations = d.annotations;
        if (typeof d.title === 'string' && d.title) title = d.title;
      }
    }
  } catch (e) {
    if (!ac.signal.aborted) upstreamError = upstreamError || e.message;
  }

  // ---- 自我调整：模型在回答末尾留的 ```tune 块不给人看，落盘后从正文里剥掉
  let tuneApplied = null;
  if (contentText) {
    const patch = settings.selfTune === false ? null : parseTuneBlock(contentText);
    if (patch) {
      const r = selfTune.apply(patch, { by: 'model', why: patch.why });
      if (r.ok) {
        tuneApplied = r.applied;
        ctxMeta.selfTune = { ...(ctxMeta.selfTune || {}), applied: tuneApplied };
        log(`自我调整（模型自己改的）：${Object.keys(tuneApplied).join('+')}${patch.why ? ` · ${patch.why}` : ''}`);
      }
    }
    // 不管自调成没成，块本身都不许进正文：以前只有 r.ok 时才剥，
    // 自调被拒（温度越界之类）就把 {"addendum":…} 原样留在回答里了。
    contentText = stripTuneBlock(contentText);
  }

  // ---- AI 自己标注的事件：抽一条进事件记录，标记从正文里抹掉
  if (contentText) contentText = harvestAiEvents(contentText, { conv: conv.id, convTitle: conv.title });

  // ---- 热线尾注：按号码去重，缺哪个补哪个（模型自己写过这些号就别再补一遍）
  // 之前按句子前缀去重太宽：模型只要复述了那句开头，号码就一个都不出现。
  {
    const foot = footerByConv.get(conv.id);
    footerByConv.delete(conv.id);
    if (foot && contentText) {
      const nums = String(foot).match(/\d{3,}(?:-?\d{3,})*/g) || [];
      const missing = nums.filter(n => !contentText.includes(n));
      if (missing.length) {
        const lines = String(foot).split('\n');
        const keep = lines.filter(l => {
          const ns = l.match(/\d{3,}(?:-?\d{3,})*/g) || [];
          return !ns.length || ns.some(n => missing.includes(n));
        });
        const add = keep.join('\n').trim();
        if (add) {
          const piece = '\n\n' + add;
          contentText += piece;
          sseSend(res, { type: 'content', text: piece });
          { const w = sseDrain(res); if (w) await w; }
          ctxMeta.hotlineFooter = { ...(ctxMeta.hotlineFooter || {}), appended: true, missing };
        }
      } else {
        ctxMeta.hotlineFooter = { ...(ctxMeta.hotlineFooter || {}), appended: false, reason: 'model-already-listed' };
      }
    }
  }

  // ---- 每轮观测：一行 JSON，不写正文、不写用户原话。
  // 字段固定 8 个：conv / route / tier / block_chars / footer_chars / hold / temp / t。
  // block_chars = 实际注入的 ev.block 长度（没注入记 0）；footer_chars = 实际补进正文的尾注长度。
  // 无条件写（off/on 都有这行）；写失败只打日志，绝不影响回复。
  // 切文件：observe-YYYY-MM-DD.jsonl（本地日期）；单文件超 8 MB 轮转成 .1，再超 .2、.3，最多留 3 个备份。
  try {
    const emoObs = ctxMeta.emotion || {};
    const hfObs = ctxMeta.hotlineFooter || {};
    const OBS_MAX_BYTES = 8 * 1024 * 1024; // 单文件上限 8 MB
    const OBS_MAX_ROTATE = 3;              // 最多留 observe-*.jsonl.1 / .2 / .3
    const _d = new Date();
    const _day = _d.getFullYear() + '-' + String(_d.getMonth() + 1).padStart(2, '0') + '-' + String(_d.getDate()).padStart(2, '0');
    const obsFile = path.join(DATA, 'observe-' + _day + '.jsonl');
    try {
      if (fs.statSync(obsFile).size > OBS_MAX_BYTES) {
        for (let k = OBS_MAX_ROTATE; k >= 1; k--) {
          const from = k === 1 ? obsFile : obsFile + '.' + (k - 1);
          const to = obsFile + '.' + k;
          try {
            if (k === OBS_MAX_ROTATE && fs.existsSync(to)) fs.unlinkSync(to);
            if (fs.existsSync(from)) fs.renameSync(from, to);
          } catch {}
        }
      }
    } catch {}
    fs.appendFileSync(obsFile, JSON.stringify({
      conv: String(conv.id || ''),
      route: emoObs.route == null ? 'none' : emoObs.route,
      tier: emoObs.tier || 'none',
      block_chars: Number(emoObs.blockChars || 0),
      footer_chars: hfObs.appended ? Number(hfObs.chars || 0) : 0,
      hold: Number(emoObs.hold || 0),
      temp: payload.temperature == null ? null : payload.temperature,
      t: new Date().toISOString(),
    }) + '\n');
  } catch (e) { log('[observe] 写失败：' + (e && e.message)); }
  // ---- 落盘
  const durationMs = now() - startedAt;
  const fullContent = (mode === 'continue' ? continueBase : '') + contentText;
  assistant.content = fullContent;
  // 人格状态落盘：这一轮发生了什么，折成 Vexp/Et 增量记进去。
  // off 也记——影子期要的就是这份数据；失败只打日志，绝不挡回复。
  try {
    const lastUserMsg = [...conv.messages].reverse().find(m => m && m.role === 'user');
    const em = ctxMeta.emotion || {};
    const delta = deltaFromTurn({ route: em.route, tier: em.tier, score: em.score, reply: fullContent, user: lastUserMsg?.content });
    const snapAfter = await persona.tick(conv.id, { delta, at: now() });
    log(`[persona] 落盘 ${persona.fileOf(conv.id)} turns=${snapAfter.turns} et.a=${snapAfter.et.a.toFixed(3)}（${PERSONA_ON ? 'on' : 'off 影子'}）`);
  } catch (e) { log('[persona] 落盘失败：' + (e && e.message)); }
  // 心理三维：影子期只算不注入；off 时 tick 直接 return null，不读不写。
  try {
    const emDims = ctxMeta.emotion || {};
    const lastUserDims = [...conv.messages].reverse().find(m => m && m.role === 'user');
    const dimsOut = await personaDims.tick(conv.id, {
      vad: emDims.vad || null, route: emDims.route, tier: emDims.tier,
      score: emDims.score, userText: lastUserDims?.content, at: now(),
    });
    if (dimsOut) {
      const s2 = dimsOut.state;
      log(`[persona-dims] ${PERSONA_DIMS_MODE} v=${s2.v.toFixed(3)} a=${s2.a.toFixed(3)} d=${s2.d.toFixed(3)} turns=${s2.turns}`);
    }
  } catch (e) { log('[persona-dims] 落盘失败：' + (e && e.message)); }
  if (reasoningText) assistant.reasoning = reasoningText;
  assistant.model = model;
  if (usage) assistant.usage = usage;
  assistant.durationMs = durationMs;
  delete assistant.streaming;
  if (finishReason) assistant.finishReason = finishReason;
  const finalSteps = steps.filter(Boolean);
  if (finalSteps.length) assistant.serverToolCalls = finalSteps;
  if (annotations.length) assistant.annotations = annotations;
  if (thinking) assistant.thinking = { enabled: true, effort };
  if (withTools) assistant.tools = tools.map(t => t.type);
  if (ctxMeta.tune?.on) assistant.tune = { temperature: ctxMeta.tune.temperature, base: ctxMeta.tune.base, label: ctxMeta.tune.label, tags: ctxMeta.tune.tags };
  if (tuneApplied) assistant.selfTune = tuneApplied;

  if (title) {
    conv.title = String(title).slice(0, 100);
    conv.autoTitled = true;
  }

  if (finishReason === 'content_filter') {
    conv.messages.push(assistant);
    await saveConversation(conv);
    sseSend(res, { type: 'done', message: assistant, stopped: false, conversation: summarize(conv), contentFiltered: true });
    sseEnd(res);
    return;
  }

  if (upstreamError && !contentText && !reasoningText) {
    await saveConversation(conv); // 只保留用户消息
    sseSend(res, { type: 'error', message: upstreamError });
    sseEnd(res);
    return;
  }

  if (contentText || reasoningText || finalSteps.length) conv.messages.push(assistant);
  if (!conv.messages.length && !userMessage) {
    sseEnd(res);
    return;
  }
  await saveConversation(conv);

  // 收尾事件顺序：usage → title → warning → done（done 是终结信号，必须最后）
  if (usage) sseSend(res, { type: 'usage', usage });
  if (title) sseSend(res, { type: 'title', title: conv.title });
  if (upstreamError) sseSend(res, { type: 'warning', message: upstreamError });
  let doneBubbles;
  if (bubblesWired()) {
    const bs = deliveryBubbles(String(fullContent || ''), route ? route.kind : '')
      .map((x) => x.trim()).filter(Boolean);
    if (bs.length > 1) doneBubbles = bs;
  }
  sseSend(res, {
    type: 'done',
    message: assistant,
    stopped: ac.signal.aborted,
    conversation: summarize(conv),
    context: ctxMeta,
    bubbles: doneBubbles,
  });
  sseEnd(res);
  perfLog({
    conv: conv.id,
    model,
    route: route ? route.kind : '',
    twoStage,
    msgs: conv.messages.length,
    ctxMsgs: Array.isArray(ctx) ? ctx.length : 0,
    ctxChars: Number(ctxMeta.chars) || 0,
    tokens: Number(ctxMeta.tokens) || 0,
    hotMs: Number(ctxMeta.hotMs) || 0,
    bms: ctxMeta.bms || null,
    attImages: Number(ctxMeta.attImages) || 0,
    attSkipped: Number(ctxMeta.attSkipped) || 0,
    attBytes: Number(ctxMeta.attBytes) || 0,
    memPending: !!ctxMeta.memoryPending,
    links: linkPages.filter(p => p.ok).length,
    bodyMs: tBody - chatT0,
    convMs: tConv - tBody,
    payloadBytes: Number(payloadBytes) || 0,
    buildMs: tBuilt - tConv,
    preFetchMs: tConnected ? tConnected - tBuilt : 0,
    connectMs: tConnected ? tConnected - chatT0 : 0,
    firstTokenMs: firstTokenAt ? firstTokenAt - chatT0 : 0,
    totalMs: Date.now() - chatT0,
    chars: fullContent.length,
  });
}

function wantedUrl(text) {
  return wantsReadLink(text);
}

/**
 * 本机小模型（尤其 1.5b）偶尔会把提示词、原文、甚至「请按四段输出」这种指令复述回来。
 * 那不是摘要：判它不合格，交给 API 重写，而不是把复述塞进记忆里污染后面的对话。
 * 返回空串 = 合格；否则返回不合格的原因。
 */
function summaryLooksBad(text, prompt, { needSections = false } = {}) {
  const t = String(text || '').trim();
  if (t.length < 40) return '太短';
  if (prompt && prompt.length > 1200 && t.length > prompt.length * 0.55) return '长度接近原文';
  if (!/##|事实|决定|偏好|未完成|关键词/.test(t)) return '没有结论性小标题';
  // 长期记忆必须有「长期事实 / 关键词索引」这类分段，否则等于没整理
  if (needSections && !/(关键词索引|长期事实)/.test(t)) return '没有关键词索引或长期事实段';
  if (/以下|请按|请把|你是上下文压缩器|你是长期记忆整理器/.test(t.slice(0, 80))) return '在复述提示词';
  return '';
}

// 本机预读到的网页正文：截断后塞成一段 system，告诉模型这是哪一级拿到的、可能不全。
const LINK_BLOCK_CHARS = 2500;

function linkContextBlock(pages) {
  const parts = ['【本机预读的网页】API 的读链接工具可能没读到这些页面（反爬 / 需要 JS 渲染 / 要登录），所以本机先抓了一遍。正文可能被截断、也可能混进导航或广告。'];
  pages.forEach((p, i) => {
    const tier = p.tier === 'browser' ? '内嵌 Chromium 渲染' : 'HTTP 抓取';
    const head = `${i + 1}. 《${p.title || '无标题'}》 ${p.url}（${tier} · ${p.chars} 字${p.finalUrl && p.finalUrl !== p.url ? ` · 跳转到 ${p.finalUrl}` : ''}）`;
    parts.push(`${head}\n${String(p.text || '').slice(0, LINK_BLOCK_CHARS)}`);
  });
  parts.push('需要更完整或更权威的内容时，可以再调用 deepseek_read_url 工具读一次；引用这些内容时说明来源。');
  return parts.join('\n\n');
}

// ---------------------------------------------------------------- 业务：其它接口

/** 整包导入：一个导出压缩包拆出来的多个会话（消息可带 attachments，图片路径已由工具落到 data/media/imported-*） */
async function importBundle(res, filename, conversations, replace, extra = null) {
  const imported = [];
  const replaced = [];
  const errors = [];
  const existing = await loadIndex();

  for (const raw of conversations) {
    try {
      if (!raw || typeof raw !== 'object') { errors.push('会话格式不对'); continue; }
      const title = String(raw.title || '导入的对话').trim().slice(0, 80) || '导入的对话';
      const messages = [];
      for (const m of Array.isArray(raw.messages) ? raw.messages : []) {
        const role = normalizeRole(m.role);
        if (role !== 'user' && role !== 'assistant') continue;
        const content = String(m.content ?? '');
        const reasoning = String(m.reasoning ?? '');
        const atts = Array.isArray(m.attachments)
          ? m.attachments.filter(a => a && typeof a.url === 'string' && /^\/api\/media\/[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+$/.test(a.url))
            .map(a => ({ kind: a.kind === 'image' ? 'image' : 'file', name: String(a.name || '').slice(0, 200), url: a.url }))
          : [];
        if (!content.trim() && !reasoning.trim() && !atts.length) continue;
        const msg = newMessage(role, content, {
          ...(reasoning ? { reasoning } : {}),
          ...(atts.length ? { attachments: atts } : {}),
        });
        const ts = Number(m.createdAt || 0);
        if (ts > 0) msg.createdAt = ts;
        messages.push(msg);
      }
      if (!messages.length) { errors.push(`${title}：没有可用消息`); continue; }

      if (replace) {
        const dup = existing.find(c => c.title === title);
        if (dup) {
          await deleteConversation(dup.id);
          replaced.push(dup.title);
        }
      }

      const createdAt = Number(raw.createdAt || 0) || messages[0]?.createdAt || now();
      const conv = newConversation({
        title,
        source: String(raw.source || (filename ? `导入：${filename}` : '导入')).slice(0, 200),
        createdAt,
        messages,
      });
      conv.updatedAt = Number(raw.updatedAt || 0) || messages[messages.length - 1]?.createdAt || createdAt;
      if (raw.pinned) conv.pinned = true;
      if (raw.systemPrompt) conv.systemPrompt = String(raw.systemPrompt).slice(0, 8000);
      await saveConversation(conv, { keepUpdatedAt: true });
      imported.push({ id: conv.id, title: conv.title, count: messages.length, createdAt });
    } catch (e) {
      errors.push(e.message);
    }
  }

  if (!imported.length) return sendJson(res, 400, { error: errors[0] || '导入失败', errors, ...(extra || {}) });
  log(`整包导入 ${imported.length} 个会话（替换 ${replaced.length} 个）：${imported.map(i => `${i.title}(${i.count})`).join('，')}`);
  sendJson(res, 200, { imported, replaced, errors, conversations: await loadIndex(), ...(extra || {}) });
}

async function handleImportPreview(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1');
  const filename = String(url.searchParams.get('name') || '拖入的文件').slice(0, 200);
  let buf;
  try {
    buf = await readBodyBuffer(req, 200 * 1024 * 1024);
  } catch (e) {
    return sendJson(res, 400, { error: e.message });
  }
  if (!buf || !buf.length) return sendJson(res, 400, { error: '空文件' });
  try {
    const preview = previewArchive(buf, filename);
    return sendJson(res, 200, {
      ok: true,
      name: filename,
      size: buf.length,
      ...preview,
      label: preview.label || KIND_LABEL[preview.kind] || preview.kind,
    });
  } catch (e) {
    return sendJson(res, 200, { ok: false, name: filename, size: buf.length, error: e.message });
  }
}

async function handleImportZip(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1');
  const filename = String(url.searchParams.get('name') || '拖入的文件').slice(0, 200);
  let buf;
  try {
    buf = await readBodyBuffer(req, 200 * 1024 * 1024);
  } catch (e) {
    return sendJson(res, 400, { error: e.message });
  }
  if (!buf || !buf.length) return sendJson(res, 400, { error: '空文件' });
  log(`收到拖入包：${filename}（${(buf.length / 1048576).toFixed(1)} MB）`);

  let organized;
  try {
    organized = organizeArchive(buf, filename, MEDIA_DIR);
  } catch (e) {
    log(`拆包失败：${filename} —— ${e.message}`);
    return sendJson(res, 400, { error: e.message });
  }
  if (!organized.conversations?.length) return sendJson(res, 400, { error: '这个包里没整理出可用内容' });
  log(`拆包完成：${organized.kind}，${organized.conversations.length} 个会话`);

  return importBundle(res, filename, organized.conversations, true, {
    kind: organized.kind,
    totals: organized.totals || null,
  });
}

async function handleImport(req, res) {
  const body = await readBody(req);
  if (!body) return sendJson(res, 400, { error: '空请求' });
  const filename = String(body.filename || '').slice(0, 200);

  // 「整包」导入：工具把官方 App 的导出压缩包拆好（含图片），按会话数组一次性交上来
  if (Array.isArray(body.conversations)) return importBundle(res, filename, body.conversations, !!body.replace);

  let data = body.data;
  if (typeof data === 'string') {
    try { data = JSON.parse(data); } catch (e) { return sendJson(res, 400, { error: 'JSON 解析失败：' + e.message }); }
  }
  const rawList = Array.isArray(data) && data.every(x => x && typeof x === 'object' && !Array.isArray(x.messages) && !x.role)
    ? data : [data];

  const imported = [];
  const errors = [];
  for (const raw of rawList) {
    try {
      const { messages, systemPrompt } = normalizeExport(raw);
      if (!messages.length) { errors.push('没有可导入的消息'); continue; }
      const conv = newConversation({
        title: (raw.title && String(raw.title).slice(0, 40))
          || (filename ? path.basename(filename, path.extname(filename)).slice(0, 40) : '')
          || autoTitle(messages.find(m => m.role === 'user')?.content || '导入的对话'),
        source: filename ? `导入：${filename}` : '导入',
        systemPrompt,
        messages,
      });
      await saveConversation(conv);
      imported.push({ id: conv.id, title: conv.title, count: messages.length });
    } catch (e) {
      errors.push(e.message);
    }
  }
  if (!imported.length) return sendJson(res, 400, { error: errors[0] || '导入失败', errors });
  log(`导入 ${imported.length} 个会话：${imported.map(i => `${i.title}(${i.count})`).join('，')}`);
  sendJson(res, 200, { imported, errors, conversations: await loadIndex() });
}

/** POST /api/upload —— 原始字节上传（前端直接把 File 当 body 发） */
async function handleUpload(req, res) {
  const settings = await loadSettings();
  if (!settings.apiKey) return sendJson(res, 400, { error: '还没填 API Key', code: 'NO_KEY' });
  const name = decodeURIComponent(String(req.headers['x-filename'] || 'file')).slice(0, 200) || 'file';
  const buf = await readBodyBuffer(req);
  if (!buf || !buf.length) return sendJson(res, 400, { error: '空文件' });
  if (buf.length > 100 * 1024 * 1024) return sendJson(res, 413, { error: '文件超过 100 MiB' });

  const ext = (path.extname(name).toLowerCase() || '.bin').replace(/[^.a-z0-9]/g, '');
  const kind = attachmentKind(name);
  const uploadId = `${uid('u')}${ext}`;
  await fsp.writeFile(path.join(UPLOAD_DIR, uploadId), buf);

  const out = {
    uploadId,
    name,
    size: buf.length,
    mime: MIME_BY_EXT[ext] || String(req.headers['content-type'] || 'application/octet-stream'),
    kind,
    url: `/api/uploads/${uploadId}`,
  };

  if (kind === 'file') {
    try {
      const j = await uploadToFilesApi(settings, buf, name);
      out.fileId = j.id;
      out.purpose = j.purpose;
    } catch (e) {
      log(`文档解析失败 ${name}：${e.message}`);
      return sendJson(res, 502, { error: `文档解析失败：${e.message}` });
    }
  }
  sendJson(res, 200, out);
}

/** POST /api/asr —— 原始 WAV 字节转发到 /v1/tools/asr */
async function handleAsr(req, res) {
  const settings = await loadSettings();
  if (!settings.apiKey) return sendJson(res, 400, { error: '还没填 API Key', code: 'NO_KEY' });
  const buf = await readBodyBuffer(req, 32 * 1024 * 1024);
  if (!buf || !buf.length) return sendJson(res, 400, { error: '没有音频数据' });
  if (buf.length > 8 * 1024 * 1024) return sendJson(res, 413, { error: '录音超过 8 MiB（约 2 分钟）' });
  const { asr } = apiEndpoints(settings.baseUrl);
  const form = buildMultipart([{ name: 'file', filename: 'speech.wav', contentType: 'audio/wav', data: buf }]);
  try {
    const r = await fetch(asr, {
      method: 'POST',
      headers: { Authorization: `Bearer ${settings.apiKey}`, 'Content-Type': form.contentType },
      body: form.body,
      signal: AbortSignal.timeout(300000),
    });
    const text = await r.text().catch(() => '');
    if (!r.ok) return sendJson(res, r.status, { error: upstreamErrorText(r.status, text) });
    let j = {};
    try { j = JSON.parse(text); } catch { return sendJson(res, 502, { error: 'ASR 返回异常' }); }
    return sendJson(res, 200, { text: j.text || '', durationMs: j.duration_ms || 0 });
  } catch (e) {
    return sendJson(res, 502, { error: `语音识别失败：${e.message}` });
  }
}

/** POST /api/tts —— 转发到 /v1/tools/tts，把音频字节直接回给浏览器 */
async function handleTts(req, res) {
  const settings = await loadSettings();
  const body = await readBody(req) || {};
  if (!settings.apiKey) return sendJson(res, 400, { error: '还没填 API Key', code: 'NO_KEY' });
  const text = String(body.text || '').trim();
  if (!text) return sendJson(res, 400, { error: '没有可朗读的文本' });
  if (text.length > 10000) return sendJson(res, 413, { error: '文本太长（上限 10000 字符）' });
  const { tts } = apiEndpoints(settings.baseUrl);
  const payload = {
    text,
    voice_id: body.voiceId === 'tide' ? 'tide' : settings.ttsVoice === 'tide' ? 'tide' : 'stella',
    format: 'wav',
    filter_markdown: body.filterMarkdown !== false,
  };
  try {
    const r = await fetch(tts, {
      method: 'POST',
      headers: { Authorization: `Bearer ${settings.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(300000),
    });
    if (!r.ok) {
      const t = await r.text().catch(() => '');
      return sendJson(res, r.status, { error: upstreamErrorText(r.status, t) });
    }
    const buf = Buffer.from(await r.arrayBuffer());
    res.writeHead(200, {
      'Content-Type': r.headers.get('content-type') || 'audio/wav',
      'Content-Length': buf.length,
      'Cache-Control': 'no-store',
    });
    res.end(buf);
  } catch (e) {
    sendJson(res, 502, { error: `语音合成失败：${e.message}` });
  }
}

async function searchConversations(q, limit = 60) {
  const list = await loadIndex();
  const needle = String(q || '').trim().toLowerCase();
  if (!needle) return [];
  const hits = [];
  for (const item of list) {
    const conv = await loadConversation(item.id);
    if (!conv) continue;
    let perConv = 0;
    for (let i = 0; i < conv.messages.length && perConv < 3; i++) {
      const m = conv.messages[i];
      const hay = `${m.content || ''}\n${m.reasoning || ''}`.toLowerCase();
      const at = hay.indexOf(needle);
      if (at < 0) continue;
      const content = m.content || m.reasoning || '';
      const ctxStart = Math.max(0, at - 40);
      const snippet = (ctxStart > 0 ? '…' : '') + content.slice(ctxStart, at + needle.length + 60) + '…';
      hits.push({
        conversationId: conv.id,
        title: conv.title,
        messageId: m.id,
        role: m.role,
        index: i,
        inReasoning: !(m.content || '').toLowerCase().includes(needle),
        snippet,
        date: m.createdAt || conv.updatedAt,
      });
      perConv++;
      if (hits.length >= limit) return hits;
    }
  }
  return hits;
}

async function stats() {
  const list = await loadIndex();
  let messages = 0, chars = 0, reasoningChars = 0, tokens = 0, imported = 0, attachments = 0;
  for (const item of list) {
    const conv = await loadConversation(item.id);
    if (!conv) continue;
    if (conv.source && conv.source.startsWith('导入')) imported++;
    for (const m of conv.messages) {
      messages++;
      chars += (m.content || '').length;
      reasoningChars += (m.reasoning || '').length;
      attachments += (m.attachments || []).length;
      if (m.usage?.total_tokens) tokens += m.usage.total_tokens;
    }
  }
  return { conversations: list.length, messages, chars, reasoningChars, tokens, importedConversations: imported, attachments };
}

function convToMarkdown(conv) {
  const lines = [`# ${conv.title}`, ''];
  lines.push(`> 从 DeepSeek API 客户端导出 · ${new Date().toLocaleString('zh-CN')} · ${conv.messages.length} 条消息`, '');
  for (const m of conv.messages) {
    if (m.role === 'user') {
      lines.push('## 你', '');
      for (const att of m.attachments || []) {
        if (att.kind === 'video' || att.kind === 'audio') {
          lines.push(`- ${att.kind === 'video' ? '🎬 视频' : '🎵 音频'}：${att.name || att.mediaId}（时长 ${fmtDuration(att.duration)}）`);
          if (String(att.text || '').trim()) {
            lines.push('', '<details><summary>转写文字</summary>', '', '```text', String(att.text).trim(), '```', '', '</details>', '');
          }
          if ((att.frames || []).length) {
            lines.push('');
            for (const f of att.frames) lines.push(`![${fmtDuration(f.time)}](${f.url})`);
            lines.push('');
          }
        } else {
          lines.push(`- 附件：${att.name || att.uploadId}`);
        }
      }
      if ((m.attachments || []).length) lines.push('');
      lines.push(m.content.trim(), '');
    } else {
      lines.push('## DeepSeek', '');
      if (m.reasoning) {
        lines.push('<details><summary>已深度思考</summary>', '', '```text', m.reasoning.trim(), '```', '', '</details>', '');
      }
      lines.push(m.content.trim(), '');
      const sources = collectSources(m);
      if (sources.length) {
        lines.push('**参考来源**', '');
        for (const s of sources) lines.push(`- [${s.title || s.url}](${s.url})`);
        lines.push('');
      }
    }
  }
  return lines.join('\n');
}

function collectSources(msg) {
  const out = [];
  const seen = new Set();
  for (const step of msg.serverToolCalls || []) {
    for (const call of step.calls || []) {
      for (const s of call.sources || []) {
        if (!s || !s.url || seen.has(s.url)) continue;
        seen.add(s.url);
        out.push(s);
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------- 路由

async function handleApi(req, res, url) {
  const { pathname } = url;
  const method = req.method;

  if (pathname === '/api/state' && method === 'GET') {
    const settings = await loadSettings();
    const conversations = await loadIndex();
    return sendJson(res, 200, {
      conversations,
      settings: {
        ...settings,
        apiKey: maskKey(settings.apiKey),
        hasKey: !!settings.apiKey,
      },
      models: MODELS,
      languages: LANGUAGES,
      stats: await stats(),
      version: 2,
    });
  }

  if (pathname === '/api/models' && method === 'GET') {
    return sendJson(res, 200, { models: MODELS });
  }

  // ---------------- 群聊自学习（说话画像来自真实群聊，数据只在 data/qq-learn）
  if (pathname === '/api/learn/status' && method === 'GET') {
    return sendJson(res, 200, await learn.status());
  }
  if (pathname === '/api/learn/groups' && method === 'POST') {
    try {
      const groups = await learn.refreshGroups();
      return sendJson(res, 200, { ok: true, groups });
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
  }
  if (pathname === '/api/learn/ingest' && method === 'POST') {
    let body = {};
    try { body = await readBody(req, 64 * 1024); } catch { body = {}; }
    try {
      const r = await learn.ingest({
        gids: Array.isArray(body.gids) ? body.gids : null,
        pages: Number(body.pages) || 3,
      });
      return sendJson(res, 200, { ok: true, result: r, status: await learn.status() });
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
  }
  if (pathname === '/api/learn/analysis' && method === 'GET') {
    const q = url.searchParams;
    return sendJson(res, 200, await learn.analysisFor({
      gid: q.get('gid') || '',
      since: Number(q.get('since')) || 0,
      until: Number(q.get('until')) || 0,
      n: Number(q.get('n')) || 6,
    }));
  }
  if (pathname === '/api/learn/settle' && method === 'POST') {
    let body = {};
    try { body = await readBody(req, 64 * 1024); } catch { body = {}; }
    const done = await learn.settle({
      gids: Array.isArray(body.gids) ? body.gids : null,
      force: body.force === true,
    });
    return sendJson(res, 200, { ok: true, settled: done, weeks: learn.listWeeks().slice(0, 12) });
  }
  if (pathname === '/api/learn/weeks' && method === 'GET') {
    return sendJson(res, 200, { weeks: learn.listWeeks({ gid: url.searchParams.get('gid') || '' }) });
  }
  if (pathname === '/api/learn/week' && method === 'GET') {
    const gid = url.searchParams.get('gid') || '';
    const week = url.searchParams.get('week') || '';
    const md = gid && week ? learn.weekMarkdown(gid, week) : null;
    if (!md) return sendJson(res, 404, { error: '这一周的周报还没结算' });
    return sendJson(res, 200, { gid, week, markdown: md });
  }
  if (pathname === '/api/learn/profile' && method === 'GET') {
    const md = await learn.profileFor({
      gid: url.searchParams.get('gid') || '',
      maxChars: Number(url.searchParams.get('max')) || 600,
    });
    return sendJson(res, 200, { profile: md });
  }

  // ---------------- 用户对话学习：量「我自己」怎么说话（网页打的字 + QQ 上发来的消息）
  if (pathname === '/api/learn/me' && method === 'GET') {
    return sendJson(res, 200, await userLearn.summary());
  }
  if (pathname === '/api/learn/me/refresh' && method === 'POST') {
    try {
      const a = await userLearn.build({ write: true, force: true });
      const settings = await loadSettings();
      const profile = a && !a.empty ? buildOwnProfileText(a, { maxChars: Number(settings.meMax) || 400 }) : '';
      return sendJson(res, 200, { ok: true, ...(await userLearn.summary()), profile });
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
  }

  // ---------------- 自我调整：模型自己改温度 / 说话口径，跨轮保留、可撤回
  if (pathname === '/api/self-tune' && method === 'GET') {
    const settings = await loadSettings();
    return sendJson(res, 200, { ...selfTune.summary(), enabled: settings.selfTune !== false });
  }
  if (pathname === '/api/self-tune' && method === 'POST') {
    let body = null;
    try {
      body = await readBody(req);
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
    if (!body || typeof body !== 'object') return sendJson(res, 400, { error: '缺少请求体' });
    const patch = {
      temp: body.temperature != null && body.temperature !== '' ? Number(body.temperature) : undefined,
      addendum: typeof body.addendum === 'string' ? body.addendum : undefined,
      scope: body.scope ? String(body.scope) : undefined,
      replace: body.replace === true,
      why: body.why ? String(body.why) : '',
    };
    const r = selfTune.apply(patch, { by: 'user', why: patch.why });
    if (!r.ok) return sendJson(res, 400, { error: r.error || '没有可应用的改动' });
    log(`自我调整（你手动改的）：${Object.keys(r.applied || {}).join('+')}`);
    return sendJson(res, 200, { ok: true, applied: r.applied, ...selfTune.summary() });
  }
  if (pathname === '/api/self-tune/revert' && method === 'POST') {
    let body = null;
    try {
      body = await readBody(req);
    } catch (e) {
      body = null;
    }
    const r = selfTune.revert(body && body.id != null ? body.id : undefined);
    if (!r.ok) return sendJson(res, 400, { error: r.error || '没有可撤回的改动' });
    log('自我调整：撤回了一条');
    return sendJson(res, 200, { ok: true, ...selfTune.summary() });
  }
  if (pathname === '/api/self-tune/reset' && method === 'POST') {
    selfTune.reset();
    log('自我调整：清空了');
    return sendJson(res, 200, { ok: true, ...selfTune.summary() });
  }

  // ---------------- 记忆预设：一整套上下文参数，会话/全局只记「用哪个」
  if (pathname === '/api/ctx-presets' && method === 'GET') {
    const settings = await loadSettings();
    const cid = url.searchParams.get('conversationId') || '';
    const conv = cid ? await loadConversation(cid) : null;
    return sendJson(res, 200, {
      presets: CTX_PRESETS,
      global: settings.ctxPreset || '',
      conversation: (conv && conv.ctxPreset) || '',
      conversationId: cid || '',
      // 这个会话实际生效的值（预设 + 覆盖都算进去），面板拿来显示「现在是什么」
      effective: conv ? {
        ctxBudget: ctxSettingsFor(conv, settings).ctxBudget,
        ctxHotRatio: ctxSettingsFor(conv, settings).ctxHotRatio,
        ctxTopK: ctxSettingsFor(conv, settings).ctxTopK,
        ctxHalfLifeDays: ctxSettingsFor(conv, settings).ctxHalfLifeDays,
      } : null,
    });
  }
  if (pathname === '/api/ctx-presets/apply' && method === 'POST') {
    let body = null;
    try {
      body = await readBody(req);
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
    if (!body || typeof body !== 'object') return sendJson(res, 400, { error: '缺少请求体' });
    const pid = String(body.presetId || '').trim();
    if (pid && !CTX_PRESET_IDS.has(pid)) return sendJson(res, 400, { error: '没有这个预设' });
    const cid = String(body.conversationId || '').trim();
    if (cid) {
      const conv = await loadConversation(cid);
      if (!conv) return sendJson(res, 404, { error: '会话不存在' });
      if (pid) {
        conv.ctxPreset = pid;
        delete conv.ctx; // 套预设就把手工单项覆盖清掉，否则预设改不动这几项
      } else {
        delete conv.ctxPreset;
        delete conv.ctx; // 「跟随全局」= 连手工覆盖也撤掉
      }
      await saveConversation(conv);
      const stNow = await loadSettings();
      const eff = ctxSettingsFor(conv, stNow);
      log(`记忆预设：会话 ${conv.title || cid} → ${pid || '跟随全局'}`);
      return sendJson(res, 200, {
        ok: true,
        conversation: summarize(conv),
        preset: conv.ctxPreset || '',
        global: stNow.ctxPreset || '',
        effective: { ctxBudget: eff.ctxBudget, ctxHotRatio: eff.ctxHotRatio, ctxTopK: eff.ctxTopK, ctxHalfLifeDays: eff.ctxHalfLifeDays },
      });
    }
    await saveSettings({ ctxPreset: pid });
    log(`记忆预设：全局 → ${pid || '不套预设'}`);
    return sendJson(res, 200, { ok: true, global: pid });
  }

  // ---------------- 技能包（skills/<id>/SKILL.md）
  if (pathname === '/api/skills' && method === 'GET') {
    const settings = await loadSettings();
    const enabled = new Set(Array.isArray(settings.enabledSkills) ? settings.enabledSkills : []);
    return sendJson(res, 200, {
      dir: SKILLS_DIR,
      skills: listSkills().map(s => ({ ...s, file: s.file, enabled: enabled.has(s.id) })),
    });
  }

  // 粘贴一段 SKILL.md 就装：{ name?, id?, content }
  if (pathname === '/api/skills' && method === 'POST') {
    let body = null;
    try {
      body = await readBody(req, 8 * 1024 * 1024);
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
    const content = typeof body === 'object' && body ? String(body.content || '') : String(body || '');
    if (!content.trim()) return sendJson(res, 400, { error: '内容是空的——把 SKILL.md 全文贴进来' });
    if (content.length > SKILL_FILE_LIMIT) return sendJson(res, 400, { error: '单个技能文件上限 2 MB' });
    let r;
    try {
      r = installSkillFiles([{ rel: 'SKILL.md', data: Buffer.from(content, 'utf8') }], {
        id: body && body.id ? String(body.id) : '',
        name: body && body.name ? String(body.name) : '',
      });
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
    const settings = await loadSettings();
    const arr = Array.isArray(settings.enabledSkills) ? settings.enabledSkills.slice() : [];
    if (!arr.includes(r.id)) arr.push(r.id);
    const next = await saveSettings({ enabledSkills: arr });
    log(`技能装好：${r.id}（${r.files} 个文件）`);
    return sendJson(res, 200, { ok: true, ...r, enabledSkills: next.enabledSkills });
  }

  // 拖文件：单 .md / .zip / 多文件（multipart，filename 里可以带相对路径）
  if (pathname === '/api/skills/upload' && method === 'POST') {
    const url = new URL(req.url, 'http://127.0.0.1');
    let buf;
    try {
      buf = await readBodyBuffer(req, 64 * 1024 * 1024);
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
    if (!buf || !buf.length) return sendJson(res, 400, { error: '空文件' });
    const ctype = String(req.headers['content-type'] || '');
    let files = [];
    let name = String(url.searchParams.get('name') || '');
    try {
      if (ctype.includes('multipart/form-data')) {
        const parts = parseMultipart(buf, ctype);
        files = parts.filter(p => p.filename).map(p => ({ rel: p.filename, data: p.data }));
        if (!files.length) return sendJson(res, 400, { error: '没收到文件' });
      } else {
        const got = skillFilesFromUpload(buf, name || 'SKILL.md');
        files = got.files;
        name = got.name;
      }
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
    let r;
    try {
      r = installSkillFiles(files, { name });
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
    const settings = await loadSettings();
    const arr = Array.isArray(settings.enabledSkills) ? settings.enabledSkills.slice() : [];
    if (!arr.includes(r.id)) arr.push(r.id);
    const next = await saveSettings({ enabledSkills: arr });
    log(`收到技能包：${name || '(未命名)'} → ${r.id}（${r.files} 个文件）`);
    return sendJson(res, 200, { ok: true, ...r, enabledSkills: next.enabledSkills });
  }

  // 启用 / 停用
  if (pathname === '/api/skills/enable' && method === 'POST') {
    const body = (await readBody(req)) || {};
    const id = String(body.id || '');
    if (!listSkills().some(s => s.id === id)) return sendJson(res, 404, { error: `没有这个技能：${id}` });
    const settings = await loadSettings();
    const arr = new Set(Array.isArray(settings.enabledSkills) ? settings.enabledSkills : []);
    if (body.enabled === false) arr.delete(id); else arr.add(id);
    const next = await saveSettings({ enabledSkills: [...arr] });
    return sendJson(res, 200, { ok: true, enabledSkills: next.enabledSkills });
  }

  // 删除（只动 skills/ 下面的目录）
  if (pathname === '/api/skills/delete' && method === 'POST') {
    const body = (await readBody(req)) || {};
    const id = String(body.id || '');
    let dir;
    try {
      dir = skillDirOf(id);
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
    if (!existsSync(path.join(dir, 'SKILL.md'))) return sendJson(res, 404, { error: `没有这个技能：${id}` });
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (e) {
      return sendJson(res, 500, { error: `删不掉：${e.message}` });
    }
    const settings = await loadSettings();
    const arr = (Array.isArray(settings.enabledSkills) ? settings.enabledSkills : []).filter(x => x !== id);
    const next = await saveSettings({ enabledSkills: arr });
    log(`技能删掉：${id}`);
    return sendJson(res, 200, { ok: true, id, enabledSkills: next.enabledSkills });
  }

  // ---------------- 日历
  if (pathname === '/api/calendar' && method === 'GET') {
    return sendJson(res, 200, await calendarState());
  }

  if (pathname === '/api/calendar' && method === 'POST') {
    const body = await readBody(req) || {};
    if (!String(body.title || '').trim()) return sendJson(res, 400, { error: '标题不能为空' });
    if (body.date && !calParseDate(String(body.date))) return sendJson(res, 400, { error: `日期不合法：${body.date}` });
    let ev;
    try {
      ev = makeEvent(body, calId);
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
    const store = await loadCalendar();
    store.events.push(ev);
    await saveCalendar(store);
    return sendJson(res, 200, { ok: true, event: ev, ...(await calendarState()) });
  }

  if (pathname.startsWith('/api/calendar/') && (method === 'PATCH' || method === 'DELETE')) {
    const id = pathname.slice('/api/calendar/'.length);
    const store = await loadCalendar();
    const i = store.events.findIndex(e => e.id === id);
    if (i < 0) return sendJson(res, 404, { error: '没有这条日程' });
    if (method === 'DELETE') {
      const [gone] = store.events.splice(i, 1);
      await saveCalendar(store);
      return sendJson(res, 200, { ok: true, deleted: gone.id, ...(await calendarState()) });
    }
    const body = await readBody(req) || {};
    try {
      store.events[i] = patchEvent(store.events[i], body);
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
    await saveCalendar(store);
    return sendJson(res, 200, { ok: true, event: store.events[i], ...(await calendarState()) });
  }

  // ---------------- 事件记录（事件管理器）
  if (pathname === '/api/events' && method === 'GET') {
    await evReady;
    const eu = new URL(req.url || '/', 'http://127.0.0.1');
    const limit = Math.min(2000, Math.max(1, Number(eu.searchParams.get('limit')) || 200));
    const kind = String(eu.searchParams.get('kind') || '').trim();
    const level = String(eu.searchParams.get('level') || '').trim();
    const q = String(eu.searchParams.get('q') || '').trim().toLowerCase();
    let items = EVENTS;
    if (kind) items = items.filter(o => o.kind === kind);
    if (level) items = items.filter(o => o.level === level);
    if (q) items = items.filter(o => String(o.title || '').toLowerCase().includes(q) || String(o.detail || '').toLowerCase().includes(q));
    return sendJson(res, 200, {
      ok: true,
      total: EVENTS.length,
      kinds: [...new Set(EVENTS.map(o => o.kind))].sort(),
      levels: [...new Set(EVENTS.map(o => o.level))],
      file: EVENT_FILE,
      items: items.slice(-limit).reverse(),
    });
  }
  if (pathname === '/api/events' && method === 'POST') {
    const body = (await readBody(req)) || {};
    const one = await evLog(body.kind || 'note', body.level || 'info', body.title || body.msg || '', body.detail);
    return sendJson(res, 200, { ok: true, event: one });
  }
  if (pathname === '/api/events' && method === 'DELETE') {
    try { await fsp.rename(EVENT_FILE, EVENT_FILE + '.1'); } catch { /* 本来就没文件 */ }
    EVENTS.length = 0;
    await evLog('app', 'info', '事件记录清空了（旧的留在 events.jsonl.1）');
    return sendJson(res, 200, { ok: true });
  }

  // ---------------- QQ 通道
  if (pathname === '/api/qq/state' && method === 'GET') {
    const st = await qqStatus();
    if (st.mode !== 'off' && (st.uid || st.group)) {
      try {
        const info = await loginInfo(effQqConfig(await loadSettings()));
        qqState.info = info;
        st.info = info;
      } catch (e) {
        st.lastError = e.message;
      }
    }
    return sendJson(res, 200, st);
  }

  if (pathname === '/api/qq/test' && method === 'POST') {
    try {
      const settings = await loadSettings();
      const cfg = effQqConfig(settings);
      const info = await loginInfo(cfg);
      qqState.info = info;
      // OneBot 说登录着不算数：账号被踢之后它照样回 ok，必须再拿资料卡验一次真的通
      const account = info.ok ? await napcatAccountOnline(settings) : { ok: false, why: qqWhyText(info.error || 'OneBot 不通'), ms: 0 };
      const ok = !!(info.ok && account.ok);
      if (!ok) evLog('qq', 'warn', '测试连接：实际不通', { info, account }).catch(() => {});
      return sendJson(res, 200, { ok, info, account, baseUrl: cfg.baseUrl, error: ok ? '' : (account.why || '连不上') });
    } catch (e) {
      evLog('qq', 'error', '测试连接：抛错了', e.message).catch(() => {});
      return sendJson(res, 400, { ok: false, error: e.message });
    }
  }

  if (pathname === '/api/qq/send' && method === 'POST') {
    const body = await readBody(req) || {};
    const text = String(body.text || '').trim();
    if (!text) return sendJson(res, 400, { error: '内容不能为空' });
    try {
      return sendJson(res, 200, await qqSendText(text));
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
  }

  // 选一个对话当 QQ 的回话会话（'' / 'new' = 新建一个）
  if (pathname === '/api/qq/bind' && method === 'POST') {
    const body = await readBody(req) || {};
    try {
      const r = await qqBindConversation(body.convId);
      return sendJson(res, 200, { ...r, status: await qqStatus() });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: e.message });
    }
  }

  if (pathname === '/api/qq/poll' && method === 'POST') {
    try {
      const r = await qqPollOnce({ reply: true });
      return sendJson(res, 200, { ok: true, ...r, status: await qqStatus() });
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
  }

  // ---------------- NapCat：状态 / 启动 / 二维码
  if (pathname === '/api/napcat' && method === 'GET') {
    return sendJson(res, 200, await napcatStatus(await loadSettings()));
  }

  if (pathname === '/api/napcat/qr' && method === 'GET') {
    return sendJson(res, 200, await napcatQrOnly(await loadSettings()));
  }

  // 「刷新二维码」按钮的正面：真敲 NapCat 换一张码（GET /api/napcat/qr 只读磁盘，点了永远不会变）
  if (pathname === '/api/napcat/qr/refresh' && method === 'POST') {
    try {
      return sendJson(res, 200, await napcatRefreshQr(await loadSettings()));
    } catch (e) {
      return sendJson(res, 400, { ok: false, changed: false, error: e.message });
    }
  }

  // 「人工登录保障」：不指望自动登录，只保证磁盘上那张码够新、页面看到的和磁盘上的一致。
  if (pathname === '/api/napcat/login-kit' && method === 'GET') {
    try {
      return sendJson(res, 200, await napcatLoginKit(await loadSettings()));
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: qqWhyText(e.message) });
    }
  }

  if (pathname === '/api/napcat/login-kit/new' && method === 'POST') {
    try {
      return sendJson(res, 200, await napcatNewQrForHuman(await loadSettings()));
    } catch (e) {
      evLog('napcat', 'error', '换新码：抛错了', e.message).catch(() => {});
      return sendJson(res, 400, { ok: false, error: qqWhyText(e.message) });
    }
  }

  // 一键出码：界面上那一个主按钮打到这里。杀旧进程、按需换登录档案、只起一代、等新码，
  // 全在服务端一次做完，前端不用连着点五个按钮。
  if (pathname === '/api/napcat/qr/oneclick' && method === 'POST') {
    try {
      const r = await napcatOneClickQr(await loadSettings());
      await evLog('napcat', r.ok ? 'info' : 'warn', r.ok ? '一键出码：成了' : '一键出码：没成', {
        reused: r.reused, loggedIn: r.loggedIn, changed: r.changed,
        waitedMs: r.waitedMs, killed: r.killed, rotated: !!(r.rotated && r.rotated.ok),
        crash: r.crash ? r.crash.code : '', error: r.error, steps: r.steps,
      }).catch(() => {});
      return sendJson(res, 200, r);
    } catch (e) {
      await evLog('napcat', 'error', '一键出码：抛错了', e.message).catch(() => {});
      return sendJson(res, 400, { ok: false, error: qqWhyText(e.message) });
    }
  }

  if (pathname === '/api/napcat/qr/force' && method === 'POST') {
    try {
      const r = await napcatForceNewQr(await loadSettings());
      evLog('napcat', r && r.ok ? 'ok' : 'warn', r && r.ok ? '强制出新码：拿到了新码' : '强制出新码：没成', r).catch(() => {});
      return sendJson(res, 200, r);
    } catch (e) {
      evLog('napcat', 'error', '强制出新码：抛错了', e.message).catch(() => {});
      return sendJson(res, 400, { ok: false, forced: false, error: e.message });
    }
  }

  if (pathname === '/api/napcat/restart' && method === 'POST') {
    try {
      const body = (await readBody(req)) || {};
      const force = body.force === true;
      const r = await restartNapcat(await loadSettings(), { force });
      evLog('napcat', r && r.ok ? 'ok' : 'warn', r && r.skipped ? '重启 NapCat：没动它' : (force ? '重启 NapCat（强制）' : '重启 NapCat'), r).catch(() => {});
      return sendJson(res, 200, r);
    } catch (e) {
      evLog('napcat', 'error', '重启 NapCat：抛错了', e.message).catch(() => {});
      return sendJson(res, 400, { ok: false, error: e.message });
    }
  }

  if (pathname === '/api/napcat/start' && method === 'POST') {
    try {
      const r = await startNapcat(await loadSettings());
      evLog('napcat', r && r.ok ? 'ok' : 'warn', '启动 NapCat', r).catch(() => {});
      return sendJson(res, 200, r);
    } catch (e) {
      evLog('napcat', 'error', '启动 NapCat：抛错了', e.message).catch(() => {});
      return sendJson(res, 400, { ok: false, error: e.message });
    }
  }

  // 隔离实例（C++ 宿主）：状态 / 启动 / 停止 / 取码
  if (pathname === '/api/napcat/host' && method === 'GET') {
    return sendJson(res, 200, await napcatHostState(await loadSettings()));
  }

  if (pathname === '/api/napcat/host/start' && method === 'POST') {
    const st = await napcatHostRun(await loadSettings(), 'start');
    return sendJson(res, st.ok ? 200 : 400, st);
  }

  if (pathname === '/api/napcat/host/stop' && method === 'POST') {
    const st = await napcatHostRun(await loadSettings(), 'stop');
    return sendJson(res, st.ok ? 200 : 400, st);
  }

  // 自动纠错：GET 看最近一轮结论，POST 手动立刻跑一轮（force）
  if (pathname === '/api/napcat/heal' && method === 'GET') {
    return sendJson(res, 200, { ok: true, state: healState });
  }

  if (pathname === '/api/napcat/heal' && method === 'POST') {
    try {
      const r = await napcatHealOnce({ force: true });
      evLog('napcat', r && r.ok ? 'ok' : 'warn', '自动纠错跑了一轮', r).catch(() => {});
      return sendJson(res, 200, r);
    } catch (e) {
      evLog('napcat', 'error', '自动纠错：抛错了', e.message).catch(() => {});
      return sendJson(res, 400, { ok: false, error: e.message });
    }
  }

  // 登录：WebUI 通道（快速登录 / 账号密码登录）。密码只算 MD5，不落明文
  if (pathname === '/api/napcat/login' && method === 'GET') {
    const settings = await loadSettings();
    const saved = napcatSavedLogin();
    let quick = [], info = null, err = '';
    try {
      const r = await napcatWebuiCall(settings, 'GetQuickLoginList');
      if (r.code === 0) quick = Array.isArray(r.data) ? r.data : [];
      else err = r.message || '取快速登录列表失败';
    } catch (e) { err = e.message; }
    try {
      const r = await napcatWebuiCall(settings, 'GetQQLoginInfo');
      if (r.code === 0) info = r.data;
    } catch { /* 没登录时拿不到，正常 */ }
    return sendJson(res, 200, {
      ok: !err,
      error: err,
      webuiPort: Number(settings.napcatWebuiPort) || 6209,
      quick,
      info: info || null,
      saved: saved ? { uin: saved.uin, at: saved.at || '' } : null,
    });
  }

  if (pathname === '/api/napcat/login/quick' && method === 'POST') {
    const body = await readBody(req) || {};
    const uin = String(body.uin || '').trim();
    if (!/^\d{5,12}$/.test(uin)) return sendJson(res, 400, { ok: false, error: 'QQ 号不对' });
    try {
      const settings = await loadSettings();
      const r = await napcatWebuiCall(settings, 'SetQuickLogin', { uin });
      // 已经登着的时候 NapCat 会回「QQ Is Logined」，那不是失败。
      if (!r || (r.code !== 0 && !/is\s*logined|already/i.test(String(r.message || '')))) {
        return sendJson(res, 400, { ok: false, error: (r && r.message) || '快速登录失败' });
      }
      const ok = await napcatWaitLogin(settings, 15000);
      return sendJson(res, ok ? 200 : 400, { ok, uin, error: ok ? '' : '请求发出去了，但它没登上来（多半是凭据过期，要扫码）' });
    } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
  }

  if (pathname === '/api/napcat/login/password' && method === 'POST') {
    const body = await readBody(req) || {};
    const uin = String(body.uin || '').trim();
    const pwd = String(body.password || '');
    const remember = !!body.remember;
    if (!/^\d{5,12}$/.test(uin)) return sendJson(res, 400, { ok: false, error: 'QQ 号不对' });
    if (!pwd) return sendJson(res, 400, { ok: false, error: '密码是空的' });
    const md5 = crypto.createHash('md5').update(pwd, 'utf8').digest('hex');
    try {
      const settings = await loadSettings();
      const r = await napcatWebuiCall(settings, 'PasswordLogin', { uin, passwordMd5: md5 });
      const d = (r && r.data) || {};
      // 现在就在线的时候 NapCat 会回「QQ Is Logined」——那不是失败。
      // 这时候登不进去无所谓，但「记住密码」这件事得照做，否则真被踢了手里没有密码可用。
      if (r && r.code !== 0 && /is\s*logined|already/i.test(String(r.message || ''))) {
        if (remember) napcatSaveLogin(uin, md5);
        return sendJson(res, 200, { ok: true, uin, already: true, saved: remember, error: '' });
      }
      if (!r || r.code !== 0) {
        return sendJson(res, 400, {
          ok: false,
          needCaptcha: !!d.needCaptcha,
          proofWaterUrl: d.proofWaterUrl || '',
          needNewDevice: !!d.needNewDevice,
          jumpUrl: d.jumpUrl || '',
          error: (r && r.message) || '密码登录被拒',
        });
      }
      const ok = await napcatWaitLogin(settings, 25000);
      if (ok && remember) napcatSaveLogin(uin, md5);
      return sendJson(res, ok ? 200 : 400, { ok, uin, saved: ok && remember, error: ok ? '' : '登录请求发出去了，但没等到登录成功' });
    } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
  }

  // 只存密码（换 MD5），不尝试登录：现在在线的时候也能先把密码备好，被踢了才有得用
  if (pathname === '/api/napcat/login/save' && method === 'POST') {
    const body = await readBody(req) || {};
    const uin = String(body.uin || '').trim();
    const pwd = String(body.password || '');
    if (!/^\d{5,12}$/.test(uin)) return sendJson(res, 400, { ok: false, error: 'QQ 号不对' });
    if (!pwd) return sendJson(res, 400, { ok: false, error: '密码是空的' });
    const md5 = crypto.createHash('md5').update(pwd, 'utf8').digest('hex');
    try {
      napcatSaveLogin(uin, md5);
      const s = napcatSavedLogin() || {};
      // 只回「存了谁的、什么时候存的」，MD5 本身不回给前端
      return sendJson(res, 200, { ok: true, uin, saved: { uin: s.uin || uin, at: s.at || '' } });
    } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
  }

  if (pathname === '/api/napcat/login/forget' && method === 'POST') {
    return sendJson(res, 200, { ok: napcatForgetLogin() });
  }

  // 事件：认事件、查时间表、到点提醒。逻辑全在 events.mjs，这里只转发。
  if (pathname === '/api/events' || pathname.startsWith('/api/events/')) {
    let body = {};
    if (method === 'POST') body = (await readBody(req)) || {};
    const handled = await eventsApi().handle({ pathname, method, body, settings: await loadSettings() });
    if (handled) return sendJson(res, handled.status || 200, handled.json);
  }

  // 日程表 + 日志（给自己看的那份）：看现状、手动催一次
  if (pathname === '/api/diary' && method === 'GET') {
    return sendJson(res, 200, await diaryApi().status());
  }
  if (pathname === '/api/diary/write' && method === 'POST') {
    const body = (await readBody(req)) || {};
    const r = await diaryApi().write({ force: body.force !== false, reason: String(body.reason || 'manual') });
    return sendJson(res, 200, { ...r, status: await diaryApi().status() });
  }

  // 推送：允许应用主动往 QQ 推一条（权限门 pushEnabled）
  if (pathname === '/api/push' && method === 'POST') {
    const body = await readBody(req) || {};
    try {
      return sendJson(res, 200, await pushSend({ text: body.text, uid: body.uid, group: body.group, kind: body.kind || 'manual' }));
    } catch (e) {
      return sendJson(res, e.code === 'PUSH_OFF' ? 403 : 400, { ok: false, error: e.message, code: e.code || '' });
    }
  }

  if (pathname === '/api/channels' && method === 'GET') {
    return sendJson(res, 200, await channelsState());
  }

  // 从 dsh-qq-bridge 的配置里只读 3 个非敏感字段（地址 / 私聊号 / 群号），默认不落盘
  if (pathname === '/api/qq/import-config' && method === 'POST') {
    const body = await readBody(req) || {};
    const p = path.join(process.env.USERPROFILE || process.env.HOME || '', '.dsh', 'qq-bridge-config.json');
    let raw;
    try {
      raw = JSON.parse(await fsp.readFile(p, 'utf8'));
    } catch (e) {
      return sendJson(res, 404, { ok: false, error: `没读到插件配置（${p}）：${e.message}` });
    }
    const pick = (...keys) => {
      for (const k of keys) {
        const v = raw[k];
        if (v !== undefined && v !== null && String(v).trim() !== '') return String(v).trim();
      }
      return '';
    };
    const found = {
      baseUrl: pick('NapCat', 'napcat', 'baseUrl'),
      uid: pick('私聊QQ', 'qq', 'uid').replace(/[^\d]/g, ''),
      group: pick('群号', 'group').replace(/[^\d]/g, ''),
      callName: pick('称呼', 'callName'),
      from: p,
    };
    if (!body.apply) return sendJson(res, 200, { ok: true, applied: false, found });
    const patch = { qqBaseUrl: found.baseUrl || undefined, qqUid: found.uid || undefined, qqGroup: found.group || undefined, qqCallName: found.callName || undefined };
    for (const k of Object.keys(patch)) if (patch[k] === undefined) delete patch[k];
    const s = await saveSettings(patch);
    return sendJson(res, 200, { ok: true, applied: true, found, settings: { ...s, apiKey: maskKey(s.apiKey), hasKey: !!s.apiKey } });
  }

  // 只允许本机关闭（桌面窗口里的「退出」按钮、启动脚本、node server.mjs --stop 都用它）
  if (pathname === '/api/shutdown' && method === 'POST') {
    const from = req.socket.remoteAddress || '';
    if (!/^(::1|::ffff:127\.0\.0\.1|127\.0\.0\.1)$/.test(from)) {
      return sendJson(res, 403, { error: '只允许本机关闭' });
    }
    sendJson(res, 200, { ok: true, pid: process.pid });
    log('收到关闭请求，正在退出。');
stopQQBridge();
  stopQqEvents();
    setTimeout(async () => {
      try { await fsp.unlink(RUNTIME_FILE); } catch {}
      process.exit(0);
    }, 300);
    return;
  }

  if (pathname === '/api/settings') {
    if (method === 'GET') {
      const s = await loadSettings();
      syncPersonaPack(s);
      return sendJson(res, 200, { ...s, apiKey: maskKey(s.apiKey), hasKey: !!s.apiKey });
    }
    if (method === 'PUT' || method === 'POST') {
      const body = await readBody(req) || {};
      // 掩码原样传回来时不要覆盖真实 Key
      if (typeof body.apiKey === 'string' && body.apiKey.includes('…')) delete body.apiKey;
      if (body.apiKey === '' && body.keepKey) delete body.apiKey;
      const s = await saveSettings(body);
      syncPersonaPack(s);
      return sendJson(res, 200, { ...s, apiKey: maskKey(s.apiKey), hasKey: !!s.apiKey });
    }
  }

  if (pathname === '/api/settings/test' && method === 'POST') {
    const body = await readBody(req) || {};
    const s = await loadSettings();
    const key = String(body.apiKey && !String(body.apiKey).includes('…') ? body.apiKey : s.apiKey || '').trim();
    if (!key) return sendJson(res, 400, { error: '没有 API Key' });
    try {
      const data = await listModels({ ...s, apiKey: key, baseUrl: body.baseUrl || s.baseUrl });
      const models = (data.data || []).map(m => m.id).filter(Boolean);
      return sendJson(res, 200, { ok: true, models });
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
  }

  if (pathname === '/api/conversations' && method === 'POST') {
    const body = await readBody(req) || {};
    const conv = newConversation({ title: body.title || '新对话', model: body.model || '' });
    await saveConversation(conv);
    return sendJson(res, 200, { conversation: conv, conversations: await loadIndex() });
  }


  // ---- 批量管理：删除 / 置顶 / 取消置顶（单个失败不影响其它） ----
  if (pathname === '/api/conversations/bulk' && (method === 'POST' || method === 'PUT')) {
    const body = (await readBody(req)) || {};
    const ids = Array.isArray(body.ids) ? body.ids.map(String).filter(Boolean).slice(0, 5000) : [];
    const action = String(body.action || '');
    if (!ids.length) return sendJson(res, 400, { error: '没选会话' });
    if (!['delete', 'pin', 'unpin'].includes(action)) return sendJson(res, 400, { error: 'action 只能是 delete / pin / unpin' });
    const failed = [];
    for (const id of ids) {
      try {
        if (action === 'delete') {
          await deleteConversation(id);
        } else {
          const conv = await loadConversation(id);
          if (!conv) { failed.push({ id, error: '会话不存在' }); continue; }
          conv.pinned = action === 'pin';
          await saveConversation(conv);
        }
      } catch (e) {
        failed.push({ id, error: String(e && e.message || e) });
      }
    }
    return sendJson(res, 200, { ok: true, action, affected: ids.length - failed.length, failed, conversations: await loadIndex() });
  }

  // ---- 批量导出：选中的会话打包成一个 zip（每会话 md + json） ----
  if (pathname === '/api/conversations/export' && method === 'POST') {
    const body = (await readBody(req)) || {};
    const ids = Array.isArray(body.ids) ? body.ids.map(String).filter(Boolean).slice(0, 3000) : [];
    const format = String(body.format || 'both');
    if (!ids.length) return sendJson(res, 400, { error: '没选会话' });
    const entries = [];
    for (const id of ids) {
      const conv = await loadConversation(id);
      if (!conv) continue;
      const base = bulkBaseName(conv.title) + '-' + id;
      if (format !== 'md') entries.push({ name: base + '.json', data: Buffer.from(JSON.stringify(conv, null, 2), 'utf8') });
      if (format !== 'json') entries.push({ name: base + '.md', data: Buffer.from(bulkConvText(conv), 'utf8') });
    }
    if (!entries.length) return sendJson(res, 400, { error: '没选到能导出的会话' });
    const zip = bulkZip(entries);
    const day = new Date().toISOString().slice(0, 10);
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Disposition': 'attachment; filename="conversations-' + day + '.zip"',
      'Content-Length': zip.length,
      'Cache-Control': 'no-store',
    });
    res.end(zip);
    return;
  }

  // ---- 人格插件看板：只读，不碰 matrix.tick / styleHints ----
  if (pathname === '/api/persona/status' && method === 'GET') {
    const settings = await loadSettings();
    const files = ['persona-dims.mjs', 'persona-seed.mjs', 'persona-matrix.mjs', 'persona-presets.mjs',
      'persona-presets.json', 'reply-bubbles.mjs', 'sandbox-wire.mjs'].map((f) => {
      let bytes = 0;
      try { bytes = fs.statSync(path.join(ROOT, f)).size; } catch {}
      return { file: f, ok: bytes > 0, bytes };
    });
    const shadowFile = path.join(DATA, 'sandbox-wire-shadow.jsonl');
    let rows = [];
    try {
      const raw = await fsp.readFile(shadowFile, 'utf8');
      rows = raw.split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    } catch {}
    const last = rows.length ? rows[rows.length - 1] : null;
    const recentHints = [];
    for (let i = rows.length - 1; i >= 0 && recentHints.length < 3; i--) {
      const hs = Array.isArray(rows[i].hints) ? rows[i].hints : [];
      for (let k = hs.length - 1; k >= 0 && recentHints.length < 3; k--) recentHints.push(hs[k]);
    }
    return sendJson(res, 200, {
      on: settings && settings.personaPlugin === true,
      settings: {
        personaPlugin: settings ? settings.personaPlugin === true : false,
        personaHints: settings && Number.isFinite(Number(settings.personaHints)) ? Math.max(0, Math.min(3, Math.floor(Number(settings.personaHints)))) : 2,
        personaBubbles: settings && ['off', 'light', 'normal', 'many'].includes(String(settings.personaBubbles)) ? String(settings.personaBubbles) : 'normal',
        replyStyle: settings && settings.replyStyle,
        selfTune: settings && settings.selfTune,
      },
      files,
      shadow: { file: shadowFile, exists: rows.length > 0, lines: rows.length, recentHints, last: last ? { t: last.t, conv: last.conv, seed: last.seed || null, preset: last.preset || null, matrix: last.matrix || null, hints: Array.isArray(last.hints) ? last.hints : [] } : null },
    });
  }


  // ---- 对话人格：卡库 / 从既往对话读 / 挂到某段对话上 ----
  if (pathname === '/api/persona/cards' && method === 'GET') {
    return sendJson(res, 200, { cards: loadCards(DATA) });
  }
  if (pathname === '/api/persona/cards' && (method === 'POST' || method === 'PUT')) {
    const body = (await readBody(req)) || {};
    const card = sanitizePersona(body.card);
    if (!card) return sendJson(res, 400, { error: '卡是空的' });
    const cards = loadCards(DATA).filter((c) => c.id !== card.id);
    cards.unshift(card);
    const saved = saveCards(DATA, cards.slice(0, 60));
    return sendJson(res, 200, { ok: true, card, cards: saved });
  }
  const mCard = pathname.match(/^\/api\/persona\/cards\/([A-Za-z0-9_-]+)$/);
  if (mCard && method === 'DELETE') {
    const saved = saveCards(DATA, loadCards(DATA).filter((c) => c.id !== mCard[1]));
    return sendJson(res, 200, { ok: true, cards: saved });
  }
  if (pathname === '/api/persona/derive' && method === 'POST') {
    const idx = await loadIndex();
    const list = Array.isArray(idx) ? idx : idx && Array.isArray(idx.conversations) ? idx.conversations : [];
    const convs = [];
    for (const it of list.slice(0, 24)) {
      if (!it || !it.id) continue;
      try {
        const c = await loadConversation(String(it.id));
        if (c && Array.isArray(c.messages) && c.messages.length) convs.push(c);
      } catch {}
    }
    const prof = derivePersona({ convs });
    prof.mood = moodFromObserve(DATA);
    return sendJson(res, 200, prof);
  }
  if (pathname === '/api/conversations/persona' && method === 'GET') {
    const q = new URL(req.url, 'http://127.0.0.1');
    const conv = await loadConversation(String(q.searchParams.get('convId') || ''));
    if (!conv) return sendJson(res, 404, { error: '会话不存在' });
    return sendJson(res, 200, { persona: sanitizePersona(conv.persona) });
  }
  if (pathname === '/api/conversations/persona' && method === 'POST') {
    const body = (await readBody(req)) || {};
    const conv = await loadConversation(String(body.convId || ''));
    if (!conv) return sendJson(res, 404, { error: '会话不存在' });
    conv.persona = sanitizePersona(body.persona);
    await saveConversation(conv);
    return sendJson(res, 200, { ok: true, persona: conv.persona || null, conversation: summarize(conv) });
  }

  const mConv = pathname.match(/^\/api\/conversations\/([A-Za-z0-9_-]+)(?:\/(.*))?$/);
  if (mConv) {
    const id = mConv[1];
    const rest = mConv[2] || '';
    const conv = await loadConversation(id);
    if (!conv) return sendJson(res, 404, { error: '会话不存在' });

    // 大会话别整包甩给前端：一个 9MB 的 JSON，光 JSON.parse 就能把界面冻住几百毫秒。
    // 默认只发尾巴（?tail=N），更早的用下面 /messages 按需取。
    if (!rest && method === 'GET') {
      const q = new URL(req.url, 'http://127.0.0.1');
      const total = conv.messages.length;
      const wantTail = Math.floor(Number(q.searchParams.get('tail')) || 0);
      if (wantTail > 0 && wantTail < total) {
        const tail = Math.max(10, wantTail);
        const from = Math.max(0, total - tail);
        return sendJson(res, 200, {
          conversation: { ...conv, messages: conv.messages.slice(from) },
          totalMessages: total,
          from,
        });
      }
      return sendJson(res, 200, { conversation: conv, totalMessages: total, from: 0 });
    }
    // 往前翻页：拿 [before-count, before) 这一段
    if (rest === 'messages' && method === 'GET') {
      const q = new URL(req.url, 'http://127.0.0.1');
      const total = conv.messages.length;
      const count = Math.min(200, Math.max(1, Math.floor(Number(q.searchParams.get('count')) || 60)));
      const beforeRaw = q.searchParams.get('before');
      const end = beforeRaw === null ? total : Math.max(0, Math.min(total, Math.floor(Number(beforeRaw) || 0)));
      const from = Math.max(0, end - count);
      return sendJson(res, 200, { messages: conv.messages.slice(from, end), from, total });
    }
    if (!rest && method === 'PATCH') {
      const body = await readBody(req) || {};
      if (typeof body.title === 'string') conv.title = body.title.trim().slice(0, 80) || conv.title;
      if (typeof body.pinned === 'boolean') conv.pinned = body.pinned;
      if (typeof body.systemPrompt === 'string') conv.systemPrompt = body.systemPrompt;
      if (typeof body.model === 'string' && body.model) conv.model = body.model;
      // 每个会话自己的说话口径：'' = 跟随设置；native/human/qq/custom 见 buildMessages
      if (typeof body.replyStyle === 'string') {
        const v = body.replyStyle.trim();
        if (['native', 'human', 'qq', 'custom'].includes(v)) conv.replyStyle = v;
        else delete conv.replyStyle;
      }
      // 每个会话跟哪个记忆预设：'' = 跟随全局预设
      if ('ctxPreset' in body) {
        const pid = String(body.ctxPreset || '').trim();
        if (pid && CTX_PRESET_IDS.has(pid)) conv.ctxPreset = pid;
        else delete conv.ctxPreset;
      }
      // 每个会话自己的上下文参数：传 {} 或 null = 全部改回跟随全局
      if ('ctx' in body) {
        const ov = normalizeCtxOverrides(body.ctx);
        if (Object.keys(ov).length) conv.ctx = ov;
        else delete conv.ctx;
      }
      await saveConversation(conv);
      return sendJson(res, 200, { conversation: conv, conversations: await loadIndex() });
    }
    if (!rest && method === 'DELETE') {
      await deleteConversation(id);
      return sendJson(res, 200, { ok: true, conversations: await loadIndex() });
    }

    if (rest === 'export' && method === 'GET') {
      const format = url.searchParams.get('format') || 'md';
      if (format === 'json') {
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(conv.title + '.json')}`,
        });
        return res.end(JSON.stringify({ title: conv.title, messages: conv.messages }, null, 2));
      }
      const md = convToMarkdown(conv);
      res.writeHead(200, {
        'Content-Type': 'text/markdown; charset=utf-8',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(conv.title + '.md')}`,
      });
      return res.end(md);
    }

    const mMsg = rest.match(/^messages\/([A-Za-z0-9_-]+)$/);
    if (mMsg && method === 'DELETE') {
      const mid = mMsg[1];
      const idx = conv.messages.findIndex(m => m.id === mid);
      if (idx < 0) return sendJson(res, 404, { error: '消息不存在' });
      const target = conv.messages[idx];
      const next = conv.messages[idx + 1];
      conv.messages.splice(idx, (target.role === 'user' && next && next.role === 'assistant') ? 2 : 1);
      await saveConversation(conv);
      return sendJson(res, 200, { conversation: conv, conversations: await loadIndex() });
    }

    if (rest === 'fork' && method === 'POST') {
      const body = await readBody(req) || {};
      const upto = conv.messages.findIndex(m => m.id === body.messageId);
      const msgs = (upto >= 0 ? conv.messages.slice(0, upto + 1) : conv.messages).map(m => ({ ...m, id: uid('m') }));
      const fork = newConversation({
        title: conv.title + '（分支）',
        source: '分支自 ' + conv.title,
        model: conv.model,
        systemPrompt: conv.systemPrompt,
        messages: msgs,
      });
      await saveConversation(fork);
      return sendJson(res, 200, { conversation: fork, conversations: await loadIndex() });
    }

    // ---- 上下文与记忆
    if (rest === 'context' && method === 'GET') {
      const settings = ctxSettingsFor(conv, await loadSettings());
      return sendJson(res, 200, await contextStatus(conv, settings));
    }

    if (rest === 'context/compact' && method === 'POST') {
      const settings = ctxSettingsFor(conv, await loadSettings());
      const history = conv.messages.filter(m => m.role === 'user' || m.role === 'assistant');
      if (history.length < 2) return sendJson(res, 400, { error: '消息太少，没什么可压的' });
      const upto = history.length - 1; // 最后一条留原文
      const r = await compactMemory(conv, settings, history, upto, { force: true });
      if (!r.ok) {
        return sendJson(res, 400, {
          error: r.error === 'NO_KEY' ? '本机没有可用的小模型、也没填 API Key，压不了（摘要得模型写）' : r.error,
          code: r.error === 'NO_KEY' ? 'NO_KEY' : 'COMPACT_FAILED',
        });
      }
      return sendJson(res, 200, { ok: true, memory: conv.memory, warnings: r.warnings || [], ...(await contextStatus(conv, settings)) });
    }

    // 记忆整合：把分段记忆按时间权重合并成一段长期记忆（早的段只留关键词，原文还在归档里）
    if (rest === 'context/consolidate' && method === 'POST') {
      const settings = ctxSettingsFor(conv, await loadSettings());
      const history = conv.messages.filter(m => m.role === 'user' || m.role === 'assistant');
      if (!history.length) return sendJson(res, 400, { error: '这个会话还没有消息' });
      if (!conv.memory || !Array.isArray(conv.memory.records) || !conv.memory.records.length) {
        return sendJson(res, 400, { error: '还没有分段记忆：先压一次（自动或手动），再整合', code: 'NO_RECORDS' });
      }
      const before = Number(conv.memory.tokens || 0);
      const curStep = Number(conv.memory.forgetStep || 0);
      const r = await consolidateMemory(conv, settings, history, {
        rawRatio: 0,
        forgetStep: curStep + 1,
        upto: history.length,
      });
      if (!r.ok) {
        return sendJson(res, 400, {
          error: r.error === 'NO_KEY' ? '本机没有可用的小模型、也没填 API Key，整合不了（概括得模型写）' : r.error,
          code: r.error === 'NO_KEY' ? 'NO_KEY' : 'CONSOLIDATE_FAILED',
        });
      }
      return sendJson(res, 200, {
        ok: true,
        skipped: !!r.skipped,
        before,
        after: Number(conv.memory.tokens || 0),
        forgotten: (conv.memory.consolidated && conv.memory.consolidated.forgotten) || [],
        segments: (conv.memory.records || []).length,
        engine: conv.memory.model || '',
        warnings: r.warnings || [],
        ...(await contextStatus(conv, settings)),
      });
    }

    if (rest === 'context/reset' && method === 'POST') {
      delete conv.memory;
      dropCachedIndex(conv.id);
      await saveConversation(conv);
      const settings = ctxSettingsFor(conv, await loadSettings());
      return sendJson(res, 200, { ok: true, ...(await contextStatus(conv, settings)) });
    }

    if (rest === 'context/preview' && method === 'POST') {
      const body = await readBody(req) || {};
      const settings = ctxSettingsFor(conv, await loadSettings());
      const history = conv.messages.filter(m => m.role === 'user' || m.role === 'assistant');
      const q = String(body.query || '').trim()
        || [...history].reverse().find(m => m.role === 'user')?.content
        || '';
      if (!history.length) return sendJson(res, 200, { query: q, hits: [] });
      const halfLife = clampNum(settings.ctxHalfLifeDays, 0.5, 3650, CTX_DEFAULTS.ctxHalfLifeDays);
      const index = getCachedIndex(conv, history);
      const topK = Math.floor(clampNum(body.topK ?? settings.ctxTopK, 1, 20, 5));
      const minScore = clampNum(settings.ctxRagMinScore, 0, 1, CTX_DEFAULTS.ctxRagMinScore);
      const hits = retrieve({
        index,
        query: q,
        topK,
        minScore,
        weightOf: c => decayWeight(messageAgeDays(conv, history[c.to], c.to, history.length), halfLife),
      });
      // 归档里的原文也算命中（压缩掉的旧对话）
      let archiveHits = [];
      if (settings.ctxArchive) {
        try {
          const r = await retrieveArchive(conv, settings, q, {
            topK,
            minScore,
            weightOf: chunk => decayWeight(messageAgeDays(conv, history[chunk.to] || {}, chunk.to, history.length), halfLife),
          });
          archiveHits = r.hits.filter(h => !hits.some(x => x.chunk.from === h.chunk.from && x.chunk.to === h.chunk.to));
        } catch (e) {
          log(`归档预览检索失败：${e.message}`);
        }
      }
      const merged = [
        ...hits.map(h => ({ h, source: 'history' })),
        ...archiveHits.map(h => ({ h, source: 'archive' })),
      ].sort((a, b) => b.h.score - a.h.score).slice(0, topK);
      const archive = await archiveStats(conv.id);
      return sendJson(res, 200, {
        query: q,
        minScore,
        chunks: index.size,
        archiveChunks: archive.chunks,
        archiveEntries: archive.entries,
        embedModel: archive.embedModel,
        hits: merged.map(({ h, source }) => {
          const ageDays = messageAgeDays(conv, history[h.chunk.to] || {}, h.chunk.to, history.length);
          return {
            from: h.chunk.from,
            to: h.chunk.to,
            tokens: h.chunk.tokens,
            score: Math.round(h.score * 1000) / 1000,
            ageDays: Math.round(ageDays * 10) / 10,
            weight: Math.round(decayWeight(ageDays, halfLife) * 1000) / 1000,
            source,
            text: h.chunk.text.slice(0, 600),
          };
        }),
      });
    }

    if (rest === 'context/activate' && method === 'POST') {
      const body = await readBody(req) || {};
      const settings = await loadSettings();
      const history = conv.messages.filter(m => m.role === 'user' || m.role === 'assistant');
      const from = Math.max(0, Math.floor(Number(body.from) || 0));
      const to = Math.min(history.length - 1, Math.floor(Number(body.to ?? body.from) || 0));
      if (to < from) return sendJson(res, 400, { error: '区间不对' });
      const text = await loadRangeText(conv, settings, history, from, to, 6000);
      if (!text) return sendJson(res, 404, { error: '这段原文找不到了（归档里也没有）' });
      return sendJson(res, 200, { ok: true, from, to, chars: text.length, text });
    }

    if (rest === 'archive' && method === 'GET') {
      const idx = await readArchiveIndex(conv.id);
      const stats = await archiveStats(conv.id);
      return sendJson(res, 200, {
        ...stats,
        list: idx.entries.map(e => ({
          from: e.from,
          to: e.to,
          file: e.file,
          messages: e.messages,
          tokens: e.tokens,
          savedAt: e.savedAt,
          engine: e.engine,
          hasVec: !!e.vec,
        })),
      });
    }
  }

  if (pathname === '/api/chat' && method === 'POST') {
    // 按会话排队：同一个会话里的两轮仍然串行（避免消息顺序乱），
    // 但不同会话、以及 QQ 回话不再被一条长回答堵住（以前是一把全局 chat 锁，会卡死）
    const body = await readBody(req);
    if (!body || typeof body !== 'object') return sendJson(res, 400, { error: '缺少请求体' });
    const key = `chat:${body.conversationId || 'new'}`;
    return withLock(key, () => handleChat(req, res, body));
  }

  if (pathname === '/api/import' && method === 'POST') return handleImport(req, res);
  if (pathname === '/api/import/preview' && method === 'POST') return handleImportPreview(req, res);
  if (pathname === '/api/import/zip' && method === 'POST') return handleImportZip(req, res);
  if (pathname === '/api/upload' && method === 'POST') return handleUpload(req, res);
  if (pathname === '/api/media' && method === 'POST') return handleMedia(req, res);
  if (pathname === '/api/asr' && method === 'POST') return handleAsr(req, res);
  if (pathname === '/api/tts' && method === 'POST') return handleTts(req, res);

  const mMedia = pathname.match(/^\/api\/media\/([A-Za-z0-9_-]+)(?:\/([A-Za-z0-9_.-]+))?$/);
  if (mMedia && method === 'GET') {
    if (mMedia[2]) return serveMediaFile(res, mMedia[1], mMedia[2]);
    const meta = await readMediaMeta(mMedia[1]);
    if (!meta) return sendJson(res, 404, { error: '没有这个媒体' });
    return sendJson(res, 200, meta);
  }

  const mUp = pathname.match(/^\/api\/uploads\/([A-Za-z0-9_.-]+)$/);
  if (mUp && method === 'GET') {
    const got = await readUpload(mUp[1]);
    if (!got) return sendText(res, 404, 'Not found');
    const ext = path.extname(got.file).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME_BY_EXT[ext] || 'application/octet-stream', 'Cache-Control': 'private, max-age=86400' });
    return res.end(got.data);
  }

  if (pathname === '/api/search' && method === 'GET') {
    const q = url.searchParams.get('q') || '';
    const limit = Math.min(120, Math.max(1, Number(url.searchParams.get('limit')) || 40));
    const t0 = Date.now();
    try {
      const r = await vectorSearchHits(q, limit);
      if (r.hits.length) {
        return sendJson(res, 200, { hits: r.hits, query: q, engine: 'index', ms: Date.now() - t0, entries: r.entries });
      }
      // 索引里没有命中 → 退回老的全文扫描（比如索引还没建好、或是刚导入的新会话）
      const hits = await searchConversations(q, 60);
      return sendJson(res, 200, { hits, query: q, engine: hits.length ? 'scan' : 'none', ms: Date.now() - t0 });
    } catch (e) {
      const hits = await searchConversations(q, 60);
      return sendJson(res, 200, { hits, query: q, engine: 'scan', error: e.message, ms: Date.now() - t0 });
    }
  }

  if (pathname === '/api/search/status' && method === 'GET') {
    const st = await vectorIndex.status();
    return sendJson(res, 200, { ...st, builtAt: vectorBuiltAt, building: vectorBuilding });
  }

  if (pathname === '/api/search/refresh' && method === 'POST') {
    const r = await vectorRefresh({ force: url.searchParams.get('force') === '1' });
    return sendJson(res, 200, { ok: !!r, ...(r || {}), status: vectorIndex.status() });
  }

  if (pathname === '/api/context/summary-test' && method === 'POST') {
    const settings = await loadSettings();
    const plan = await summarizerPlan(settings);
    if (plan.engine === 'local') {
      const t0 = Date.now();
      try {
        const r = await localChat(settings, {
          model: plan.localModel,
          system: '你是一个摘要器，只输出要点，不要寒暄。',
          user: '把这句话压缩成一条要点：用户希望回答尽量短，代码注释用中文。',
          maxTokens: 120,
        });
        return sendJson(res, 200, { ok: true, engine: 'local', model: r.model, ms: Date.now() - t0, sample: r.text.slice(0, 300) });
      } catch (e) {
        return sendJson(res, 200, { ok: false, engine: 'local', model: plan.localModel, error: e.message });
      }
    }
    return sendJson(res, 200, {
      ok: plan.engine === 'api',
      engine: plan.engine,
      model: plan.engine === 'api' ? 'deepseek-flash' : '',
      error: plan.reason || '',
    });
  }

  if (pathname === '/api/context/model-pull' && method === 'GET') {
    return sendJson(res, 200, pullSnapshot());
  }

  if (pathname === '/api/context/model-pull' && method === 'POST') {
    const settings = await loadSettings();
    return sendJson(res, 200, startModelPull(settings, { reason: '手动拉一个摘要模型' }));
  }

  if (pathname === '/api/local-models' && method === 'GET') {
    const settings = await loadSettings();
    // 进程内推理：直接列 data/models 里的 gguf，不再问 ollama 要 /api/tags
    const llm = await localLlm();
    const list = llm ? llm.listModels() : null;
    const models = (list || []).map(m => ({ name: m.name, size: m.bytes || 0, embed: isEmbedName(m.name) }));
    return sendJson(res, 200, {
      alive: Array.isArray(list),
      dir: modelDirLabel(),
      backend: llm ? (await llm.status().catch(() => ({})))?.kind || '' : '',
      models,
      chat: models.filter(m => !m.embed).map(m => m.name),
      embed: models.filter(m => m.embed).map(m => m.name),
      pick: await pickLocalChatModel(settings),
      embedPick: await pickEmbedModel(settings),
    });
  }

  // 手动/调试用：读一个外链（HTTP → 内嵌内核），返回正文与用了哪一级
  if (pathname === '/api/read-url' && method === 'POST') {
    const body = await readBody(req) || {};
    const target = String(body.url || '').trim();
    if (!/^https?:\/\//i.test(target)) return sendJson(res, 400, { error: '只接受 http(s) 链接' });
    const r = await readLinkUrl(target, { allowBrowser: body.browser !== false });
    return sendJson(res, 200, {
      ok: !!r.ok,
      tier: r.tier,
      url: r.url,
      finalUrl: r.finalUrl || r.url,
      title: r.title || '',
      chars: r.chars || 0,
      ms: r.ms || 0,
      status: r.status || 0,
      error: r.error || '',
      tried: r.tried || [],
      browser: await hasBrowser(),
      text: String(r.text || '').slice(0, 20000),
    });
  }

  // 调试/测试用：只跑一次路由判断，不发请求
  if (pathname === '/api/route/test' && method === 'POST') {
    const body = await readBody(req) || {};
    const settings = await loadSettings();
    const wantHybrid = body.hybrid === true && settings.hybridMode === true;
    const atts = Array.isArray(body.attachments) ? body.attachments : [];
    if (wantHybrid && !atts.length) {
      const hm = normalizeModel(settings.routeHybridModel || 'deepseek-v4-pro');
      const route = {
        kind: 'hybrid',
        model: hm === 'auto' ? 'deepseek-v4-pro' : hm,
        thinking: false,
        reason: '你打开了混合模式：V4.1 Flash 先出大纲，V4 Pro 按大纲写正文',
        draftModel: normalizeModel(settings.routeHybridDraftModel || 'deepseek-flash'),
        forced: true,
      };
      return sendJson(res, 200, {
        autoRoute: settings.autoRoute !== false,
        hybridMode: settings.hybridMode === true,
        forced: true,
        route: { ...route, label: ROUTE_LABELS[route.kind] },
      });
    }
    if (wantHybrid && atts.length) {
      const mediaAtts = atts.some(isMediaAttachment);
      const route = mediaAtts && settings.mediaTwoStage !== false
        ? {
          kind: 'media',
          model: normalizeModel(settings.routeHybridModel || 'deepseek-v4-pro'),
          thinking: false,
          draftModel: normalizeModel(settings.routeHybridDraftModel || 'deepseek-flash'),
          forced: true,
          reason: '你打开了混合模式：V4.1 Flash 先扒要点（转写 + 画面），V4 Pro 按要点写正文',
        }
        : {
          kind: 'vision',
          model: normalizeModel(settings.routeThinkModel || 'deepseek-flash'),
          thinking: false,
          forced: true,
          reason: '混合模式要先出大纲，但附件只有 V4.1 Flash 能看，这条走看附件',
        };
      return sendJson(res, 200, {
        autoRoute: settings.autoRoute !== false,
        hybridMode: settings.hybridMode === true,
        forced: true,
        route: { ...route, label: ROUTE_LABELS[route.kind] },
      });
    }
    if (settings.autoRoute === false) return sendJson(res, 200, { autoRoute: false, hybridMode: settings.hybridMode === true, route: null });
    const route = resolveRoute(settings, {
      text: String(body.text || ''),
      thinking: !!body.thinking,
      attachments: Array.isArray(body.attachments) ? body.attachments : [],
      mode: ['send', 'regenerate', 'edit', 'continue'].includes(body.mode) ? body.mode : 'send',
    });
    return sendJson(res, 200, {
      autoRoute: true,
      hybridMode: settings.hybridMode === true,
      route: { ...route, forced: false, label: ROUTE_LABELS[route.kind] || route.kind },
    });
  }

  if (pathname === '/api/stats' && method === 'GET') return sendJson(res, 200, await stats());

  sendJson(res, 404, { error: '接口不存在' });
}

// ---------------------------------------------------------------- 静态资源

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.map': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
};

async function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC)) return sendText(res, 403, 'Forbidden');
  try {
    const stat = await fsp.stat(file);
    if (!stat.isFile()) throw new Error('not file');
    const ext = path.extname(file).toLowerCase();
    // 本机自用、单进程，静态资源一律 no-cache：以前 .js/.css 给的是 max-age=300，
    // 结果改了前端、重启服务后窗口里跑的还是旧脚本（报的错在磁盘上已经不存在了）。
    // 让浏览器每次都回来问一句，代价是几百 KB 的本地请求，换来「刷新就是最新」。
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'Content-Length': stat.size,
    };
    res.writeHead(200, headers);
    fs.createReadStream(file).pipe(res);
  } catch {
    // SPA 兜底
    try {
      const html = await fsp.readFile(path.join(PUBLIC, 'index.html'));
      res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache' });
      res.end(html);
    } catch {
      sendText(res, 404, 'Not found');
    }
  }
}

// ---------------------------------------------------------------- 启动

function openBrowser(url) {
  try {
    if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    else if (process.platform === 'darwin') spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    else spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
  } catch {}
}

/* ---- 桌面模式：用 Edge/Chrome 的 --app 开一个没有地址栏的独立窗口（不需要装 Electron） ---- */

const APP_BROWSERS = process.platform === 'win32'
  ? [
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    ]
  : [];

function findAppBrowser() {
  const env = process.env.DSAPP_BROWSER;
  if (env && existsSync(env)) return env;
  for (const p of APP_BROWSERS) if (existsSync(p)) return p;
  return '';
}

/** 开一个应用窗口；返回 true 表示成功用到 --app 模式 */
function openAppWindow(url) {
  const exe = findAppBrowser();
  if (!exe) { openBrowser(url); return false; }
  try {
    const args = [
      `--app=${url}`,
      `--user-data-dir=${path.join(DATA, 'app-profile')}`,
      '--start-maximized',
      '--no-first-run', '--no-default-browser-check',
      '--disable-features=Translate,MediaRouter',
    ];
    spawn(exe, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    return true;
  } catch (e) {
    log('打开应用窗口失败，退回浏览器：' + e.message);
    openBrowser(url);
    return false;
  }
}

/* ---- 关机：给启动脚本/第二实例用 ---- */
async function requestShutdown() {
  const prev = await readJsonFile(RUNTIME_FILE, null).catch(() => null);
  if (!prev || !prev.port) { console.log('没有在跑的服务。'); process.exitCode = 1; return; }
  try {
    const r = await fetch(`http://${HOST}:${prev.port}/api/shutdown`, { method: 'POST', signal: AbortSignal.timeout(3000) });
    console.log(r.ok ? `已停止：${prev.url}` : `停止请求返回 ${r.status}`);
    process.exitCode = r.ok ? 0 : 1;
  } catch {
    console.log('服务没在跑（或已经退出了）。');
    try { await fsp.unlink(RUNTIME_FILE); } catch {}
  }
}

async function main() {
  const argv = process.argv;
  if (argv.includes('--stop') || argv.includes('--quit')) return requestShutdown();

  const DESKTOP = argv.includes('--desktop') || argv.includes('--app');

  // 已经有一个在跑？直接打开它，别再起第二个（想再起一个加 --force）
  if (!argv.includes('--force')) {
    const prev = await readJsonFile(RUNTIME_FILE, null).catch(() => null);
    if (prev && prev.port) {
      const alive = await fetch(`http://${HOST}:${prev.port}/api/state`, { signal: AbortSignal.timeout(1000) })
        .then(r => r.ok).catch(() => false);
      if (alive) {
        const running = `http://${HOST}:${prev.port}`;
        log(`已经有一个在跑了：${running}`);
        if (DESKTOP) {
          log('已经帮你打开应用窗口了。');
          openAppWindow(running);
        } else if (argv.includes('--open')) {
          log('已经帮你打开那个窗口了。');
          openBrowser(running);
        }
        process.exitCode = 3; // 给启动脚本一个信号：这次没起新服务，别提示「退出了」
        return;
      }
    }
  }

  await ensureDirs();
  const seeded = seedSkillsFromBundle();
  if (seeded.fresh && seeded.seeded.length) {
    // 全新装置：随包技能默认打开，省得装了白装；有设置文件的（升级）一律尊重用户勾选
    await saveSettings({ enabledSkills: seeded.seeded });
  }
  await autoImportOnFirstRun();

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || HOST}`);
    try {
      if (url.pathname.startsWith('/api/')) {
        await handleApi(req, res, url);
      } else {
        await serveStatic(req, res, url.pathname);
      }
    } catch (e) {
      log('请求出错:', e?.stack || e);
      if (!res.headersSent) sendJson(res, 500, { error: e.message || '服务器内部错误' });
      else sseEnd(res);
    }
  });

  server.on('clientError', (err, socket) => {
    try { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch {}
  });

  // 端口占用就往后找
  let port = BASE_PORT;
  for (let i = 0; i < 30; i++) {
    const ok = await new Promise(resolve => {
      const onError = e => { server.removeListener('listening', onListen); resolve(e.code !== 'EADDRINUSE'); };
      const onListen = () => { server.removeListener('error', onError); resolve(true); };
      server.once('error', onError);
      server.once('listening', onListen);
      server.listen(port, HOST);
    });
    if (ok && server.listening) break;
    port++;
  }

  const address = server.address();
  const actualPort = address.port;
  const url = `http://${HOST}:${actualPort}`;
  await writeJsonFile(RUNTIME_FILE, { url, port: actualPort, pid: process.pid, startedAt: now(), node: process.version });
  log(`DeepSeek API 客户端已启动：${url}`);
  log(`数据目录：${DATA}`);
  // 启动就把热线读一次并报出来：路径错了、条数是 0，这里当场看得见，
  // 而不是等到真出危机时底线里没号码（2026-11-30 之前就是这样一直没人发现）。
  floorNumbers();
  evLog('app', 'info', '客户端起来了', { url, port: actualPort, pid: process.pid, node: process.version }).catch(() => {});

  if (DESKTOP) {
    const ok = openAppWindow(url);
    if (!ok) log('没找到 Edge/Chrome，改成用默认浏览器打开。');
  } else if (argv.includes('--open')) openBrowser(url);

startQQBridge();
startQqEvents();
  startHealLoop(); // 隔离实例的自动纠错（90 秒一轮，设置里 napcatAutoHeal 可关）
  startQrKeeperLoop(); // 码保鲜（60 秒一轮，跟 autoHeal 无关：没登录就把过期的码换新，供人工扫）
  startLearnLoop(); // 群聊自学习：10 分钟抽一轮、跨周自动结算（设置里 learnAuto 可关）
  startEventsLoop(); // 事件提醒：30 秒一轮看有没有快到点的事（设置里 eventsEnabled 可关）
  startDiaryLoop(); // 日程表 + 日志：每 5 分钟看一眼，安静够了才自己写（设置里 diaryEnabled 可关）
startVectorLoop(); // 检索索引：启动 8 秒后后台建一次，之后每 5 分钟增量刷（只重算改过的会话）

  const shutdown = async () => {
    log('正在关闭…');
stopQQBridge();
  stopQqEvents();
    stopLearnLoop();
    stopEventsLoop();
    server.close();
    try { await fsp.unlink(RUNTIME_FILE); } catch {}
    setTimeout(() => process.exit(0), 300).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch(e => {
  console.error('启动失败:', e);
  process.exit(1);
});
