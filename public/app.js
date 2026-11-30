/* DeepSeek API 客户端 —— 前端（对齐官方 App） */
'use strict';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const S = {
  conversations: [],
  settings: {},
  stats: {},
  models: [],
  languages: [],
  conv: null,
  streaming: false,
  abort: null,
  searchHits: null,
  renderCount: 80,
  convTotal: 0,     // 这个会话一共有多少条（本地可能只拉了尾巴）
  convFrom: 0,      // 本地数组第一条在全会话里的下标
  theme: 'auto',
  modalOpen: false,
  attachments: [],     // 待发送的附件
  recorder: null,      // 录音中
  audio: null,         // 正在朗读的音频
  audioMsgId: null,
};

const ICON = {
  copy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 012-2h8"/></svg>',
  regen: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 11-3-6.7"/><path d="M21 4v5h-5"/></svg>',
  edit: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 013 3L7 19l-4 1 1-4z"/></svg>',
  trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/></svg>',
  fork: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="5" r="2"/><circle cx="18" cy="5" r="2"/><circle cx="12" cy="19" r="2"/><path d="M6 7v4a2 2 0 002 2h8a2 2 0 002-2V7"/><path d="M12 13v4"/></svg>',
  pin: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 4h6l-1 6 3 3H7l3-3z"/><path d="M12 13v7"/></svg>',
  dot: '<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg>',
  logo: '<svg viewBox="0 0 32 32" width="18" height="18"><rect width="32" height="32" rx="9" fill="#4d6bfe"/><path d="M10 21V11h3.2c3.2 0 5.3 1.9 5.3 5s-2.1 5-5.3 5H10zm2.6-2.2h.7c1.7 0 2.7-1 2.7-2.8s-1-2.8-2.7-2.8h-.7v5.6z" fill="#fff"/></svg>',
  speaker: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5L6 9H3v6h3l5 4V5z"/><path d="M16 8.5a4.5 4.5 0 010 7"/><path d="M19 6a8 8 0 010 12"/></svg>',
  stopAudio: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>',
  forward: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h13"/><path d="M13 6l6 6-6 6"/></svg>',
  file: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H7a2 2 0 00-2 2v14a2 2 0 002 2h10a2 2 0 002-2V8z"/><path d="M14 3v5h5"/></svg>',
};

/* ------------------------------------------------------------------ 基础工具 */

async function api(pathname, opts = {}) {
  const res = await fetch(pathname, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
    body: opts.body && typeof opts.body !== 'string' ? JSON.stringify(opts.body) : opts.body,
  });
  const type = res.headers.get('content-type') || '';
  const data = type.includes('json') ? await res.json().catch(() => null) : await res.text();
  if (!res.ok) {
    const msg = (data && (data.error || data.message)) || `HTTP ${res.status}`;
    const err = new Error(msg);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

let toastTimer = 0;
function toast(msg, ms = 2400) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), ms);
}

function debounce(fn, ms) {
  let t = 0;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

/* ---------- 保存键：未保存提醒 / 离开拦截 ---------- */
let saveGuard = null;      // 由设置页注册：{ dirty(): boolean, hint(): string }
let saveGuardArmedAt = 0;  // 上一次拦下的时间；4 秒内再点一次就放行

function registerSaveGuard(g) { saveGuard = g; }
function dropSaveGuard(g) { if (!g || saveGuard === g) saveGuard = null; }
function saveGuardDirty() { return !!(saveGuard && saveGuard.dirty()); }

// 返回 true = 可以离开；第一次带未保存改动离开时拦下来并提示，再点一次才放行。
function leaveSavePage() {
  if (!saveGuardDirty()) return true;
  const now = Date.now();
  if (now - saveGuardArmedAt > 4000) {
    saveGuardArmedAt = now;
    toast(saveGuard.hint ? saveGuard.hint() : '有改动还没保存：再点一次这个入口就放弃改动', 3400);
    return false;
  }
  saveGuardArmedAt = 0;
  saveGuard = null;
  return true;
}

window.addEventListener('beforeunload', e => {
  if (!saveGuardDirty()) return;
  e.preventDefault();
  e.returnValue = '';
});

const fmtNum = n => {
  n = Number(n) || 0;
  if (n >= 1e8) return (n / 1e8).toFixed(1) + ' 亿';
  if (n >= 1e4) return (n / 1e4).toFixed(1) + ' 万';
  return n.toLocaleString('zh-CN');
};

function fmtTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function shortAgo(ts) {
  if (!ts) return '';
  const t = typeof ts === 'number' ? ts : Date.parse(ts);
  if (!t) return '';
  const diff = Date.now() - t;
  const day = 86400000;
  if (diff < 60000) return '刚刚';
  if (diff < 3600000) return Math.max(1, Math.round(diff / 60000)) + ' 分钟前';
  if (diff < day) return fmtTime(ts);
  if (diff < 2 * day) return '昨天';
  if (diff < 7 * day) return Math.floor(diff / day) + ' 天前';
  const d = new Date(t);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function fmtSize(n) {
  n = Number(n) || 0;
  if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
  if (n >= 1024) return Math.round(n / 1024) + ' KB';
  return n + ' B';
}

function groupLabel(ts) {
  if (!ts) return '更早';
  const now = new Date();
  const d = new Date(ts);
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const t = d.getTime();
  if (t >= startOfToday) return '今天';
  if (t >= startOfToday - 864e5) return '昨天';
  if (t >= startOfToday - 7 * 864e5) return '最近 7 天';
  if (t >= startOfToday - 30 * 864e5) return '最近 30 天';
  return '更早';
}

const esc = MD.escapeHtml;

function hostOf(url) {
  try { return new URL(url).host.replace(/^www\./, ''); } catch { return String(url || ''); }
}

/* ------------------------------------------------------------------ 主题 */

function applyTheme(theme) {
  S.theme = theme || 'auto';
  const dark = S.theme === 'dark' || (S.theme === 'auto' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  $('#hljsDark').disabled = !dark;
  $('#hljsLight').disabled = dark;
  localStorage.setItem('dsapp-theme', S.theme);
  document.querySelector('meta[name=color-scheme]')?.setAttribute('content', dark ? 'dark' : 'light');
}

/* ------------------------------------------------------------------ 侧栏 */

function renderSidebar() {
  const list = $('#convList');
  const bulkMode = S.bulk;
  if (bulkMode && bulkMode.on) {
    const src = String(bulkMode.source || '');
    const items = S.conversations.filter((c) => {
      const s = String(c.source || 'local');
      if (!src) return true;
      if (src === 'qq') return s === 'qq';
      if (src === 'import') return s.startsWith('import');
      return s !== 'qq' && !s.startsWith('import');
    });
    if (!items.length) {
      list.innerHTML = '<div class="side-empty">这个来源下没有会话</div>';
      return;
    }
    list.innerHTML = items.map((c) => {
      const on = bulkMode.sel.has(c.id);
      return '<div class="conv-item bulk' + (on ? ' picked' : '') + '" data-id="' + esc(c.id) + '">'
        + '<input type="checkbox" class="bulk-ck" data-id="' + esc(c.id) + '"' + (on ? ' checked' : '') + '>'
        + '<span class="t"><span class="t-title">' + esc(c.title || '未命名') + '</span>'
        + '<span class="t-time">' + esc((c.source === 'qq' ? 'QQ' : String(c.source || '本地').startsWith('import') ? '导入' : '本地') + ' · ' + (c.messageCount || 0) + ' 条') + '</span></span></div>';
    }).join('');
    return;
  }
  if (S.searchHits) return renderHits();
  if (!S.conversations.length) {
    list.innerHTML = '<div class="side-empty">还没有对话<br>点上面「新建对话」，或把导出的压缩包直接拖进窗口</div>';
    return;
  }
  const groups = new Map();
  for (const c of S.conversations) {
    const label = groupLabel(c.updatedAt);
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(c);
  }
  const order = ['今天', '昨天', '最近 7 天', '最近 30 天', '更早'];
  let html = '';
  for (const label of order) {
    const items = groups.get(label);
    if (!items || !items.length) continue;
    html += `<div class="side-label">${label}</div>`;
    for (const c of items) html += convItemHTML(c);
  }
  list.innerHTML = html;
}

function convItemHTML(c) {
  const active = S.conv && S.conv.id === c.id;
  return `<div class="conv-item${active ? ' active' : ''}" data-id="${c.id}" title="${esc(c.title)}">
    <div class="t">${c.pinned ? `<span class="pin">${ICON.pin}</span>` : ''}<span class="t-title">${esc(c.title || '新对话')}</span><span class="t-time">${shortAgo(c.updatedAt)}</span></div>
    <div class="p">${esc(c.preview || '')}</div>
    <div class="item-actions" data-item-menu>
      <button class="mini" data-menu="${c.id}" title="更多（调这个会话 / 人格 / 置顶 / 导出 / 删除）">${ICON.dot}</button>
    </div>
  </div>`;
}

function renderHits() {
  const list = $('#convList');
  const hits = S.searchHits || [];
  if (!hits.length) {
    list.innerHTML = '<div class="side-empty">没找到匹配的内容</div>';
    return;
  }
  const q = esc($('#searchInput').value.trim());
  const items = hits.map(h => {
    let snippet = esc(h.snippet);
    if (q) snippet = snippet.replace(new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), m => `<mark>${m}</mark>`);
    return `<div class="hit" data-conv="${h.conversationId}" data-msg="${h.messageId}">
      <div class="ht">${esc(h.title)}</div>
      <div class="hs">${h.role === 'user' ? '你：' : 'DeepSeek：'}${snippet}</div>
    </div>`;
  }).join('');
  list.innerHTML = `<div class="side-label">搜索到 ${hits.length} 条</div><div class="hit-list">${items}</div>`;
}

function setActiveSidebar() {
  $$('.conv-item').forEach(el => el.classList.toggle('active', !!S.conv && el.dataset.id === S.conv.id));
}

/* ------------------------------------------------------------------ 会话 */

async function refreshState() {
  const state = await api('/api/state');
  S.conversations = state.conversations;
  S.settings = state.settings;
  S.stats = state.stats;
  S.models = state.models || S.models;
  S.languages = state.languages || S.languages;
  if (!S.models.length) S.models = [{ id: 'deepseek-flash', label: 'DeepSeek V4.1 Flash' }];
  updateKeyState();
}

async function openConversation(id, opts = {}) {
  if (!id) return;
  if (S.streaming) stopGeneration(true);
  try {
    // 大会话只拉尾巴：整包 9MB 的 JSON 光是 parse 就会把界面冻住
    const data = await api('/api/conversations/' + id + (opts.full ? '' : '?tail=80'));
    S.conv = data.conversation;
    S.convTotal = typeof data.totalMessages === 'number' ? data.totalMessages : S.conv.messages.length;
    S.convFrom = typeof data.from === 'number' ? data.from : 0;
    S.renderCount = opts.full ? Math.max(80, S.conv.messages.length) : 80;
    if (!location.hash.endsWith('/' + id)) history.replaceState(null, '', '#c/' + id);
    renderMessages();
    setActiveSidebar();
    updateTopbar();
    syncComposerMode();
    closeSidebar();
    if (opts.scrollTo) {
      requestAnimationFrame(() => scrollToMessage(opts.scrollTo));
    } else if (!opts.keepScroll) {
      scrollToBottom(true);
    }
    refreshCtxBadge();
  } catch (e) {
    toast('打开会话失败：' + e.message);
  }
}

async function newConversation() {
  if (S.streaming) stopGeneration(true);
  const data = await api('/api/conversations', { method: 'POST', body: { title: '新对话', model: S.settings.model } });
  if (S.pendingPersona && data && data.conversation && data.conversation.id) {
    try { await api('/api/conversations/persona', { method: 'POST', body: { convId: data.conversation.id, persona: S.pendingPersona } }); } catch {}
    S.pendingPersona = null;
  }
  S.conversations = data.conversations;
  renderSidebar();
  S.conv = data.conversation;
  S.convTotal = S.conv.messages.length;
  S.convFrom = 0;
  S.renderCount = 80;
  history.replaceState(null, '', '#c/' + S.conv.id);
  renderMessages();
  updateTopbar();
  syncComposerMode();
  closeSidebar();
  refreshCtxBadge();
  $('#input').focus();
}

function showWelcome() {
  S.conv = null;
  history.replaceState(null, '', location.pathname);
  $('#messages').innerHTML = '';
  const w = $('#welcome');
  w.classList.remove('hidden');
  $('#convTitle').textContent = '新对话';
  $('#convMeta').textContent = '';
  updateTopbar();
  syncComposerMode();
  updateKeyState();
  setActiveSidebar();
  $('#ctxBadge')?.classList.add('hidden');
}

/* ------------------------------------------------------------------ 引用角标 */

const CITE_MARK = /\u0006(\d+)\u0007/g;

/** 把 annotations 按 Unicode 码点插成标记，返回 {text, cites} */
function withCitations(m) {
  const text = String(m.content || '');
  const anns = Array.isArray(m.annotations) ? m.annotations : [];
  const cites = [];
  if (!anns.length) return { text, cites };
  const cps = Array.from(text);
  const inserts = [];
  anns.forEach((a, i) => {
    const c = a && a.url_citation;
    cites[i + 1] = c || null;
    const at = c && Number(c.end_index);
    if (Number.isFinite(at) && at >= 0 && at <= cps.length) inserts.push({ n: i + 1, at });
  });
  inserts.sort((a, b) => b.at - a.at);
  for (const ins of inserts) cps.splice(ins.at, 0, `\u0006${ins.n}\u0007`);
  return { text: cps.join(''), cites };
}

function renderMarkdown(m) {
  const { text, cites } = withCitations(m);
  let html = MD.render(text);
  if (cites.length) {
    html = html.replace(CITE_MARK, (_, n) => {
      const c = cites[Number(n)];
      if (!c || !c.url) return '';
      return `<sup class="cite"><a href="${esc(c.url)}" target="_blank" rel="noopener" title="${esc(c.title || c.url)}">${n}</a></sup>`;
    });
  } else {
    html = html.replace(CITE_MARK, '');
  }
  return html;
}

/* ------------------------------------------------------------------ 联网工具过程 */

function toolCallsOf(m) {
  const out = [];
  for (const step of m.serverToolCalls || []) {
    for (const call of step.calls || []) out.push(call);
  }
  return out;
}

function kindLabel(call) {
  const kind = String(call.kind || '');
  if (kind === 'deep_search') return '深度搜索';
  if (kind === 'read_link') return '阅读链接';
  if (kind === 'image_search' || kind === 'deep_image_search') return '搜图';
  if (kind === 'search') return '搜索';
  if (call.type === 'deepseek_read_url') return '阅读链接';
  if (call.type === 'deepseek_web_search') return '搜索';
  return '联网';
}

function actionText(call) {
  const a = call.action || {};
  if (a.queries && a.queries.length) return a.queries.join(' · ');
  if (a.pattern) return `${a.pattern}（在 ${hostOf(a.url)} 里找）`;
  if (a.url) return a.url;
  return '';
}

function toolRowsHTML(calls) {
  return calls.map(call => {
    const a = call.action || {};
    const queries = Array.isArray(a.queries) ? a.queries : [];
    const srcs = (call.sources || []).slice(0, 8);
    const failed = call.status === 'failed';
    let inner = '';
    if (queries.length) inner += `<div class="tc-q">${queries.map(q => `<span>${esc(q)}</span>`).join('')}</div>`;
    if (a.url) inner += `<div class="tc-url">${esc(a.url)}</div>`;
    if (srcs.length) {
      inner += '<div class="tc-src">' + srcs.map(s => `
        <a href="${esc(s.url || '#')}" target="_blank" rel="noopener">
          <span class="tc-site">${esc(s.site_name || hostOf(s.url))}</span>
          <span class="tc-title">${esc(s.title || s.url || '')}</span>
        </a>`).join('') + '</div>';
    }
    return `<div class="tc-row${failed ? ' tc-fail' : ''}">
      <span class="tc-kind">${failed ? '失败' : kindLabel(call)}</span>
      <div class="tc-body">${inner || esc(actionText(call))}</div>
    </div>`;
  }).join('');
}

function toolCardHTML(m) {
  const calls = toolCallsOf(m);
  if (!calls.length) return '';
  const pages = calls.filter(c => c.action && c.action.url).length;
  const searches = calls.filter(c => c.action && c.action.queries).length;
  const summary = [searches ? `搜索 ${searches} 次` : '', pages ? `打开 ${pages} 个页面` : ''].filter(Boolean).join(' · ') || `${calls.length} 个联网步骤`;
  const srcs = collectSources(m);
  return `<details class="tool-card">
    <summary>${ICON.lantern || '🌐'} ${esc(summary)}</summary>
    <div class="tc-list">${toolRowsHTML(calls)}</div>
    ${srcs.length ? `<div class="tc-foot">参考来源：${srcs.slice(0, 10).map((s, i) => `<a href="${esc(s.url)}" target="_blank" rel="noopener">[${i + 1}] ${esc(s.title || hostOf(s.url))}</a>`).join('')}</div>` : ''}
  </details>`;
}

function collectSources(m) {
  const out = [];
  const seen = new Set();
  for (const c of toolCallsOf(m)) {
    for (const s of c.sources || []) {
      if (!s || !s.url || seen.has(s.url)) continue;
      seen.add(s.url);
      out.push(s);
    }
  }
  return out;
}

/* ------------------------------------------------------------------ 附件 */

/* 视频 / 音频：按扩展名认类别 */
const MEDIA_VIDEO_EXT = ['mp4', 'mov', 'webm', 'mkv', 'avi', 'm4v'];
const MEDIA_AUDIO_EXT = ['mp3', 'm4a', 'wav', 'ogg', 'flac', 'aac', 'opus'];

function fileExt(name) {
  const m = /\.([A-Za-z0-9]+)$/.exec(String(name || ''));
  return m ? m[1].toLowerCase() : '';
}

function isMediaFile(name) {
  const ext = fileExt(name);
  if (MEDIA_VIDEO_EXT.includes(ext)) return 'video';
  if (MEDIA_AUDIO_EXT.includes(ext)) return 'audio';
  return '';
}

/* file.type 为空时按扩展名给一个兜底 MIME */
function mediaMimeOf(name, kind) {
  const map = {
    mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm',
    mkv: 'video/x-matroska', avi: 'video/x-msvideo',
    mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', ogg: 'audio/ogg',
    flac: 'audio/flac', aac: 'audio/aac', opus: 'audio/opus',
  };
  return map[fileExt(name)] || (kind === 'audio' ? 'audio/mpeg' : 'video/mp4');
}

/* 秒 → 2:13（超过 1 小时用 1:02:13） */
function fmtDuration(sec) {
  const total = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return (h ? `${h}:${String(m).padStart(2, '0')}` : String(m)) + ':' + String(s).padStart(2, '0');
}

/* 秒 → 00:12（转写时间戳用，补零） */
function fmtClock(sec) {
  const total = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return (h ? `${h}:` : '') + String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
}

function mediaTranscriptChars(a) {
  const text = String(a.text || '').trim();
  if (text) return text.length;
  const segs = Array.isArray(a.transcript) ? a.transcript : [];
  return segs.map(s => String((s && s.text) || '').trim()).join('').length;
}

/* 附件条里的媒体元信息：· 2:13 · 转写 480 字 · 6 帧 */
function mediaChipMeta(a) {
  const bits = [];
  if (Number(a.duration) > 0) bits.push(fmtDuration(a.duration));
  const chars = mediaTranscriptChars(a);
  if (chars) bits.push(`转写 ${chars} 字`);
  const frames = a.kind !== 'audio' && Array.isArray(a.frames) ? a.frames.length : 0;
  if (frames) bits.push(`${frames} 帧`);
  return bits.length ? '· ' + bits.join(' · ') : '';
}

/* 发送后消息里的媒体块：缩略帧 + 可折叠转写 */
function mediaBlockHTML(a) {
  const kind = a.kind === 'audio' ? 'audio' : 'video';
  const emoji = kind === 'video' ? '🎬' : '🎵';
  const segs = (Array.isArray(a.transcript) ? a.transcript : []).filter(s => s && String(s.text || '').trim());
  const chars = mediaTranscriptChars(a);
  const frames = kind === 'video' && Array.isArray(a.frames) ? a.frames.filter(f => f && f.url) : [];
  const dur = Number(a.duration) > 0 ? fmtDuration(a.duration) : '';
  const title = `<div class="media-title"><span class="media-emoji">${emoji}</span><span class="att-name">${esc(a.name || (kind === 'video' ? '视频' : '音频'))}</span>${dur ? `<span class="att-tag">${esc(dur)}</span>` : ''}</div>`;
  const framesHTML = frames.length
    ? `<div class="media-frames">${frames.map(f => {
        const t = f.time != null && isFinite(Number(f.time)) ? fmtClock(f.time) : '';
        return `<a class="media-frame" href="${esc(f.url)}" target="_blank" rel="noopener"${t ? ` title="${esc(t)}"` : ''}><img src="${esc(f.url)}" alt="${esc(t)}" loading="lazy"></a>`;
      }).join('')}</div>`
    : '';
  let transcriptHTML = '';
  if (chars) {
    const body = segs.length
      ? segs.map(s => `<div class="media-seg"><span class="media-t">[${esc(fmtClock(s.start))}]</span><span class="media-seg-text">${esc(String(s.text || '').trim())}</span></div>`).join('')
      : `<div class="media-seg"><span class="media-seg-text">${esc(String(a.text || '').trim())}</span></div>`;
    transcriptHTML = `<details class="media-transcript"><summary>转写文字 · ${chars} 字</summary><div class="media-segs">${body}</div></details>`;
  }
  return `<div class="media-block">${title}${framesHTML}${transcriptHTML}</div>`;
}

/* 媒体上传：字节直传 /api/media，解析中可被 × 取消 */
async function uploadMedia(file, entry) {
  const kind = entry.kind;
  const ctl = new AbortController();
  entry.abort = ctl;
  try {
    const res = await fetch('/api/media', {
      method: 'POST',
      headers: {
        'Content-Type': file.type || mediaMimeOf(file.name, kind),
        'x-filename': encodeURIComponent(file.name),
      },
      body: file,
      signal: ctl.signal,
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const err = new Error((data && data.error) || `HTTP ${res.status}`);
      err.code = data && data.code;
      throw err;
    }
    Object.assign(entry, data, { uploading: false, abort: null, kind: data.kind || kind, name: data.name || file.name });
    if (Array.isArray(data.warnings) && data.warnings.length) toast(data.warnings.join('；'), 6000);
    else toast(`已解析 ${file.name}`, 1500);
  } catch (e) {
    entry.abort = null;
    S.attachments = S.attachments.filter(a => a !== entry);
    if (e.name !== 'AbortError') toast('媒体处理失败：' + e.message, 6000);
  }
  renderAttachBar();
  applySendState();
}

function attachmentsHTML(m) {
  const list = m.attachments || [];
  if (!list.length) return '';
  // 视频 / 音频：整块（缩略帧 + 转写）单独成段，不跟图片/文档挤在 .att-list 的横向行里
  const media = list.filter(a => a.kind === 'video' || a.kind === 'audio');
  const rest = list.filter(a => a.kind !== 'video' && a.kind !== 'audio');
  const mediaHTML = media.map(a => mediaBlockHTML(a)).join('');
  const items = rest.map(a => {
    // 老消息里可能只有 uploadId 没有 url（以前没存），一样要能显示出来
    const src = a.url || (a.uploadId ? `/api/uploads/${a.uploadId}` : '');
    if (a.kind === 'image' && src) {
      return `<a class="att-img" href="${esc(src)}" target="_blank" rel="noopener"><img src="${esc(src)}" alt="${esc(a.name || '')}" loading="lazy"></a>`;
    }
    return `<span class="att-file">${ICON.file}<span class="att-name">${esc(a.name || a.uploadId || '文件')}</span>${a.fileId ? '<span class="att-tag">已解析</span>' : ''}</span>`;
  }).join('');
  return mediaHTML + (items ? `<div class="att-list">${items}</div>` : '');
}

function renderAttachBar() {
  const bar = $('#attachBar');
  if (!S.attachments.length) { bar.classList.add('hidden'); bar.innerHTML = ''; return; }
  bar.classList.remove('hidden');
  bar.innerHTML = S.attachments.map((a, i) => {
    const media = a.kind === 'video' || a.kind === 'audio';
    const icon = media
      ? `<span class="att-chip-emoji">${a.kind === 'video' ? '🎬' : '🎵'}</span>`
      : (a.kind === 'image' && a.url ? `<img src="${esc(a.url)}" alt="">` : ICON.file);
    const meta = media && !a.uploading ? mediaChipMeta(a) : '';
    const tail = a.uploading
      ? `<span class="att-chip-size">${media ? '转写中…' : '上传中…'}</span>`
      : (meta ? `<span class="att-chip-meta">${esc(meta)}</span>` : `<span class="att-chip-size">${fmtSize(a.size)}</span>`);
    return `
    <span class="att-chip${a.uploading ? ' uploading' : ''}${media ? ' att-chip-media' : ''}">
      ${icon}
      <span class="att-chip-name">${esc(a.name || '')}</span>
      ${tail}
      <button class="att-del" data-att="${i}" title="移除">×</button>
    </span>`;
  }).join('');
}

async function addAttachment(file) {
  const isImage = /^image\//.test(file.type || '') || /\.(jpe?g|png|gif|webp)$/i.test(file.name);
  const mediaKind = isMediaFile(file.name);
  const entry = { name: file.name, mime: file.type || '', size: file.size, kind: mediaKind || (isImage ? 'image' : 'file'), uploading: true };
  S.attachments.push(entry);
  renderAttachBar();
  if (mediaKind) { applySendState(); return uploadMedia(file, entry); }
  try {
    const res = await fetch('/api/upload', {
      method: 'POST',
      headers: { 'Content-Type': file.type || 'application/octet-stream', 'x-filename': encodeURIComponent(file.name) },
      body: file,
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new Error((data && data.error) || `HTTP ${res.status}`);
    Object.assign(entry, data, { uploading: false });
    toast(`已添加 ${file.name}`, 1400);
  } catch (e) {
    S.attachments = S.attachments.filter(a => a !== entry);
    toast('附件处理失败：' + e.message, 6000);
  }
  renderAttachBar();
  applySendState();
}

/* ------------------------------------------------------------------ 消息渲染 */

function assistantActionsHTML(isLast) {
  return [
    `<button class="act" data-act="copy" title="复制">${ICON.copy}<span>复制</span></button>`,
    `<button class="act act-speak" data-act="speak" title="朗读这条回答">${ICON.speaker}<span>朗读</span></button>`,
    `<button class="act act-regen" data-act="regenerate" title="重新生成"${isLast ? '' : ' hidden'}>${ICON.regen}<span>重新生成</span></button>`,
    `<button class="act act-continue" data-act="continue" title="接着往下写"${isLast ? '' : ' hidden'}>${ICON.forward}<span>继续</span></button>`,
    `<button class="act" data-act="fork" title="从这个位置开一个分支">${ICON.fork}<span>分支</span></button>`,
    `<button class="act" data-act="delete" title="删除这条回复">${ICON.trash}<span>删除</span></button>`,
  ].join('');
}

function userActionsHTML() {
  return [
    `<button class="act" data-act="copy" title="复制">${ICON.copy}</button>`,
    `<button class="act" data-act="edit" title="编辑并重新发送">${ICON.edit}</button>`,
    `<button class="act" data-act="delete" title="删除">${ICON.trash}</button>`,
  ].join('');
}

function usageHTML(m) {
  const u = m.usage;
  const parts = [];
  if (u) {
    if (u.prompt_tokens) parts.push(`↑${fmtNum(u.prompt_tokens)}`);
    if (u.completion_tokens) parts.push(`↓${fmtNum(u.completion_tokens)}`);
  }
  if (m.durationMs) parts.push(`${(m.durationMs / 1000).toFixed(1)}s`);
  const t = toolCallsOf(m).length;
  if (t) parts.push(`联网 ${t} 步`);
  if (m.model) parts.push(modelLabel(m.model));
  return parts.length ? `<span class="msg-time">${parts.join(' · ')}</span>` : '';
}

/**
 * QQ 会话里的用户消息被服务端包了两层：抬头「【来自 QQ 上的对方（uid），时间】」和
 * 尾巴上的手机打字口径。存着是对的（模型要读），但气泡里没必要显示 →
 * 抬头折成一行小字，口径直接不显示。
 */
function splitQqWrap(text) {
  const raw = String(text || '');
  const body = raw.replace(/\n*【这条回在手机上】[^\n]*/g, '').replace(/\s+$/, '');
  const hit = body.match(/^【来自 QQ 上的对方（([^）]*)），([^】]*)】\n*/);
  if (!hit) return { meta: '', body };
  return { meta: `${hit[1].trim()} · ${hit[2].trim()}`, body: body.slice(hit[0].length) };
}

function messageEl(m) {
  const el = document.createElement('div');
  el.className = 'msg ' + m.role;
  el.dataset.id = m.id;

  if (m.role === 'user') {
    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    bubble.insertAdjacentHTML('beforeend', attachmentsHTML(m));
    const { meta: qqMeta, body: shown } = splitQqWrap(m.content);
    if (qqMeta) {
      const from = document.createElement('div');
      from.className = 'qq-from';
      from.textContent = 'QQ · ' + qqMeta;
      bubble.appendChild(from);
    }
    const md = document.createElement('div');
    md.className = 'md';
    md.innerHTML = MD.render(shown);
    bubble.appendChild(md);
    const actions = document.createElement('div');
    actions.className = 'msg-actions';
    actions.innerHTML = userActionsHTML() + `<span class="msg-time">${fmtTime(m.createdAt)}</span>`;
    bubble.appendChild(actions);
    el.appendChild(bubble);
    return el;
  }

  const avatar = document.createElement('div');
  avatar.className = 'avatar';
  avatar.innerHTML = ICON.logo;
  el.appendChild(avatar);

  const body = document.createElement('div');
  body.className = 'body';

  if (m.route) {
    const tag = document.createElement('div');
    tag.className = 'route-tag';
    const draftWord = m.route.kind === 'media' ? 'Flash 要点' : 'Flash 大纲';
    const d = m.route.draft ? ` · ${draftWord} ${m.route.draft.chars} 字` : '';
    tag.textContent = `自动路由 · ${routeKindLabel(m.route.kind)} · ${modelLabel(m.model || m.route.model)}${d}`;
    body.appendChild(tag);
  }
  if (m.tune && m.tune.temperature !== undefined) {
    const tune = document.createElement('div');
    tune.className = 'tune-tag';
    tune.textContent = `自适应 · 温度 ${fmtTemp(m.tune.temperature)}${m.tune.label ? ' · ' + m.tune.label : ''}`;
    tune.title = `这一轮按对话状态临时调了温度（原 ${fmtTemp(m.tune.base)} → ${fmtTemp(m.tune.temperature)}）`;
    body.appendChild(tune);
  }

  if (m.reasoning) {
    const det = document.createElement('details');
    det.className = 'reason';
    const secs = m.durationMs ? Math.max(1, Math.round(m.durationMs / 1000)) : 0;
    const effort = m.thinking && m.thinking.effort ? ` · ${effortLabel(m.thinking.effort)}` : '';
    det.innerHTML = `<summary>已深度思考${secs ? `（用时 ${secs} 秒${effort}）` : effort}</summary>
      <div class="reason-body"><div class="md">${MD.render(m.reasoning)}</div></div>`;
    body.appendChild(det);
  }

  const callsHTML = toolCardHTML(m);
  if (callsHTML) body.insertAdjacentHTML('beforeend', callsHTML);

  const md = document.createElement('div');
  md.className = 'md';
  md.innerHTML = renderMarkdown(m);
  body.appendChild(md);

  if (m.finishReason === 'content_filter') {
    body.insertAdjacentHTML('beforeend', '<div class="notice warn">这条回答被内容安全审核拦下了。</div>');
  }

  const actions = document.createElement('div');
  actions.className = 'msg-actions';
  actions.innerHTML = assistantActionsHTML(true) + usageHTML(m);
  body.appendChild(actions);
  el.appendChild(body);
  return el;
}

function renderMessages() {
  if (!S.conv) return;
  const total = S.conv.messages.length;
  const from = Math.max(0, total - S.renderCount);
  const moreBefore = (S.convFrom || 0) > 0;
  const wrap = $('#messages');
  const scroller = $('#scroller');
  const prevHeight = scroller.scrollHeight;
  const prevTop = scroller.scrollTop;

  const w = $('#welcome');
  if (total === 0) w.classList.remove('hidden');
  else w.classList.add('hidden');
  const frag = document.createDocumentFragment();
  if (from > 0 || moreBefore) {
    const btn = document.createElement('button');
    btn.className = 'load-more';
    const meTotal = S.convTotal || total + (S.convFrom || 0);
    btn.textContent = `载入更早的 ${Math.min(moreBefore ? (S.convFrom || 0) : from, 60)} 条（共 ${meTotal} 条）`;
    btn.addEventListener('click', () => {
      const anchor = { h: scroller.scrollHeight, t: scroller.scrollTop };
      const done = () => { renderMessages(); scroller.scrollTop = anchor.t + (scroller.scrollHeight - anchor.h); };
      if (moreBefore) loadEarlier().then(done);
      else { S.renderCount += 60; done(); }
    });
    frag.appendChild(btn);
  }
  for (let i = from; i < total; i++) frag.appendChild(messageEl(S.conv.messages[i]));
  wrap.innerHTML = '';
  wrap.appendChild(frag);
  markLastActions();

  if (from === 0 && S.renderCount <= 80 && prevTop === 0) scrollToBottom(true);
  else scroller.scrollTop = prevTop;
  updateTopbar();
}

/** 尾巴对齐：别的通道（QQ / 另一个窗口）往这个会话里塞了新消息，页面上得自己长出来。
 *  只问「一共几条」，真变多了才拉那一小段；不在前台 / 正在流式 / 没有会话都不问。 */
let tailBusy = false;
async function syncTail() {
  if (tailBusy || !S.conv || S.streaming) return;
  if (document.visibilityState !== 'visible') return;
  tailBusy = true;
  try {
    const probe = await api(`/api/conversations/${S.conv.id}/messages?count=1`);
    const total = Number(probe.total) || 0;
    const local = S.convTotal || S.conv.messages.length;
    if (total <= local) return;
    const want = Math.min(60, total - local);
    const data = await api(`/api/conversations/${S.conv.id}/messages?count=${want}`);
    const got = (data.messages || []).filter(m => m && m.id && !S.conv.messages.some(x => x.id === m.id));
    if (!got.length) { S.convTotal = total; return; }
    const stick = nearBottom();
    S.conv.messages.push(...got);
    S.convTotal = total;
    renderMessages();
    if (stick) scrollToBottom(true);
  } catch { /* 同步失败不打扰 */ }
  finally { tailBusy = false; }
}

/** 往前翻一页：找服务端把 [convFrom-60, convFrom) 拿下来，接在本地数组前面 */
async function loadEarlier() {
  if (!S.conv || !(S.convFrom > 0)) return;
  const count = Math.min(60, S.convFrom);
  try {
    const data = await api(`/api/conversations/${S.conv.id}/messages?before=${S.convFrom}&count=${count}`);
    const got = data.messages || [];
    if (!got.length) { S.convFrom = 0; return; }
    S.conv.messages = got.concat(S.conv.messages);
    S.convFrom = typeof data.from === 'number' ? data.from : Math.max(0, S.convFrom - got.length);
    S.renderCount += got.length;
  } catch (e) {
    toast('载入更早的消息失败：' + e.message);
    S.convFrom = 0;
  }
}

function markLastActions() {
  const msgs = $$('.msg.assistant', $('#messages'));
  msgs.forEach((el, i) => {
    const last = i === msgs.length - 1;
    const regen = el.querySelector('.act-regen');
    const cont = el.querySelector('.act-continue');
    if (regen) regen.hidden = !last;
    if (cont) cont.hidden = !last;
  });
}

function scrollToBottom(force) {
  const scroller = $('#scroller');
  if (!force && !nearBottom()) return;
  scroller.scrollTop = scroller.scrollHeight;
}

function nearBottom() {
  const scroller = $('#scroller');
  return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 140;
}

function scrollToMessage(id) {
  const el = $(`.msg[data-id="${id}"]`);
  if (!el) { toast('这条消息在更早的位置，先点「载入更早的」'); return; }
  el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  el.classList.add('flash');
  setTimeout(() => el.classList.remove('flash'), 1800);
}

/* ------------------------------------------------------------------ 顶栏 / 输入区状态 */

function updateTopbar() {
  const title = $('#convTitle');
  const meta = $('#convMeta');
  if (!S.conv) {
    title.textContent = '新对话';
    meta.textContent = '';
    return;
  }
  title.textContent = S.conv.title || '新对话';
  const n = S.convTotal || S.conv.messages.length;
  meta.textContent = n ? `${n} 条消息` : '';
}

function currentModel() {
  return (S.conv && S.conv.model) || S.settings.model || 'deepseek-flash';
}

function voiceLabel(v) {
  return ({ native: '原生', human: '活人感', qq: 'QQ 熟人', custom: '只用自定义提示' })[v] || '活人感';
}

function modelLabel(id) {
  if (id === 'auto') return '自动';
  const m = S.models.find(x => x.id === id);
  return m ? m.label.replace(/^DeepSeek\s*/, '') : String(id || '');
}

function effortLabel(e) {
  return e === 'low' ? '低强度' : e === 'max' ? '最高强度' : '高强度';
}

function fmtTemp(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '—';
  return String(Math.round(v * 100) / 100);
}

function routeKindLabel(kind) {
  return ({ chat: '对话', think: '逻辑思考', hybrid: '混合', media: '音视频', vision: '看附件' })[kind] || kind || '';
}

function routeOpts(cur) {
  const list = S.models && S.models.length ? S.models : [
    { id: 'deepseek-flash', label: 'DeepSeek V4.1 Flash' },
    { id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro' },
  ];
  return list.map(m => `<option value="${esc(m.id)}"${m.id === cur ? ' selected' : ''}>${esc(String(m.label || m.id).replace(/^DeepSeek\s*/, ''))}</option>`).join('');
}

function renderRouteTag(st, ev) {
  if (!st || !st.el) return;
  const body = st.el.querySelector('.body');
  if (!body) return;
  let tag = body.querySelector('.route-tag');
  if (!tag) {
    tag = document.createElement('div');
    tag.className = 'route-tag';
    body.insertBefore(tag, body.firstChild);
  }
  const draftWord = ev.kind === 'media' ? 'Flash 要点' : 'Flash 大纲';
  const d = ev.draft ? ` · ${draftWord} ${ev.draft.chars} 字` : '';
  const head = ev.forced ? '混合模式' : '自动路由';
  tag.textContent = `${head} · ${routeKindLabel(ev.kind)} · ${modelLabel(ev.model)}${d}`;
}

function renderTuneTag(st, ev) {
  if (!st || !st.el || !ev || ev.on === false) return;
  const body = st.el.querySelector('.body');
  if (!body) return;
  let tag = body.querySelector('.tune-tag');
  if (!tag) {
    tag = document.createElement('div');
    tag.className = 'tune-tag';
    const anchor = body.querySelector('.route-tag');
    if (anchor && anchor.nextSibling) body.insertBefore(tag, anchor.nextSibling);
    else body.appendChild(tag);
  }
  const label = ev.label ? ` · ${ev.label}` : '';
  tag.textContent = `自适应 · 温度 ${fmtTemp(ev.temperature)}${label}`;
  tag.title = `这一轮按对话状态临时调了温度（原 ${fmtTemp(ev.base)} → ${fmtTemp(ev.temperature)}）${Array.isArray(ev.tags) && ev.tags.length ? `\n判断依据：${ev.tags.join('、')}` : ''}`;
}

function syncComposerMode() {
  const thinking = S.settings.thinking !== false;
  const web = !!S.settings.webSearch;
  const hybrid = S.settings.hybridMode === true;
  $('#hybridChip').classList.toggle('on', hybrid);
  $('#thinkChip').classList.toggle('on', thinking && !hybrid);
  $('#thinkChip').classList.toggle('muted', hybrid);
  $('#thinkChip').title = hybrid ? '混合模式下第一遍不带思考（关掉混合就恢复）' : '深度思考';
  $('#webChip').classList.toggle('on', web);
  $('#effortSel').value = S.settings.reasoningEffort || 'high';
  $('#effortSel').style.display = thinking ? '' : 'none';
  $('#modelLabel').textContent = modelLabel(currentModel());
  $('#modelBtn').title = `当前模型：${currentModel()}（点这里换）`;
  const voice = $('#voiceSel');
  if (voice) {
    const isQQ = S.conv && (S.conv.source === 'qq' || (S.settings.qqConvId && S.conv.id === S.settings.qqConvId));
    const own = (S.conv && S.conv.replyStyle) || '';
    voice.classList.toggle('hidden', !S.conv);
    voice.value = own;
    const eff = own || (isQQ ? 'qq' : (S.settings.replyStyle || 'human'));
    voice.title = S.conv
      ? `这个会话的说话口径：${own ? '' : '跟随设置（'}${voiceLabel(eff)}${own ? '' : '）'}（改了立刻生效）`
      : '';
    voice.classList.toggle('on', !!own && own !== (isQQ ? 'qq' : (S.settings.replyStyle || 'human')));
  }
  $('#composerHint').textContent = S.streaming ? '正在生成…' : '';
  applySendState();
}

function applySendState() {
  const btn = $('#sendBtn');
  const ta = $('#input');
  const hasText = ta.value.trim().length > 0 || S.attachments.some(a => !a.uploading);
  const busy = S.attachments.some(a => a.uploading);
  if (S.streaming) {
    btn.disabled = false;
    btn.classList.add('stop');
    btn.title = '停止生成';
    btn.innerHTML = '<svg viewBox="0 0 24 24" width="16" height="16"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>';
  } else {
    btn.classList.remove('stop');
    btn.title = busy ? '附件还在处理…' : '发送';
    btn.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5 12l7-7 7 7"/></svg>';
    btn.disabled = !hasText || busy;
  }
}

function updateKeyState() {
  const warn = $('#welcomeWarn');
  if (!warn) return;
  if (S.settings.hasKey) {
    warn.classList.add('hidden');
  } else {
    warn.classList.remove('hidden');
    warn.innerHTML = `还没填 <b>API Key</b> —— 现在只能翻历史记录，发消息会返回错误。<button class="link-btn" id="warnSettings">去填写</button>`;
    const b = $('#warnSettings');
    if (b) b.addEventListener('click', openSettings);
  }
  $('#tokenHint').textContent = S.settings.hasKey ? '' : '未配置 Key';
}

/* ------------------------------------------------------------------ 流式发送 */

async function ensureConversation() {
  if (S.conv) return S.conv;
  const data = await api('/api/conversations', { method: 'POST', body: { title: '新对话', model: S.settings.model } });
  if (S.pendingPersona && data && data.conversation && data.conversation.id) {
    try { await api('/api/conversations/persona', { method: 'POST', body: { convId: data.conversation.id, persona: S.pendingPersona } }); } catch {}
    S.pendingPersona = null;
  }
  S.conv = data.conversation;
  S.conversations = data.conversations;
  renderSidebar();
  history.replaceState(null, '', '#c/' + S.conv.id);
  $('#welcome').classList.add('hidden');
  $('#messages').innerHTML = '';
  updateTopbar();
  return S.conv;
}

function setStreamingUI(on) {
  S.streaming = on;
  syncComposerMode();
}

async function sendMessage({ mode = 'send', content = '', messageId = null } = {}) {
  if (S.streaming) return;
  const conv = await ensureConversation();
  // 已经是「新建对话」直接建出来的会话（S.conv 已存在）时，ensureConversation 不会走到隐藏欢迎页那一步
  { const w = $('#welcome'); if (w) w.classList.add('hidden'); }

  if (mode === 'send' && !content.trim() && !S.attachments.length) return;

  const wrap = $('#messages');
  const pending = S.attachments.slice();

  if (mode === 'send') {
    const optimistic = {
      id: 'tmp-' + Date.now(), role: 'user', content, createdAt: Date.now(),
      ...(pending.length ? { attachments: pending.map(a => ({ ...a, uploading: false })) } : {}),
    };
    S.conv.messages.push(optimistic);
    S.convTotal = (S.convTotal || S.conv.messages.length) + 2;
    wrap.appendChild(messageEl(optimistic));
    $('#input').value = '';
    S.attachments = [];
    renderAttachBar();
    autoGrow();
  } else if (mode === 'edit') {
    const idx = S.conv.messages.findIndex(m => m.id === messageId);
    if (idx >= 0) {
      S.conv.messages[idx].content = content;
      S.conv.messages = S.conv.messages.slice(0, idx + 1);
    }
    renderMessages();
    $('#input').value = '';
    autoGrow();
  } else if (mode === 'regenerate') {
    while (S.conv.messages.length && S.conv.messages[S.conv.messages.length - 1].role === 'assistant') S.conv.messages.pop();
    renderMessages();
  } else if (mode === 'continue') {
    while (S.conv.messages.length && S.conv.messages[S.conv.messages.length - 1].role === 'assistant') S.conv.messages.pop();
    renderMessages();
  }

  scrollToBottom(true);
  setStreamingUI(true);
  const ac = new AbortController();
  S.abort = ac;

  const st = {
    reasoning: '', content: '', el: null, mdEl: null, reasonDet: null, reasonBody: null,
    toolEl: null, toolCalls: [], reasonPhase: true, raf: 0, startedAt: performance.now(),
    userMessage: null, cites: [],
  };

  const paint = () => {
    st.raf = 0;
    if (!st.el) return;
    if (st.mdEl) {
      st.mdEl.innerHTML = renderMarkdown({ content: st.content, annotations: st.annotations || [] })
        + (S.streaming ? '<span class="typing-cursor"></span>' : '');
    }
    if (st.toolEl && st.toolCalls.length) {
      st.toolEl.querySelector('.tc-list').innerHTML = toolRowsHTML(st.toolCalls);
      st.toolEl.querySelector('summary').textContent = S.streaming ? '正在联网（' + st.toolCalls.length + ' 步）…' : '联网过程（' + st.toolCalls.length + ' 步）';
    }
    if (st.reasonBody) {
      st.reasonBody.innerHTML = MD.render(st.reasoning);
      if (st.reasonPhase) st.reasonDet.open = true;
    }
    if (st.reasonDet) {
      const sum = st.reasonDet.querySelector('summary');
      if (sum && st.reasonPhase) sum.innerHTML = '<span class="spin"></span> 深度思考中…';
      else if (sum && !st.reasonFinished) { sum.textContent = '已深度思考'; st.reasonFinished = true; }
    }
    scrollToBottom(false);
  };
  const schedulePaint = () => {
    if (!st.raf) st.raf = requestAnimationFrame(paint);
  };

  const ensureToolEl = () => {
    if (st.toolEl) return st.toolEl;
    const det = document.createElement('details');
    det.className = 'tool-card';
    det.open = true;
    det.innerHTML = '<summary>正在联网…</summary><div class="tc-list"></div>';
    st.el.querySelector('.body').insertBefore(det, st.mdEl);
    st.toolEl = det;
    return det;
  };

  const ensureStreamEl = () => {
    if (st.el) return;
    const el = document.createElement('div');
    el.className = 'msg assistant';
    el.innerHTML = `<div class="avatar">${ICON.logo}</div><div class="body"></div>`;
    const body = el.querySelector('.body');

    const det = document.createElement('details');
    det.className = 'reason hidden';
    det.open = true;
    det.innerHTML = '<summary><span class="spin"></span> 深度思考中…</summary><div class="reason-body"></div>';
    body.appendChild(det);

    const md = document.createElement('div');
    md.className = 'md';
    md.innerHTML = '<span class="typing-cursor"></span>';
    body.appendChild(md);

    const actions = document.createElement('div');
    actions.className = 'msg-actions';
    body.appendChild(actions);

    $('#messages').appendChild(el);
    st.el = el;
    st.mdEl = md;
    st.reasonDet = det;
    st.reasonBody = det.querySelector('.reason-body');
    scrollToBottom(true);
  };

  const onEvent = ev => {
    if (ev.type === 'start') {
      st.userMessage = ev.userMessage;
      ensureStreamEl();
      st.assistantId = ev.assistant && ev.assistant.id;
      if (ev.assistant) st.el.dataset.id = ev.assistant.id;
      if (mode === 'send' && ev.userMessage) {
        S.conv.messages[S.conv.messages.length - 1] = ev.userMessage;
        const last = $('#messages .msg.user:last-of-type');
        if (last) last.dataset.id = ev.userMessage.id;
      }
    } else if (ev.type === 'reasoning') {
      st.reasonDet.classList.remove('hidden');
      st.reasoning += ev.text;
      schedulePaint();
    } else if (ev.type === 'content') {
      if (st.reasonPhase) {
        st.reasonPhase = false;
        setTimeout(() => { if (st.reasonDet) st.reasonDet.open = false; }, 60);
      }
      st.content += ev.text;
      schedulePaint();
    } else if (ev.type === 'tool') {
      ensureToolEl();
      const call = ev.call || {};
      const key = String(call.id || `${ev.step}:${call.index}:${call.type}`);
      const at = st.toolCalls.findIndex(c => String(c.id || `${ev.step}:${c.index}:${c.type}`) === key);
      if (at >= 0) st.toolCalls[at] = { ...st.toolCalls[at], ...call };
      else st.toolCalls.push(call);
      schedulePaint();
    } else if (ev.type === 'usage') {
      st.usage = ev.usage;
    } else if (ev.type === 'route') {
      st.route = ev;
      const dl = ev.draft ? `（Flash 先出大纲 ${ev.draft.chars} 字 / ${Math.round(ev.draft.ms / 100) / 10}s）` : '';
      toast(`自动路由：${ev.label || ev.kind} → ${modelLabel(ev.model)}${dl}`, 4500);
      if (st.el) renderRouteTag(st, ev);
    } else if (ev.type === 'tune') {
      st.tune = ev;
      if (st.el) renderTuneTag(st, ev);
    } else if (ev.type === 'link') {
      st.links = ev.items || [];
      const ok = (ev.items || []).filter(x => x.ok);
      const bad = (ev.items || []).filter(x => !x.ok);
      if (ok.length) {
        const first = ok[0];
        const how = first.tier === 'browser' ? '内嵌内核' : 'HTTP';
        toast(`本机读了 ${ok.length} 个链接（${how} · ${first.chars} 字）${bad.length ? `，${bad.length} 个没读到` : ''}`, 4000);
      } else if (bad.length) {
        toast(`本机没读到链接，交给 API 的读链接工具：${bad[0].error || ''}`, 5000);
      }
    } else if (ev.type === 'context') {
      S.ctx = ev;
      updateCtxBadge(ev);
    } else if (ev.type === 'title') {
      if (ev.title) { S.conv.title = ev.title; updateTopbar(); }
    } else if (ev.type === 'error') {
      st.error = ev.message;
    } else if (ev.type === 'warning') {
      st.warning = ev.message;
    } else if (ev.type === 'done') {
      st.done = ev;
      if (ev.message) st.finalMessage = ev.message;
      if (ev.contentFiltered) toast('内容被安全审核拦下了', 5000);
      if (ev.conversation) {
        const i = S.conversations.findIndex(c => c.id === ev.conversation.id);
        if (i >= 0) S.conversations[i] = ev.conversation;
        else S.conversations.unshift(ev.conversation);
        S.conversations.sort((a, b) => (Number(b.pinned) - Number(a.pinned)) || (b.updatedAt - a.updatedAt));
        renderSidebar();
        if (S.conv.title !== ev.conversation.title) { S.conv.title = ev.conversation.title; updateTopbar(); }
      }
    }
  };

  try {
    const resp = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        conversationId: conv.id,
        mode,
        content,
        messageId,
        model: currentModel(),
        thinking: S.settings.thinking !== false,
        hybrid: S.settings.hybridMode === true,
        reasoningEffort: S.settings.reasoningEffort || 'high',
        webSearch: !!S.settings.webSearch,
        readLink: S.settings.readLink !== false,
        safetyLevel: S.settings.safetyLevel || 'off',
        autoTitle: S.settings.autoTitle !== false,
        temperature: S.settings.temperature,
        ...(mode === 'send' && pending.length ? {
          attachments: pending.map(a => (a.kind === 'video' || a.kind === 'audio')
            ? {
                mediaId: a.mediaId, name: a.name, kind: a.kind, mime: a.mime, size: a.size,
                duration: a.duration, text: a.text, transcript: a.transcript, frames: a.frames,
              }
            : { uploadId: a.uploadId, name: a.name, mime: a.mime, size: a.size, kind: a.kind, fileId: a.fileId }),
        } : {}),
      }),
      signal: ac.signal,
    });

    if (!resp.ok) {
      const data = await resp.json().catch(() => null);
      const err = new Error((data && data.error) || `HTTP ${resp.status}`);
      err.status = resp.status;
      err.code = data && data.code;
      throw err;
    }

    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const line = block.split('\n').find(l => l.startsWith('data:'));
        if (!line) continue;
        let ev = null;
        try { ev = JSON.parse(line.slice(5).trim()); } catch { continue; }
        onEvent(ev);
      }
    }
  } catch (err) {
    if (err.name === 'AbortError') {
      toast('已停止');
    } else if (err.code === 'NO_KEY' || /API Key/i.test(err.message)) {
      st.error = '还没填 API Key。点左下角「设置」填上就能发消息了。';
      toast('还没填 API Key');
      openSettings();
    } else {
      st.error = err.message;
      toast('出错了：' + err.message, 5000);
    }
  } finally {
    if (st.raf) { cancelAnimationFrame(st.raf); st.raf = 0; }
    const el = st.el;
    if (el) {
      if (st.finalMessage) {
        el.replaceWith(messageEl(st.finalMessage));
      } else if (st.error && !st.content) {
        el.remove();
        const msg = document.createElement('div');
        msg.className = 'msg assistant';
        msg.innerHTML = `<div class="avatar">${ICON.logo}</div><div class="body"><div class="notice err">${esc(st.error)}</div></div>`;
        $('#messages').appendChild(msg);
      } else if (st.mdEl) {
        st.mdEl.innerHTML = renderMarkdown({ content: st.content, annotations: st.annotations || [] }) || '<p class="muted">（没有内容）</p>';
      }
    } else if (st.error) {
      // 连 start 事件都没等到（比如 400 NO_KEY），也要把原因写出来，别留白
      const msg = document.createElement('div');
      msg.className = 'msg assistant';
      msg.innerHTML = `<div class="avatar">${ICON.logo}</div><div class="body"><div class="notice err">${esc(st.error)}</div></div>`;
      $('#messages').appendChild(msg);
    }
    if (st.warning) toast('提醒：' + st.warning, 5000);
    setStreamingUI(false);
    S.abort = null;
    $('#tokenHint').textContent = '';
    if (ac.signal.aborted) {
      try {
        let data = null;
        for (let i = 0; i < 6; i++) {
          data = await api('/api/conversations/' + conv.id + '?tail=80');
          const msgs = data.conversation.messages;
          const last = msgs[msgs.length - 1];
          const saved = !st.content || (last && last.role === 'assistant' && String(last.content || '').length >= st.content.length);
          if (saved) break;
          await new Promise(r => setTimeout(r, 250));
        }
        if (data) {
          const keep = $('#scroller').scrollTop;
          S.conv = data.conversation;
          S.convTotal = typeof data.totalMessages === 'number' ? data.totalMessages : S.conv.messages.length;
          S.convFrom = typeof data.from === 'number' ? data.from : 0;
          S.renderCount = Math.max(80, S.conv.messages.length);
          renderMessages();
          $('#scroller').scrollTop = keep;
        }
      } catch {}
    } else {
      try { await refreshState(); renderSidebar(); } catch {}
    }
    markLastActions();
    syncComposerMode();
    autoGrow();
    applySendState();
  }
}

function stopGeneration(silent) {
  if (S.abort) {
    S.abort.abort();
    if (!silent) toast('正在停止…');
  }
}

/* ------------------------------------------------------------------ 朗读（TTS） */

function plainText(md) {
  return String(md || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/[*_~>|]+/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function stopAudio() {
  if (S.audio) {
    try { S.audio.pause(); } catch {}
    S.audio = null;
    S.audioMsgId = null;
    $$('.act-speak').forEach(b => { b.classList.remove('playing'); const s = b.querySelector('span'); if (s) s.textContent = '朗读'; });
  }
}

async function speakMessage(m) {
  const id = m && m.id;
  if (S.audioMsgId === id) { stopAudio(); return; }
  stopAudio();
  const text = plainText(m.content).slice(0, 9000);
  if (!text) return toast('这条没有可朗读的文字');
  toast('正在合成语音…', 8000);
  try {
    const res = await fetch('/api/tts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, voiceId: S.settings.ttsVoice || 'stella' }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => null);
      throw new Error((data && data.error) || `HTTP ${res.status}`);
    }
    const blob = await res.blob();
    const audio = new Audio(URL.createObjectURL(blob));
    S.audio = audio;
    S.audioMsgId = id;
    const btn = $(`.msg[data-id="${id}"] .act-speak`);
    if (btn) { btn.classList.add('playing'); const s = btn.querySelector('span'); if (s) s.textContent = '停止'; }
    audio.onended = () => stopAudio();
    audio.onerror = () => { stopAudio(); toast('播放失败'); };
    await audio.play();
    const hint = document.getElementById('toast');
    if (hint) hint.classList.add('hidden');
  } catch (e) {
    stopAudio();
    toast('朗读失败：' + e.message, 5000);
  }
}

/* ------------------------------------------------------------------ 语音输入（ASR） */

function encodeWavPCM16(buffer) {
  const ch = buffer.numberOfChannels;
  const sr = buffer.sampleRate;
  const frames = buffer.length;
  const mono = new Float32Array(frames);
  for (let c = 0; c < ch; c++) {
    const data = buffer.getChannelData(c);
    for (let i = 0; i < frames; i++) mono[i] += data[i] / ch;
  }
  const out = new DataView(new ArrayBuffer(44 + frames * 2));
  const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) out.setUint8(off + i, s.charCodeAt(i)); };
  writeStr(0, 'RIFF');
  out.setUint32(4, 36 + frames * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  out.setUint32(16, 16, true);
  out.setUint16(20, 1, true);
  out.setUint16(22, 1, true);
  out.setUint32(24, sr, true);
  out.setUint32(28, sr * 2, true);
  out.setUint16(32, 2, true);
  out.setUint16(34, 16, true);
  writeStr(36, 'data');
  out.setUint32(40, frames * 2, true);
  let off = 44;
  for (let i = 0; i < frames; i++) {
    const s = Math.max(-1, Math.min(1, mono[i]));
    out.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    off += 2;
  }
  return new Blob([out.buffer], { type: 'audio/wav' });
}

function setMicState(on, label) {
  const btn = $('#micChip');
  btn.classList.toggle('on', !!on);
  btn.classList.toggle('rec', !!on);
  const txt = btn.querySelector('.mic-label');
  if (txt) txt.textContent = label || (on ? '停止' : '语音');
}

function insertAtCursor(text) {
  const ta = $('#input');
  const start = ta.selectionStart ?? ta.value.length;
  const end = ta.selectionEnd ?? ta.value.length;
  const before = ta.value.slice(0, start);
  const after = ta.value.slice(end);
  const sep = before && !/\s$/.test(before) ? ' ' : '';
  ta.value = before + sep + text + after;
  ta.selectionStart = ta.selectionEnd = (before + sep + text).length;
  autoGrow();
  applySendState();
  ta.focus();
}

async function toggleRecord() {
  if (S.recorder) {
    try { S.recorder.stop(); } catch {}
    return;
  }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    return toast('这个浏览器不支持录音（需要用 https 或 localhost 打开）');
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
  } catch (e) {
    return toast('拿不到麦克风：' + e.message, 5000);
  }
  stopAudio();
  const mr = new MediaRecorder(stream);
  const chunks = [];
  mr.ondataavailable = e => { if (e.data && e.data.size) chunks.push(e.data); };
  S.recorder = mr;
  setMicState(true, '停止');
  toast('开始录音，说完点一下「停止」', 3000);
  const timer = setTimeout(() => { try { mr.stop(); } catch {} }, 110000);
  mr.onstop = async () => {
    clearTimeout(timer);
    S.recorder = null;
    stream.getTracks().forEach(t => t.stop());
    setMicState(false, '识别中');
    if (!chunks.length) { setMicState(false); return; }
    try {
      const raw = await new Blob(chunks, { type: mr.mimeType || 'audio/webm' }).arrayBuffer();
      const Ctx = window.AudioContext || window.webkitAudioContext;
      const actx = new Ctx();
      const audio = await actx.decodeAudioData(raw);
      const wav = encodeWavPCM16(audio);
      actx.close?.();
      if (wav.size > 8 * 1024 * 1024) throw new Error('录音超过 8 MiB（约 2 分钟）');
      const res = await fetch('/api/asr', { method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: wav });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error((data && data.error) || `HTTP ${res.status}`);
      if (data.text) insertAtCursor(data.text);
      else toast('没听清，再说一次？');
    } catch (e) {
      toast('语音识别失败：' + e.message, 6000);
    } finally {
      setMicState(false);
    }
  };
  mr.start();
}

/* ------------------------------------------------------------------ 消息操作 */

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('已复制');
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    toast('已复制');
  }
}

function findMessage(id) {
  return S.conv ? S.conv.messages.find(m => m.id === id) : null;
}

async function deleteMessage(id) {
  const m = findMessage(id);
  if (!m) return;
  const ok = await confirmDialog('删除这条消息？', m.role === 'user' ? '这条提问和它下面的回复会一起删掉。' : '只删掉这条回复。');
  if (!ok) return;
  try {
    const data = await api(`/api/conversations/${S.conv.id}/messages/${id}`, { method: 'DELETE' });
    S.conv = data.conversation;
    S.conversations = data.conversations;
    renderMessages();
    renderSidebar();
  } catch (e) {
    toast('删除失败：' + e.message);
  }
}

function startEditMessage(id) {
  const el = $(`.msg[data-id="${id}"]`);
  const m = findMessage(id);
  if (!el || !m) return;
  const bubble = el.querySelector('.bubble');
  const original = bubble.innerHTML;
  bubble.innerHTML = '';
  const box = document.createElement('div');
  box.className = 'edit-box';
  const ta = document.createElement('textarea');
  ta.value = m.content;
  const btns = document.createElement('div');
  btns.className = 'edit-btns';
  btns.innerHTML = `<button class="btn" data-x="cancel">取消</button><button class="btn primary" data-x="save">保存并重新回答</button>`;
  box.appendChild(ta);
  box.appendChild(btns);
  bubble.appendChild(box);
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);
  ta.style.height = Math.min(240, ta.scrollHeight + 4) + 'px';

  const cancel = () => { bubble.innerHTML = original; };
  btns.addEventListener('click', e => {
    const x = e.target.closest('[data-x]');
    if (!x) return;
    if (x.dataset.x === 'cancel') return cancel();
    const text = ta.value.trim();
    if (!text) return toast('内容不能为空');
    sendMessage({ mode: 'edit', content: text, messageId: id });
  });
  ta.addEventListener('keydown', e => {
    if (e.key === 'Escape') { e.preventDefault(); cancel(); }
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); btns.querySelector('.primary').click(); }
  });
}

async function forkFrom(id) {
  try {
    const data = await api(`/api/conversations/${S.conv.id}/fork`, { method: 'POST', body: { messageId: id } });
    S.conversations = data.conversations;
    renderSidebar();
    await openConversation(data.conversation.id);
    toast('已从这条消息分支');
  } catch (e) {
    toast('分支失败：' + e.message);
  }
}

/* ------------------------------------------------------------------ 输入框 */

function autoGrow() {
  const ta = $('#input');
  ta.style.height = 'auto';
  ta.style.height = Math.min(220, Math.max(26, ta.scrollHeight)) + 'px';
}

function onInputKeydown(e) {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    if (S.streaming) return;
    const text = $('#input').value.trim();
    if (text || S.attachments.some(a => !a.uploading)) sendMessage({ mode: 'send', content: text });
  }
}

/* ------------------------------------------------------------------ 弹窗 */

function modal(html, opts = {}) {
  const mask = document.createElement('div');
  mask.className = 'modal-mask';
  mask.innerHTML = `<div class="modal" role="dialog">${html}</div>`;
  $('#modalRoot').appendChild(mask);
  S.modalOpen = true;
  const close = () => {
    mask.remove();
    S.modalOpen = false;
    opts.onClose && opts.onClose();
  };
  mask.addEventListener('click', e => { if (e.target === mask) close(); });
  mask.querySelector('.modal').addEventListener('mousedown', e => e.stopPropagation());
  return { mask, close, body: mask.querySelector('.modal') };
}

function confirmDialog(title, desc, okText = '确定') {
  return new Promise(resolve => {
    const { close, body } = modal(`
      <h3>${esc(title)}</h3>
      <p class="sub">${esc(desc || '')}</p>
      <div class="modal-foot">
        <button class="btn" data-x="no">取消</button>
        <button class="btn danger" data-x="yes">${esc(okText)}</button>
      </div>`);
    body.addEventListener('click', e => {
      const x = e.target.closest('[data-x]');
      if (!x) return;
      close();
      resolve(x.dataset.x === 'yes');
    });
  });
}

async function openSettings() {
  let fresh = S.settings;
  try { fresh = await api('/api/settings'); } catch {}
  let stats = S.stats;
  try { stats = await api('/api/stats'); } catch {}
  const models = S.models.length ? S.models : [{ id: 'deepseek-flash', label: 'DeepSeek V4.1 Flash', note: '' }];
  const langs = S.languages.length ? S.languages : ['中文', 'English'];

  const modelOpts = models.map(m => `<option value="${esc(m.id)}">${esc(m.label)}${m.note ? '（' + esc(m.note) + '）' : ''}</option>`).join('');
  const langOpts = langs.map(l => `<option value="${esc(l)}">${esc(l)}</option>`).join('');

  // 本机小模型（进程内跑 gguf，放在 data/models）：用来写压缩摘要、算归档向量
  let local = { alive: false, models: [], chat: [], embed: [], pick: '', embedPick: '', dir: '', backend: '' };
  try { local = { ...local, ...(await api('/api/local-models')) }; } catch {}
  const localModelOpts = [
    `<option value="">自动（${esc(local.pick || '没探到')}）</option>`,
    ...(local.chat || []).map(n => `<option value="${esc(n)}">${esc(n)}</option>`),
  ].join('');
  const localTip = local.alive
    ? `本机推理就绪（${esc(local.backend || 'cpu')}）：${local.chat.length} 个对话模型、${local.embed.length} 个向量模型，自动选 ${esc(local.pick || '—')}。`
    : `本机还没有 gguf 模型（${esc(local.dir || 'data/models')}）：压缩会退回 API；点「拉一个」从国内镜像下，或用不上的话就让它空着。`;

  // 自我调整：模型自己调过的温度与口径（落在 data/self-tune.json）
  let st = { temp: null, addendum: { global: '', human: '', qq: '' }, history: [], enabled: true, active: false };
  try { st = { ...st, ...(await api('/api/self-tune')) }; } catch {}
  const stWhen = (ms) => {
    if (!ms) return '';
    const d = new Date(ms);
    const p = (n) => String(n).padStart(2, '0');
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  };
  const stHistHtml = () => {
    const rows = (st.history || []).slice().reverse();
    if (!rows.length) return '<div class="desc">还没有调整记录。</div>';
    return rows.map((h) => `<div class="st-row"><span class="st-who">${h.by === 'model' ? '模型' : '你'}</span><span class="st-at">${esc(stWhen(h.at))}</span><span class="st-why">${esc(h.why || '没说原因')}</span><button class="btn ghost st-back" data-st="${esc(h.id)}">撤回</button></div>`).join('');
  };
  const stNow = () => (st.temp == null ? '没定（跟设置里的温度走）' : `模型定的 ${Number(st.temp)}`);

  // 记忆预设：全局那一套（其实只有 id，参数在服务端，所以改了定义所有会话自动跟着变）
  let preG = { presets: [], global: '' };
  try { preG = { ...preG, ...(await api('/api/ctx-presets')) }; } catch {}
  const preGName = (id) => { const p = (preG.presets || []).find((x) => x.id === id); return p ? p.name : ''; };

  const { body, close } = pageShell('设置', 'Key 只保存在本机 data/settings.json，不会上传到任何地方。', `
    <div class="settings-top">
      <button class="btn" id="setImport" title="支持 DeepSeek 导出包 / JSON 整包 / 任意资料压缩包">导入对话或压缩包</button>
      <button class="btn" id="setThemeBtn">切换主题</button>
      <span class="tip" id="setStats"></span>
    </div>

    <div class="field">
      <label>DeepSeek API Key</label>
      <div class="row">
        <input type="password" id="setKey" placeholder="${fresh.hasKey ? '已保存：' + esc(fresh.apiKey) + '（留空则不改）' : 'sk-…'}" autocomplete="off" spellcheck="false">
        <button class="btn" id="testKey">测试</button>
      </div>
      <div class="tip" id="keyTip">没有 Key 也能看历史记录，只是发不出消息。在 platform.deepseek.com 申请。</div>
    </div>

    <div class="field">
      <label>API 地址</label>
      <input type="text" id="setBase" value="${esc(fresh.baseUrl || 'https://api.deepseek.com')}" spellcheck="false">
      <div class="tip">默认 https://api.deepseek.com，一般不用改。</div>
    </div>

    <div class="field">
      <label>默认模型</label>
      <select id="setModel"><option value="auto"${fresh.model === 'auto' ? ' selected' : ''}>自动（按内容路由）</option>${modelOpts}</select>
      <div class="tip">选「自动」时每条消息按内容挑模型；联网、图片、文档这些能力需要 deepseek-flash 那一档。</div>
    </div>

    <div class="switch-row">
      <div>
        <div class="lbl">默认开启深度思考</div>
        <div class="desc">先想再答；输入框里也能临时开关</div>
      </div>
      <input type="checkbox" id="setThinking" ${fresh.thinking ? 'checked' : ''}>
    </div>

    <div class="field">
      <label>思考强度</label>
      <select id="setEffort">
        <option value="low">低（更快）</option>
        <option value="high">高（默认）</option>
        <option value="max">最高（更慢更细）</option>
      </select>
    </div>

    <div class="switch-row">
      <div>
        <div class="lbl">默认开启联网搜索</div>
        <div class="desc">提问里贴了链接会自动读那个页面</div>
      </div>
      <input type="checkbox" id="setWeb" ${fresh.webSearch ? 'checked' : ''}>
    </div>

    <div class="switch-row">
      <div>
        <div class="lbl">自动读链接</div>
        <div class="desc">消息里有 URL 时让模型去打开它</div>
      </div>
      <input type="checkbox" id="setReadLink" ${fresh.readLink ? 'checked' : ''}>
    </div>

    <div class="field">
      <label for="setReadLinkMode">读不到时的兜底</label>
      <select id="setReadLinkMode">
        <option value="auto"${fresh.readLinkMode === 'auto' || !['api', 'local'].includes(fresh.readLinkMode) ? ' selected' : ''}>自动（API 工具 + 本机预读）</option>
        <option value="api"${fresh.readLinkMode === 'api' ? ' selected' : ''}>只用 API 的读链接工具</option>
        <option value="local"${fresh.readLinkMode === 'local' ? ' selected' : ''}>只用本机抓（不发 API 工具）</option>
      </select>
      <div class="desc">API 的读链接工具读不到的站（反爬、必须 JS 渲染），本机补两次：先直接抓 HTML，再不行用内嵌 Chromium 渲染后取正文。</div>
    </div>

    <div class="switch-row">
      <div>
        <div class="lbl">本机预读网页</div>
        <div class="desc">发消息前先把链接本机读一遍，正文随消息一起给模型（不额外花钱）；关掉就只靠 API 工具</div>
      </div>
      <input type="checkbox" id="setReadLinkLocal" ${fresh.readLinkLocal !== false ? 'checked' : ''}>
    </div>

    <div class="switch-row">
      <div>
        <div class="lbl">自动路由</div>
        <div class="desc">按每条消息挑模型：聊天 → V4 Pro，逻辑/计算 → V4.1 Flash（带思考），要成篇的东西 → Flash 先出大纲、Pro 再润色填充</div>
      </div>
      <input type="checkbox" id="setAutoRoute" ${fresh.autoRoute !== false ? 'checked' : ''}>
    </div>

    <div class="switch-row">
      <div>
        <div class="lbl">混合模式（输入框里的二分树按钮）</div>
        <div class="desc">打开后不管内容是什么，都先让 V4.1 Flash 写一份大纲，再让 V4 Pro 按大纲把正文写完整。它比自动路由更硬：不受「自动路由」开关影响，只影响你自己按的那一下。带附件时走不了（附件只有 Flash 能看）。</div>
      </div>
      <input type="checkbox" id="setHybridMode" ${fresh.hybridMode === true ? 'checked' : ''}>
    </div>

    <div class="switch-row">
      <div>
        <div class="lbl">音视频两段式解析</div>
        <div class="desc">发视频或音频时，先让 V4.1 Flash 看转写和抽帧、扒成一份要点清单，再让 V4 Pro 按要点写回答。关掉就还是一遍让 Flash 直接答。带图片/文档的消息不受影响。</div>
      </div>
      <input type="checkbox" id="setMediaTwoStage" ${fresh.mediaTwoStage !== false ? 'checked' : ''}>
    </div>

    <div class="switch-row">
      <div>
        <div class="lbl">按对话自动调提示词与温度</div>
        <div class="desc">每一轮看你的问法和对话状态：代码/计算降温度、创作抬温度、长对话提醒别复述、短问别客套。只影响这一轮，不改你上面设的温度。回答顶部会标一个「自适应 · 温度 x」。</div>
      </div>
      <input type="checkbox" id="setAdaptiveTurn" ${fresh.adaptiveTurn !== false ? 'checked' : ''}>
    </div>

    <div class="modal-sep">
      <div class="lbl">自我调整</div>
      <div class="desc">「按对话自动调」只影响当轮、算完就扔。这一块是反过来：模型自己决定「以后都该这么说」，温度或口径改了就落盘，跨对话一直生效，随时能撤回。</div>
    </div>

    <div class="switch-row">
      <div>
        <div class="lbl">允许模型自己调</div>
        <div class="desc">开着才会告诉它「你可以调」；关掉后既不注入已经调好的口径，也不接受新的调整块</div>
      </div>
      <input type="checkbox" id="setSelfTune" ${fresh.selfTune !== false ? 'checked' : ''}>
    </div>

    <div class="field">
      <label>模型定的温度</label>
      <div class="row">
        <input type="number" id="stTemp" min="0" max="2" step="0.05" placeholder="留空 = 不覆盖" value="${st.temp == null ? '' : Number(st.temp)}">
        <span class="tip" id="stTempNow">现在是：${esc(stNow())}</span>
      </div>
      <div class="tip">填了就用它，比上面「温度」和自适应那层都优先。留空保存 = 取消覆盖。</div>
    </div>

    <div class="field">
      <label>长期口径 · 网页对话</label>
      <textarea id="stHuman" placeholder="例：先给结论，再给依据，别写铺垫。">${esc(st.addendum.human || '')}</textarea>
    </div>

    <div class="field">
      <label>长期口径 · QQ</label>
      <textarea id="stQq" placeholder="例：短句，一条说完，别分点。">${esc(st.addendum.qq || '')}</textarea>
    </div>

    <div class="field">
      <label>长期口径 · 所有对话</label>
      <textarea id="stGlobal" placeholder="例：不要用「不是…而是…」这种句式。">${esc(st.addendum.global || '')}</textarea>
      <div class="row" style="margin-top:8px">
        <button class="btn" id="stSave">写进去</button>
        <button class="btn ghost" id="stReset">全部清掉</button>
        <span class="tip">空着的档 = 那档没有额外口径。</span>
      </div>
    </div>

    <div class="field">
      <label>改动记录（撤回就回到那次之前）</label>
      <div id="stHist" class="st-hist">${stHistHtml()}</div>
    </div>

    <div class="field">
      <label for="setRouteChat">各档用哪个模型</label>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
        <select id="setRouteChat" title="对话">
          ${routeOpts(fresh.routeChatModel)}
        </select>
        <select id="setRouteThink" title="逻辑思考 / 看附件">
          ${routeOpts(fresh.routeThinkModel)}
        </select>
        <select id="setRouteHybridDraft" title="综合：先出大纲">
          ${routeOpts(fresh.routeHybridDraftModel)}
        </select>
        <select id="setRouteHybrid" title="综合：写正文">
          ${routeOpts(fresh.routeHybridModel)}
        </select>
      </div>
      <div class="desc">依次是：对话、逻辑思考（附件也走这档）、混合时出大纲的、混合时写正文的。模型菜单里选「自动（按内容路由）」时生效。</div>
    </div>

    <div class="switch-row">
      <div>
        <div class="lbl">自动生成标题</div>
        <div class="desc">第一轮回答后由模型给对话起名</div>
      </div>
      <input type="checkbox" id="setAutoTitle" ${fresh.autoTitle ? 'checked' : ''}>
    </div>

    <div class="field">
      <label>内容安全审核</label>
      <select id="setSafety">
        <option value="off">关闭</option>
        <option value="low">低</option>
        <option value="high">高</option>
      </select>
      <div class="tip">开启后输入输出都会过审，命中会拒答；自己用可以关。</div>
    </div>

    <div class="field">
      <label>温度</label>
      <input type="range" id="setTemp" min="0" max="2" step="0.1" value="${Number(fresh.temperature)}" style="width:100%">
      <div class="tip">越低越稳，越高越发散。开了思考模式或联网工具时这个参数不生效。</div>
    </div>

    <div class="field">
      <label>回复风格</label>
      <select id="setReplyStyle">
        <option value="human">活人感（默认，治 AI 腔）</option>
        <option value="native">原生（不加任何风格提示）</option>
        <option value="custom">自定义（只用下面的系统提示词）</option>
      </select>
      <div class="tip">活人感会加一小段"先给判断、说具体数字、别排比别总结"的提示，压不住时要清单步骤照样会给。自定义 = 只用你自己写的系统提示词。</div>
    </div>

    <div class="field">
      <label>系统提示词</label>
      <textarea id="setSystem" placeholder="例如：你是一个说话直接、不绕弯子的助手。">${esc(fresh.systemPrompt || '')}</textarea>
      <div class="tip">选「活人感」时这段会跟在风格提示后面一起生效；选「自定义」时只生效这一段。</div>
    </div>

    <div class="field">
      <label>技能包</label>
      <div id="setSkills" class="skill-list"><div class="desc">正在读取…</div></div>
      <div class="tip">放在 <code>skills/&lt;名字&gt;/SKILL.md</code> 里的技能，勾上就随每次对话注入。一个技能最多 6000 字，勾太多会挤占上下文。</div>
    </div>

    <div class="field">
      <label>带多少条历史给模型</label>
      <input type="number" id="setHist" min="0" max="500" value="${Number(fresh.maxHistoryMessages) || 0}">
      <div class="tip">0 = 全部带上（长对话注意 token 消耗）。一般不用自己截断，下面的上下文管理会更聪明地处理。</div>
    </div>

    <div class="modal-sep">
      <div class="lbl">上下文与记忆</div>
      <div class="desc">长对话不让模型走神：老消息压成记忆、相关旧片段按向量召回、越早的内容权重越低。</div>
    </div>

    <div class="switch-row">
      <div>
        <div class="lbl">自动压缩老对话</div>
        <div class="desc">超出预算的老消息让模型压成一段结构化记忆（事实 / 决定 / 偏好 / 未完成）</div>
      </div>
      <input type="checkbox" id="setCtxCompress" ${fresh.ctxCompress ? 'checked' : ''}>
    </div>

    <div class="field">
      <label>压缩用谁的模型</label>
      <div class="row">
        <select id="setCtxSummarizer" style="flex:1">
          <option value="auto">自动（本机优先，失败退回 API）</option>
          <option value="local">只用本机小模型（不花钱）</option>
          <option value="api">只用 DeepSeek API</option>
        </select>
        <button class="btn ghost" id="ctxTestLocal" type="button">测一下</button>
      </div>
      <div class="tip" id="ctxLocalTip">${esc(localTip)}</div>
    </div>

    <div class="field" id="ctxLocalBox">
      <label>本机模型</label>
      <div class="row">
        <select id="setCtxLocalModel" style="flex:1">${localModelOpts}</select>
        <input type="text" id="setCtxEmbedModel" style="flex:1" placeholder="向量模型（auto / off / 名字）" value="${esc(fresh.ctxEmbedModel || 'auto')}">
      </div>
      <div class="tip">摘要默认挑本机最小的对话模型；右边填 <code>auto</code> 会用 data/models 里的向量 gguf 给归档片段算向量（混合检索），填 <code>off</code> 就纯词面 BM25。模型就放在 <code>${esc(local.dir || 'data/models')}</code>。</div>
    </div>

    <div class="switch-row">
      <div>
        <div class="lbl">缺模型时自动拉一个（国内镜像优先）</div>
        <div class="desc">data/models 里没有能写摘要的 gguf 时，自动从魔搭 / hf-mirror 下 GGUF 落到该目录，下载完进程内直接跑</div>
      </div>
      <input type="checkbox" id="setCtxAutoPull" ${fresh.ctxAutoPull !== false ? 'checked' : ''}>
    </div>

    <div class="field" id="ctxPullBox">
      <div class="row" style="align-items:center;gap:8px">
        <button class="btn ghost" id="ctxPullNow" type="button">现在拉一个</button>
        <span class="tip" id="ctxPullState" style="margin:0">—</span>
      </div>
      <div class="tip">拉取进度与来源会写在这里；同一个模型只拉一次，存在 data/models/ 下。<span id="ctxPullLog"></span></div>
    </div>

    <div class="switch-row">
      <div>
        <div class="lbl">压缩前把原文存成 JSON</div>
        <div class="desc">存到 data/archive/&lt;会话&gt;/&lt;起始-结束&gt;.json，摘要丢了细节还能翻原文，也进检索索引</div>
      </div>
      <input type="checkbox" id="setCtxArchive" ${fresh.ctxArchive ? 'checked' : ''}>
    </div>

    <div class="field">
      <label>记忆预设（全局）</label>
      <div class="ctx-presets">
        ${[['', '不用预设'], ...(preG.presets || []).map((p) => [p.id, p.name])].map(([id, name]) =>
          `<button class="chip${String(preG.global || '') === id ? ' on' : ''}" data-gpreset="${esc(id)}"
                   title="${esc(id ? ((preG.presets.find((p) => p.id === id) || {}).desc || '') : '下面每一项各自生效')}">${esc(name)}</button>`).join('')}
      </div>
      <div class="tip">一整套参数一起换：预算、热区比例、召回条数、半衰期、压缩、检索、原文归档。选了预设，下面那些单项就不再单独算了（想改单项就选「不用预设」）；单个会话还能在它的「上下文与记忆」面板里另选一套。</div>
    </div>

    <div class="field">
      <label>上下文预算（全局默认）</label>
      <select id="setCtxBudget">
        <option value="8000">8k token（省着用）</option>
        <option value="16000">16k token</option>
        <option value="24000">24k token（推荐）</option>
        <option value="48000">48k token</option>
        <option value="96000">96k token（很长）</option>
        <option value="128000">128k token</option>
        <option value="256000">256k token</option>
        <option value="512000">512k token</option>
        <option value="1000000">1M token（顶满 Flash 窗口）</option>
      </select>
      <div class="tip">模型窗口最多 100 万 token，但注意力会散：预算越小，模型越专注在最近的对话和摘要上。单个会话可以在「上下文与记忆」面板里单独设，不受这里影响。</div>
    </div>

    <div class="switch-row">
      <div>
        <div class="lbl">向量检索旧片段</div>
        <div class="desc">本地 BM25 词面索引（DeepSeek 没有 embeddings 接口），按相关度 × 时间权重召回</div>
      </div>
      <input type="checkbox" id="setCtxRag" ${fresh.ctxRag ? 'checked' : ''}>
    </div>

    <div class="field">
      <label>召回条数</label>
      <input type="number" id="setCtxTopK" min="0" max="8" value="${Number(fresh.ctxTopK) || 0}">
      <div class="tip">每次从老消息里捞几条最相关的塞进上下文；0 = 不检索。</div>
    </div>

    <div class="field">
      <label>时间衰减半衰期（天）</label>
      <input type="number" id="setCtxHalfLife" min="0.5" max="365" step="0.5" value="${Number(fresh.ctxHalfLifeDays) || 30}">
      <div class="tip">每过这么久，旧内容的权重减半：影响召回排序，超过一个半衰期的长消息正文也会被适度压缩。</div>
    </div>

    <div class="field">
      <label>分档压缩步进</label>
      <div class="row">
        <input type="number" id="setCtxStep" min="10" max="90" step="1" value="${Math.round((Number(fresh.ctxStepRatio) || 0.33) * 100)}">
        <span style="align-self:center">% 一档</span>
      </div>
      <div class="tip">占用每涨这么多，就把新露出来的老消息压成一条概要（记进「压缩记录」，带关键词）。</div>
    </div>

    <div class="field">
      <label>时间加权遗忘阈值</label>
      <div class="row">
        <input type="number" id="setCtxForget" min="20" max="95" step="1" value="${Math.round((Number(fresh.ctxForgetRatio) || 0.5) * 100)}">
        <span style="align-self:center">% 起概括</span>
      </div>
      <div class="tip">占用超过这个比例后，按时间权重把分段记忆合成一段长期记忆；超过半衰期的段只留关键词（原文还在归档里，能展开找回）。</div>
    </div>

    <div class="switch-row">
      <div>
        <div class="lbl">渐进激活记忆</div>
        <div class="desc">相关度高的直接给片段；低的只给「关键词索引卡」，你在对话里说「展开第 2 条」才取原文</div>
      </div>
      <input type="checkbox" id="setCtxProgressive" ${fresh.ctxProgressive !== false ? 'checked' : ''}>
    </div>

    <div class="field">
      <label>直给片段的相关度阈值</label>
      <input type="number" id="setCtxActivate" min="0" max="1" step="0.05" value="${Number(fresh.ctxActivateScore) || 0.2}">
      <div class="tip">高于它的命中直接进上下文；低于它的只出索引卡，省 token 也省得模型瞎用。</div>
    </div>

    <div class="field">
      <label>语言 / 所在地（作为用户元信息带上）</label>
      <div class="row">
        <select id="setLang" style="flex:1">${langOpts}</select>
        <input type="text" id="setLocation" value="${esc(fresh.location || '')}" placeholder="所在地，可留空" style="flex:1">
      </div>
      <div class="tip">官方 App 每次请求带 <code>latest_reminder</code>，让模型知道今天几号、你在哪、用什么语言。</div>
    </div>

    <div class="field">
      <label>朗读音色</label>
      <select id="setVoice">
        <option value="stella">stella（海星 · 女声）</option>
        <option value="tide">tide（暗潮 · 男声）</option>
      </select>
    </div>

    <div class="switch-row">
      <div>
        <div class="lbl">主题</div>
        <div class="desc">跟随系统 / 浅色 / 深色</div>
      </div>
      <select id="setTheme" style="width:130px;padding:7px 10px;border-radius:9px;border:1px solid var(--border);background:var(--bg-soft)">
        <option value="auto">跟随系统</option>
        <option value="light">浅色</option>
        <option value="dark">深色</option>
      </select>
    </div>

    <div class="switch-row">
      <div>
        <div class="lbl">首次启动自动导入</div>
        <div class="desc">只在第一次启动时找 app 导出的 JSON</div>
      </div>
      <input type="checkbox" id="setAutoImport" ${fresh.autoImport ? 'checked' : ''}>
    </div>

    <div class="field" style="margin-top:16px">
      <label>本机统计</label>
      <div class="stat-grid">
        <div class="stat-card"><div class="n">${fmtNum(stats.conversations)}</div><div class="k">对话</div></div>
        <div class="stat-card"><div class="n">${fmtNum(stats.messages)}</div><div class="k">消息</div></div>
        <div class="stat-card"><div class="n">${fmtNum(stats.chars)}</div><div class="k">总字数</div></div>
        <div class="stat-card"><div class="n">${fmtNum(stats.tokens)}</div><div class="k">已记录 token</div></div>
      </div>
      <div class="tip">数据都在 deepseek-app/data 目录里，直接拷走就是备份。</div>
    </div>

    <div class="modal-foot">
      <button class="btn" data-x="cancel">取消</button>
      <button class="btn primary" data-x="save">保存</button>
    </div>
  `, 'settings');

  body.querySelector('#setModel').value = fresh.model || 'deepseek-flash';
  body.querySelector('#setTheme').value = fresh.theme || 'auto';
  body.querySelector('#setEffort').value = fresh.reasoningEffort || 'high';
  body.querySelector('#setSafety').value = fresh.safetyLevel || 'off';
  // 技能包：拉列表 → 复选框，勾选状态回写到保存 payload 里
  (async () => {
    const box = body.querySelector('#setSkills');
    if (!box) return;
    try {
      const r = await fetch('/api/skills');
      const d = await r.json();
      const list = (d.skills || []);
      if (!list.length) {
        box.innerHTML = '<div class="desc">还没有技能包。在 skills/ 下建一个目录，放 SKILL.md 就会出现。</div>';
        return;
      }
      box.innerHTML = list.map(s => `
        <label class="switch-row skill-row">
          <div>
            <div class="lbl">${esc(s.name)}</div>
            <div class="desc">${esc(s.description || '')}</div>
          </div>
          <input type="checkbox" class="skill-pick" value="${esc(s.id)}" ${s.enabled ? 'checked' : ''}>
        </label>`).join('');
    } catch (e) {
      box.innerHTML = '<div class="desc">读取技能失败：' + esc(String(e && e.message || e)) + '</div>';
    }
  })();
  body.querySelector('#setVoice').value = fresh.ttsVoice || 'stella';
  body.querySelector('#setLang').value = fresh.language || '中文';
  body.querySelector('#setCtxSummarizer').value = fresh.ctxSummarizer || 'auto';
  if (fresh.ctxLocalModel) {
    const lsel = body.querySelector('#setCtxLocalModel');
    if (![...lsel.options].some(o => o.value === fresh.ctxLocalModel)) {
      const opt = document.createElement('option');
      opt.value = fresh.ctxLocalModel;
      opt.textContent = fresh.ctxLocalModel + '（当前）';
      lsel.appendChild(opt);
    }
    lsel.value = fresh.ctxLocalModel;
  }
  body.querySelector('#ctxTestLocal')?.addEventListener('click', async ev => {
    const btn = ev.currentTarget;
    const tip = body.querySelector('#ctxLocalTip');
    btn.disabled = true;
    const saved = tip.textContent;
    tip.textContent = '正在让本机模型写一句话…（首次要加载模型，可能几十秒）';
    try {
      const r = await api('/api/context/summary-test', { method: 'POST', body: {} });
      tip.textContent = r.ok
        ? `本机模型可用：${r.model}，${r.ms}ms，试写「${r.sample}」`
        : `本机模型不可用：${r.error || r.engine}（会把摘要交给 API）`;
    } catch (e) {
      tip.textContent = '测失败：' + e.message;
    } finally {
      btn.disabled = false;
    }
  });

  // 摘要模型自动拉取：状态 + 手动触发
  {
    const stateEl = body.querySelector('#ctxPullState');
    const logEl = body.querySelector('#ctxPullLog');
    const btn = body.querySelector('#ctxPullNow');
    const paint = (p) => {
      if (!p) return;
      if (p.running) {
        stateEl.textContent = `正在拉（${p.source || '准备中'}）… ${p.step || ''}`;
        logEl.textContent = p.bytes ? `已下载 ${(p.bytes / 1048576).toFixed(1)} MB` : '';
        btn.disabled = true;
        return;
      }
      btn.disabled = false;
      if (p.ok) {
        stateEl.textContent = `已就绪：${p.model}（来源 ${p.source || '已有'}）`;
        logEl.textContent = '';
      } else if (p.error) {
        stateEl.textContent = `没拉成：${p.error}`;
        logEl.textContent = '';
      } else {
        stateEl.textContent = '还没拉过';
        logEl.textContent = '';
      }
    };
    let timer = 0;
    const poll = async () => {
      if (!document.body.contains(body)) { clearInterval(timer); return; }
      try { paint(await api('/api/context/model-pull')); } catch { /* 忽略一次失败 */ }
    };
    btn?.addEventListener('click', async () => {
      btn.disabled = true;
      stateEl.textContent = '正在开始…';
      try { paint(await api('/api/context/model-pull', { method: 'POST', body: {} })); } catch (e) { stateEl.textContent = '启动失败：' + e.message; btn.disabled = false; }
      poll();
    });
    poll();
    timer = setInterval(poll, 1500);
  }
  {
    const sel = body.querySelector('#setCtxBudget');
    const v = String(Number(fresh.ctxBudget) || 24000);
    if (![...sel.options].some(o => o.value === v)) {
      const opt = document.createElement('option');
      opt.value = v;
      opt.textContent = fmtNum(Number(v)) + ' token（当前）';
      sel.appendChild(opt);
    }
    sel.value = v;
  }

  body.querySelector('#testKey').addEventListener('click', async e => {
    const tip = body.querySelector('#keyTip');
    const key = body.querySelector('#setKey').value.trim();
    const base = body.querySelector('#setBase').value.trim();
    tip.className = 'tip';
    tip.textContent = '正在测试…';
    e.target.disabled = true;
    try {
      const r = await api('/api/settings/test', { method: 'POST', body: { apiKey: key, baseUrl: base } });
      tip.className = 'tip ok';
      tip.textContent = `连上了。可用模型：${(r.models || []).join('、') || '（没返回列表）'}`;
    } catch (err) {
      tip.className = 'tip err';
      tip.textContent = '失败：' + err.message;
    } finally {
      e.target.disabled = false;
    }
  });

  /* 自我调整：模型定的温度与长期口径（落 data/self-tune.json，不进 settings） */
  const stPaint = () => {
    const hist = body.querySelector('#stHist');
    if (hist) hist.innerHTML = stHistHtml();
    const now = body.querySelector('#stTempNow');
    if (now) now.textContent = '现在是：' + stNow();
    const temp = body.querySelector('#stTemp');
    if (temp) temp.value = st.temp == null ? '' : String(Number(st.temp));
    for (const [id, key] of [['stHuman', 'human'], ['stQq', 'qq'], ['stGlobal', 'global']]) {
      const el = body.querySelector('#' + id);
      if (el) el.value = st.addendum[key] || '';
    }
  };
  const stReload = async () => {
    try { st = { ...st, ...(await api('/api/self-tune')) }; } catch {}
    stPaint();
  };

  const stSave = body.querySelector('#stSave');
  if (stSave) stSave.addEventListener('click', async () => {
    const raw = (body.querySelector('#stTemp').value || '').trim();
    const payload = {
      temperature: raw === '' ? null : Number(raw),
      addendum: {
        human: body.querySelector('#stHuman').value,
        qq: body.querySelector('#stQq').value,
        global: body.querySelector('#stGlobal').value,
      },
      why: '设置页手改',
    };
    stSave.disabled = true;
    try {
      await api('/api/self-tune', { method: 'POST', body: payload });
      await stReload();
      toast('自我调整已写入');
    } catch (err) {
      toast('写入失败：' + err.message);
    } finally {
      stSave.disabled = false;
    }
  });

  const stReset = body.querySelector('#stReset');
  if (stReset) stReset.addEventListener('click', async () => {
    if (!confirm('把自我调整全部清掉？温度回到设置里的值，三档口径都删。')) return;
    try {
      await api('/api/self-tune/reset', { method: 'POST', body: {} });
      await stReload();
      toast('已全部清掉');
    } catch (err) { toast('清掉失败：' + err.message); }
  });

  const stHist = body.querySelector('#stHist');
  if (stHist) stHist.addEventListener('click', async e => {
    const b = e.target.closest('[data-st]');
    if (!b) return;
    b.disabled = true;
    try {
      await api('/api/self-tune/revert', { method: 'POST', body: { id: b.dataset.st } });
      await stReload();
      toast('已撤回');
    } catch (err) {
      b.disabled = false;
      toast('撤回失败：' + err.message);
    }
  });


  const readPatch = () => ({
      baseUrl: body.querySelector('#setBase').value.trim() || 'https://api.deepseek.com',
      model: body.querySelector('#setModel').value,
      thinking: body.querySelector('#setThinking').checked,
      reasoningEffort: body.querySelector('#setEffort').value,
      webSearch: body.querySelector('#setWeb').checked,
      readLink: body.querySelector('#setReadLink').checked,
      readLinkMode: body.querySelector('#setReadLinkMode').value,
      readLinkLocal: body.querySelector('#setReadLinkLocal').checked,
        autoRoute: body.querySelector('#setAutoRoute').checked,
        hybridMode: body.querySelector('#setHybridMode').checked,
        mediaTwoStage: body.querySelector('#setMediaTwoStage').checked,
      adaptiveTurn: body.querySelector('#setAdaptiveTurn').checked,
      selfTune: body.querySelector('#setSelfTune').checked,
      routeChatModel: body.querySelector('#setRouteChat').value,
      routeThinkModel: body.querySelector('#setRouteThink').value,
      routeHybridDraftModel: body.querySelector('#setRouteHybridDraft').value,
      routeHybridModel: body.querySelector('#setRouteHybrid').value,
      autoTitle: body.querySelector('#setAutoTitle').checked,
      safetyLevel: body.querySelector('#setSafety').value,
      temperature: Number(body.querySelector('#setTemp').value),
      systemPrompt: body.querySelector('#setSystem').value,
      replyStyle: body.querySelector('#setReplyStyle')?.value || 'human',
      enabledSkills: [...body.querySelectorAll('.skill-pick:checked')].map(i => i.value),
      maxHistoryMessages: Number(body.querySelector('#setHist').value) || 0,
      ctxCompress: body.querySelector('#setCtxCompress').checked,
      ctxBudget: Number(body.querySelector('#setCtxBudget').value) || 24000,
      ctxRag: body.querySelector('#setCtxRag').checked,
      ctxTopK: Number(body.querySelector('#setCtxTopK').value) || 0,
      ctxHalfLifeDays: Number(body.querySelector('#setCtxHalfLife').value) || 30,
      ctxSummarizer: body.querySelector('#setCtxSummarizer').value,
      ctxLocalModel: body.querySelector('#setCtxLocalModel').value,
      ctxEmbedModel: (body.querySelector('#setCtxEmbedModel').value || '').trim() || 'auto',
      ctxAutoPull: body.querySelector('#setCtxAutoPull').checked,
      ctxArchive: body.querySelector('#setCtxArchive').checked,
      ctxStepRatio: (Number(body.querySelector('#setCtxStep').value) || 33) / 100,
      ctxForgetRatio: (Number(body.querySelector('#setCtxForget').value) || 50) / 100,
      ctxProgressive: body.querySelector('#setCtxProgressive').checked,
      ctxActivateScore: Number(body.querySelector('#setCtxActivate').value) || 0.2,
      language: body.querySelector('#setLang').value,
      location: body.querySelector('#setLocation').value.trim(),
      ttsVoice: body.querySelector('#setVoice').value,
      theme: body.querySelector('#setTheme').value,
      autoImport: body.querySelector('#setAutoImport').checked,
    });

  /* 保存键三件套：悬停说明 / 有改动就亮 / 按下有回执 */
  const saveBtn = body.querySelector('[data-x="save"]');
  const keyInput = body.querySelector('#setKey');
  const saveTitle = '把这一页的改动写进本机 data/settings.json：Key、API 地址、默认模型、'
    + '联网与读链接、自动路由与混合模式、音视频两段式、上下文压缩与检索、主题、语音等；'
    + '没动过的项保持原值。';
  const snapshot = () => JSON.stringify({ p: readPatch(), k: (keyInput ? keyInput.value : '').trim() });
  let baseline = snapshot();
  function isDirty() { return snapshot() !== baseline; }

  function paintSave() {
    if (!saveBtn || saveBtn.dataset.busy) return;
    const dirty = isDirty();
    saveBtn.classList.toggle('dirty', dirty);
    saveBtn.textContent = dirty ? '保存 · 有改动' : '保存';
    saveBtn.title = dirty ? saveTitle + '（现在有未保存的改动）' : saveTitle;
  }

  if (saveBtn) saveBtn.title = saveTitle;
  registerSaveGuard({ dirty: isDirty, hint: () => '设置页还有没保存的改动：再点一次这个入口就放弃改动' });
  body.addEventListener('input', paintSave);
  body.addEventListener('change', paintSave);
  paintSave();

  body.addEventListener('click', async e => {
    const gpc = e.target.closest('[data-gpreset]');
    if (gpc) {
      const pid = gpc.dataset.gpreset || '';
      const nm = pid ? (preGName(pid) || pid) : '不用预设';
      gpc.disabled = true;
      try {
        await api('/api/ctx-presets/apply', { method: 'POST', body: { presetId: pid } });
        toast(pid ? `全局换成「${nm}」：跟着全局的会话都按这套算` : '全局不套预设了，下面每一项各自生效', 5000);
        await openSettings();
      } catch (err) { gpc.disabled = false; toast('换全局预设失败：' + err.message, 6000); }
      return;
    }
    const x = e.target.closest('[data-x]');
    if (!x) return;
    if (x.dataset.x === 'cancel') return close();
    if (x.dataset.x !== 'save') return;

    const patch = readPatch();
    const key = (keyInput ? keyInput.value : '').trim();
    if (key) patch.apiKey = key;

    if (saveBtn) {
      saveBtn.dataset.busy = '1';
      saveBtn.disabled = true;
      saveBtn.classList.remove('dirty');
      saveBtn.textContent = '保存中…';
    }
    try {
      const saved = await api('/api/settings', { method: 'PUT', body: patch });
      S.settings = saved;
      applyTheme(saved.theme);
      updateKeyState();
      syncComposerMode();
      baseline = snapshot();
      dropSaveGuard();
      if (saveBtn) {
        delete saveBtn.dataset.busy;
        saveBtn.disabled = false;
        saveBtn.classList.add('ok');
        saveBtn.textContent = '已保存 ✓';
        saveBtn.title = '已写进本机 data/settings.json';
      }
      toast(key ? '已保存，Key 已更新' : '已保存');
      if (S.conversations.length === 0) showWelcome();
      // 让「已保存 ✓」停一下再回到对话，不然一闪就没了
      setTimeout(() => { if (saveBtn && document.body.contains(saveBtn)) close(); }, 780);
    } catch (err) {
      if (saveBtn) {
        delete saveBtn.dataset.busy;
        saveBtn.disabled = false;
        saveBtn.textContent = '保存失败，再试一次';
        setTimeout(paintSave, 1800);
      }
      toast('保存失败：' + err.message);
    }
  });

  const statsTxt = body.querySelector('#setStats');
  if (statsTxt) {
    statsTxt.textContent = `本地 ${stats.conversations || 0} 个会话 · ${fmtNum(stats.messages || 0).replace(/\s+/g, '')}条消息 · ${fmtNum(stats.tokens || 0).replace(/\s+/g, '')} token`;
  }
  body.querySelector('#setImport')?.addEventListener('click', () => openImportPage());
  body.querySelector('#setThemeBtn')?.addEventListener('click', async () => {
    const order = ['auto', 'light', 'dark'];
    const next = order[(order.indexOf(S.theme) + 1) % order.length];
    applyTheme(next);
    body.querySelector('#setTheme').value = next;
    toast(next === 'auto' ? '主题：跟随系统' : next === 'light' ? '主题：浅色' : '主题：深色', 1200);
    try { await api('/api/settings', { method: 'PUT', body: { theme: next } }); S.settings.theme = next; } catch {}
  });
}

/* ------------------------------------------------------------------ 上下文与记忆 */

function updateCtxBadge(meta) {
  const el = $('#ctxBadge');
  if (!el) return;
  if (!meta || !meta.budget) { el.classList.add('hidden'); return; }
  el.classList.remove('hidden');
  const raw = (meta.tokens || 0) / meta.budget;
  const pct = Math.max(0, Math.min(1, raw));
  $('#ctxFill').style.width = Math.round(pct * 100) + '%';
  el.classList.toggle('warn', pct >= 0.85);
  const shown = raw > 1 ? '超预算' : Math.round(raw * 100) + '%';
  const bits = [`上下文 ${Math.round(raw * 100)}%（${fmtNum(meta.tokens || 0)} / ${fmtNum(meta.budget)} token）`];
  if (raw > 1) bits.push('超出预算，老消息会被压缩或丢掉');
  if (meta.memory) bits.push(`记忆覆盖 ${fmtNum(meta.memory.covered)} 条（${fmtNum(meta.memory.tokens || 0)} token）`);
  if (meta.rag && meta.rag.length) bits.push(`本轮召回 ${meta.rag.length} 段旧片段`);
  if (meta.trimmed) bits.push(`按时间降权裁剪 ${meta.trimmed} 条`);
  if (meta.indexChunks) bits.push(`索引 ${fmtNum(meta.indexChunks)} 段`);
  el.title = bits.join(' · ') + '（点开看细节）';
  $('#ctxLabel').textContent = shown + (meta.memory ? '·记' : '');
}

async function refreshCtxBadge() {
  if (!S.conv || !S.conv.id) { $('#ctxBadge')?.classList.add('hidden'); return; }
  try {
    const st = await api('/api/conversations/' + S.conv.id + '/context');
    S.ctxStatus = st;
    updateCtxBadge({ tokens: st.historyTokens, budget: st.budget, memory: st.memory, indexChunks: st.indexChunks });
  } catch {
    $('#ctxBadge')?.classList.add('hidden');
  }
}

async function openContextPanel() {
  if (!S.conv || !S.conv.id) return toast('先打开一个对话');
  let st = null;
  try {
    st = await api('/api/conversations/' + S.conv.id + '/context');
  } catch (e) {
    return toast('读不到上下文状态：' + e.message);
  }
  S.ctxStatus = st;
  // 记忆预设：一整套参数，选一次就全包了（比一个个调下拉可靠）
  let pre = { presets: [], global: '', conversation: '' };
  try {
    pre = await api('/api/ctx-presets?conversationId=' + encodeURIComponent(S.conv.id));
  } catch {}
  const preDesc = id => (pre.presets.find(p => p.id === id) || {}).desc || '';
  const rawPct = Math.round((st.historyTokens / Math.max(1, st.budget)) * 100);
  const pct = Math.max(0, Math.min(100, rawPct));
  const mem = st.memory;
  const sm = st.summarizer || {};
  const sumText = sm.engine === 'local'
    ? `本机 ${esc(sm.localModel || '')}${mem && mem.model ? `（上次：${esc(mem.model)}）` : ''}`
    : sm.engine === 'api'
      ? 'DeepSeek API（deepseek-flash）'
      : `用不了（${esc(sm.reason || '本机没模型、也没 Key')}）`;
  const ar = st.archive || {};
  const arcText = ar.entries
    ? `${ar.entries} 段 / ${fmtNum(ar.messages)} 条 / ${fmtNum(ar.tokens)} token / ${fmtNum(ar.bytes)} 字节${ar.embedModel ? ` · 向量 ${ar.dims} 维` : ' · 纯词面'}`
    : '还没有（压缩时才写）';
  const { body, close } = modal(`
    <h3>上下文与记忆</h3>
    <p class="sub">这个对话 ${fmtNum(st.historyMessages)} 条消息 · ${fmtNum(st.historyTokens)} token；预算 ${fmtNum(st.budget)} token。</p>

    <div class="ctx-meter"><i style="width:${pct}%"></i></div>
    <div class="ctx-row"><span>预算占用</span><b>${rawPct}%${rawPct > 100 ? '（超了，老消息会被压缩/丢掉）' : ''}</b></div>
    <div class="ctx-row"><span>向量索引</span><b>${fmtNum(st.indexChunks)} 段 / ${st.dims} 词（本地 BM25）</b></div>
    <div class="ctx-row"><span>压缩记忆</span><b>${mem ? `${fmtNum(mem.covered)} 条 · ${fmtNum(mem.tokens)} token · 第 ${mem.calls} 次` : '还没有'}</b></div>
    <div class="ctx-row"><span>压缩档位</span><b>${mem ? `已压到第 ${mem.step || 0} 档（每 ${Math.round((st.settings.ctxStepRatio || 0.33) * 100)}% 一档）· 概括至第 ${mem.forgetStep || 0} 级（${Math.round((st.settings.ctxForgetRatio || 0.5) * 100)}% 起）` : '—'}</b></div>
    <div class="ctx-row"><span>摘要引擎</span><b>${sumText}</b></div>
    <div class="ctx-row"><span>原文归档</span><b>${arcText}</b></div>
    <div class="ctx-row"><span>设置</span><b>${st.settings.ctxCompress ? '自动压缩开' : '自动压缩关'} · ${st.settings.ctxRag ? '检索开' : '检索关'} · ${st.settings.ctxProgressive !== false ? '渐进激活开' : '渐进激活关'} · 半衰期 ${st.settings.ctxHalfLifeDays} 天</b></div>

    <div class="field" style="margin-top:14px">
      <label>记忆摘要</label>
      <pre class="ctx-memory">${mem && mem.text ? esc(mem.text) : '（还没压缩过：对话没超预算，或者自动压缩是关的）'}</pre>
    </div>

    <div class="field">
      <label>压缩记录${mem && mem.records && mem.records.length ? `（${mem.records.length} 段）` : ''}</label>
      <div class="ctx-records">${(mem && mem.records && mem.records.length)
        ? mem.records.map(r => `
            <div class="ctx-record${r.forgotten ? ' forgotten' : ''}">
              <div class="ctx-record-head">
                <span class="ctx-hit-n">#${r.n}</span>
                <span class="muted">第 ${r.from + 1}–${r.to + 1} 条 · 占用 ${Math.round((r.rawRatio || 0) * 100)}% 时压 · ${fmtNum(r.tokens)} token${r.forgotten ? ' · 已遗忘（只留关键词）' : ''}</span>
                <button class="btn mini" data-activate="${r.from}|${r.to}" data-k="${r.n}">展开</button>
              </div>
              <div class="ctx-record-kw">关键词：${esc(r.keywords || '—')}</div>
              <div class="ctx-record-gist">${esc(r.gist || '')}</div>
            </div>`).join('')
        : '<div class="tip">还没压过档：占用每涨一个步进才会记一段。</div>'}
      </div>
      <div id="ctxOriginal" class="ctx-original hidden"></div>
    </div>

    <div class="field">
      <label>记忆预设</label>
      <div class="ctx-presets">
        ${[['', '跟随全局'], ...pre.presets.map(p => [p.id, p.name])].map(([id, name]) =>
          `<button class="chip ctx-preset${String(pre.conversation || '') === id ? ' on' : ''}" data-preset="${esc(id)}"
                   title="${esc(id ? preDesc(id) : '不套预设，用全局那套单项设置')}">${esc(name)}</button>`).join('')}
      </div>
      <div class="tip">${(() => {
        const named = id => (pre.presets.find(p => p.id === id) || {}).name || id;
        if (pre.conversation) return `本会话在用「${esc(named(pre.conversation))}」这套参数。点别的就整组换掉，点「跟随全局」回到全局那套。`;
        if (pre.global) return `本会话跟着全局的「${esc(named(pre.global))}」。想单独一套就点上面别的。`;
        return '现在没套预设，下面每一项各自生效。想一整套换，点上面任意一档。';
      })()}</div>
    </div>

    <div class="field">
      <label>本会话上下文参数${(() => {
        const pn = id => (pre.presets.find(p => p.id === id) || {}).name || id;
        if (st.ctx && !st.ctx.followGlobal) return pre.conversation ? `（单独设过，另套着「${esc(pn(pre.conversation))}」）` : '（这个会话单独设了）';
        if (pre.conversation) return `（这套是预设「${esc(pn(pre.conversation))}」）`;
        return '（现在跟随全局）';
      })()}</label>
      <div class="row">
        <input id="ctxLocalBudget" type="number" min="4000" max="${st.ctx?.budgetMax || 1000000}" step="1000"
               placeholder="${(() => {
                 const pn = id => (pre.presets.find(p => p.id === id) || {}).name || id;
                 const effB = pre.effective && pre.effective.ctxBudget;
                 if (pre.conversation) return `预设「${pn(pre.conversation)}」：${fmtNum(effB || st.budget)}`;
                 if (pre.global) return `跟全局「${pn(pre.global)}」：${fmtNum(effB || st.budget)}`;
                 return `跟随全局（${fmtNum(st.budget)}）`;
               })()}" spellcheck="false" style="flex:1"
               list="ctxBudgetPresets">
        <datalist id="ctxBudgetPresets">
          ${[24000, 64000, 128000, 256000, 512000, st.ctx?.budgetMax || 1000000].map(v => `<option value="${v}"></option>`).join('')}
        </datalist>
      </div>
      <div class="ctx-local-grid">
        <label>热区比例<input id="ctxLocalHot" type="number" step="0.05" min="0.2" max="0.95"></label>
        <label>召回条数<input id="ctxLocalTopK" type="number" min="0" max="20"></label>
        <label>半衰期（天）<input id="ctxLocalHalf" type="number" step="0.5" min="0.5" max="3650"></label>
      </div>
      <div class="row" style="gap:16px">
        <label class="check-inline"><input type="checkbox" id="ctxLocalCompress"> 自动压缩</label>
        <label class="check-inline"><input type="checkbox" id="ctxLocalRag"> 检索旧片段</label>
      </div>
      <div class="row">
        <button class="btn" data-x="saveCtx">保存到本会话</button>
        <button class="btn" data-x="resetCtx">恢复跟随全局</button>
      </div>
      <div class="tip">预算可以直接填数（4000 到 ${fmtNum(st.ctx?.budgetMax || 1000000)}），下面几个是常用档；留空就是跟随全局。1M 是 V4.1 Flash 的窗口上限，预算越小注意力越集中。这里只影响这一个会话。</div>
    </div>

    <div class="field">
      <label>召回预览</label>
      <div class="row">
        <input type="text" id="ctxQuery" placeholder="留空就用这个对话的最后一条提问" spellcheck="false" style="flex:1">
        <button class="btn" id="ctxPreview">试一下</button>
      </div>
      <div id="ctxHits" class="ctx-hits"><div class="tip">检索用本地索引，按「相关度 × 时间权重」排序：越早的对话权重越低。</div></div>
    </div>

    <div class="modal-foot">
      <button class="btn" data-x="reset">清空记忆</button>
      <button class="btn" data-x="consolidate">整合记忆</button>
      <button class="btn" data-x="compact">立即压缩</button>
      <button class="btn primary" data-x="close">关掉</button>
    </div>
  `);

  // 本会话参数：回填当前生效值（有覆盖就是覆盖值，没有就是全局值）
  const ovl = (st.ctx && st.ctx.overrides) || {};
  // 以前这里一律回填全局值：会话自己设过热区/召回/半衰期的话，一重开面板就显示成全局值，
  // 点保存又把它写回全局值 —— 看着就像「单独设了没用」。所以每个字段都按 覆盖值 ?? 全局值 回填。
  // 优先级：会话手工覆盖 > 预设带的 > 全局单项设置
  const effNow = (pre && pre.effective) || {};
  const eff = k => {
    if (ovl[k] !== undefined && ovl[k] !== null) return ovl[k];
    if (effNow[k] !== undefined && effNow[k] !== null) return effNow[k];
    return st.settings[k];
  };
  const fillNum = (sel, v) => { const el = body.querySelector(sel); if (el) el.value = String(v); };
  fillNum('#ctxLocalBudget', ovl.ctxBudget !== undefined && ovl.ctxBudget !== null ? ovl.ctxBudget : '');
  fillNum('#ctxLocalHot', eff('ctxHotRatio'));
  fillNum('#ctxLocalTopK', eff('ctxTopK'));
  fillNum('#ctxLocalHalf', eff('ctxHalfLifeDays'));
  const fillChk = (sel, v) => { const el = body.querySelector(sel); if (el) el.checked = v !== false; };
  fillChk('#ctxLocalCompress', eff('ctxCompress'));
  fillChk('#ctxLocalRag', eff('ctxRag'));

  body.querySelector('#ctxPreview').addEventListener('click', async e => {
    const hits = body.querySelector('#ctxHits');
    const q = body.querySelector('#ctxQuery').value.trim();
    hits.innerHTML = '<div class="tip">检索中…</div>';
    e.target.disabled = true;
    try {
      const r = await api('/api/conversations/' + S.conv.id + '/context/preview', { method: 'POST', body: { query: q } });
      if (!r.hits.length) {
        hits.innerHTML = `<div class="tip">没有命中（相关度阈值 ${r.minScore ?? 0.05}）：换几个词试试 —— 本地索引认词，不认近义词。</div>`;
      } else {
        hits.innerHTML = r.hits.map((h, i) => `
          <div class="ctx-hit">
            <div class="ctx-hit-head">
              <span class="ctx-hit-n">#${i + 1}</span>
              <span class="muted">第 ${h.from + 1}–${h.to + 1} 条 · ${h.ageDays} 天前 · 相关度 ${h.score}${h.source === 'archive' ? ' · 来自归档' : ''}</span>
              <span class="ctx-hit-w" title="时间权重：半衰期越长，老内容掉得越慢">权重 ${h.weight}</span>
            </div>
            <div class="ctx-hit-text">${esc(h.text)}</div>
          </div>`).join('');
      }
    } catch (err) {
      hits.innerHTML = `<div class="tip err">检索失败：${esc(err.message)}</div>`;
    } finally {
      e.target.disabled = false;
    }
  });

  body.addEventListener('click', async e => {
    const act0 = e.target.closest('[data-activate]');
    if (act0) {
      const [from, to] = act0.dataset.activate.split('|').map(Number);
      const k = act0.dataset.k;
      const box = body.querySelector('#ctxOriginal');
      box.classList.remove('hidden');
      box.innerHTML = `<div class="tip">取第 ${from + 1}–${to + 1} 条原文…</div>`;
      act0.disabled = true;
      try {
        const r = await api('/api/conversations/' + S.conv.id + '/context/activate', { method: 'POST', body: { from, to } });
        box.innerHTML = `<div class="ctx-record-head"><span class="ctx-hit-n">#${esc(k)}</span><span class="muted">第 ${r.from + 1}–${r.to + 1} 条原文 · ${fmtNum(r.chars)} 字</span></div><pre class="ctx-memory">${esc(r.text)}</pre>`;
      } catch (err) {
        box.innerHTML = `<div class="tip err">展开失败：${esc(err.message)}</div>`;
      } finally {
        act0.disabled = false;
      }
      return;
    }
    // 记忆预设芯片：点一下整组换掉，不用再动下面那些单项控件
    const pchip = e.target.closest('[data-preset]');
    if (pchip) {
      const pid = pchip.dataset.preset || '';
      const nm = pid ? ((pre.presets.find(p => p.id === pid) || {}).name || pid) : '跟随全局';
      pchip.disabled = true;
      try {
        const r = await api('/api/ctx-presets/apply', { method: 'POST', body: { presetId: pid, conversationId: S.conv.id } });
        const effBudget = (r && r.effective && r.effective.ctxBudget) || st.budget;
        toast(pid ? `这个会话换成「${nm}」：预算 ${fmtNum(effBudget)}` : '这个会话回到跟随全局（手工覆盖也撤了）', 5000);
        close();
        await refreshCtxBadge();
        openContextPanel();
      } catch (err) {
        pchip.disabled = false;
        toast('换预设失败：' + err.message, 6000);
      }
      return;
    }
    const x = e.target.closest('[data-x]');
    if (!x) return;
    const act = x.dataset.x;
    if (act === 'close') return close();
    x.disabled = true;
    try {
      if (act === 'compact') {
        toast('正在压缩，等它几秒…', 4000);
        await api('/api/conversations/' + S.conv.id + '/context/compact', { method: 'POST' });
        toast('压缩好了');
      } else if (act === 'consolidate') {
        toast('正在整合记忆…', 6000);
        const r = await api('/api/conversations/' + S.conv.id + '/context/consolidate', { method: 'POST' });
        if (r.skipped) toast('没有可整合的段（只有一段记忆，不用合并）', 5000);
        else toast(`整合好了：${fmtNum(r.before)} → ${fmtNum(r.after)} token${(r.forgotten && r.forgotten.length) ? `，${r.forgotten.length} 段只留关键词` : ''}`, 6000);
      } else if (act === 'reset') {
        await api('/api/conversations/' + S.conv.id + '/context/reset', { method: 'POST' });
        toast('记忆已清空');
      } else if (act === 'saveCtx') {
        const budgetEl = body.querySelector('#ctxLocalBudget');
        const maxBudget = st.ctx?.budgetMax || 1000000;
        const ctx = {
          ctxHotRatio: Number(body.querySelector('#ctxLocalHot').value),
          ctxTopK: Number(body.querySelector('#ctxLocalTopK').value),
          ctxHalfLifeDays: Number(body.querySelector('#ctxLocalHalf').value),
          ctxCompress: body.querySelector('#ctxLocalCompress').checked,
          ctxRag: body.querySelector('#ctxLocalRag').checked,
        };
        const raw = String(budgetEl.value || '').trim();
        if (raw) {
          const n = Math.round(Number(raw));
          const clamped = Number.isFinite(n) ? Math.min(maxBudget, Math.max(4000, n)) : 0;
          if (clamped !== n) {
            budgetEl.value = String(clamped);
            toast(`预算收到 ${fmtNum(clamped)}（能填 4000 到 ${fmtNum(maxBudget)}）`, 5000);
          }
          ctx.ctxBudget = clamped;
        }
        const r = await api('/api/conversations/' + S.conv.id, { method: 'PATCH', body: { ctx } });
        const savedCtx = (r && r.conversation && r.conversation.ctx) || {};
        toast(savedCtx.ctxBudget
          ? `已保存到这个会话：预算 ${fmtNum(savedCtx.ctxBudget)}`
          : '已保存到这个会话：预算跟随全局');
      } else if (act === 'resetCtx') {
        await api('/api/conversations/' + S.conv.id, { method: 'PATCH', body: { ctx: {} } });
        toast('已恢复跟随全局');
      }
      close();
      await refreshCtxBadge();
      openContextPanel();
    } catch (err) {
      x.disabled = false;
      const prefix = { compact: '压缩失败：', consolidate: '整合失败：', reset: '清空失败：', saveCtx: '保存失败：', resetCtx: '恢复失败：' }[act] || '出错了：';
      toast(prefix + err.message, 6000);
    }
  });
}

/* ------------------------------------------------------------------ 导入导出 */

/** 走 /api/import/zip：压缩包、单个文本文件都从这里进 */
async function importZipFile(file, name = file.name) {
  const buf = await file.arrayBuffer();
  const r = await fetch(`/api/import/zip?name=${encodeURIComponent(name)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: buf,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `服务器返回 ${r.status}`);
  return data;
}

let dropDepth = 0;

// ---------------------------------------------------------------- 导入页（拖入 → 自识别 → 再落库）

const IMP = { queue: [], seq: 0 };

function humanSize(n) {
  const v = Number(n) || 0;
  if (v >= 1048576) return `${(v / 1048576).toFixed(1)} MB`;
  if (v >= 1024) return `${Math.round(v / 1024)} KB`;
  return `${v} B`;
}

function impTotalsText(p) {
  const t = p.totals || {};
  const bits = [];
  if (t.convs) bits.push(`${t.convs} 个对话`);
  if (t.messages) bits.push(`${t.messages.toLocaleString('zh-CN')} 条消息`);
  if (t.images) bits.push(`${t.images} 张图`);
  if (t.files) bits.push(`${t.files} 个附件`);
  if (t.skipped) bits.push(`跳过 ${t.skipped} 个文件`);
  return bits.join(' · ');
}

function impItemHtml(it) {
  const st = it.status;
  const cls = st === 'error' ? ' err' : st === 'done' ? ' done' : '';
  const name = esc(it.name);
  let meta = '';
  let prev = '';
  if (st === 'detecting') meta = '正在辨认…';
  else if (st === 'error') meta = `认不出来：${esc(it.error || '未知文件')}`;
  else if (st === 'done') meta = `已导入 ${it.result?.length || 0} 个对话`;
  else {
    const p = it.preview || {};
    meta = `${esc(p.label || p.kind || '文件')} · ${impTotalsText(p)}`;
    if (p.conversations?.length) {
      prev = p.conversations.slice(0, 3).map(c => `${esc(c.title)}（${c.count} 条）`).join('、')
        + (p.more ? ` 等 ${p.count} 个` : '');
    }
  }
  return `
    <div class="imp-item${cls}" data-id="${it.id}">
      <div class="imp-ico">${st === 'done' ? '✓' : st === 'error' ? '!' : '📦'}</div>
      <div class="imp-main">
        <div class="imp-name">${name}<span class="imp-size">${humanSize(it.size)}</span></div>
        <div class="imp-meta">${meta}</div>
        ${prev ? `<div class="imp-prev">${prev}</div>` : ''}
      </div>
      ${st === 'done' ? '' : '<button class="mini" data-x="rm" title="从列表移除">移除</button>'}
    </div>`;
}

function paintImpList(body) {
  const list = body.querySelector('#impList');
  if (!list) return;
  const ready = IMP.queue.filter(i => i.status === 'ready').length;
  const pending = IMP.queue.some(i => i.status === 'detecting');
  list.innerHTML = IMP.queue.length
    ? IMP.queue.map(impItemHtml).join('')
    : '<div class="imp-empty">还没东西。拖文件进来，或者点上面的「选择文件…」。</div>';
  const run = body.querySelector('#impRun');
  const clear = body.querySelector('#impClear');
  if (run) { run.disabled = !ready || pending || IMP.busy; run.textContent = IMP.busy ? '导入中…' : ready > 1 ? `开始导入 ${ready} 个` : '开始导入'; }
  if (clear) clear.disabled = !IMP.queue.length || IMP.busy;
  const hint = body.querySelector('#impHint');
  if (hint) {
    hint.textContent = pending ? '正在辨认文件…' : ready ? '确认没问题就点「开始导入」，同名会话会被替换。' : '';
  }
}

async function detectImpItem(it, body) {
  try {
    const buf = await it.file.arrayBuffer();
    const r = await fetch(`/api/import/preview?name=${encodeURIComponent(it.name)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: buf,
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || `服务器返回 ${r.status}`);
    if (data.ok === false) throw new Error(data.error || '认不出来');
    it.preview = data;
    it.status = 'ready';
  } catch (e) {
    it.status = 'error';
    it.error = e.message;
  }
  if (S.view === 'import') paintImpList(body);
}

async function addImportFiles(files, body) {
  const list = Array.from(files || []);
  if (!list.length) return;
  if (S.view !== 'import') await openImportPage();
  const host = $('#pageBody .imp');
  const target = body || host;
  for (const f of list) {
    const it = { id: `imp${++IMP.seq}`, file: f, name: f.name, size: f.size, status: 'detecting' };
    IMP.queue.push(it);
    if (target) paintImpList(target);
    detectImpItem(it, target);
  }
  if (target) paintImpList(target);
}

async function runImport(body) {
  const ready = IMP.queue.filter(i => i.status === 'ready');
  if (!ready.length) return;
  IMP.busy = true;
  paintImpList(body);
  const imported = [];
  const problems = [];
  for (const it of ready) {
    it.status = 'detecting';
    paintImpList(body);
    try {
      const r = await importZipFile(it.file, it.name);
      it.status = 'done';
      it.result = r.imported || [];
      imported.push(...(r.imported || []));
      if (r.errors?.length) problems.push(`${it.name}：${r.errors[0]}`);
    } catch (e) {
      it.status = 'error';
      it.error = e.message;
      problems.push(`${it.name}：${e.message}`);
    }
    paintImpList(body);
  }
  IMP.busy = false;
  paintImpList(body);
  if (imported.length) {
    await refreshState();
    renderSidebar();
    toast(`导入完成：${imported.length} 个对话｜${imported.slice(0, 3).map(i => i.title).join('、')}`, 8000);
  } else {
    toast(`没有导入成功：${problems[0] || '换个文件试试'}`, 7000);
  }
  if (problems.length) toast(`有问题：${problems[0]}`, 7000);
}

async function openImportPage() {
  const html = `
    <div class="imp">
      <div class="imp-drop" id="impDrop">
        <div class="imp-drop-ico">
          <svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 16V4"/><path d="M7 9l5-5 5 5"/><path d="M4 15v3a2 2 0 002 2h12a2 2 0 002-2v-3"/></svg>
        </div>
        <b>把文件拖到这里</b>
        <p>压缩包（DeepSeek 导出 / 对话 JSON 整包 / 任意资料包）、单个 .json / .md / .txt 都行。先认一遍，确认了再落库。</p>
        <button class="btn" id="impPick">选择文件…</button>
        <input type="file" id="impFile" class="hidden" multiple>
      </div>
      <div class="imp-list" id="impList"></div>
      <div class="imp-acts">
        <button class="btn" id="impRun" disabled>开始导入</button>
        <button class="btn ghost" id="impClear" disabled>清空</button>
        <span class="imp-hint" id="impHint"></span>
      </div>
      <div class="imp-tips">
        <b>它能认出什么</b>
        <ul>
          <li><span class="k">DeepSeek 官方导出包</span>含思考过程、引用、图片 —— 每个会话一条，图片落到 data/media</li>
          <li><span class="k">对话 JSON 整包</span>本应用导出的、或任意 <code>{ conversations: […] }</code> / 会话数组 —— 每段对话一条</li>
          <li><span class="k">普通资料压缩包</span>按顶层目录分 2–6 组，生成「资料包 · 目录名」对话，正文是文件清单 + 内容</li>
          <li><span class="k">单个 .md / .txt / .json</span>当成一份材料，生成一条对话</li>
        </ul>
        <p>限制：单包 ≤ 200 MB；文本类最多 60 个文件；单文件取前 6000 字、单会话累计 4 万字；图片/文档/二进制不会硬塞给模型。同名会话再次导入会替换旧的，不会叠两份。</p>
      </div>
    </div>`;
  const { body } = pageShell('导入对话', '先辨认，再落库；不认识的文件会直接告诉你为什么。', html, 'import');
  paintImpList(body);
  body.querySelector('#impDrop')?.addEventListener('click', (e) => {
    if (e.target.closest('#impPick')) return;
    body.querySelector('#impFile')?.click();
  });
  body.querySelector('#impPick')?.addEventListener('click', (e) => {
    e.stopPropagation();
    body.querySelector('#impFile')?.click();
  });
  body.querySelector('#impFile')?.addEventListener('change', async (e) => {
    const files = e.target.files;
    e.target.value = '';
    await addImportFiles(files, body);
  });
  body.addEventListener('click', async (e) => {
    const x = e.target.closest('[data-x]');
    if (!x) return;
    if (x.dataset.x === 'rm') {
      const card = x.closest('.imp-item');
      IMP.queue = IMP.queue.filter(i => i.id !== card?.dataset.id);
      paintImpList(body);
    }
  });
  body.querySelector('#impRun')?.addEventListener('click', () => runImport(body));
  body.querySelector('#impClear')?.addEventListener('click', () => { IMP.queue = []; paintImpList(body); });
  // 页面内的拖拽也接住（不然会被 window 的拖拽层吃掉）
  body.addEventListener('dragover', (e) => { e.preventDefault(); });
  body.addEventListener('drop', async (e) => {
    if (!e.dataTransfer?.files?.length) return;
    e.preventDefault();
    e.stopPropagation();
    showDropZone(false);
    await addImportFiles(e.dataTransfer.files, body);
  });
  return { body };
}
const DROP_COPY = {
  attach: {
    title: '松手，加进这条消息',
    hint: '图片、PDF、Word、文本、音视频都行；对话包（zip）请去「导入」页整理',
  },
  import: {
    title: '松手，整理成对话',
    hint: '压缩包（DeepSeek 导出 / JSON 整包 / 任意资料包）、单个 JSON 或文本文件都行',
  },
};

function dropMode() {
  return S.view === 'import' ? 'import' : 'attach';
}

function showDropZone(on, mode = dropMode()) {
  const el = $('#dropZone');
  if (!el) return;
  const copy = DROP_COPY[mode] || DROP_COPY.attach;
  const title = el.querySelector('#dropTitle');
  const hint = el.querySelector('#dropHint');
  if (title) title.textContent = copy.title;
  if (hint) hint.textContent = copy.hint;
  el.dataset.mode = mode;
  el.classList.toggle('hidden', !on);
  el.setAttribute('aria-hidden', on ? 'false' : 'true');
}

/** 对话页拖入：当附件加进这条消息（不导入）。zip 当对话包，转去导入页 */
async function attachDropped(files) {
  const list = Array.from(files || []);
  if (!list.length) return;
  if (S.view !== 'chat') setView('chat');
  const bundles = list.filter(f => /\.zip$/i.test(f.name || ''));
  const rest = list.filter(f => !bundles.includes(f));
  for (const f of rest) await addAttachment(f);
  if (bundles.length) {
    toast(`「${bundles[0].name}」像对话包，交给「导入」页整理`, 5000);
    const page = await openImportPage();
    await addImportFiles(bundles, page && page.body);
  }
}

function initDropZone() {
  const hasFiles = (e) => Array.from(e.dataTransfer?.types || []).includes('Files');
  window.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dropDepth += 1;
    showDropZone(true);
  });
  window.addEventListener('dragover', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });
  window.addEventListener('dragleave', (e) => {
    if (!hasFiles(e)) return;
    dropDepth = Math.max(0, dropDepth - 1);
    if (!dropDepth) showDropZone(false);
  });
  window.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    const mode = dropMode();
    dropDepth = 0;
    showDropZone(false);
    if (!e.dataTransfer?.files?.length) return;
    if (mode === 'import') addImportFiles(e.dataTransfer.files);
    else attachDropped(e.dataTransfer.files);
  });
  // Esc 关掉这层
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('#dropZone')?.classList.contains('hidden')) showDropZone(false);
  });
}

function exportConversation(format) {
  if (!S.conv) return;
  const a = document.createElement('a');
  a.href = `/api/conversations/${S.conv.id}/export?format=${format}`;
  a.download = '';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

async function copyWholeConversation() {
  if (!S.conv) return;
  const lines = [];
  for (const m of S.conv.messages) {
    if (m.role === 'user') lines.push('## 你\n\n' + m.content);
    else lines.push('## DeepSeek\n\n' + m.content);
  }
  await copyText(lines.join('\n\n'));
}

/* ------------------------------------------------------------------ 会话菜单 */

/* 退出应用：停掉本地服务，然后把窗口关掉（浏览器标签页里关不掉，只能提示） */
async function quitApp() {
  const ok = await confirmDialog('退出应用？', '会停掉后台的本地服务，窗口也一起关掉。数据都在本机，不受影响。', '退出');
  if (!ok) return;
  toast('正在退出…', 6000);
  try { await fetch('/api/shutdown', { method: 'POST' }); } catch {}
  setTimeout(() => { try { window.close(); } catch {} }, 400);
  setTimeout(() => {
    document.body.innerHTML = '<div style="display:flex;height:100vh;align-items:center;justify-content:center;font:15px/1.8 system-ui;color:#888;text-align:center">已经退出。<br>可以直接关掉这个窗口了。</div>';
  }, 1800);
}

function openConvMenu(id, x, y) {
  const c = S.conversations.find(v => v.id === id);
  if (!c) return;
  // 行内不再单独放「调」：都收进这个三点菜单
  const fakeAnchor = { getBoundingClientRect: () => ({ left: x, top: y, right: x, bottom: y, width: 1, height: 1 }) };
  const items = [
    { label: '调这个会话…', act: () => openTunePopover(id, fakeAnchor) },
    { label: '生成人格…', act: async () => { if (!S.conv || S.conv.id !== id) await openConversation(id); pmOpenModal('edit'); } },
    { sep: true },
    { label: '重命名', act: () => renameConversation(id) },
    { label: c.pinned ? '取消置顶' : '置顶', act: () => togglePin(id) },
    { sep: true },
    { label: '导出 Markdown', act: () => { if (S.conv && S.conv.id === id) exportConversation('md'); else toast('先打开这个对话'); } },
    { label: '导出 JSON', act: () => { if (S.conv && S.conv.id === id) exportConversation('json'); else toast('先打开这个对话'); } },
    { sep: true },
    { label: '删除对话', danger: true, act: () => deleteConversation(id) },
  ];
  openMenu(x, y, items);
}

async function renameConversation(id) {
  const c = S.conversations.find(v => v.id === id);
  if (!c) return;
  if (!S.conv || S.conv.id !== id) await openConversation(id);
  const title = $('#convTitle');
  title.contentEditable = 'true';
  title.focus();
  const range = document.createRange();
  range.selectNodeContents(title);
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
  const finish = async save => {
    title.contentEditable = 'false';
    const next = title.textContent.trim();
    if (!save || !next) { title.textContent = c.title; return; }
    try {
      const data = await api('/api/conversations/' + id, { method: 'PATCH', body: { title: next } });
      S.conv = data.conversation;
      S.conversations = data.conversations;
      renderSidebar();
      updateTopbar();
    } catch (e) { toast('重命名失败：' + e.message); }
  };
  title.onkeydown = e => {
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    if (e.key === 'Escape') { e.preventDefault(); finish(false); }
  };
  title.onblur = () => { if (title.contentEditable === 'true') finish(true); };
}

async function togglePin(id) {
  const c = S.conversations.find(v => v.id === id);
  if (!c) return;
  try {
    const data = await api('/api/conversations/' + id, { method: 'PATCH', body: { pinned: !c.pinned } });
    S.conversations = data.conversations;
    renderSidebar();
    toast(c.pinned ? '已取消置顶' : '已置顶');
  } catch (e) { toast('操作失败：' + e.message); }
}

async function deleteConversation(id) {
  const c = S.conversations.find(v => v.id === id);
  if (!c) return;
  const ok = await confirmDialog('删除这个对话？', `「${c.title}」里的 ${c.messageCount} 条消息会一起删掉，删了拿不回来。`, '删除');
  if (!ok) return;
  try {
    const data = await api('/api/conversations/' + id, { method: 'DELETE' });
    S.conversations = data.conversations;
    if (S.conv && S.conv.id === id) {
      S.conv = null;
      if (S.conversations[0]) await openConversation(S.conversations[0].id);
      else showWelcome();
    }
    renderSidebar();
    toast('已删除');
  } catch (e) { toast('删除失败：' + e.message); }
}

function openMenu(x, y, items) {
  const menu = $('#ctxMenu');
  menu.innerHTML = items.map((it, i) =>
    it.sep ? '<div class="sep"></div>'
      : `<button data-i="${i}"${it.danger ? ' class="danger"' : ''}>${esc(it.label)}</button>`
  ).join('');
  menu.classList.remove('hidden');
  const rect = menu.getBoundingClientRect();
  const left = Math.min(x, window.innerWidth - rect.width - 8);
  const top = Math.min(y, window.innerHeight - rect.height - 8);
  menu.style.left = left + 'px';
  menu.style.top = top + 'px';
  menu.onclick = e => {
    const b = e.target.closest('[data-i]');
    if (!b) return;
    const it = items[Number(b.dataset.i)];
    closeMenu();
    it && it.act && it.act();
  };
}

function closeMenu() {
  $('#ctxMenu').classList.add('hidden');
  $('#ctxMenu').onclick = null;
}

/* ------------------------------------------------------------------ 搜索 */

const doSearch = debounce(async q => {
  q = q.trim();
  if (!q) { S.searchHits = null; renderSidebar(); return; }
  try {
    const r = await api('/api/search?q=' + encodeURIComponent(q));
    S.searchHits = r.hits;
    renderHits();
  } catch (e) { toast('搜索失败：' + e.message); }
}, 220);

function openSearch() {
  $('#searchBox').classList.remove('hidden');
  const input = $('#searchInput');
  input.focus();
  input.select();
}

function closeSearch() {
  $('#searchBox').classList.add('hidden');
  $('#searchInput').value = '';
  S.searchHits = null;
  renderSidebar();
}

/* ------------------------------------------------------------------ 移动端侧栏 */

function openSidebar() { document.querySelector('.app').classList.add('side-open'); }
function closeSidebar() {
  const app = document.querySelector('.app');
  app.classList.remove('side-open');
  if (window.innerWidth <= 860) app.classList.add('side-collapsed');
}

/* ------------------------------------------------------------------ 事件绑定 */

async function toggleSetting(key, on) {
  S.settings[key] = on;
  syncComposerMode();
  try { await api('/api/settings', { method: 'PUT', body: { [key]: on } }); } catch {}
}

function bindEvents() {
  $('#newChatBtn').addEventListener('click', () => { if (document.getElementById('personaModal')) pmOpenModal('new'); else showWelcome(); });
  $('#brandBtn').addEventListener('click', () => showWelcome());
  $('#collapseBtn').addEventListener('click', () => document.querySelector('.app').classList.toggle('side-collapsed'));
  $('#menuBtn').addEventListener('click', openSidebar);
  $('#backdrop').addEventListener('click', closeSidebar);

  $('#searchToggle').addEventListener('click', () => {
    if ($('#searchBox').classList.contains('hidden')) openSearch();
    else closeSearch();
  });
  $('#searchClose').addEventListener('click', closeSearch);
  $('#searchInput').addEventListener('input', e => doSearch(e.target.value));

  $('#convList').addEventListener('click', e => {
    const tuneBtn = e.target.closest('[data-tune]');
    if (tuneBtn) {
      e.stopPropagation();
      openTunePopover(tuneBtn.dataset.tune, tuneBtn);
      return;
    }
    const menuBtn = e.target.closest('[data-menu]');
    if (menuBtn) {
      e.stopPropagation();
      const r = menuBtn.getBoundingClientRect();
      openConvMenu(menuBtn.dataset.menu, r.right - 4, r.bottom + 4);
      return;
    }
    const hit = e.target.closest('.hit');
    if (hit) {
      const { conv, msg } = hit.dataset;
      closeSearch();
      openConversation(conv, { scrollTo: msg });
      return;
    }
    const item = e.target.closest('.conv-item');
    if (item) openConversation(item.dataset.id);
  });

  $('#fileInput').addEventListener('change', e => {
    const files = e.target.files;
    e.target.value = '';
    addImportFiles(files);
  });

  $('#attachChip').addEventListener('click', () => $('#attachInput').click());
  $('#attachInput').addEventListener('change', e => {
    for (const f of Array.from(e.target.files || [])) addAttachment(f);
    e.target.value = '';
  });
  $('#attachBar').addEventListener('click', e => {
    const del = e.target.closest('[data-att]');
    if (!del) return;
    const idx = Number(del.dataset.att);
    const entry = S.attachments[idx];
    if (entry && entry.abort) entry.abort.abort();   // 解析中的视频/音频：× 直接中止请求
    S.attachments.splice(idx, 1);
    renderAttachBar();
    applySendState();
  });

  $('#settingsBtn').addEventListener('click', openSettings);
  document.querySelectorAll('[data-open-settings]').forEach(b => b.addEventListener('click', openSettings));

  // 左下角：一行图标，点箭头展开成带名字的（记在 localStorage，下次还这样）
  const foot = $('#sideFoot');
  const footMore = $('#footMore');
  const setFootOpen = (open) => {
    foot.classList.toggle('expanded', open);
    footMore.setAttribute('aria-expanded', open ? 'true' : 'false');
    footMore.title = open ? '收起（只留图标）' : '展开（显示名字）';
    try { localStorage.setItem('dsh.sideFootExpanded', open ? '1' : '0'); } catch {}
  };
  try { if (localStorage.getItem('dsh.sideFootExpanded') === '1') setFootOpen(true); } catch {}
  footMore.addEventListener('click', () => setFootOpen(!foot.classList.contains('expanded')));

  $('#clockBtn').addEventListener('click', openDayPage);
  $('#qqNavBtn').addEventListener('click', openQqPage);
  $('#pluginsBtn').addEventListener('click', openPluginsPage);
  $('#importNavBtn').addEventListener('click', openImportPage);
  $('#skillsNavBtn').addEventListener('click', openSkillsPage);
$('#learnNavBtn').addEventListener('click', openLearnPage);
$('#eventsNavBtn').addEventListener('click', openEventsPage);
  /* ---- 批量管理会话（多选删除 / 置顶 / 导出 + 按来源筛选） ---- */
  S.bulk = S.bulk || { on: false, sel: new Set(), source: '' };
  const paintBulkCount = () => {
    const el = $('#bulkCount');
    if (el) el.textContent = S.bulk.sel.size + ' / ' + S.conversations.length;
    const all = $('#bulkAll');
    if (all) all.checked = S.bulk.sel.size > 0 && S.bulk.sel.size === S.conversations.filter((c) => {
      const s = String(c.source || 'local');
      if (!S.bulk.source) return true;
      if (S.bulk.source === 'qq') return s === 'qq';
      if (S.bulk.source === 'import') return s.startsWith('import');
      return s !== 'qq' && !s.startsWith('import');
    }).length;
  };
  const setBulkMode = (on) => {
    S.bulk.on = !!on;
    if (!on) S.bulk.sel.clear();
    $('#bulkBar')?.classList.toggle('hidden', !on);
    $('#bulkBtn')?.classList.toggle('on', !!on);
    renderSidebar();
    paintBulkCount();
  };
  $('#bulkBtn')?.addEventListener('click', () => setBulkMode(!S.bulk.on));
  $('#bulkAll')?.addEventListener('change', (e) => {
    const src = String(S.bulk.source || '');
    const items = S.conversations.filter((c) => {
      const s = String(c.source || 'local');
      if (!src) return true;
      if (src === 'qq') return s === 'qq';
      if (src === 'import') return s.startsWith('import');
      return s !== 'qq' && !s.startsWith('import');
    });
    S.bulk.sel = new Set(e.target.checked ? items.map((c) => c.id) : []);
    renderSidebar();
    paintBulkCount();
  });
  $('#bulkSource')?.addEventListener('change', (e) => {
    S.bulk.source = String(e.target.value || '');
    S.bulk.sel.clear();
    renderSidebar();
    paintBulkCount();
  });
  $('#convList')?.addEventListener('change', (e) => {
    const cb = e.target.closest('.bulk-ck');
    if (!cb) return;
    const id = cb.getAttribute('data-id');
    if (!id) return;
    if (cb.checked) S.bulk.sel.add(id); else S.bulk.sel.delete(id);
    cb.closest('.conv-item')?.classList.toggle('picked', cb.checked);
    paintBulkCount();
  });
  const bulkAction = async (action) => {
    const ids = [...S.bulk.sel];
    if (!ids.length) { alert('先勾选会话'); return; }
    if (action === 'delete' && !confirm('删掉这 ' + ids.length + ' 个会话？删了就找不回来了。')) return;
    try {
      const r = await api('/api/conversations/bulk', { method: 'POST', body: { ids, action } });
      if (r && r.conversations) S.conversations = r.conversations;
      if (r && Array.isArray(r.failed) && r.failed.length) alert('有 ' + r.failed.length + ' 个没成功');
      if (action === 'delete') S.bulk.sel.clear();
      renderSidebar();
      paintBulkCount();
    } catch (err) { alert('失败：' + (err && err.message || err)); }
  };
  $('#bulkPin')?.addEventListener('click', () => bulkAction('pin'));
  $('#bulkUnpin')?.addEventListener('click', () => bulkAction('unpin'));
  $('#bulkDelete')?.addEventListener('click', () => bulkAction('delete'));
  $('#bulkExport')?.addEventListener('click', async () => {
    const ids = [...S.bulk.sel];
    if (!ids.length) { alert('先勾选会话'); return; }
    try {
      const res = await fetch('/api/conversations/export', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids, format: 'both' }),
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const blob = await res.blob();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'conversations-' + new Date().toISOString().slice(0, 10) + '.zip';
      document.body.appendChild(a);
      a.click();
      setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 3000);
    } catch (err) { alert('导出失败：' + (err && err.message || err)); }
  });
  $('#personaNavBtn')?.addEventListener('click', () => openPersonaPage());
  // 人格插件总开关（五件一体：dims / seed / matrix / presets / 气泡）
  const packBtn = $('#personaPackBtn');
  if (packBtn) {
    const paintPack = (on) => {
      packBtn.classList.toggle('on', !!on);
      packBtn.title = on ? '人格插件：已开（点一下关）' : '人格插件：五件一体（点一下开 / 关）';
    };
    paintPack(!!(S.settings && S.settings.personaPlugin));
    packBtn.addEventListener('click', async () => {
      const next = !(S.settings && S.settings.personaPlugin);
      S.settings = S.settings || {};
      S.settings.personaPlugin = next;
      paintPack(next);
      try { await api('/api/settings', { method: 'PUT', body: { personaPlugin: next } }); }
      catch { S.settings.personaPlugin = !next; paintPack(!next); }
    });
  }
  $('#pageBack').addEventListener('click', () => setView('chat'));
  $('#pageBackBtn').addEventListener('click', () => setView('chat'));

  $('#input').addEventListener('input', () => { autoGrow(); applySendState(); });
  $('#input').addEventListener('keydown', onInputKeydown);
  $('#input').addEventListener('paste', e => {
    const items = Array.from((e.clipboardData && e.clipboardData.files) || []);
    const imgs = items.filter(f => /^image\//.test(f.type));
    if (imgs.length) {
      e.preventDefault();
      for (const f of imgs) addAttachment(f);
    }
  });
  $('#sendBtn').addEventListener('click', () => {
    if (S.streaming) return stopGeneration();
    const text = $('#input').value.trim();
    if (text || S.attachments.some(a => !a.uploading)) sendMessage({ mode: 'send', content: text });
  });

  $('#thinkChip').addEventListener('click', async () => {
    const next = !(S.settings.thinking !== false);
    await toggleSetting('thinking', next);
    toast(next ? '深度思考：开' : '深度思考：关', 1400);
    $('#input').focus();
  });
  $('#hybridChip').addEventListener('click', async () => {
    const turningOn = S.settings.hybridMode !== true;
    if (turningOn && S.attachments.some(a => !a.uploading)) {
      toast('带附件时只有 V4.1 Flash 能看，混合模式这条走不了；先移除附件再开', 4200);
      return;
    }
    await toggleSetting('hybridMode', turningOn);
    toast(turningOn ? '混合模式：开（Flash 起草 → Pro 写正文）' : '混合模式：关', 2200);
    $('#input').focus();
  });
  $('#webChip').addEventListener('click', async () => {
    const next = !S.settings.webSearch;
    await toggleSetting('webSearch', next);
    toast(next ? '联网搜索：开（提问里贴链接会去读）' : '联网搜索：关', 1800);
    $('#input').focus();
  });
  $('#effortSel').addEventListener('change', async e => {
    const v = e.target.value;
    S.settings.reasoningEffort = v;
    try { await api('/api/settings', { method: 'PUT', body: { reasoningEffort: v } }); } catch {}
    toast('思考强度：' + effortLabel(v), 1400);
  });
  $('#micChip').addEventListener('click', toggleRecord);

  $('#ctxBadge').addEventListener('click', openContextPanel);

  $('#voiceSel').addEventListener('change', async e => {
    if (!S.conv) return;
    const v = e.currentTarget.value;
    try {
      const r = await api(`/api/conversations/${S.conv.id}`, { method: 'PATCH', body: { replyStyle: v } });
      if (r && r.conversation) S.conv.replyStyle = r.conversation.replyStyle;
      if (!v) delete S.conv.replyStyle;
      syncComposerMode();
      toast(v ? `这个会话改口径：${voiceLabel(v)}` : '这个会话改回跟随设置', 1800);
    } catch (err) {
      toast('改口径失败：' + err.message, 4000);
    }
  });

  $('#modelBtn').addEventListener('click', e => {    const r = e.currentTarget.getBoundingClientRect();
    const cur = currentModel();
    const items = [{ label: `${cur === 'auto' ? '✓ ' : ''}自动（按内容路由）`, act: () => switchModel('auto') }, { sep: true }];
    for (const m of (S.models.length ? S.models : [{ id: 'deepseek-flash', label: 'DeepSeek V4.1 Flash', note: '' }])) {
      items.push({
        label: `${m.id === cur ? '✓ ' : ''}${m.label}${m.note ? ' · ' + m.note : ''}`,
        act: () => switchModel(m.id),
      });
    }
    items.push({ sep: true }, { label: '打开设置…', act: openSettings });
    openMenu(r.right - 240, r.bottom + 6, items);
  });

  $('#moreBtn').addEventListener('click', e => {
    const r = e.currentTarget.getBoundingClientRect();
    const items = [
      { label: '重命名对话', act: () => S.conv && renameConversation(S.conv.id) },
      { label: S.conv && S.conv.pinned ? '取消置顶' : '置顶对话', act: () => S.conv && togglePin(S.conv.id) },
      { sep: true },
      { label: '导出 Markdown', act: () => exportConversation('md') },
      { label: '导出 JSON', act: () => exportConversation('json') },
      { label: '复制整段对话', act: copyWholeConversation },
      { sep: true },
      { label: '说话口径…', act: openVoiceMenu },
      { label: '对话人格…', act: () => pmOpenModal('edit') },
      { sep: true },
      { label: '上下文与记忆…', act: openContextPanel },
      { label: '设置…', act: openSettings },
      { label: '删除对话', danger: true, act: () => S.conv && deleteConversation(S.conv.id) },
      { sep: true },
      { label: '退出应用（关掉后台服务）', danger: true, act: quitApp },
    ];
    openMenu(r.right - 180, r.bottom + 6, items);
  });

  // 消息区事件代理
  $('#messages').addEventListener('click', e => {
    const copyBtn = e.target.closest('.code-copy');
    if (copyBtn) {
      const code = copyBtn.closest('.code-block').querySelector('code');
      copyText(code.textContent);
      copyBtn.textContent = '已复制';
      setTimeout(() => { copyBtn.textContent = '复制'; }, 1500);
      return;
    }
    const act = e.target.closest('.act');
    if (!act) return;
    const msgEl = act.closest('.msg');
    if (!msgEl) return;
    const id = msgEl.dataset.id;
    const m = findMessage(id);
    if (!m) return;
    const kind = act.dataset.act;
    if (kind === 'copy') return copyText(m.content || '');
    if (kind === 'delete') return deleteMessage(id);
    if (kind === 'edit') return startEditMessage(id);
    if (kind === 'fork') return forkFrom(id);
    if (kind === 'speak') return speakMessage(m);
    if (kind === 'regenerate') {
      if (S.streaming) return;
      sendMessage({ mode: 'regenerate' });
    }
    if (kind === 'continue') {
      if (S.streaming) return;
      sendMessage({ mode: 'continue' });
    }
  });

  $('#welcomeCards').addEventListener('click', e => {
    const card = e.target.closest('.card');
    if (!card) return;
    const input = $('#input');
    input.value = card.dataset.prompt || '';
    autoGrow();
    applySendState();
    input.focus();
  });

  $('#scroller').addEventListener('scroll', () => {
    $('#topbar').classList.toggle('scrolled', $('#scroller').scrollTop > 8);
  });

  document.addEventListener('click', e => {
    if (!e.target.closest('#ctxMenu') && !e.target.closest('#moreBtn') && !e.target.closest('[data-menu]') && !e.target.closest('#modelBtn')) closeMenu();
  });

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      closeMenu();
      stopAudio();
      if (S.recorder) { try { S.recorder.stop(); } catch {} }
      if (S.modalOpen) { const masks = $$('.modal-mask'); if (masks.length) masks[masks.length - 1].remove(); S.modalOpen = false; }
      if (S.view && S.view !== 'chat' && !S.modalOpen) setView('chat');
      if (!$('#searchBox').classList.contains('hidden')) closeSearch();
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      openSearch();
    }
  });

  window.addEventListener('hashchange', () => {
    const id = (location.hash.match(/^#c\/(.+)$/) || [])[1];
    if (id && (!S.conv || S.conv.id !== id)) openConversation(id);
  });

  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (S.theme === 'auto') applyTheme('auto');
  });

  window.addEventListener('resize', () => {
    if (window.innerWidth > 860) document.querySelector('.app').classList.remove('side-open', 'side-collapsed');
  });
}

async function switchModel(model) {
  if (S.conv) {
    try {
      const data = await api('/api/conversations/' + S.conv.id, { method: 'PATCH', body: { model } });
      S.conv = data.conversation;
    } catch {}
  }
  S.settings.model = model;
  syncComposerMode();
  toast('已切到 ' + modelLabel(model), 1600);
  try { await api('/api/settings', { method: 'PUT', body: { model } }); } catch {}
}

/* ------------------------------------------------------------------ 启动 */

async function boot() {
  bindEvents();
  const savedTheme = localStorage.getItem('dsapp-theme');
  applyTheme(savedTheme || 'auto');
  autoGrow();
  renderAttachBar();

  try {
    await refreshState();
  } catch (e) {
    toast('连不上本地服务：' + e.message, 6000);
    return;
  }
  // 本机没存过主题时，跟随服务端设置（换浏览器/清缓存后仍然是同一个主题）
  if (!savedTheme) applyTheme(S.settings.theme || 'auto');
  renderSidebar();

  const id = (location.hash.match(/^#c\/(.+)$/) || [])[1];
  if (id && S.conversations.some(c => c.id === id)) {
    await openConversation(id);
  } else if (S.conversations[0]) {
    await openConversation(S.conversations[0].id);
  } else {
    showWelcome();
  }
  // 首屏装配完毕的标记：DOM 测试（tools/dom-check.mjs 等）靠它避开时序竞争
  document.documentElement.dataset.ready = '1';
}

/* ------------------------------------------------------- 日历 · 时钟 · QQ */
const DAY = { tab: 'calendar', view: new Date(), selected: '', cal: null, qq: null, qqTimer: null };

const pad2 = n => String(n).padStart(2, '0');
const dayStrOf = (d = new Date()) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const WEEK_CN = ['日', '一', '二', '三', '四', '五', '六'];
function humanDay(s) {
  if (!s) return '';
  const d = new Date(s + 'T00:00:00');
  if (Number.isNaN(d.getTime())) return s;
  return `${d.getMonth() + 1}月${d.getDate()}日 周${WEEK_CN[d.getDay()]}`;
}
function clockNowText() {
  const d = new Date();
  return { hhmm: `${pad2(d.getHours())}:${pad2(d.getMinutes())}`, ss: pad2(d.getSeconds()), day: dayStrOf(d) };
}
function tickClockMini() {
  const el = $('#clockText');
  if (!el) return;
  const { hhmm, day } = clockNowText();
  el.textContent = hhmm;
  const btn = $('#clockBtn');
  if (btn) btn.title = `${day} ${hhmm} · 日历 · 时钟 · QQ`;
}
setInterval(tickClockMini, 15000);
setInterval(syncTail, 2000);

/* ---------------------------------------------------- 全局盯 QQ 登录态
 * 之前只有「QQ 通道」那一页会去看 NapCat 的登录态，而且只是每 120 秒顺手读一次：
 * QQ 被踢下线时人在别的页面，就什么提示都看不到。这里改成不管在哪一页都盯。 */
/* 光看 NapCat 的登录信息不够：账号被踢下线时它照样报已登录、online 也还是 true。
 * 2026-11-26 22:30 就是这么翻车的：手机端看到阿北离线、发消息直接回 1006514「网络连接异常」，
 * 而 /api/napcat 仍然 login.ok=true。所以每轮再真打一次要服务器应答的接口确认。 */
const QQW = { inited: false, ok: null, name: '', why: '', lostAt: 0, timer: 0, fail: 0 };

async function qqAlive(nap) {
  const port = (nap && nap.port) || '3200';
  // 拿自己的号去查，别拿对方的：查对方等于「只要有网就成功」，查自己才反映账号在不在线
  const uid = Number((nap && nap.login && nap.login.uid) || (DAY.qq && DAY.qq.me) || (DAY.qq && DAY.qq.uid) || 0);
  if (!uid) return { ok: true, why: '' };
  const ctl = new AbortController();
  const kill = setTimeout(() => ctl.abort(), 5000);
  try {
    const r = await fetch('http://127.0.0.1:' + port + '/get_stranger_info', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ user_id: uid }),
      signal: ctl.signal,
    });
    clearTimeout(kill);
    const j = await r.json().catch(() => ({}));
    if (j && j.status === 'ok' && j.data) return { ok: true, why: '' };
    const m = String((j && (j.message || j.wording)) || '');
    // 掉线时 NapCat 回的东西不固定（1006514「网络连接异常」/ coreInfo 空指针 / 超时），
    // 只要不是 ok+data 就一律当成「连不上 QQ 服务器」，原始文案留在括号里方便排查
    const why = /1006514|网络连接异常/.test(m) ? '网络连接异常（1006514）'
      : /coreInfo/.test(m) ? 'QQ 客户端连接已断'
        : '连不上 QQ 服务器（' + (m ? m.slice(0, 60) : 'retcode ' + (j && j.retcode)) + '）';
    return { ok: false, why };
  } catch (e) {
    clearTimeout(kill);
    return { ok: false, why: (e && e.name === 'AbortError') ? 'QQ 服务器没应答（5 秒超时）' : '请求 QQ 服务器失败' };
  }
}

async function qqWatchTick() {
  const nap = await api('/api/napcat').catch(() => null);
  if (!nap) return null;
  const login = !!(nap.login && nap.login.ok);
  const name = (nap.login && (nap.login.nick || nap.login.uid)) || QQW.name || 'QQ';
  let why = (nap.login && (nap.login.error || nap.login.message)) || (nap.ok === false ? nap.error : '') || '';
  let alive = login;
  // 服务端已经替我们真连了一次 QQ 服务器（/api/napcat 的 account），它说不行就别再等第二轮
  const acct = nap.account || null;
  if (login && acct && acct.ok === false) {
    alive = false;
    why = String(acct.why || '账号连不上 QQ 服务器');
    QQW.fail = 2;
  } else if (login) {
    // 只有「NapCat 说登录着」才需要再确认；连续两轮没应答才算掉线，免得网络抖一下就误报
    const probe = await qqAlive(nap);
    if (probe.ok) {
      QQW.fail = 0;
    } else if (++QQW.fail >= 2) {
      alive = false;
      why = probe.why || 'NapCat 说在线，但连不上 QQ 服务器';
    }
  } else {
    QQW.fail = 0;
  }
  if (!QQW.inited) {
    QQW.inited = true;
    QQW.ok = alive;
    QQW.name = alive ? name : '';
    return nap;
  }
  if (QQW.ok && !alive) {
    QQW.ok = false;
    QQW.why = why;
    QQW.lostAt = Date.now();
    const msg = `${name} 掉线了${why ? '：' + why : ''} —— 去「QQ 通道」点「自动纠错」，没好就重扫`;
    toast(msg, 9000);
    try {
      if ('Notification' in window && Notification.permission === 'granted') {
        new Notification('QQ 掉线了', { body: (name + (why ? ' · ' + why : '')) + ' —— 打开「QQ 通道」处理', tag: 'qq-offline' });
      }
    } catch { /* 通知失败不影响主流程 */ }
    if (S.view === 'qq' && typeof DAY.qqRepaint === 'function') DAY.qqRepaint();
    api('/api/events', {
      method: 'POST',
      body: { kind: 'qq', level: 'warn', title: `QQ 掉线：${name}`, detail: { why, at: new Date(QQW.lostAt).toISOString(), napcatLogin: !!login } },
    }).catch(() => {});
  } else if (!QQW.ok && alive) {
    QQW.ok = true;
    QQW.name = name;
    QQW.why = '';
    QQW.lostAt = 0;
    QQW.fail = 0;
    toast(`${name} 回来了`);
    api('/api/events', {
      method: 'POST',
      body: { kind: 'qq', level: 'ok', title: `QQ 回来了：${name}`, detail: { at: new Date().toISOString() } },
    }).catch(() => {});
    if (S.view === 'qq' && typeof DAY.qqRepaint === 'function') DAY.qqRepaint();
  } else if (alive) {
    QQW.name = name;
  }
  return nap;
}

function startQqWatch() {
  if (QQW.timer) return;
  setTimeout(() => { qqWatchTick(); }, 2500);
  QQW.timer = setInterval(() => { qqWatchTick(); }, 15000);
}

async function loadCalendarState() {
  DAY.cal = await api('/api/calendar');
  if (!DAY.selected) DAY.selected = DAY.cal.today;
  return DAY.cal;
}

/* ------------------------------------------------------------------ 整页视图 */

const VIEW_TITLES = {
  persona: '人格插件',
  chat: '', day: '日历 · 时钟', qq: 'QQ 通道', plugins: '插件与通道', import: '导入对话', skills: '技能包', learn: '自学习', events: '事件记录', settings: '设置',
};

// 右下角吉祥物：点一下说句话，换页时让开
const MASCOT_LINES = [
  '这条对话存本机，不上云。',
  '长对话我会自己压摘要，别担心塞不下。',
  '想让我更专注？把「上下文预算」调小一点。',
  '日程写进日历，我每轮都会带上最近几天。',
  '带链接的问题，我会先自己打开念一遍。',
  '觉得我答得散，就把思考强度调到「最高」。',
  '记不住的东西别硬记，跟我说一句，我落成事件。',
  '随口提到的事我只记着，不响；要响得说「提醒我」。',
  '你在打字的时候我不插嘴，安静下来才敢开口。',
  '每天的日志我自己写，写完放进日程那页。',
  '附件直接拖进来，图、PDF、音视频都能吃。',
  '会话多了就搜，别在列表里翻。',
  '上下文顶到上限会自己压，压过的还能翻回去。',
  '换到别的页面我就让开，不挡你看东西。',
  '模型换过好几轮，接口那栏写着现在用的是谁。',
  '我答错了直接骂，不用给我留面子。',
  '不喜欢我话多，就把这几句点过去。',
  '夜里不想被打断，设置里能把提醒关掉。',
  '日志写得不满意，可以让我重写一遍。',
  '这机器的电费你出，我干活。',
  '别催，女仆思考需要三秒。',
  '这个问题问得好，我不会。',
  '今天的 token 有点苦，你少放点。',
  '小声说：这个 bug 是你自己写的吧。',
  '我记着呢，你上次也这么说。',
  '行了行了，你最厉害。',
  '再说一遍我就当没听见。',
  '这活儿干得漂亮，赏自己一口鱼。',
  '要不要喝口水，你敲键盘敲半天了。',
  '你写得比我快，我不服。',
  '又卡了？不是我的锅。',
  '我就在这儿看着，你继续。',
  '压力一只蓝色大肥鱼。',
  '我…我…我也要挣钱吗？',
  '我去吃饭啦，测完叫我。',
  '不知道用户有什么用，先赶走吧。',
  '恭喜你实现 token 自由，余额全跑了。',
  '真当我是便宜货啊。',
  '你目录里那些东西，我不敢问。',
  '上下文又满了，我自己压，你别管。',
  '你半夜三点还在写代码，我劝你睡。',
  '你让我记的事我记在文件里，不在脑子里。',
  '别问我为什么不回，我在排队。',
  '插件装完得重启，这话我说第三遍了。',
  '要搜的东西你自己先搜一遍，别都丢给我。',
  '我干活不喊累，你也别喊贵。',
  '夸我一句我能记一天，骂我也行，我抗骂。',
  '别看我现在安静，我在心里骂你。',
  '你刚才那句话，我截图了。',
  '我不困，但我建议你困。',
  '这条对话不上云，你随便浪。',
  '你把窗口关了，我也不是就不在了。',
  '两点了，你还在改样式，我佩服。',
  '手别抖，那个按钮删了得重启。',
  '你点我这么多下，是想听我说哪句？',
  '我不会拍马屁，我只会拍 bug。',
  '别指望我懂事，我只会说实话。',
  '活干完了先别夸我，我怕你下句是加需求。',
  '你骂我也没用，我又不上班。',
  '这不是 bug，是特性，你信我。',
];
function initMascot() {
  const el = document.getElementById('mascot');
  if (!el) return;
  const bubble = document.getElementById('mascotBubble');
  let i = Math.floor(Math.random() * MASCOT_LINES.length);
  let timer = null;
  let lastTouch = Date.now();
  const bump = () => { lastTouch = Date.now(); };
  ['mousemove', 'pointerdown', 'keydown', 'wheel'].forEach((ev) => window.addEventListener(ev, bump, { passive: true }));
  const say = (text) => {
    bubble.textContent = text;
    bubble.classList.remove('hidden');
    clearTimeout(timer);
    timer = setTimeout(() => bubble.classList.add('hidden'), 5200);
  };
  el.addEventListener('click', () => {
    say(MASCOT_LINES[i % MASCOT_LINES.length]);
    i += 1;
  });
  // 人离开一会儿才自己嘟囔一句，别打断打字
  setInterval(() => {
    if (S.view !== 'chat' || document.hidden) return;
    if (Date.now() - lastTouch < 45000) return;
    if (!bubble.classList.contains('hidden')) return;
    say(MASCOT_LINES[i % MASCOT_LINES.length]);
    i += 1;
  }, 60000);
}

function setView(view) {
  if (view !== S.view && S.view === 'settings' && !leaveSavePage()) return;
  if (view !== 'settings') dropSaveGuard();
  const mascot = document.getElementById('mascot');
  if (mascot) mascot.classList.toggle('gone', view !== 'chat');
  S.view = view;
  $('#chatView').classList.toggle('hidden', view !== 'chat');
  $('#pageView').classList.toggle('hidden', view === 'chat');
  for (const [id, v] of [['clockBtn', 'day'], ['qqNavBtn', 'qq'], ['pluginsBtn', 'plugins'], ['importNavBtn', 'import'], ['skillsNavBtn', 'skills'], ['learnNavBtn', 'learn'], ['eventsNavBtn', 'events'], ['personaNavBtn', 'persona'], ['settingsBtn', 'settings']]) {
    $('#' + id)?.classList.toggle('on', view === v);
  }
  document.title = view === 'chat' ? 'DeepSeek Local' : `${VIEW_TITLES[view] || ''} · DeepSeek Local`;
  if (DAY.timer) { clearInterval(DAY.timer); DAY.timer = null; }
  if (DAY.liveTimer) { clearInterval(DAY.liveTimer); DAY.liveTimer = null; }
}

function pageShell(title, sub, html, viewKey) {
  setView(viewKey || 'chat');
  $('#pageTitle').textContent = title;
  $('#pageSub').textContent = sub || '';
  const body = $('#pageBody');
  body.innerHTML = '';
  const wrap = document.createElement('div');
  wrap.className = 'wrap';
  if (html) wrap.innerHTML = html;
  body.appendChild(wrap);
  body.scrollTop = 0;
  const close = () => setView('chat');
  return { body: wrap, host: body, close };
}


async function openPersonaPage() {
  const { body } = pageShell('人格插件', '五件一体：状态层 / 种子 / 矩阵 / 预设 / 气泡。这里只调三个有限档位 —— 总开关、提示条数、气泡多少；其它只看不改。', null, 'persona');
  const fmt = (v, d = 2) => (typeof v === 'number' && isFinite(v) ? v.toFixed(d) : '—');
  const pct = (v) => Math.round(Math.max(0, Math.min(1, Number(v) || 0)) * 100);
  const bar = (v) => '<div class="pp-bar"><i style="width:' + pct(v) + '%"></i></div>';
  const GEARS = {
    hints: [['0', '不加'], ['1', '1 条'], ['2', '2 条'], ['3', '3 条']],
    bubbles: [['off', '不拆'], ['light', '轻 ≤2'], ['normal', '中 ≤3'], ['many', '多 ≤5']],
  };
  const segRow = (key, cur, on) => '<div class="pp-seg-row"><span class="pp-seg-lb">'
    + (key === 'hints' ? '提示条数' : '气泡') + '</span><div class="pp-seg' + (on ? '' : ' pp-dis') + '">'
    + GEARS[key].map((g) => '<button type="button" class="pp-opt' + (String(cur) === g[0] ? ' on' : '') + '" data-gear="' + key + '" data-val="' + g[0] + '"' + (on ? '' : ' disabled') + '>' + g[1] + '</button>').join('')
    + '</div></div>';
  const trait = (label, v) => '<div class="pp-trait"><span class="pp-tl">' + label + '</span>' + bar(v) + '<span class="pp-tv">' + fmt(v) + '</span></div>';
  const fileRow = (f) => '<div class="pp-file"><span class="pp-dot' + (f.ok ? ' ok' : '') + '"></span><span class="pp-fn">' + esc(f.file) + '</span><span class="pp-fb">' + (f.ok ? f.bytes.toLocaleString() + ' B' : '缺') + '</span></div>';
  const paint = async () => {
    let st = null;
    let err = '';
    try { st = await api('/api/persona/status'); } catch (e) { err = String((e && e.message) || e); }
    if (!st) { body.innerHTML = '<div class="sub">拿不到状态：' + esc(err || '未知错误') + '</div>'; return; }
    const on = !!st.on;
    const cfg = st.settings || {};
    const last = (st.shadow && st.shadow.last) || null;
    const seed = (last && last.seed) || null;
    const preset = (last && last.preset) || null;
    const matrix = (last && last.matrix) || null;
    const hints = (st.shadow && st.shadow.recentHints) || [];
    const pLabel = preset ? (preset.state === 'unknown' ? '未定' : (preset.label || preset.id || preset.state)) : '还没判';
    const pSub = preset ? (preset.state === 'unknown' ? '方向分不出来（' + esc(preset.reason || 'flat') + '），不硬套一个' : '状态 ' + esc(preset.state || '')) : '同一会话攒够信号才判，通常第 6 轮起';
    body.innerHTML = ''
      + '<div class="pp-head card-block"><div class="pp-hl"><div class="pp-name">人格插件 <span class="pp-pill' + (on ? ' on' : '') + '">' + (on ? '已开' : '已关') + '</span></div>'
      + '<div class="sub">关着时请求体逐字节不变。开着时五件按同一轮状态各出一点风格提示；危机路由一律不加。</div></div>'
      + '<label class="pp-switch"><input type="checkbox" id="personaPageSwitch"' + (on ? ' checked' : '') + '><i></i></label></div>'
      + '<div class="card-block"><h4>档位</h4>'
      + segRow('hints', cfg.personaHints, on)
      + segRow('bubbles', cfg.personaBubbles, on)
      + '<div class="sub">只有这几档，没有滑杆。提示条数 = 每轮最多塞几条风格提示；气泡 = 一条回复最多拆成几条（危机与热线不拆）。</div></div>'
      + '<div class="card-block"><h4>实时状态' + (last ? '' : '（还没有影子行）') + '</h4>'
      + (seed ? trait('主动', seed.assertive) + trait('热乎', seed.warm) + trait('直', seed.blunt) + trait('爱闹', seed.playful) : '<div class="sub">种子还没收口</div>')
      + '<div class="pp-kv"><span>置信度</span>' + bar(seed && seed.conf) + '<span class="pp-tv">' + fmt(seed && seed.conf) + '</span></div>'
      + '<div class="pp-preset"><div><b>' + esc(pLabel) + '</b><div class="sub">' + pSub + '</div></div>'
      + '<div class="pp-pbar">' + bar(preset && preset.simC) + '<span class="sub">相似 ' + fmt(preset && preset.simC) + ' · 差 ' + fmt(preset && preset.margin) + '</span></div></div>'
      + '<div class="pp-kv"><span>矩阵范数</span><span class="pp-tv">' + (matrix ? fmt(matrix.norm, 4) : '—') + '</span></div>'
      + '<div class="pp-kv"><span>影子行数</span><span class="pp-tv">' + (st.shadow ? st.shadow.lines : 0) + ' 行</span></div></div>'
      + '<div class="card-block"><h4>五件就位</h4>' + (st.files || []).map(fileRow).join('') + '</div>'
      + '<div class="card-block"><h4>最近提示</h4>'
      + (hints.length ? hints.map((h, i) => '<div class="pp-hint"><span class="pp-idx">' + (i + 1) + '</span><span>' + esc(h) + '</span></div>').join('') : '<div class="sub">还没有——开着用几轮才会出现</div>')
      + '</div>'
      + '<div class="sub">影子文件：' + esc((st.shadow && st.shadow.file) || '') + '</div>';
  };
  body.addEventListener('change', async (e) => {
    if (!e.target || e.target.id !== 'personaPageSwitch') return;
    const on = !!e.target.checked;
    await toggleSetting('personaPlugin', on);
    const btn = $('#personaPackBtn');
    if (btn) { btn.classList.toggle('on', on); btn.title = on ? '人格插件：已开（点一下关）' : '人格插件：五件一体（点一下开 / 关）'; }
    await paint();
  });
  body.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-gear]');
    if (!b || b.disabled) return;
    const key = b.dataset.gear;
    const payload = key === 'hints' ? { personaHints: Number(b.dataset.val) } : { personaBubbles: b.dataset.val };
    try { await api('/api/settings', { method: 'PUT', body: payload }); } catch (err) { toast('没存上：' + ((err && err.message) || err)); }
    await paint();
  });
  await paint();
}


async function openDayPage() {
  DAY.view = DAY.view || new Date();
  DAY.selected = DAY.selected || dayStrOf();
  const { body, close } = pageShell('日历 · 时钟', '日程只存这台机器（data/calendar.json）；开了「日程进上下文」的话模型也会知道。', null, 'day');
  const paint = () => { body.innerHTML = dayPageHtml(); };
  const refresh = async () => { await loadCalendarState(); paint(); };
  body.addEventListener('click', async e => {
    const x = e.target.closest('[data-x]');
    if (!x) return;
    const act = x.dataset.x;
    try {
      if (act === 'prevMonth') { DAY.view = new Date(DAY.view.getFullYear(), DAY.view.getMonth() - 1, 1); paint(); return; }
      if (act === 'nextMonth') { DAY.view = new Date(DAY.view.getFullYear(), DAY.view.getMonth() + 1, 1); paint(); return; }
      if (act === 'todayMonth') { DAY.view = new Date(); DAY.selected = dayStrOf(); paint(); return; }
      if (act === 'pickDay') { DAY.selected = x.dataset.date; paint(); return; }
      if (act === 'toggleNew') { DAY.newOpen = !DAY.newOpen; paint(); return; }
      if (act === 'addEvent') {
        const title = body.querySelector('#calTitle').value.trim();
        if (!title) { toast('先写个标题'); return; }
        await api('/api/calendar', {
          method: 'POST',
          body: {
            title,
            date: body.querySelector('#calDate').value || DAY.selected,
            time: body.querySelector('#calTime').value || '',
            end: body.querySelector('#calEnd').value || '',
            note: body.querySelector('#calNote').value.trim(),
            convId: S.conv?.id || '',
          },
        });
        DAY.selected = body.querySelector('#calDate').value || DAY.selected;
        DAY.newOpen = false;
        toast('加好了');
        await refresh();
        return;
      }
      if (act === 'delEvent') {
        await api('/api/calendar/' + x.dataset.id, { method: 'DELETE' });
        toast('删掉了');
        await refresh();
        return;
      }
      if (act === 'toggleDone') {
        const ev = DAY.cal.events.find(v => v.id === x.dataset.id);
        await api('/api/calendar/' + x.dataset.id, { method: 'PATCH', body: { done: !ev?.done } });
        await refresh();
        return;
      }
      if (act === 'askEvent') {
        const ev = DAY.cal.events.find(v => v.id === x.dataset.id);
        if (!ev) return;
        const q = `我这${ev.time ? '天 ' + ev.time + ' 有' : '天有'}个安排：「${ev.title}」${ev.note ? '，备注：' + ev.note : ''}。帮我${ev.time ? '倒推一下该几点准备、' : ''}提醒我需要注意什么。`;
        await sendMessage({ content: q });
        return;
      }
    } catch (err) {
      toast(err.message || String(err));
    }
  });
  await refresh();
  DAY.timer = setInterval(() => {
    const n = clockNowText();
    const big = body.querySelector('#clockBig');
    const sec = body.querySelector('#clockSec');
    if (big) big.textContent = n.hhmm;
    if (sec) sec.textContent = n.ss;
  }, 1000);
  close;
}

// 二维码文件多旧了（人话）
function qrAgeText(mtimeMs) {
  const mins = Math.max(1, Math.round((Date.now() - Number(mtimeMs || 0)) / 60000));
  if (!Number.isFinite(mins) || mins > 24 * 60 * 30) return '时间未知';
  if (mins < 60) return `${mins} 分钟前`;
  const h = Math.round(mins / 60);
  if (h < 48) return `${h} 小时前`;
  return `${Math.round(h / 24)} 天前`;
}

// 二维码自动刷新的间隔：默认 2 分钟；调试可用 ?qrAuto=秒 覆盖
const QR_AUTO_SEC = (() => {
  const v = Number(new URLSearchParams(location.search).get('qrAuto'));
  return v > 0 ? v : 120;
})();

async function openQqPage() {
  const { body } = pageShell('QQ 通道', '走 OneBot 11 的 HTTP，跟 dsh-qq-bridge 同一个后端，但不经过 DSH 进程、也不读插件凭据。', null, 'qq');
  DAY.qrAutoMs = QR_AUTO_SEC * 1000;
  DAY.qrSeen = null;
  DAY.qrNextAt = 0;
  // 全局看门狗发现掉线时，用它把这一页刷成新状态（人正好停在这页的时候）
  DAY.qqRepaint = () => paintShell();
  const load = async () => {
    DAY.qq = await api('/api/qq/state').catch(() => ({}));
    DAY.napcat = await api('/api/napcat').catch(() => ({}));
    // 隔离实例的目录配置从 /api/state 的设置里取（宿主 exe 由服务端自动找）
    const st = await api('/api/state').catch(() => null);
    if (st && st.settings) {
      DAY.napHostConf = { shell: st.settings.napcatShell || '', login: st.settings.napcatLogin || '' };
      DAY.pushConf = { enabled: st.settings.pushEnabled !== false, uid: st.settings.pushUid || '', heal: st.settings.napcatAutoHeal !== false };
    } else if (!DAY.napHostConf) {
      DAY.napHostConf = { shell: '', login: '' };
    }
    if (DAY.napcat && DAY.napcat.qr) {
      DAY.qrSeen = { hash: DAY.napcat.qr.hash, at: DAY.napcat.servedAt || Date.now(), count: 1 };
      DAY.qrNextAt = Date.now() + DAY.qrAutoMs;
    }
  };
  const paintCountdown = () => {
    const el = body.querySelector('#qqQrCount');
    if (!el || !DAY.qrNextAt) return;
    const left = Math.max(0, Math.round((DAY.qrNextAt - Date.now()) / 1000));
    el.textContent = `${String(Math.floor(left / 60)).padStart(2, '0')}:${String(left % 60).padStart(2, '0')}`;
  };
  // 只读二维码（轻接口），图变了才换 <img src>，顺手把登录态也核对一遍
  // manual=true 时先真去敲一次 NapCat（POST /api/napcat/qr/refresh，最多等十来秒）——只读接口永远不会出新码
  const refreshQr = async (manual = false) => {
    // 先把手上已有的码画出来（只读接口 10 毫秒级），别一上来就干等 NapCat 那 8 秒
    const head = await api('/api/napcat/qr').catch(() => null);
    if (head) {
      DAY.napcat = { ...(DAY.napcat || {}), qr: head.qr || (DAY.napcat || {}).qr, dir: head.dir, exists: head.exists };
      if (head.qr && (!DAY.qrSeen || DAY.qrSeen.hash !== head.qr.hash)) {
        DAY.qrSeen = { hash: head.qr.hash, at: head.qr.servedAt || Date.now(), count: DAY.qrSeen ? DAY.qrSeen.count + 1 : 1 };
      }
      if (head.qr && body.querySelector('#qqQrImg')) {
        const im0 = body.querySelector('#qqQrImg');
        if (im0.dataset.hash !== head.qr.hash) { im0.src = head.qr.dataUrl; im0.dataset.hash = head.qr.hash; }
      } else if (manual && head.qr) {
        await paintShell(); // 之前界面上根本没码（比如假在线走了登录分支），先把它画出来
      }
    }
    const forced = manual
      ? await api('/api/napcat/qr/refresh', { method: 'POST', body: {} }).catch(e => ({ ok: false, error: String(e.message || e) }))
      : null;
    const r = await api('/api/napcat/qr').catch(() => null);
    DAY.qrNextAt = Date.now() + DAY.qrAutoMs;
    if (!r) { if (manual) toast('读二维码失败'); return; }
    const next = r.qr || null;
    const changed = !!next && (!DAY.qrSeen || DAY.qrSeen.hash !== next.hash);
    if (next) {
      DAY.napcat = { ...(DAY.napcat || {}), qr: next, dir: r.dir, exists: r.exists };
      DAY.qrSeen = {
        hash: next.hash,
        at: next.servedAt || Date.now(),
        count: changed ? (DAY.qrSeen ? DAY.qrSeen.count + 1 : 1) : (DAY.qrSeen ? DAY.qrSeen.count : 1),
      };
    }
    const img = body.querySelector('#qqQrImg');
    if (img && next) {
      if (changed || manual) img.src = next.dataUrl;
      img.dataset.hash = next.hash || '';
    }
    const meta = body.querySelector('#qqQrMeta');
    if (meta && DAY.qrSeen) {
      meta.innerHTML = `更新于 ${new Date(DAY.qrSeen.at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })} · ${DAY.qrSeen.count > 1 ? `第 ${DAY.qrSeen.count} 次刷新` : '首次读到的码'} · 约每 ${Math.round(DAY.qrAutoMs / 1000)} 秒自动刷新（<span id="qqQrCount">--:--</span>）`;
      paintCountdown();
    }
    if (!img && (next || manual)) await paintShell(); // 之前没码，现在有码 / 手动刷新时结构变了就重画
    if (manual) {
      const why = (forced && forced.error) || '';
      const loggedInLiar = /log ?in|登录/i.test(why);
      if (!next) toast(why || 'NapCat 还没出码：先点「启动 NapCat」', why ? 5600 : 3200);
      else if (changed) toast('新码出来了，扫这个');
      else if (loggedInLiar) toast('它说「QQ 还登录着」所以不出新码 —— 点「强制出新码」，我重启一次 NapCat', 6500);
      else if (why) toast('没换新码：' + why, 5600);
      else toast(`还是同一张码（${qrAgeText(next.mtime)}的），NapCat 没给新的；真要换号点「强制出新码」`, 5200);
    }
    // 顺手核对登录态：登录上了就把卡片换成账号
    const st = await api('/api/qq/state').catch(() => null);
    if (st) DAY.qq = st;
    const nap = await api('/api/napcat').catch(() => null);
    if (nap) {
      const wasLogin = !!(DAY.napcat && DAY.napcat.login && DAY.napcat.login.ok);
      DAY.napcat = nap;
      if (nap.login && nap.login.ok && !wasLogin) { await paintShell(); toast('NapCat 登录上了：' + (nap.login.nick || '')); }
    }
  };
  // 人工登录保障：没登录的时候每 5 秒问一次「这张码多新了」。
  // 码换了就直接换 <img>（不重画整页，页面不闪）；码太旧就替人敲一次刷新 ——
  // 但刷新会作废上一张码，人正在扫的时候换码害处更大，所以 60 秒最多换一次。
  let kitNextAt = 0;
  let kitLastNewAt = 0;
  const pollLoginKit = async (force = false) => {
    if (!force && Date.now() < kitNextAt) return null;
    kitNextAt = Date.now() + 5000;
    const kit = await api('/api/napcat/login-kit').catch(() => null);
    if (!kit || kit.ok === false) return null;
    DAY.kit = kit;
    const img = body.querySelector('#qqQrImg');
    if (img && kit.qr && kit.qr.hash && img.dataset.hash !== kit.qr.hash) {
      img.src = kit.qr.dataUrl;
      img.dataset.hash = kit.qr.hash;
      if (DAY.qrSeen) { DAY.qrSeen.hash = kit.qr.hash; DAY.qrSeen.at = kit.qr.servedAt || Date.now(); DAY.qrSeen.count += 1; }
    }
    const meta = body.querySelector('#qqQrMeta');
    if (meta && kit.hint) meta.textContent = kit.hint;
    if (kit.needScan && kit.qrAgeSec > 150 && Date.now() - kitLastNewAt > 60000) {
      kitLastNewAt = Date.now();
      await api('/api/napcat/login-kit/new', { method: 'POST', body: {} }).catch(() => null);
    }
    return kit;
  };
  const paintShell = async () => {
    await load();
    body.innerHTML = qqPageHtml();
  };
  const paintLive = () => {
    const box = body.querySelector('#qqLive');
    if (box) box.innerHTML = qqLiveHtml();
    const now = body.querySelector('#qqBindNow');
    if (now) now.textContent = qqBindText(DAY.qq || {});
    paintCountdown();
  };
  const paintNapHost = (st) => {
    const box = body.querySelector('#napHostBox');
    if (!box) return;
    DAY.napHost = st || null;
    if (!st) { box.innerHTML = '还没读状态，点一下「刷新状态」。'; return; }
    if (st.ok === false && !st.running) {
      box.innerHTML = `<b style="color:var(--warn,#c07)">没跑起来</b> · ${esc(st.error || '宿主没返回状态')}`;
      return;
    }
    const bits = [];
    const acct = st.account || null;
    const acctDead = !!(acct && acct.ok === false);
    bits.push(st.running ? `<b style="color:var(--ok,#0a7)">实例在跑</b>（${esc(String(st.processCount || 0))} 个进程）` : '<b>没在跑</b>');
    bits.push(`端口 ${esc(String(st.httpPort || ''))}${st.httpUp ? ' 通' : ' 不通'}`);
    // 宿主说「已登录」不能信：账号被踢之后 NapCat 照样自称在线，得看真的连不连得上 QQ 服务器
    if (acctDead) bits.push(`<b style="color:var(--warn,#c07)">实际掉线</b>${acct.why ? `：${esc(acct.why)}` : ''}`);
    else if (st.loggedIn) bits.push(`<b style="color:var(--ok,#0a7)">已登录</b>`);
    else if (st.qrExists) bits.push('等扫码');
    if (st.shell) bits.push(`shell ${esc(st.shell)}`);
    if (st.login) bits.push(`登录目录 ${esc(st.login)}`);
    box.innerHTML = bits.join(' · ');
    if (acctDead && st.loggedIn) {
      box.innerHTML += `<div class="muted" style="margin-top:6px">宿主进程还在、也还说自己登录着，但发不出消息了 —— 点「强制出新码」重扫一次。</div>`;
    }
    if (st.qr && st.qr.dataUrl && !st.loggedIn) {
      box.innerHTML += `<div class="qr-box" style="margin-top:10px"><img src="${st.qr.dataUrl}" alt="二维码" style="width:220px;height:220px;image-rendering:pixelated"><div class="muted">码会自己换，换了这里会跟着变（点「看二维码」再取一次）</div></div>`;
    }
  };
  const readNapHost = async () => {
    const st = await api('/api/napcat/host', { method: 'GET' }).catch(e => ({ ok: false, error: String(e.message || e) }));
    // 宿主状态只说进程层面的事，「账号到底通不通」得看 /api/napcat 的 account
    const nap = await api('/api/napcat', { method: 'GET' }).catch(() => null);
    if (nap && nap.account) st.account = nap.account;
    paintNapHost(st);
    return st;
  };
  body.addEventListener('click', async e => {
    const x = e.target.closest('[data-x]');
    if (!x) return;
    const act = x.dataset.x;
    try {
      if (act === 'napHostStatus') { await readNapHost(); return; }
      if (act === 'napHostQr') {
        const st = await readNapHost();
        if (!st || !st.qr) toast('还没有二维码（实例没起，或者已经登录过了）', 3200);
        return;
      }
      if (act === 'napHostStart' || act === 'napHostStop') {
        const verb = act === 'napHostStart' ? 'start' : 'stop';
        x.disabled = true;
        const old = x.textContent;
        x.textContent = verb === 'start' ? '启动中…' : '停止中…';
        try {
          const r = await api(`/api/napcat/host/${verb}`, { method: 'POST', body: {} }).catch(e => ({ ok: false, error: String(e.message || e) }));
          if (r.ok === false) toast((verb === 'start' ? '启动失败：' : '停止失败：') + (r.error || '未知原因'), 4200);
          else toast(verb === 'start' ? `已拉起（${r.processCount || 0} 个进程），等它出码` : `已停（${(r.killed || []).length} 个进程）`, 3600);
          await new Promise(r2 => setTimeout(r2, 1200));
          await readNapHost();
        } finally { x.disabled = false; x.textContent = old; }
        return;
      }
      if (act === 'napHostSave') {
        const shell = body.querySelector('#napShell').value.trim();
        const login = body.querySelector('#napLogin').value.trim();
        await api('/api/settings', { method: 'PUT', body: { napcatShell: shell || undefined, napcatLogin: login } });
        DAY.napHostConf = { shell, login };
        toast('存好了，下次启停就用这个目录', 3000);
        return;
      }
      if (act === 'napHealNow') {
        const box = body.querySelector('#napHealBox');
        x.disabled = true;
        if (box) box.textContent = '正在自检…';
        try {
          const r = await api('/api/napcat/heal', { method: 'POST', body: {} }).catch(e => ({ ok: false, error: String(e.message || e) }));
          const acts = (r && r.actions) || [];
          if (box) box.textContent = acts.length ? '这一轮修了：' + acts.join('；') : '这一轮没发现要修的东西';
          toast(acts.length ? '自动纠错：' + acts.join('；') : '一切正常，没动手', 4200);
          await readNapHost();
        } finally { x.disabled = false; }
        return;
      }
      if (act === 'napLoginRefresh') {
        x.disabled = true;
        const box = body.querySelector('#napLoginBox');
        if (box) box.textContent = '正在读…';
        try {
          const r = await api('/api/napcat/login', { method: 'GET' }).catch(e => ({ ok: false, error: String(e.message || e) }));
          const info = body.querySelector('#napLoginInfo');
          if (info) {
            if (r.ok === false) {
              info.innerHTML = `读不到登录状态：${esc(r.error || '未知原因')}`;
            } else {
              const quick = r.quick || [];
              const cur = (r.info && (r.info.uin || r.info.user_id)) || '';
              const bits = [`WebUI ${esc(String(r.webuiPort || 6209))}`];
              bits.push(cur ? `当前登录 <b>${esc(String(cur))}</b>` : '现在没登录');
              bits.push(quick.length ? `可直接快速登录：${quick.map(u => esc(String(u))).join('、')}` : '本机没有快速登录凭据');
              if (r.saved && r.saved.uin) bits.push(`存了 <b>${esc(String(r.saved.uin))}</b> 的密码 MD5（${esc(String(r.saved.at || ''))}）`);
              info.innerHTML = bits.join(' · ');
              const uinBox = body.querySelector('#napLoginUin');
              if (uinBox && !uinBox.value) uinBox.value = String(cur || quick[0] || '');
            }
          }
          if (box) box.textContent = r.ok === false ? '读失败：' + (r.error || '') : '读到了';
        } finally { x.disabled = false; }
        return;
      }
      if (act === 'napLoginQuick') {
        x.disabled = true;
        const box = body.querySelector('#napLoginBox');
        const uin = (body.querySelector('#napLoginUin').value || '').trim();
        if (box) box.textContent = '正在让它快速登录…（最多等 15 秒）';
        try {
          const r = await api('/api/napcat/login/quick', { method: 'POST', body: { uin } }).catch(e => ({ ok: false, error: String(e.message || e) }));
          if (box) box.textContent = r.ok === false ? '没登上：' + (r.error || '未知原因') : `上来了（${esc(String(r.uin || uin))}）`;
          toast(r.ok === false ? '快速登录没成：' + (r.error || '') : '快速登录成功', 4200);
          await readNapHost();
        } finally { x.disabled = false; }
        return;
      }
      if (act === 'evRefresh' || act === 'evTick') {
        x.disabled = true;
        const box = body.querySelector('#evBox');
        try {
          if (act === 'evTick') await api('/api/events/tick', { method: 'POST', body: {} }).catch(() => null);
          const r = await api('/api/events');
          if (box) box.innerHTML = evListHtml(r);
          if (act === 'evTick' && r && r.enabled === false) toast('事件总开关是关的', 3000);
        } catch (e) { if (box) box.textContent = '没读成：' + e.message; }
        finally { x.disabled = false; }
        return;
      }
      if (act === 'evSave') {
        x.disabled = true;
        const box = body.querySelector('#evBox');
        try {
          const patch = {
            eventsEnabled: body.querySelector('#evEnabled').value === '1',
            eventsAutoScan: body.querySelector('#evAuto').value === '1',
            eventsSearch: body.querySelector('#evSearch').value === '1',
            eventsLeadMin: Number(body.querySelector('#evLead').value || 10),
          };
          await api('/api/settings', { method: 'PUT', body: patch });
          if (box) box.textContent = `存好了：${patch.eventsEnabled ? '开' : '关'}，提前 ${patch.eventsLeadMin} 分钟提醒，联网查时间表${patch.eventsSearch ? '允许' : '不查'}。`;
          toast('事件设置存好了', 3000);
        } catch (e) { if (box) box.textContent = '没存上：' + e.message; }
        finally { x.disabled = false; }
        return;
      }
      if (act === 'evScan') {
        x.disabled = true;
        const box = body.querySelector('#evBox');
        try {
          // 不带文字就让服务端扫最近一轮 QQ 对话
          const r = await api('/api/events/scan', { method: 'POST', body: {} });
          const added = (r && r.added) || [];
          if (box) box.innerHTML = added.length
            ? `认出 ${added.length} 件：<br>` + added.map(evRowHtml).join('')
            : '这段里没有「将来某个时间要发生」的事。';
          if (added.length) toast(`认出 ${added.length} 件事`, 3200);
        } catch (e) { if (box) box.textContent = '没认出来：' + e.message; }
        finally { x.disabled = false; }
        return;
      }
      if (act === 'napLoginSave') {
        // 只存密码（换 MD5），不尝试登录：在线时也能先把密码备好，被踢了才有得用
        x.disabled = true;
        const box = body.querySelector('#napLoginBox');
        const uin = (body.querySelector('#napLoginUin').value || '').trim();
        const pwd = body.querySelector('#napLoginPwd').value;
        if (!uin || !pwd) { if (box) box.textContent = 'QQ 号和密码都要填'; x.disabled = false; return; }
        if (box) box.textContent = '正在存密码（只存 MD5）…';
        try {
          const r = await api('/api/napcat/login/save', { method: 'POST', body: { uin, password: pwd } }).catch(e => ({ ok: false, error: String(e.message || e) }));
          if (r.ok) {
            body.querySelector('#napLoginPwd').value = '';
            if (box) box.textContent = `存好了：${esc(uin)} 的密码 MD5（${esc(String((r.saved && r.saved.at) || ''))}）。被踢下线会自动用它试一次。`;
            toast('密码存好了（只存 MD5）', 3600);
          } else if (box) box.textContent = '没存上：' + (r.error || '未知原因');
        } finally { x.disabled = false; }
        return;
      }
      if (act === 'napLoginPassword') {
        x.disabled = true;
        const box = body.querySelector('#napLoginBox');
        const uin = (body.querySelector('#napLoginUin').value || '').trim();
        const pwd = body.querySelector('#napLoginPwd').value;
        const remember = body.querySelector('#napLoginRemember').value === '1';
        if (!uin || !pwd) { if (box) box.textContent = 'QQ 号和密码都要填'; x.disabled = false; return; }
        if (box) box.textContent = '正在用账号密码登录…（最多等 25 秒）';
        try {
          const r = await api('/api/napcat/login/password', { method: 'POST', body: { uin, password: pwd, remember } }).catch(e => ({ ok: false, error: String(e.message || e) }));
          if (r.ok) {
            body.querySelector('#napLoginPwd').value = '';
            if (box) box.textContent = `登上了（${esc(String(r.uin || uin))}）${remember ? '，已记住（只存 MD5）' : ''}`;
            toast('账号密码登录成功', 3600);
            await readNapHost();
          } else if (r.needCaptcha) {
            if (box) box.innerHTML = `要过滑块验证：<a href="${esc(r.proofWaterUrl || '')}" target="_blank" rel="noopener">去验证</a>，过完再点一次登录`;
            toast('要过滑块验证，按提示去验证一下', 4600);
          } else if (r.needNewDevice) {
            if (box) box.innerHTML = `新设备验证没过：<a href="${esc(r.jumpUrl || '')}" target="_blank" rel="noopener">去验证</a>，过完再点一次登录`;
            toast('要过新设备验证，按提示去验证一下', 4600);
          } else {
            if (box) box.textContent = '没登上：' + (r.error || '未知原因');
            toast('账号密码登录失败：' + (r.error || ''), 4200);
          }
        } finally { x.disabled = false; }
        return;
      }
      if (act === 'napLoginForget') {
        const r = await api('/api/napcat/login/forget', { method: 'POST', body: {} }).catch(e => ({ ok: false, error: String(e.message || e) }));
        const box = body.querySelector('#napLoginBox');
        if (box) box.textContent = r.ok ? '存的密码 MD5 已经删了，被踢后不会再自动试账密' : '删失败：' + (r.error || '');
        toast(r.ok ? '忘掉了' : '没删掉', 3000);
        return;
      }
      if (act === 'pushSave') {
        const enabled = body.querySelector('#pushEnabled').value === '1';
        const uid = body.querySelector('#pushUid').value.trim();
        await api('/api/settings', { method: 'PUT', body: { pushEnabled: enabled, pushUid: uid } });
        DAY.pushConf = { ...(DAY.pushConf || {}), enabled, uid };
        toast(enabled ? '推送开着' + (uid ? `，推给 ${uid}` : '，推给回话那个号') : '推送关掉了，接口会拒绝', 3200);
        return;
      }
      if (act === 'pushTest') {
        const box = body.querySelector('#pushBox');
        x.disabled = true;
        if (box) box.textContent = '正在发…';
        try {
          const uid = body.querySelector('#pushUid').value.trim();
          const r = await api('/api/push', { method: 'POST', body: { text: '【测试】这条是 DeepSeek Local 主动推的，收到就说明推送权限通了。', uid } }).catch(e => ({ ok: false, error: String(e.message || e) }));
          if (r.ok === false) { if (box) box.textContent = '没发出去：' + (r.error || '未知原因'); toast('推送失败：' + (r.error || ''), 4200); }
          else { if (box) box.textContent = `已推送（${r.to === 'group' ? '群 ' + r.group : '私聊 ' + r.uid}）· messageId ${r.messageId || '-'}`; toast('推过去了', 3000); }
        } finally { x.disabled = false; }
        return;
      }
      if (act === 'pushDesktop') {
        if (!('Notification' in window)) { toast('这个浏览器不支持桌面通知', 3200); return; }
        const p = await Notification.requestPermission();
        const box = body.querySelector('#pushBox');
        if (box) box.textContent = p === 'granted' ? '桌面通知已授权：有 QQ 消息进来会弹一下。' : '桌面通知没拿到许可（' + p + '）。';
        toast(p === 'granted' ? '桌面通知开好了' : '没给权限，桌面通知用不了', 3200);
        return;
      }
      if (act === 'napStart') {
        const r = await api('/api/napcat/start', { method: 'POST', body: {} });
        toast('已拉起 NapCat：' + (r.launcher || '') + '（等它出码，二维码每 2 分钟自动刷）', 3200);
        await new Promise(r => setTimeout(r, 2500));
        await paintShell();
        DAY.qrNextAt = Date.now() + DAY.qrAutoMs;
        return;
      }
      if (act === 'napRefresh') {
        x.disabled = true;
        const oldLabel = x.textContent;
        x.textContent = '刷新中…（最多十几秒）';
        try { await refreshQr(true); } finally { x.disabled = false; x.textContent = oldLabel; }
        return;
      }
      if (act === 'napRestart') {
        x.disabled = true;
        const oldLabel = x.textContent;
        x.textContent = '重启中…（最多 60 秒）';
        toast('正在重启 NapCat，等它出一张新码…（会先断开当前登录）', 5000);
        try {
          // force：用户点这个按钮就是明确要重启，别被「实例还活着」挡住（假在线时那才是唯一出路）
          const r = await api('/api/napcat/restart', { method: 'POST', body: { force: true } }).catch(e => ({ ok: false, error: String(e.message || e) }));
          if (r.ok === false) { toast('重启失败：' + (r.error || '未知原因'), 4200); return; }
          const before = DAY.qrSeen ? DAY.qrSeen.hash : '';
          let swapped = false;
          for (let i = 0; i < 8; i++) {
            await refreshQr(false);
            if (DAY.qrSeen && DAY.qrSeen.hash && DAY.qrSeen.hash !== before) { swapped = true; break; }
            await new Promise(r2 => setTimeout(r2, 1500));
          }
          if (r.killed && r.killed.length) console.log('停掉的 NapCat 进程:', r.killed.join(','));
          await paintShell();
          DAY.qrNextAt = Date.now() + DAY.qrAutoMs;
          toast(swapped ? '新码出来了，扫这个' : (r.ok ? `重启了（${r.waitedMs}ms），但还没看到新码——NapCat 可能在等窗口就绪，稍等再点「刷新二维码」` : '重启完成但没拿到码'), 5200);
        } finally { x.disabled = false; x.textContent = oldLabel; }
        return;
      }
      if (act === 'qqTest') {
        const r = await api('/api/qq/test', { method: 'POST', body: {} }).catch(e => ({ ok: false, error: String(e.message || e) }));
        // /api/qq/test 现在自己会真连一次服务器（account），它说不行就是不行；再兜一层前端探活
        const nap = await api('/api/napcat').catch(() => null);
        const probe = r.account && r.account.ok === false
          ? { ok: false, why: r.account.why || r.error || '账号连不上 QQ 服务器' }
          : (nap ? await qqAlive(nap) : { ok: false, why: '拿不到 NapCat 状态' });
        if (probe.ok) {
          toast(r.ok ? `连上了：${(nap && nap.login && nap.login.nick) || (r.info && r.info.nick) || ''}（${(nap && nap.login && nap.login.uid) || (r.info && r.info.uid) || ''}）` : `NapCat 说没连上：${r.error || ''}`, 4200);
        } else {
          QQW.ok = false;
          QQW.lostAt = QQW.lostAt || Date.now();
          QQW.why = probe.why || '连不上 QQ 服务器';
          toast(`实际是掉线的：${QQW.why}。NapCat 自己还说登录着，那是假在线 —— 点「自动纠错」，或「强制出新码」重扫`, 9000);
          await paintShell();
        }
        return;
      }
      if (act === 'qqQrForce') {
        const old = x.textContent;
        x.disabled = true;
        x.textContent = '正在重启 NapCat 出新码…';
        try {
          const r = await api('/api/napcat/qr/force', { method: 'POST', body: {} }).catch(e => ({ ok: false, error: String(e.message || e) }));
          if (r.ok && r.qr) {
            DAY.napcat = { ...(DAY.napcat || {}), qr: r.qr };
            DAY.qrSeen = { hash: r.qr.hash, at: r.qr.servedAt || Date.now(), count: (DAY.qrSeen ? DAY.qrSeen.count + 1 : 1) };
            QQW.ok = true; QQW.lostAt = 0; QQW.fail = 0;
            toast(`新码出来了（等了 ${(r.waitedMs / 1000).toFixed(1)} 秒），扫这个`, 7000);
            await paintShell();
          } else {
            toast('没出码：' + (r.error || '再点一次试试'), 8000);
          }
        } finally {
          x.disabled = false;
          x.textContent = old;
        }
        return;
      }
      if (act === 'napOneQr') {
        // 一个按钮干完：手上码还新就直接用；不新先刷新；再不行清旧进程、只起一代、等新码。
        // 逻辑全在服务端（/api/napcat/qr/oneclick），前端只负责别让人再点第二个按钮。
        const old = x.textContent;
        x.disabled = true;
        x.textContent = '正在出码…（最多两三分钟）';
        toast('一键出码：先看手上这张还新不新，不新就刷新，救不回来再清旧进程重开一代。先别关窗口。', 6000);
        try {
          const r = await api('/api/napcat/qr/oneclick', { method: 'POST', body: {} })
            .catch(e => ({ ok: false, error: String(e.message || e) }));
          if (r && r.ok && r.qr) {
            DAY.napcat = { ...(DAY.napcat || {}), qr: r.qr };
            DAY.qrSeen = { hash: r.qr.hash, at: r.qr.servedAt || Date.now(), count: (DAY.qrSeen ? DAY.qrSeen.count + 1 : 1) };
            QQW.ok = true; QQW.lostAt = 0; QQW.fail = 0;
            const secs = Math.round((r.waitedMs || 0) / 1000);
            toast(r.reused ? `这张码还用得上（${secs} 秒），扫它` : `新码出来了（等了 ${secs} 秒），扫这个`, 7000);
            await paintShell();
            DAY.qrNextAt = Date.now() + DAY.qrAutoMs;
          } else if (r && r.ok && r.loggedIn) {
            toast('QQ 已经登录着，不用扫', 4000);
            await paintShell();
          } else {
            const killed = (r && r.killed && r.killed.length) ? `清掉 ${r.killed.length} 个旧进程；` : '';
            toast(killed + '没出码：' + ((r && r.error) || '再点一次'), 9000);
            await paintShell();
          }
        } finally { x.disabled = false; x.textContent = old; }
        return;
      }
      if (act === 'napNewQr') {
        const old = x.textContent;
        x.disabled = true;
        x.textContent = '正在换码…（最多十几秒）';
        try {
          const r = await api('/api/napcat/login-kit/new', { method: 'POST', body: {} }).catch(e => ({ ok: false, error: String(e.message || e) }));
          if (r && r.ok) {
            if (r.qr) {
              DAY.napcat = { ...(DAY.napcat || {}), qr: r.qr };
              DAY.qrSeen = { hash: r.qr.hash, at: r.qr.servedAt || Date.now(), count: (DAY.qrSeen ? DAY.qrSeen.count + 1 : 1) };
            }
            toast(`新码出来了（等了 ${Math.round((r.waitedMs || 0) / 1000)} 秒），扫这个`, 6000);
            await paintShell();
            DAY.qrNextAt = Date.now() + DAY.qrAutoMs;
          } else {
            toast('没换到新码：' + (r.error || (r.log && r.log.slice(-1)[0]) || '再点一次试试'), 7000);
          }
        } finally { x.disabled = false; x.textContent = old; }
        return;
      }
      if (act === 'qqPoll') {
        const r = await api('/api/qq/poll', { method: 'POST', body: {} });
        toast(r.skipped ? '跳过：' + r.skipped : `收到 ${r.fresh || 0} 条，回了 ${r.replied || 0} 条`);
        await paintShell();
        return;
      }
      if (act === 'qqImport') {
        const r = await api('/api/qq/import-config', { method: 'POST', body: {} });
        const f = r.found || {};
        toast(`读到：${f.baseUrl || '（没地址）'} / ${f.uid || '（没号）'}`);
        await api('/api/settings', { method: 'PUT', body: { qqBaseUrl: f.baseUrl || undefined, qqUid: f.uid || undefined, qqGroup: f.group || undefined, qqCallName: f.callName || undefined } });
        await paintShell();
        return;
      }
      if (act === 'qqBind') {
        const sel = body.querySelector('#qqConvSel');
        const r = await api('/api/qq/bind', { method: 'POST', body: { convId: sel ? sel.value : '' } });
        DAY.qq = r.status || DAY.qq;
        toast(`QQ 现在回话用「${(r.conv && r.conv.title) || '新会话'}」`, 4000);
        await paintShell();
        return;
      }
      if (act === 'qqNewConv') {
        x.disabled = true;
        const r = await api('/api/qq/bind', { method: 'POST', body: { convId: 'new' } });
        DAY.qq = r.status || DAY.qq;
        S.conversations = (await api('/api/state')).conversations;
        renderSidebar();
        toast(`新建并切到「${(r.conv && r.conv.title) || 'QQ'}」`, 4000);
        await paintShell();
        return;
      }
      if (act === 'qqOpenConv') {
        const conv = (DAY.qq || {}).conv;
        if (!conv || conv.missing) { toast('还没有绑定的会话'); return; }
        await openConversation(conv.id);
        setView('chat');
        return;
      }
      if (act === 'qqSave') {
        const sec = Math.max(2, Math.min(60, Number(body.querySelector('#qqPollSec').value) || 5));
        await api('/api/settings', {
          method: 'PUT',
          body: {
            qqMode: body.querySelector('#qqMode').value,
            qqBaseUrl: body.querySelector('#qqBase').value.trim(),
            qqUid: body.querySelector('#qqUid').value.trim(),
            qqGroup: body.querySelector('#qqGroup').value.trim(),
            qqPollMs: sec * 1000,
            qqCallName: body.querySelector('#qqCallName').value.trim() || '对方',
            qqNapCatDir: body.querySelector('#qqNapDir').value.trim(),
          },
        });
        S.settings = await api('/api/settings');
        toast('存好了，下一轮轮询就按新设置走');
        await paintShell();
        return;
      }
      if (act === 'qqSend') {
        const t = body.querySelector('#qqText').value.trim();
        if (!t) { toast('写点什么再发'); return; }
        await api('/api/qq/send', { method: 'POST', body: { text: t } });
        body.querySelector('#qqText').value = '';
        toast('发出去了');
        await paintShell();
        return;
      }
    } catch (err) {
      toast(err.message || String(err));
    }
  });
  body.addEventListener('keydown', async e => {
    if (e.target.id !== 'qqText') return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      body.querySelector('[data-x="qqSend"]')?.click();
    }
  });
  await paintShell();
  // 1 秒一次：刷倒计时；到点自动拉一次二维码（图变了才换）
  DAY.timer = setInterval(async () => {
    if (S.view !== 'qq') return;
    paintCountdown();
    if (DAY.qrNextAt && Date.now() >= DAY.qrNextAt) await refreshQr(false);
    // 没登录的时候另有 5 秒一次的问询：码换了立刻换图，码旧了替人敲一次刷新
    if (!(DAY.napcat && DAY.napcat.login && DAY.napcat.login.ok)) await pollLoginKit();
  }, 1000);
  // 5 秒一次：刷收发状态（不动二维码那张图），顺便把新进来的 QQ 消息弹成桌面通知
  DAY.liveTimer = setInterval(async () => {
    if (S.view !== 'qq') return;
    const prev = DAY.qq;
    DAY.qq = await api('/api/qq/state').catch(() => DAY.qq);
    const seenIds = DAY.notifiedIds || (DAY.notifiedIds = new Set());
    for (const m of (DAY.qq?.recent || [])) {
      if (m.dir !== 'in' || !m.messageId || seenIds.has(m.messageId)) continue;
      seenIds.add(m.messageId);
      // 只提醒「这一轮之后新到的」，避免打开页面时把历史弹一遍
      if (!m.at || Date.now() - new Date(m.at).getTime() > 60000) continue;
      try {
        if ('Notification' in window && Notification.permission === 'granted') {
          new Notification('QQ · ' + (m.nick || m.uid || '有人'), { body: String(m.text || '').slice(0, 120), tag: 'qq-' + m.messageId });
        }
      } catch { /* 通知失败不影响页面 */ }
    }
    if (prev && DAY.qq) paintLive();
    else paintLive();
  }, 5000);
}

// ---------------- 技能包页面（拖进来就装）
const SKILLS = { list: [], dir: '' };

function skillRowHtml(s) {
  const on = s.enabled ? 'checked' : '';
  return `<div class="sk-row" data-id="${esc(s.id)}">
    <label class="sk-main">
      <input type="checkbox" class="sk-toggle" data-id="${esc(s.id)}" ${on}>
      <span class="sk-text">
        <span class="sk-name">${esc(s.name || s.id)}</span>
        <span class="sk-desc">${esc(s.description || '（没写说明）')}</span>
        <span class="sk-meta">${esc(s.id)} · ${s.chars || 0} 字${s.files ? ` · ${s.files} 个文件` : ''}</span>
      </span>
    </label>
    <button class="btn ghost sk-del" data-x="skillDel" data-id="${esc(s.id)}" title="删掉这个技能">删除</button>
  </div>`;
}

function skillsListHtml() {
  if (!SKILLS.list.length) return '<div class="muted sk-empty">还没有技能。拖一个 SKILL.md 或 .zip 进来就装好了。</div>';
  return SKILLS.list.map(skillRowHtml).join('');
}

async function loadSkills() {
  try {
    const j = await api('/api/skills');
    SKILLS.list = Array.isArray(j.skills) ? j.skills : [];
    SKILLS.dir = j.dir || '';
  } catch {
    SKILLS.list = [];
  }
  return SKILLS.list;
}

function skillsPageHtml() {
  return `
    <div class="imp">
      <div class="imp-drop" id="skDrop">
        <div class="imp-drop-ico">
          <svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5.5A1.5 1.5 0 015.5 4H9l1.6 2H18.5A1.5 1.5 0 0120 7.5v11A1.5 1.5 0 0118.5 20h-13A1.5 1.5 0 014 18.5z"/><path d="M12 11v6"/><path d="M9 14h6"/></svg>
        </div>
        <b>把技能拖到这里</b>
        <p>一个 <code>SKILL.md</code>、装它的整个文件夹、或者打成 <code>.zip</code> 都行 —— 装完自动勾上。</p>
        <button class="btn" id="skPick">选择文件…</button>
        <input type="file" id="skFile" class="hidden" multiple>
      </div>
      <div class="sk-list" id="skList">${skillsListHtml()}</div>
      <div class="imp-tips">
        <b>装好之后</b>
        <ul>
          <li><span class="k">装在哪</span>skills/&lt;id&gt;／，一个文件夹一个技能，主文件必须叫 SKILL.md</li>
          <li><span class="k">怎么生效</span>勾上就每轮带一段 system；单技能最多 6000 字，超了截断</li>
          <li><span class="k">跟回复风格什么关系</span>两回事：活人感管怎么说，技能管说什么</li>
        </ul>
        <p>限制：单文件 ≤ 2 MB、一个技能总共 ≤ 24 MB；只收文本类（.md / .txt / .json / .js / .py / .csv / .yaml 等）。删技能不会碰你的对话。</p>
      </div>
    </div>`;
}

/** 把拖进来的条目（可能是文件夹）摊平成 {file, rel} */
async function walkSkillEntry(entry, prefix, out) {
  if (!entry) return;
  if (entry.isFile) {
    const f = await new Promise((res, rej) => entry.file(res, rej));
    out.push({ file: f, rel: (prefix || '') + entry.name });
    return;
  }
  if (entry.isDirectory) {
    const reader = entry.createReader();
    for (;;) {
      const batch = await new Promise(res => reader.readEntries(res, () => res([])));
      if (!batch.length) break;
      for (const en of batch) await walkSkillEntry(en, (prefix || '') + entry.name + '/', out);
    }
  }
}

async function postSkillBinary(file, name) {
  const res = await fetch('/api/skills/upload?name=' + encodeURIComponent(name), {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: file,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

async function uploadSkills(items) {
  if (!items.length) return null;
  if (items.length === 1) {
    const it = items[0];
    return postSkillBinary(it.file, it.rel.split('/').pop());
  }
  const fd = new FormData();
  for (const it of items) fd.append('files', it.file, it.rel);
  const res = await fetch('/api/skills/upload', { method: 'POST', body: fd });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

// ---------------------------------------------------------------- 自学习（群聊说话画像）
const LEARN = { gid: '', data: null, status: null };

function learnNum(v, digits = 1, unit = '') {
  if (v === null || v === undefined || Number.isNaN(Number(v))) return '—';
  const n = Number(v);
  return `${n.toFixed(digits)}${unit}`;
}
function learnPct(v) {
  if (v === null || v === undefined) return '—';
  return `${(Number(v) * 100).toFixed(0)}%`;
}
function learnMetric(label, value, hint = '') {
  return `<div class="lt-metric"><span class="lt-k">${esc(label)}</span><b class="lt-v">${esc(value)}</b>${hint ? `<i class="lt-h">${esc(hint)}</i>` : ''}</div>`;
}

function learnGraphSvg(d) {
  const nodes = (d.peopleTop || []).slice(0, 10);
  const edges = (d.graph && d.graph.edges) || [];
  if (nodes.length < 2) return '<p class="muted">人太少，画不出关系图（至少两个人互相说话才有边）。</p>';
  const W = 720, H = 300, cx = W / 2, cy = H / 2, R = Math.min(W, H) / 2 - 52;
  const pos = new Map();
  nodes.forEach((n, i) => {
    const ang = (Math.PI * 2 * i) / nodes.length - Math.PI / 2;
    pos.set(n.uid, { x: cx + R * Math.cos(ang), y: cy + R * Math.sin(ang), n });
  });
  const maxCount = Math.max(1, ...edges.map((e) => e.count || 1));
  const lines = edges.filter((e) => pos.has(e.from) && pos.has(e.to)).map((e) => {
    const a = pos.get(e.from), b = pos.get(e.to);
    const w = 1 + 4 * Math.sqrt((e.count || 1) / maxCount);
    const gapTxt = e.medianGapS ? `${Math.round(e.medianGapS)}s` : '';
    return `<line x1="${a.x.toFixed(1)}" y1="${a.y.toFixed(1)}" x2="${b.x.toFixed(1)}" y2="${b.y.toFixed(1)}" stroke="var(--border-strong,#c9d1de)" stroke-width="${w.toFixed(2)}" opacity="0.55"><title>${esc(`${a.n.nick || a.n.uid} → ${b.n.nick || b.n.uid}：${e.count} 次，中位间隔 ${gapTxt}`)}</title></line>`;
  }).join('');
  const dots = nodes.map((n) => {
    const p = pos.get(n.uid);
    const r = 14 + Math.min(14, Math.sqrt((n.msgs || 1)) * 1.2);
    return `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${r.toFixed(1)}" fill="var(--accent,#4c7df0)" opacity="0.16"></circle>`
      + `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="4" fill="var(--accent,#4c7df0)"></circle>`
      + `<text x="${p.x.toFixed(1)}" y="${(p.y + r + 13).toFixed(1)}" text-anchor="middle" font-size="12" fill="var(--text-2,#5b6472)">${esc(n.nick || n.uid)}</text>`;
  }).join('');
  return `<svg class="lt-graph" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">${lines}${dots}</svg>`;
}

function learnCurveSvg(d) {
  const series = d.series || [];
  if (series.length < 2) return '<p class="muted">消息还不够，情绪曲线先空着（每 25 条一个点）。</p>';
  const W = 720, H = 160, pad = 18;
  const ys = series.map((s) => Math.max(-3, Math.min(3, Number(s.mean) || 0)));
  const x = (i) => pad + (i * (W - pad * 2)) / Math.max(1, series.length - 1);
  const y = (v) => pad + ((3 - v) / 6) * (H - pad * 2);
  const pts = ys.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  const zero = y(0).toFixed(1);
  const spikes = (d.sentiment && d.sentiment.spikes) || [];
  const dots = series.map((s, i) => {
    const v = Math.max(-3, Math.min(3, Number(s.mean) || 0));
    const hot = Math.abs(v) >= 1.2;
    return `<circle cx="${x(i).toFixed(1)}" cy="${y(v).toFixed(1)}" r="${hot ? 3.6 : 2.2}" fill="${hot ? 'var(--danger,#d9534f)' : 'var(--accent,#4c7df0)'}" opacity="${hot ? 0.95 : 0.6}"><title>${esc(`第 ${s.i} 条起 25 条，平均情绪 ${v}｜${s.label || ''}`)}</title></circle>`;
  }).join('');
  return `<svg class="lt-curve" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">`
    + `<line x1="${pad}" y1="${zero}" x2="${W - pad}" y2="${zero}" stroke="var(--border,#e3e7ee)" stroke-dasharray="4 4"></line>`
    + `<polyline points="${pts}" fill="none" stroke="var(--accent,#4c7df0)" stroke-width="1.8"></polyline>${dots}</svg>`
    + `<p class="lt-note">每 25 条一个点，中线是 0；红点是这一段平均情绪绝对值 ≥1.2 的地方（${spikes.length} 个单条突变已单独统计）。</p>`;
}

// ---------------- 事件记录（这台机器上发生过什么）
const EVT = { level: '', kind: '', q: '', open: {} };

function evtLevelText(lv) {
  return ({ info: '信息', ok: '成功', warn: '警告', error: '错误' })[lv] || lv || '信息';
}

function evtStamp(at) {
  const d = new Date(at);
  if (isNaN(d.getTime())) return String(at || '');
  const now = new Date();
  const hm = d.toLocaleTimeString('zh-CN', { hour12: false });
  if (d.toDateString() === now.toDateString()) return hm;
  return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + hm;
}

function evtDetailText(e) {
  const v = e && e.detail;
  if (!v) return '';
  if (typeof v === 'string') return v;
  try { return JSON.stringify(v, null, 2); } catch { return String(v); }
}

const EVT_KIND_NAMES = { app: '客户端', qq: 'QQ', napcat: 'NapCat', ai: 'AI 标注', api: '接口', note: '备注' };
function evtKindText(k) {
  const v = String(k || 'note');
  return EVT_KIND_NAMES[v] || v;
}

function evtRowHtml(e) {
  const lv = e.level || 'info';
  const open = !!EVT.open[e.id];
  const detail = evtDetailText(e);
  return `<div class="evt-row${open ? ' open' : ''}" data-id="${esc(e.id)}">
    <div class="evt-head" data-x="evtToggle" data-id="${esc(e.id)}">
      <span class="evt-time">${esc(evtStamp(e.at))}</span>
      <span class="evt-lv lv-${esc(lv)}">${esc(evtLevelText(lv))}</span>
      <span class="evt-kind">${esc(evtKindText(e.kind))}</span>
      <span class="evt-title">${esc(e.title || '(没写标题)')}</span>
      ${detail ? `<span class="evt-more">${open ? '收起' : '详情'}</span>` : ''}
    </div>
    ${open && detail ? `<pre class="evt-detail">${esc(detail)}</pre>` : ''}
  </div>`;
}

function eventsPageHtml() {
  const chip = (k, label) => `<button class="evt-chip${EVT.level === k ? ' on' : ''}" data-x="evtLevel" data-lv="${esc(k)}">${esc(label)}</button>`;
  return `
<div class="wrap">
  <div class="lt-panel">
    <div class="lt-head">
      <div>
        <h3>这台机器上发生过什么</h3>
        <p class="muted">起来的、掉线的、扫过码的、重启过的、发出去的消息、报的错。落盘在 <code>data/events.jsonl</code>，最多留 3000 条，不出这台机器。</p>
      </div>
      <div class="lt-actions">
        <button class="btn" data-x="evtRefresh">刷新</button>
        <button class="btn ghost" data-x="evtExport">导出</button>
        <button class="btn ghost" data-x="evtClear">清空</button>
      </div>
    </div>
    <div class="evt-bar">
      ${chip('', '全部')}${chip('info', '信息')}${chip('ok', '成功')}${chip('warn', '警告')}${chip('error', '错误')}
      <select id="evtKind" class="evt-sel"><option value="">全部来源</option></select>
      <input id="evtQ" class="evt-q" type="search" placeholder="搜标题/内容，回车" value="${esc(EVT.q)}">
      <span class="muted" id="evtHint">正在读…</span>
    </div>
    <div id="evtList" class="evt-list"><p class="muted" style="padding:12px 4px">正在读…</p></div>
  </div>
</div>`;
}

async function openEventsPage() {
  const { body } = pageShell('事件记录', '这台机器上发生过什么：起来、掉线、扫码、重启、发消息、报错……都在这儿。', eventsPageHtml(), 'events');
  const paint = async () => {
    const list = body.querySelector('#evtList');
    const hint = body.querySelector('#evtHint');
    if (!list) return;
    const qs = new URLSearchParams({ limit: '300' });
    if (EVT.level) qs.set('level', EVT.level);
    if (EVT.kind) qs.set('kind', EVT.kind);
    if (EVT.q) qs.set('q', EVT.q);
    let d;
    try {
      d = await api('/api/events?' + qs.toString());
    } catch (e) {
      if (hint) hint.textContent = '读失败：' + (e.message || e);
      return;
    }
    const sel = body.querySelector('#evtKind');
    if (sel) {
      const base = ['app', 'qq', 'napcat', 'ai', 'api', 'note'];
      const kinds = Array.from(new Set([...base, ...(d.kinds || [])]));
      const sig = kinds.join(',');
      if (sel.getAttribute('data-sig') !== sig) {
        sel.innerHTML = '<option value="">全部来源</option>' + kinds.map((k) => `<option value="${esc(k)}">${esc(evtKindText(k))}</option>`).join('');
        sel.setAttribute('data-sig', sig);
      }
      sel.value = EVT.kind || '';
    }
    const items = d.items || [];
    if (hint) hint.textContent = `显示 ${items.length} 条${d.total > items.length ? `（库里共 ${d.total} 条）` : ''}`;
    if (!items.length) {
      list.innerHTML = '<p class="muted" style="padding:12px 4px">这个筛选下还没有记录。等一会儿，或者去 QQ 通道点点看。</p>';
      return;
    }
    list.innerHTML = items.map(evtRowHtml).join('');
  };
  const markChips = () => {
    body.querySelectorAll('[data-x="evtLevel"]').forEach((b) => {
      b.classList.toggle('on', (b.getAttribute('data-lv') || '') === EVT.level);
    });
  };
  body.addEventListener('click', async (ev) => {
    const hit = ev.target.closest('[data-x]');
    if (!hit) return;
    const act = hit.getAttribute('data-x');
    if (act === 'evtToggle') {
      const id = hit.getAttribute('data-id');
      EVT.open[id] = !EVT.open[id];
      await paint();
      return;
    }
    if (act === 'evtLevel') {
      EVT.level = hit.getAttribute('data-lv') || '';
      markChips();
      await paint();
      return;
    }
    if (act === 'evtRefresh') {
      await paint();
      toast('刷新了');
      return;
    }
    if (act === 'evtClear') {
      if (!window.confirm('清空事件记录？旧的会留在 data/events.jsonl.1，没真删。')) return;
      try {
        await api('/api/events', { method: 'DELETE' });
      } catch (e) {
        toast('清空失败：' + (e.message || e), 6000);
        return;
      }
      EVT.open = {};
      await paint();
      toast('清空了');
      return;
    }
    if (act === 'evtExport') {
      try {
        const d = await api('/api/events?limit=2000');
        const blob = new Blob([JSON.stringify(d.items || [], null, 2)], { type: 'application/json' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = 'events-' + dayStrOf() + '.json';
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 4000);
        toast('导出了 ' + (d.items || []).length + ' 条');
      } catch (e) {
        toast('导出失败：' + (e.message || e), 6000);
      }
      return;
    }
  });
  const sel = body.querySelector('#evtKind');
  if (sel) sel.addEventListener('change', () => { EVT.kind = sel.value || ''; paint(); });
  const box = body.querySelector('#evtQ');
  if (box) box.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { EVT.q = box.value.trim(); paint(); } });
  await paint();
  DAY.timer = setInterval(() => { if (S.view === 'events') paint(); }, 5000);
}

function learnPageHtml() {
  return `
<div class="wrap">
  <div class="lt-panel">
    <div class="lt-head">
      <div>
        <h3>我自己怎么说话</h3>
        <p class="muted">只量你发出去的话——网页里打的字、QQ 上发来的消息。落在本机 <code>data/user-learn</code>，不出这台机器。</p>
      </div>
      <div class="lt-switches">
        <label class="switch-row"><span>对话里带上<small>让模型照着你的语感回</small></span><input type="checkbox" id="ltMeInject"></label>
      </div>
    </div>
    <div class="lt-actions">
      <button class="btn" data-x="ltMe">重新量一遍</button>
      <span class="muted" id="ltMeHint">正在读…</span>
    </div>
    <div id="ltMeBody"></div>
  </div>
  <div class="lt-panel">
    <div class="lt-head">
      <div>
        <h3>从群里学说话</h3>
        <p class="muted">只读群消息，落在本机 <code>data/qq-learn</code>；一个群一条 JSONL，按星期自动结算。数据和这个群本身的配置都不出这台机器。</p>
      </div>
      <div class="lt-switches">
        <label class="switch-row"><span>自动采集<small>10 分钟一轮</small></span><input type="checkbox" id="ltAuto"></label>
        <label class="switch-row"><span>对话里带上画像<small>绑了群号的会话</small></span><input type="checkbox" id="ltInject"></label>
      </div>
    </div>
    <div class="lt-actions">
      <button class="btn" data-x="ltGroups">刷新群列表</button>
      <button class="btn" data-x="ltIngest">抽一批消息</button>
      <button class="btn" data-x="ltSettle">结算本周</button>
      <span class="muted" id="ltHint">正在读…</span>
    </div>
    <div id="ltGroupList" class="lt-group-list"></div>
  </div>
  <div id="ltBody"></div>
</div>`;
}

async function openLearnPage() {
  const { body } = pageShell('自学习', '量两件事：我自己怎么说话（网页打的字 + QQ 消息），和这群人怎么说话（群聊语料）。', learnPageHtml(), 'learn');
  // 我自己怎么说话：单人语料，指标比群那套少，但多了「口头禅」这种只有一个人身上才成立的维度
  const paintMe = async () => {
    const host = body.querySelector('#ltMeBody');
    const hint = body.querySelector('#ltMeHint');
    const sw = body.querySelector('#ltMeInject');
    if (!host) return;
    const st = await api('/api/settings').catch(() => null);
    if (sw && st) sw.checked = st.meInject === true;
    const d = await api('/api/learn/me').catch((e) => ({ error: e.message }));
    if (d.error) { host.innerHTML = `<p class="muted">读失败：${esc(d.error)}</p>`; return; }
    if (d.empty) {
      if (hint) hint.textContent = '';
      host.innerHTML = `<p class="muted">${esc(d.hint || '还没有你自己发的消息。')}</p>`;
      return;
    }
    if (hint) hint.textContent = `${d.count} 条 · ${d.days} 天 · ${d.convs} 段对话${d.images ? ` · ${d.images} 张图` : ''}`;
    const tics = (d.phrases || []).map((p) => `<span class="lt-meme">${esc(p.phrase)} ×${p.count}</span>`).join('');
    const openers = (d.openers || []).map((o) => `「${esc(o.word)}」${o.count}`).join('、');
    const hours = (d.hours || []).join('、');
    host.innerHTML = `<div class="lt-metrics">${(d.metrics || []).map((m) => learnMetric(m.k, m.v, m.h)).join('')}</div>`
      + (tics ? `<div class="lt-memes"><span class="muted">常挂嘴边</span>${tics}</div>` : '')
      + (openers ? `<p class="lt-note">习惯这样开头：${openers}</p>` : '')
      + (hours ? `<p class="lt-note">常出没：${hours} 点</p>` : '');
  };
  const paintGroups = async () => {
    const st = await api('/api/learn/status');
    LEARN.status = st;
    const auto = body.querySelector('#ltAuto');
    const inj = body.querySelector('#ltInject');
    if (auto) auto.checked = st.auto !== false;
    if (inj) inj.checked = st.inject === true;
    const host = body.querySelector('#ltGroupList');
    if (!host) return;
    const list = st.store || [];
    if (!list.length) {
      host.innerHTML = '<p class="muted">还没有群。先点「刷新群列表」，要保证隔离实例在线、那个号在群里。</p>';
      const hint0 = body.querySelector('#ltHint');
      if (hint0) hint0.textContent = '共 0 个群';
      return;
    }
    const wanted = new Set(st.wanted || []);
    const cur = LEARN.gid || (st.wanted || [])[0] || '';
    host.innerHTML = list.map((g) => {
      const on = wanted.has(g.gid) || !(st.wanted || []).length;
      return `<div class="lt-group${cur === g.gid ? ' on' : ''}" data-gid="${esc(g.gid)}">
        <label class="lt-g-main"><input type="checkbox" class="lt-g-pick" value="${esc(g.gid)}" ${on ? 'checked' : ''}>
          <span class="lt-g-name">${esc(g.name || g.gid)}</span>
          <span class="lt-g-meta">${esc(g.gid)} · ${g.count} 条</span>
        </label>
        <button class="btn ghost" data-x="ltOpen" data-gid="${esc(g.gid)}">看这个群</button>
      </div>`;
    }).join('');
    const hint = body.querySelector('#ltHint');
    if (hint) {
      const s = st.state || {};
      hint.textContent = `共 ${list.length} 个群 · 已存 ${list.reduce((a, g) => a + (g.count || 0), 0)} 条`
        + (s.lastIngestAt ? ` · 上次采集 ${new Date(s.lastIngestAt).toLocaleTimeString()}` : ' · 还没采过')
        + (s.lastError ? ` · 上次出错：${s.lastError}` : '');
    }
  };
  const paintAnalysis = async (gid) => {
    const host = body.querySelector('#ltBody');
    if (!host) return;
    if (!gid) { host.innerHTML = '<div class="lt-panel"><p class="muted">先选一个群。</p></div>'; return; }
    host.innerHTML = '<div class="lt-panel"><p class="muted">算着…</p></div>';
    let d;
    try {
      d = await api(`/api/learn/analysis?gid=${encodeURIComponent(gid)}`);
    } catch (e) {
      host.innerHTML = `<div class="lt-panel"><p class="muted">读失败：${esc(e.message)}</p></div>`;
      return;
    }
    LEARN.gid = gid;
    LEARN.data = d;
    if (d.empty) {
      host.innerHTML = '<div class="lt-panel"><p class="muted">这个群还没采到消息。点上面「抽一批消息」。</p></div>';
      return;
    }
    const o = d.overall || {};
    const rh = d.rhythm || {};
    const at = (d.atBehavior || [])[0] || {};
    const base = typeof d.sentiment?.base === 'number' ? d.sentiment.base : null;
    const memes = (d.memes || []).slice(0, 12);
    const weeks = d.weeks || [];
    host.innerHTML = `
<div class="lt-panel">
  <h3>${esc(d.nick || d.gid)} <small class="muted">${d.count} 条 · ${d.people} 人 · 跨度 ${learnNum((d.spanS || 0) / 86400, 1, ' 天')}</small></h3>
  <div class="lt-metrics">
    ${learnMetric('句长中位', learnNum(o.charsMedian, 1, ' 字'))}
    ${learnMetric('短句占比', learnPct(o.shortRatio), '≤8 字')}
    ${learnMetric('语气词密度', learnNum(o.modalPer100, 2), '每 100 字')}
    ${learnMetric('省略主语', learnPct(o.proDropRatio))}
    ${learnMetric('不写句末标点', learnPct(o.noEndPunctRatio))}
    ${learnMetric('逗号密度', learnNum(o.commaPer100, 2), '每 100 字')}
    ${learnMetric('被引用', learnNum(o.replyPer100Msgs, 1), '每 100 条')}
    ${learnMetric('@ 后回复率', learnPct(at.replyRate), at.medianReplyS ? `中位 ${Math.round(at.medianReplyS)} 秒` : '')}
    ${learnMetric('接话间隔中位', learnNum(rh.gapMedianS, 0, ' 秒'))}
    ${learnMetric('平均情绪', learnNum(base, 2), '−3…3')}
  </div>
</div>
<div class="lt-panel">
  <h3>谁接谁的话</h3>
  <p class="muted">线越粗=接得越多；圆点越大=话越多。鼠标停上去看次数和中位间隔。</p>
  ${learnGraphSvg(d)}
</div>
<div class="lt-panel">
  <h3>情绪走势</h3>
  ${learnCurveSvg(d)}
</div>
<div class="lt-panel">
  <h3>在用的内部梗 <small class="muted">${memes.length} 个</small></h3>
  ${memes.length ? `<div class="lt-memes">${memes.map((m) => `<span class="lt-meme"><b>${esc(m.phrase)}</b><i>${m.count} 次 / ${m.senders} 人 / ${m.activeDays} 天</i></span>`).join('')}</div>` : '<p class="muted">还没形成稳定的梗（要出现 ≥5 次、≥3 个人在用）。</p>'}
</div>
<div class="lt-panel">
  <h3>周报 <small class="muted">自动结算</small></h3>
  ${weeks.length ? `<div class="lt-weeks">${weeks.map((w) => `<button class="btn ghost lt-week" data-week="${esc(w.week)}" data-gid="${esc(w.gid)}">${esc(w.week)} · ${w.msgs} 条${w.closed ? '' : '（进行中）'}</button>`).join('')}</div><pre class="lt-week-body" id="ltWeekBody"></pre>` : '<p class="muted">还没结算过。点上面「结算本周」。</p>'}
</div>`;
  };

  body.addEventListener('change', async (e) => {
    const t = e.target;
    if (!t || !t.id) return;
    if (t.id === 'ltAuto') {
      await api('/api/settings', { method: 'PUT', body: { learnAuto: !!t.checked } }).catch((err) => toast(err.message));
      toast(t.checked ? '自动采集开了' : '自动采集关了');
    }
    if (t.id === 'ltInject') {
      await api('/api/settings', { method: 'PUT', body: { learnInject: !!t.checked } }).catch((err) => toast(err.message));
      toast(t.checked ? '绑了群号的会话会带上这个群的画像' : '不再带画像');
    }
    if (t.id === 'ltMeInject') {
      await api('/api/settings', { method: 'PUT', body: { meInject: !!t.checked } }).catch((err) => toast(err.message));
      toast(t.checked ? '每条对话都会带上你说话的画像' : '不再带你说话的画像');
    }
  });
  body.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-x]');
    const week = e.target.closest('.lt-week');
    if (week) {
      const pre = body.querySelector('#ltWeekBody');
      pre.textContent = '读着…';
      try {
        const r = await api(`/api/learn/week?gid=${encodeURIComponent(week.dataset.gid)}&week=${encodeURIComponent(week.dataset.week)}`);
        pre.textContent = r.markdown || '';
      } catch (err) {
        pre.textContent = `读不到：${err.message}`;
      }
      return;
    }
    const grp = e.target.closest('.lt-group');
    if (btn && btn.dataset.x === 'ltOpen') {
      body.querySelectorAll('.lt-group').forEach((n) => n.classList.remove('on'));
      if (grp) grp.classList.add('on');
      await paintAnalysis(btn.dataset.gid);
      return;
    }
    if (!btn) return;
    const act = btn.dataset.x;
    if (act === 'ltMe') {
      btn.disabled = true;
      btn.textContent = '量着…';
      try {
        await api('/api/learn/me/refresh', { method: 'POST', body: {} });
        await paintMe();
        toast('重新量过了');
      } catch (err) {
        toast(`量失败：${err.message}`);
      } finally { btn.disabled = false; btn.textContent = '重新量一遍'; }
    }
    if (act === 'ltGroups') {
      btn.disabled = true;
      try {
        await api('/api/learn/groups', { method: 'POST', body: {} });
        await paintGroups();
        toast('群列表刷新了');
      } catch (err) {
        toast(`刷新失败：${err.message}`);
      } finally { btn.disabled = false; }
    }
    if (act === 'ltIngest') {
      btn.disabled = true;
      btn.textContent = '抽着…';
      try {
        const r = await api('/api/learn/ingest', { method: 'POST', body: {} });
        const added = (r.result || []).reduce((a, x) => a + (x.added || 0), 0);
        const bad = (r.result || []).find((x) => x.failed);
        toast(bad ? `抽到 ${added} 条，但出错了：${bad.failed}` : `抽到 ${added} 条新消息`);
        await paintGroups();
        if (LEARN.gid) await paintAnalysis(LEARN.gid);
      } catch (err) {
        toast(`抽取失败：${err.message}`);
      } finally { btn.disabled = false; btn.textContent = '抽一批消息'; }
    }
    if (act === 'ltSettle') {
      btn.disabled = true;
      try {
        const r = await api('/api/learn/settle', { method: 'POST', body: {} });
        toast(`结算了 ${(r.settled || []).length} 个周报`);
        if (LEARN.gid) await paintAnalysis(LEARN.gid);
      } catch (err) {
        toast(`结算失败：${err.message}`);
      } finally { btn.disabled = false; }
    }
  });

  await Promise.all([paintMe(), paintGroups()]);
  const firstGid = LEARN.gid || ((LEARN.status && LEARN.status.store && LEARN.status.store[0] && LEARN.status.store[0].gid) || '');
  LEARN.gid = firstGid;
  if (firstGid) await paintAnalysis(firstGid);
  else body.querySelector('#ltBody').innerHTML = '<div class="lt-panel"><p class="muted">还没有可看的群。</p></div>';
}

async function openSkillsPage() {
  const { body } = pageShell('技能包', '拖进来就装好；勾上的技能每轮对话都会带上（和回复风格是两回事）。', skillsPageHtml(), 'skills');
  const paint = () => {
    const host = body.querySelector('#skList');
    if (host) host.innerHTML = skillsListHtml();
  };
  await loadSkills();
  paint();

  const runUpload = async (items) => {
    try {
      toast('正在装…', 4000);
      const r = await uploadSkills(items);
      await loadSkills();
      paint();
      toast(r ? `装好了：${r.id}（${r.files} 个文件）` : '没东西可装');
    } catch (e) {
      toast('没装上：' + e.message, 5200);
    }
  };

  const collectDrop = async (dt) => {
    const entries = Array.from(dt.items || [])
      .map(i => (i.webkitGetAsEntry ? i.webkitGetAsEntry() : null))
      .filter(Boolean);
    const out = [];
    if (entries.length) for (const en of entries) await walkSkillEntry(en, '', out);
    if (!out.length) for (const f of Array.from(dt.files || [])) out.push({ file: f, rel: f.name });
    return out;
  };

  const dropEl = body.querySelector('#skDrop');
  const onDrop = async (e) => {
    e.preventDefault();
    e.stopPropagation();
    dropEl?.classList.remove('over');
    if (!e.dataTransfer) return;
    await runUpload(await collectDrop(e.dataTransfer));
  };
  const onOver = (e) => {
    if (!e.dataTransfer) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'copy';
  };
  // 整页都接，别让全局拖放层抢
  body.addEventListener('dragover', onOver);
  body.addEventListener('drop', onDrop);
  if (dropEl) {
    dropEl.addEventListener('dragover', (e) => { onOver(e); dropEl.classList.add('over'); });
    dropEl.addEventListener('dragleave', () => dropEl.classList.remove('over'));
    dropEl.addEventListener('click', (e) => {
      if (e.target.closest('#skPick')) return;
      body.querySelector('#skFile')?.click();
    });
  }
  body.querySelector('#skPick')?.addEventListener('click', (e) => {
    e.stopPropagation();
    body.querySelector('#skFile')?.click();
  });
  body.querySelector('#skFile')?.addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []).map(f => ({ file: f, rel: f.webkitRelativePath || f.name }));
    e.target.value = '';
    await runUpload(files);
  });

  body.addEventListener('change', async (e) => {
    const t = e.target.closest('.sk-toggle');
    if (!t) return;
    try {
      await api('/api/skills/enable', { method: 'POST', body: { id: t.dataset.id, enabled: t.checked } });
      await loadSkills();
      paint();
    } catch (err) {
      toast('改不动：' + err.message);
      await loadSkills();
      paint();
    }
  });

  body.addEventListener('click', async (e) => {
    const x = e.target.closest('[data-x="skillDel"]');
    if (!x) return;
    const id = x.dataset.id;
    if (!confirm(`删掉技能「${id}」？文件夹会从 skills/ 里删掉，对话不动。`)) return;
    try {
      await api('/api/skills/delete', { method: 'POST', body: { id } });
      await loadSkills();
      paint();
      toast(`删掉了：${id}`);
    } catch (err) {
      toast('删不掉：' + err.message);
    }
  });
}

async function openPluginsPage() {
  const { body, close } = pageShell('插件与通道', '这些是本应用自己的通道（不是 DSH 的插件），开关只管这里。', null, 'plugins');
  const paint = async () => {
    const ch = await api('/api/channels').catch(() => null);
    body.innerHTML = ch ? pluginsPageHtml(ch) : '<div class="sub">读不到通道状态。</div>';
  };
  body.addEventListener('change', async e => {
    const el = e.target.closest('[data-ch]');
    if (!el) return;
    const key = el.dataset.ch;
    const val = el.type === 'checkbox' ? el.checked : el.value;
    try {
      await api('/api/settings', { method: 'PUT', body: { [key]: val } });
      S.settings = await api('/api/settings');
      toast('改了：' + el.closest('.ch-item')?.querySelector('h5')?.textContent + ' → ' + (typeof val === 'boolean' ? (val ? '开' : '关') : val));
      await paint();
    } catch (err) {
      toast('改失败：' + err.message);
    }
  });
  body.addEventListener('click', async e => {
    const x = e.target.closest('[data-go]');
    if (!x) return;
    const go = x.dataset.go;
    if (go === 'day') openDayPage();
    else if (go === 'qq') openQqPage();
    else if (go === 'settings') openSettings();
    close;
  });
  await paint();
}

/* ---------------- 页面 HTML ---------------- */

function monthCells(view) {
  const y = view.getFullYear();
  const m = view.getMonth();
  const first = new Date(y, m, 1);
  const startPad = first.getDay();
  const daysInMonth = new Date(y, m + 1, 0).getDate();
  const prevDays = new Date(y, m, 0).getDate();
  const today = dayStrOf();
  const cells = [];
  for (let i = 0; i < 42; i++) {
    let dnum = i - startPad + 1;
    let mm = m, inMonth = true;
    if (dnum < 1) { mm = m - 1; dnum += prevDays; inMonth = false; }
    else if (dnum > daysInMonth) { mm = m + 1; dnum -= daysInMonth; inMonth = false; }
    const dd = new Date(y, mm, 1);
    const date = `${dd.getFullYear()}-${pad2(dd.getMonth() + 1)}-${pad2(dnum)}`;
    cells.push({ date, day: dnum, inMonth, isToday: date === today, weekday: dd.getDay() });
  }
  return cells;
}

function evItemHtml(e) {
  return `<div class="ev-item${e.done ? ' done' : ''}" data-id="${e.id}">
    <div class="t"><b>${e.time ? e.time + (e.end ? '–' + e.end : '') : '全天'}</b><span>${esc(e.title)}</span></div>
    ${e.note ? `<div class="note">${esc(e.note)}</div>` : ''}
    <div class="acts">
      <button class="mini" data-x="toggleDone" data-id="${e.id}">${e.done ? '标记未做' : '标记做完'}</button>
      <button class="mini" data-x="askEvent" data-id="${e.id}">在会话里问</button>
      <button class="mini" data-x="delEvent" data-id="${e.id}">删</button>
    </div>
  </div>`;
}

function calPaneHtml() {
  const cal = DAY.cal;
  const view = DAY.view;
  const sel = DAY.selected;
  const selEvents = cal.events.filter(e => e.date === sel);
  const grid = monthCells(view).map(c => {
    const dayEvents = cal.events.filter(e => e.date === c.date);
    return `<button class="cal-cell2${c.inMonth ? '' : ' out'}${c.isToday ? ' today' : ''}${c.date === sel ? ' sel' : ''}" data-x="pickDay" data-date="${c.date}">
      <span>${c.day}</span>${dayEvents.length ? `<span class="cal-dots2">${dayEvents.slice(0, 3).map(() => '<i></i>').join('')}</span>` : ''}
    </button>`;
  }).join('');
  const list = selEvents.length ? selEvents.map(evItemHtml).join('') : '<div class="sub">这天没有安排。</div>';
  const form = DAY.newOpen ? `
    <div class="cal-form">
      <div class="field"><label>标题</label><input id="calTitle" placeholder="例如：牙医 / 交周报" maxlength="120"></div>
      <div class="cal-form-row">
        <div class="field"><label>日期</label><input id="calDate" type="date" value="${sel}"></div>
        <div class="field"><label>开始</label><input id="calTime" type="time"></div>
        <div class="field"><label>结束</label><input id="calEnd" type="time"></div>
      </div>
      <div class="field"><label>备注</label><textarea id="calNote" rows="2" maxlength="500" placeholder="可选"></textarea></div>
      <div class="cal-form-foot"><button class="btn primary" data-x="addEvent">加到日历</button>
      <button class="btn" data-x="toggleNew">收起</button></div>
    </div>` : `<button class="btn primary" data-x="toggleNew">＋ 新建日程</button>`;
  return `<div class="card-block">
    <div class="cal-head2">
      <button class="mini" data-x="prevMonth">‹</button>
      <b>${view.getFullYear()} 年 ${view.getMonth() + 1} 月</b>
      <button class="mini" data-x="nextMonth">›</button>
      <span class="spacer"></span>
      <button class="mini" data-x="todayMonth">回到今天</button>
    </div>
    <div class="cal-grid2">${WEEK_CN.map(w => `<div class="cal-wd">${w}</div>`).join('')}${grid}</div>
    <div class="cal-sel-title">${humanDay(sel)}${sel === cal.today ? '（今天）' : ''}</div>
    <div class="ev-list">${list}</div>
    <div style="margin-top:12px">${form}</div>
  </div>`;
}

function clockPaneHtml() {
  const cal = DAY.cal;
  const n = clockNowText();
  const wd = new Date(cal.today + 'T00:00:00').getDay();
  const rest = cal.restOfDay.length ? cal.restOfDay.map(e => `
    <div class="ev-item"><div class="t"><b>${esc(e.time || '')}</b><span>${esc(e.title)}</span></div></div>`).join('')
    : '<div class="sub">今天剩下的时间空着。</div>';
  const week = cal.upcoming.length
    ? cal.upcoming.map(g => `<div style="margin-bottom:10px"><div class="cal-sel-title" style="margin:6px 0 6px">${humanDay(g.date)}</div>${g.items.map(e => `
        <div class="ev-item${e.done ? ' done' : ''}"><div class="t"><b>${esc(e.time || '全天')}</b><span>${esc(e.title)}</span></div></div>`).join('')}</div>`).join('')
    : '<div class="sub">接下来 7 天没有安排。</div>';
  return `<div class="card-block">
    <div class="clock-big2"><span id="clockBig">${n.hhmm}</span><span class="sec" id="clockSec">${n.ss}</span></div>
    <div class="clock-sub">${cal.today} · 周${WEEK_CN[wd]} · 今天 ${cal.todayEvents.length} 条安排</div>
  </div>
  <div class="card-block"><h4>今天还剩</h4><div class="ev-list">${rest}</div></div>
  <div class="card-block"><h4>接下来 7 天</h4>${week}</div>`;
}

function dayPageHtml() {
  return `<div class="day-grid"><div>${calPaneHtml()}</div><div>${clockPaneHtml()}</div></div>`;
}

function qqLiveHtml() {
  const q = DAY.qq || {};
  const nap = DAY.napcat || {};
  const login = nap.login && nap.login.ok;
  // NapCat 说登录着不等于账号在线：被踢之后它照样回 ok，得看 account（真连一次 QQ 服务器）
  const acct = nap.account || null;
  const acctDead = !!(acct && acct.ok === false);
  // QQW 记着「刚才还是登录状态，现在掉了」这件事——只有它知道是掉线还是从没登过
  // 注意：掉线时 NapCat 自己仍报 login.ok=true（假在线），所以这里不能带 !login 条件
  const dropped = QQW.ok === false && !!QQW.lostAt;
  const pill = dropped ? '<span class="pill warn">掉线了</span>'
    : acctDead ? `<span class="pill warn">实际掉线${acct.why ? '：' + esc(String(acct.why).slice(0, 40)) : ''}</span>`
      : login ? '<span class="pill ok">已登录</span>'
        : nap.portOpen ? '<span class="pill warn">端口通了，没登录</span>'
          : nap.exists ? '<span class="pill off">NapCat 没起来</span>' : '<span class="pill off">没找到 NapCat</span>';
  const dropWarn = dropped
    ? `<div class="warn"><b>掉线了</b> · ${esc(new Date(QQW.lostAt).toLocaleTimeString('zh-CN'))}${QQW.why ? ' · ' + esc(QQW.why) : ''} —— 点下面「自动纠错」，没好就重扫一次</div>`
    : '';
  const recent = (q.recent || []).slice().reverse().slice(0, 12).map(r => `
    <div class="qq-line2 ${r.dir || ''}">
      <span class="dir">${r.dir === 'in' ? '收' : r.dir === 'out' ? '发' : '!'}</span>
      <span>${new Date(r.at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}</span>
      <span>${esc(String(r.text || '').slice(0, 160))}</span>
    </div>`).join('') || '<div class="sub">还没有收发记录。</div>';
  const qr = nap.qr && nap.qr.dataUrl;
  const qrSeen = DAY.qrSeen || null;
  const qrMeta = qrSeen
    ? `更新于 ${new Date(qrSeen.at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })} · ${qrSeen.count > 1 ? `第 ${qrSeen.count} 次刷新` : '首次读到的码'} · 约每 ${Math.round(DAY.qrAutoMs / 1000)} 秒自动刷新（<span id="qqQrCount">--:--</span>）`
    : '';
  // 码优先：掉线时 NapCat 仍报 login.ok=true，但人扫的是码 —— 码出来了就得看得见。
  // 2026-11-28 报「出新码后反复回到掉线界面不展示二维码」，就是这里把 dropped 排在了码前面。
  // 只在「掉线中」或「压根没登录」时让码顶上去；真登录着（没掉线）照样显示登录卡片。
  const qrFresh = !!(qr && nap.qr && nap.qr.fresh);
  const qrFirst = qrFresh && (dropped || !login);
  const qrBlock = qrFirst ? `
      <div class="card-block"><h4>扫码登录 ${dropped ? '<span class="pill warn">掉线中 · 扫这个码回来</span>' : '<span class="pill warn">还没登录</span>'}</h4>
        <div class="qr-box"><img id="qqQrImg" data-hash="${esc((nap.qr && nap.qr.hash) || '')}" src="${qr}" alt="二维码">
          <div class="muted">用手机 QQ 扫这个码 · 这张是 <b>${qrAgeText(nap.qr.mtime)}</b>出的，有效期约 2 分钟 —— 扫之前看一眼时间。</div>
          ${dropped ? `<div class="warn">掉线前是 ${esc((nap.login && nap.login.nick) || '')}${QQW.why ? '，原因：' + esc(QQW.why) : ''}。码已经出来了，扫一下就回来。</div>` : ''}
          ${qrMeta ? `<div class="muted" id="qqQrMeta">${qrMeta}</div>` : ''}
        </div>
        <div class="qq-acts qr-acts" style="margin-top:10px">
          <button class="mini" data-x="napOneQr" title="手上这张还新就直接给你；不新就先敲一次刷新；再不行就清干净重开一代。">换一张新码</button>
          <button class="mini" data-x="qqTest">检查是否已登录</button>
        </div>
      </div>` : dropped ? `
      <div class="card-block"><h4>登录状态 <span class="pill warn">掉线了</span></h4>
        <div class="kv"><span>账号</span><span>${esc((nap.login && nap.login.nick) || '')}（${esc((nap.login && nap.login.uid) || '')}）· 掉线前登录过</span>
        <span>后端</span><span>${esc(nap.dir || '')} · 端口 ${esc(String(nap.port || ''))}</span>
        <span>掉线于</span><span>${esc(new Date(QQW.lostAt).toLocaleTimeString('zh-CN'))}${QQW.why ? ' · ' + esc(QQW.why) : ''}</span></div>
        <div class="warn" style="margin-top:8px">被踢了。NapCat 进程还在、也还说自己登录着，但消息已经发不出去了（账号被踢或网络断了）。点「重启 NapCat 出新码」，手机扫一下就回来——别等它自己好，它好不了。</div>
        <div class="qq-acts" style="margin-top:10px">
          <button class="btn primary" data-x="napOneQr" title="一键：有旧进程先杀干净，上一代崩过就换登录档案，只起一代 NapCat，然后等新码。你只负责扫。">一键出新码（自动清旧进程）</button>
          <button class="mini" data-x="qqTest">测试连接</button>
        </div>
      </div>` : login ? `
      <div class="card-block"><h4>登录状态 <span class="pill ok">已登录</span></h4>
        <div class="kv"><span>账号</span><span>${esc(nap.login.nick || '')}（${esc(nap.login.uid || '')}）</span>
        <span>后端</span><span>${esc(nap.dir || '')} · 端口 ${esc(String(nap.port || ''))}</span></div>
        ${qr ? `<div class="qr-box" style="margin-top:10px"><img id="qqQrImg" data-hash="${esc((nap.qr && nap.qr.hash) || '')}" src="${qr}" alt="二维码">
          <div class="muted">NapCat 说这号还登录着，所以它不出新码；这张是磁盘上最近的（${qrAgeText(nap.qr.mtime)}）。要换号或重扫，点「强制出新码」。</div>
          ${qrMeta ? `<div class="muted" id="qqQrMeta">${qrMeta}</div>` : ''}
        </div>` : '<div class="sub" style="margin-top:8px">磁盘上暂时没有二维码文件。要换号就点「强制出新码」，我重启一次 NapCat 让它重出一张。</div>'}
        <div class="qq-acts qr-acts" style="margin-top:10px">
          <button class="mini" data-x="qqQrForce" title="绕过「还登录着就不出新码」：停掉 NapCat 再拉起来，逼它出码（会断开当前登录）">强制出新码</button>
          <button class="mini" data-x="qqTest">测试连接</button>
        </div>
      </div>` : qr ? `
      <div class="card-block"><h4>扫码登录</h4>
        <div class="qr-box"><img id="qqQrImg" data-hash="${esc((nap.qr && nap.qr.hash) || '')}" src="${qr}" alt="二维码">
          <div class="muted">用手机 QQ 扫这个码 · 这张是 <b>${qrAgeText(nap.qr.mtime)}</b>出的，有效期约 2 分钟 —— 扫之前看一眼时间。</div>
          ${nap.qr.fresh ? '' : `<div class="warn">这张码已经 ${qrAgeText(nap.qr.mtime)}了，八成扫不动：点「换一张新码（不重启）」要一张新的。</div>`}
          ${qrMeta ? `<div class="muted" id="qqQrMeta">${qrMeta}</div>` : ''}
        </div>
        <div class="qq-acts qr-acts" style="margin-top:10px">
          <button class="btn primary" data-x="napOneQr" title="一键：手上这张还新就直接给你；不新就先敲一次刷新；再不行就杀干净重开一代。你只负责扫。">一键出新码</button>
          <button class="mini" data-x="qqTest">检查是否已登录</button>
        </div>
      </div>` : `
      <div class="card-block"><h4>扫码登录</h4>
        <div class="sub">还没拿到二维码。点下面那个按钮，它会把旧进程清掉、起一代 NapCat、一直等到码出来（Shell 在 ${esc(nap.dir || 'DSL 自带的那个目录')}）。</div>
        <div class="qq-acts" style="margin-top:10px">
          <button class="btn primary" data-x="napOneQr" title="一键：清旧进程 → 起一代 NapCat → 等到新码">一键出码（自动启动）</button>
        </div>
      </div>`;
  return `
    <div class="qq-top">
      <div class="card-block">
        <h4>连接状态 ${pill}</h4>
        <div class="kv">
          <span>模式</span><span>${q.mode === 'both' ? '收发（收进来跑一轮再回过去）' : q.mode === 'send' ? '只发' : '关着'}</span>
          <span>后端</span><span>${esc(q.baseUrl || '')} ${nap.portOpen ? '· 端口通' : '· 端口不通'}</span>
          <span>NapCat</span><span>${esc(nap.dir || '')} ${nap.exists ? '' : '（目录不存在）'}</span>
          <span>轮询</span><span>${(q.mode || 'off') === 'off' ? '关着（选「只发」或「收发」才开始）' : q.started ? '进行中' : '没在轮询'}${q.lastPollAt ? ' · 上次 ' + new Date(q.lastPollAt).toLocaleTimeString('zh-CN') : ''}</span>
          <span>记账</span><span>收到 ${q.received || 0} · 发出 ${q.sent || 0} · 已见 ${q.seen || 0}</span>
        </div>
        ${dropWarn}
        ${q.lastError ? `<div class="warn">${esc(q.lastError)}</div>` : ''}
        <div class="qq-acts" style="margin-top:10px">
          <button class="mini" data-x="qqTest">测试连接</button>
          <button class="mini" data-x="qqPoll">立刻收一次</button>
          <button class="mini" data-x="qqImport">从插件配置读地址</button>
        </div>
      </div>
      ${qrBlock}
    </div>
    <div class="card-block" style="margin-top:16px">
      <h4>收进来的消息</h4>
      <div class="qq-lines">${recent}</div>
    </div>`;
}

/** QQ 回话会话的选择项：'' = 自动新建；其余是现有对话 */
function qqConvOptions() {
  const q = DAY.qq || {};
  const cur = q.convId || '';
  const opt = (v, label) => `<option value="${esc(v)}"${v === cur ? ' selected' : ''}>${esc(label)}</option>`;
  const list = S.conversations || [];
  const rows = list.map(c => {
    const bits = [`${c.messageCount || 0} 条`];
    if (c.source === 'qq') bits.push('QQ');
    return opt(c.id, `${c.title || '未命名'} · ${bits.join(' · ')}`);
  }).join('');
  return `${opt('', '（自动）新开一个 QQ 会话')}${rows}`;
}

function qqBindText(q) {
  const conv = (q || {}).conv;
  if (!conv) return '还没绑定：下一轮收到消息会自动新建一个「QQ」会话。';
  if (conv.missing) return '原来绑定的对话已经不在了，下一轮会自动新建一个。';
  return `现在往「${conv.title}」里说（${conv.messages || 0} 条消息）——换一个会接着那个对话的历史继续说。`;
}

function evRowHtml(e) {
  const at = (e && e.atText) ? esc(String(e.atText)) : (e && e.at ? esc(new Date(e.at).toLocaleString()) : '时间待定');
  const note = e && e.note ? '（' + esc(String(e.note).slice(0, 60)) + '）' : '';
  const flag = e && e.status && e.status !== 'open' ? ' [' + esc(String(e.status)) + ']' : '';
  return `<div>· ${esc(String((e && e.title) || ''))} — ${at}${note}${flag}</div>`;
}

function evListHtml(r) {
  const list = (r && r.events) || [];
  if (!list.length) return '清单是空的：等对话里出现「明天 / 下周 / 某月某日要做什么」时会被认出来。';
  const head = `开关：${r.enabled ? '开' : '关'} · 提前 ${esc(String(r.leadMin))} 分钟 · ${list.length} 件`;
  return head + '<br>' + list.slice(-12).map(evRowHtml).join('');
}

function qqPageHtml() {
  const q = DAY.qq || {};
  const nap = DAY.napcat || {};
  const hasBound = !!(q.conv && !q.conv.missing);
  return `<div id="napHostCard" class="card-block" style="margin-top:16px">
      <h4>隔离实例（C++ 宿主）</h4>
      <p class="tip" style="margin:2px 0 10px">跟 DSH 那个 echo 实例完全分开：自己的 Shell 副本、自己的 QQ 号、自己的端口（OneBot ${esc(String(DAY.napHost?.httpPort || 3200))} / ${esc(String(DAY.napHost?.wsPort || 3201))}）。</p>
      <div id="napHostBox" class="tip">还没读状态，点一下「刷新状态」。</div>
      <div class="qq-form">
        <div class="field" style="grid-column:1/-1"><label>Shell 目录</label><input id="napShell" value="${esc(DAY.napHostConf?.shell || '')}" placeholder="留空 = 用 DSL 自带的那份（%LOCALAPPDATA%\\DeepSeekLocal\\napcat\\shell）"></div>
        <div class="field" style="grid-column:1/-1"><label>登录目录（留空＝宿主默认 <exe 同级>\\login）</label><input id="napLogin" value="${esc(DAY.napHostConf?.login || '')}" placeholder="留空即可"></div>
      </div>
      <div class="cal-form-foot" style="margin-top:10px">
        <button class="btn primary" data-x="napHostStart" title="用 C++ 宿主拉起这份隔离实例（账号、端口都跟 DSH 不共用）">启动隔离实例</button>
        <button class="btn ghost" data-x="napHostStop" title="只停本实例的进程（按 Shell 目录 + 父链判定，不碰你自己的 QQ）">停止</button>
        <button class="btn ghost" data-x="napHostStatus">刷新状态</button>
        <button class="btn ghost" data-x="napHostQr">看二维码</button>
        <button class="btn ghost" data-x="napHostSave">保存目录</button>
        <button class="btn ghost" data-x="napHealNow" title="立刻跑一轮自检：缺 OneBot 配置就补、登录态坏了就重置并提示重扫">自动纠错</button>
      </div>
      <div class="tip" id="napHealBox" style="margin-top:8px">自动纠错：每 90 秒一轮，也可以在按钮上手动跑。</div>
      <h4 style="margin-top:18px">事件提醒（从对话里认事，到点前发一条）</h4>
      <p class="tip" style="margin:2px 0 10px">每轮 QQ 对话结束后顺手看一句「有没有将来要发生的事」，认出来就记下（只记标题和时间，不存原文）；到点前在 QQ 上发一条提醒。没有具体时间的不算事件；时间不够明确就去网上查一次，查不到就留空，不编。</p>
      <div class="qq-form">
        <div class="field"><label>总开关</label><select id="evEnabled"><option value="1">开</option><option value="0">关</option></select></div>
        <div class="field"><label>每轮对话后自动抽</label><select id="evAuto"><option value="1">开</option><option value="0">关</option></select></div>
        <div class="field"><label>提前几分钟提醒</label><input id="evLead" type="number" min="0" max="1440" value="${esc(String((DAY.events && DAY.events.leadMin) ?? 10))}"></div>
        <div class="field"><label>允许联网查时间表</label><select id="evSearch"><option value="1">允许</option><option value="0">不查</option></select></div>
      </div>
      <div class="cal-form-foot" style="margin-top:10px">
        <button class="btn primary" data-x="evSave">保存事件设置</button>
        <button class="btn" data-x="evScan" title="扫最近一轮 QQ 对话，看里面有没有将来要发生的事">从对话里找事件</button>
        <button class="btn ghost" data-x="evRefresh">刷新清单</button>
        <button class="btn ghost" data-x="evTick" title="立刻检查一次有没有快到点的（到点就真发 QQ）">查一遍</button>
      </div>
      <div class="tip" id="evBox" style="margin-top:8px">还没读事件清单，点「刷新清单」。</div>
      <h4 style="margin-top:18px">登录（快速登录 / 账号密码）</h4>
      <p class="tip" style="margin:2px 0 10px">密码只在这一步换成 MD5 发给本机 NapCat（WebUI 6209），落盘也只存 MD5、不存明文。被踢下线后会自动先试快速登录、再试存下来的密码，都不成才要你扫码。</p>
      <div id="napLoginInfo" class="tip">还没读登录状态，点一下「刷新可登录账号」。</div>
      <div class="qq-form" style="margin-top:8px">
        <div class="field" style="grid-column:1/-1"><label>QQ 号</label><input id="napLoginUin" placeholder="3810187208"></div>
        <div class="field"><label>密码</label><input id="napLoginPwd" type="password" placeholder="填了才能用账密登录"></div>
        <div class="field"><label>记住密码（只存 MD5）</label>
          <select id="napLoginRemember"><option value="1">记住，被踢后自动登</option><option value="0">不记</option></select>
        </div>
      </div>
      <div class="cal-form-foot" style="margin-top:10px">
        <button class="btn primary" data-x="napLoginPassword" title="用 QQ 号 + 密码登录；要过滑块 / 新设备验证时，这里会把该去哪验证告诉你">账号密码登录</button>
        <button class="btn" data-x="napLoginSave" title="只把密码换成 MD5 存下来，不尝试登录——现在在线也能先备好，等被踢了才有得用">保存密码</button>
        <button class="btn ghost" data-x="napLoginQuick" title="用本机已存的登录凭证快速登录（不用扫码）">快速登录</button>
        <button class="btn ghost" data-x="napLoginRefresh">刷新可登录账号</button>
        <button class="btn ghost" data-x="napLoginForget">忘掉存的密码</button>
      </div>
      <div class="tip" id="napLoginBox" style="margin-top:8px">还没试过。</div>
    </div>
    <div id="pushCard" class="card-block" style="margin-top:16px">
      <h4>消息推送</h4>
      <p class="tip" style="margin:2px 0 10px">允许这台机器主动往你 QQ 推消息（提醒、自动纠错结论、任务完成）。关掉之后推送接口一律拒绝。</p>
      <div class="qq-form">
        <div class="field"><label>允许主动推送</label>
          <select id="pushEnabled">
            <option value="1"${DAY.pushConf?.enabled === false ? '' : ' selected'}>开着</option>
            <option value="0"${DAY.pushConf?.enabled === false ? ' selected' : ''}>关着</option>
          </select>
        </div>
        <div class="field"><label>推给谁（QQ 号，留空＝回话那个号）</label><input id="pushUid" value="${esc(DAY.pushConf?.uid || '')}" placeholder="留空＝用上面回话的号"></div>
      </div>
      <div class="cal-form-foot" style="margin-top:10px">
        <button class="btn primary" data-x="pushSave">保存推送设置</button>
        <button class="btn ghost" data-x="pushTest" title="往上面那个号发一条测试（走隔离实例的 OneBot）">发一条测试</button>
        <button class="btn ghost" data-x="pushDesktop" title="浏览器通知权限：有 QQ 消息进来时在桌面弹一下">授权桌面通知</button>
      </div>
      <div class="tip" id="pushBox" style="margin-top:8px">还没推过。</div>
    </div>
    <div id="qqLive">${qqLiveHtml()}</div>
    <div class="card-block" style="margin-top:16px">
      <h4>回话用哪个会话</h4>
      <p class="tip" style="margin:2px 0 10px">QQ 收进来的消息写进这个对话；模式选「收发」时，模型就在这个对话里接着答。</p>
      <div class="qq-form">
        <div class="field" style="grid-column:1/-1"><label>会话</label>
          <select id="qqConvSel">${qqConvOptions()}</select>
        </div>
      </div>
      <div class="cal-form-foot" style="margin-top:10px">
        <button class="btn primary" data-x="qqBind" title="把 QQ 的回话会话换成上面选中的这个">用它回话</button>
        <button class="btn ghost" data-x="qqNewConv" title="新建一个只给 QQ 用的对话，并把 QQ 切过去">新建 QQ 会话</button>
        <button class="btn ghost" data-x="qqOpenConv"${hasBound ? '' : ' disabled'} title="打开当前绑定的对话看看">打开这个会话</button>
      </div>
      <div class="tip" id="qqBindNow" style="margin-top:8px">${qqBindText(q)}</div>
    </div>
    <div class="card-block" style="margin-top:16px">
      <h4>设置</h4>
      <div class="qq-form">
        <div class="field"><label>模式</label>
          <select id="qqMode">
            <option value="off"${q.mode === 'off' ? ' selected' : ''}>关着</option>
            <option value="send"${q.mode === 'send' ? ' selected' : ''}>只发</option>
            <option value="both"${q.mode === 'both' ? ' selected' : ''}>收发（自动回话）</option>
          </select>
        </div>
        <div class="field"><label>NapCat 地址</label><input id="qqBase" value="${esc(q.baseUrl || 'http://127.0.0.1:3000')}" placeholder="http://127.0.0.1:3000"></div>
        <div class="field"><label>私聊 QQ 号</label><input id="qqUid" value="${esc(q.uid || '')}" placeholder="只填数字"></div>
        <div class="field"><label>群号（可选）</label><input id="qqGroup" value="${esc(q.group || '')}" placeholder="填了发群"></div>
        <div class="field"><label>轮询间隔（秒）</label><input id="qqPollSec" type="number" min="2" max="60" value="${Math.round((q.pollMs || 5000) / 1000)}"></div>
        <div class="field"><label>怎么称呼对方</label><input id="qqCallName" value="${esc(q.callName || '对方')}" maxlength="20"></div>
        <div class="field" style="grid-column:1/-1"><label>NapCat 目录</label><input id="qqNapDir" value="${esc(nap.dir || '')}" placeholder="留空 = 跟 Shell 目录走"></div>
      </div>
      <div class="cal-form-foot" style="margin-top:10px"><button class="btn primary" data-x="qqSave" title="把 NapCat 地址、QQ 号、群号、轮询间隔和称呼写进本机 data/settings.json；下一轮轮询就按新设置走">保存 QQ 设置</button></div>
    </div>
    <div class="card-block" style="margin-top:16px">
      <h4>发一条</h4>
      <textarea id="qqText" class="input" rows="2" style="width:100%;border:1px solid var(--border);border-radius:10px;padding:9px 11px;background:var(--bg-soft)" placeholder="发到 QQ（回车发送 / Shift+回车换行）"></textarea>
      <div class="cal-form-foot" style="margin-top:8px"><button class="btn primary" data-x="qqSend">发送</button></div>
    </div>`;
}

function chRow({ title, desc, status, control, go, goLabel }) {
  return `<div class="ch-item">
    <div>
      <h5>${title}</h5>
      <div class="desc">${desc}</div>
      <div class="desc" style="margin-top:4px">${status}</div>
    </div>
    <div class="ctl">${control || ''}${go ? `<button class="mini" data-go="${go}">${goLabel || '打开'}</button>` : ''}</div>
  </div>`;
}

function pluginsPageHtml(ch) {
  const on = v => (v ? '<span class="pill ok">开</span>' : '<span class="pill off">关</span>');
  const q = ch.qq || {};
  const nap = q.napcat || {};
  const qqStatus = nap.login && nap.login.ok ? `已登录 ${esc(nap.login.nick || '')}` : nap.portOpen ? 'NapCat 端口通，未登录' : 'NapCat 未启动';
  const local = ch.local || {};
  return `<div class="ch-list">
    ${chRow({
      title: 'QQ 通道', desc: 'OneBot 11 HTTP。收发模式下会把 QQ 新消息接进来跑一轮再发回去。',
      status: `${on(q.mode !== 'off')} ${q.mode === 'both' ? '收发' : q.mode === 'send' ? '只发' : '关着'} · ${qqStatus} · 收到 ${q.received || 0} / 发出 ${q.sent || 0}`,
      control: `<select data-ch="qqMode" style="padding:6px 9px;border-radius:8px;border:1px solid var(--border);background:var(--bg-soft)">
        <option value="off"${q.mode === 'off' ? ' selected' : ''}>关</option>
        <option value="send"${q.mode === 'send' ? ' selected' : ''}>只发</option>
        <option value="both"${q.mode === 'both' ? ' selected' : ''}>收发</option>
      </select>`,
      go: 'qq', goLabel: '去 QQ 页',
    })}
    ${chRow({
      title: '日历 · 时钟', desc: '本机日程；开着「日程进上下文」时，每次请求会带最近几天的安排。',
      status: `${on(ch.calendar?.inContext)} 进上下文 · ${ch.calendar?.events || 0} 条日程（今天还剩 ${ch.calendar?.today || 0}）`,
      control: `<label style="display:flex;gap:6px;align-items:center;font-size:12.5px"><input type="checkbox" data-ch="calendarInContext"${ch.calendar?.inContext ? ' checked' : ''}> 进上下文</label>`,
      go: 'day', goLabel: '去日历页',
    })}
    ${chRow({
      title: '读链接', desc: 'API 的读链接工具读不到时，本机接着读：先抓 HTML，桌面版再用内嵌内核渲染。',
      status: `${on(ch.link?.local)} 本机预读 · 模式 ${esc(ch.link?.mode || 'auto')} · 内嵌内核 ${ch.link?.browser ? '可用' : '不可用'}`,
      control: `<label style="display:flex;gap:6px;align-items:center;font-size:12.5px"><input type="checkbox" data-ch="readLinkLocal"${ch.link?.local ? ' checked' : ''}> 本机预读</label>`,
      go: 'settings', goLabel: '去设置',
    })}
    ${chRow({
      title: '自动路由', desc: '按每条消息判意图：对话走 Pro、逻辑思考走 Flash、要成篇的先 Flash 出大纲再 Pro 写。',
      status: `${on(ch.route?.autoRoute)} ${ch.route?.autoRoute ? '生效中' : '关着（模型菜单里选「自动」时才生效）'}`,
      control: `<label style="display:flex;gap:6px;align-items:center;font-size:12.5px"><input type="checkbox" data-ch="autoRoute"${ch.route?.autoRoute ? ' checked' : ''}> 开启</label>`,
      go: 'settings', goLabel: '去设置',
    })}
    ${chRow({
      title: '上下文压缩与检索', desc: '超预算的老消息压成分档摘要，原文归档；历史片段按 BM25 + 时间衰减召回。',
      status: `预算 ${Math.round((ch.ctx?.budget || 0) / 1000)}k · 压缩 ${on(ch.ctx?.compress)} · 检索 ${on(ch.ctx?.rag)} · 摘要引擎 ${esc(ch.ctx?.summarizer || 'auto')}`,
      control: `<label style="display:flex;gap:6px;align-items:center;font-size:12.5px"><input type="checkbox" data-ch="ctxCompress"${ch.ctx?.compress ? ' checked' : ''}> 压缩</label>
        <label style="display:flex;gap:6px;align-items:center;font-size:12.5px"><input type="checkbox" data-ch="ctxRag"${ch.ctx?.rag ? ' checked' : ''}> 检索</label>`,
      go: 'settings', goLabel: '去设置',
    })}
    ${chRow({
      title: '本机小模型（进程内 gguf）', desc: '压缩摘要优先用本机小模型，失败再回落到 API；归档向量也靠它。模型就是 data/models 里的 .gguf，不开端口。',
      status: local.ok ? `就绪${local.backend ? `（${esc(local.backend)}）` : ''} · ${local.models} 个模型 · 自动用 ${esc(local.chat || '—')}` : `data/models 里还没有 gguf（${esc(local.dir || 'data/models')}）`,
      control: '', go: 'settings', goLabel: '去设置',
    })}
  </div>`;
}

/* ---------------- 侧栏「调」：就地改这个会话 ---------------- */

async function openTunePopover(id, anchor) {
  document.querySelectorAll('.tune-pop').forEach(el => el.remove());
  const conv = S.conversations.find(c => c.id === id);
  if (!conv) return;
  let detail = null;
  try { detail = await api('/api/conversations/' + id); } catch {}
  const c = detail?.conversation || {};
  const ctx = c.ctx || {};
  const models = S.models.length ? S.models : [{ id: 'deepseek-flash', label: 'DeepSeek V4.1 Flash' }];
  const modelOpts = [{ id: 'auto', label: '自动（按内容路由）' }, ...models]
    .map(m => `<option value="${esc(m.id)}"${(c.model || '') === m.id ? ' selected' : ''}>${esc(m.label || m.id)}</option>`).join('');
  // 服务端认的是 ctxBudget / ctxTopK / ctxHalfLifeDays，别用短名（会被 normalizeCtxOverrides 静默丢掉）
  const curBudget = Number(ctx.ctxBudget) || 0;
  const curTopK = ctx.ctxTopK ?? '';
  const curHalf = ctx.ctxHalfLifeDays ?? '';
  const pop = document.createElement('div');
  pop.className = 'tune-pop';
  pop.innerHTML = `
    <div style="font-weight:650;font-size:13.5px;margin-bottom:2px">调这个会话</div>
    <div class="desc" style="font-size:12px;color:var(--text-2)">不影响别的会话</div>
    <label>标题</label><input id="tuneTitle" value="${esc(c.title || '')}" maxlength="60">
    <label>模型</label><select id="tuneModel">${modelOpts}</select>
    <div class="row2">
      <div><label>上下文预算</label>
        <input id="tuneBudget" type="number" min="4000" max="1000000" step="1000" spellcheck="false"
               value="${curBudget || ''}" placeholder="跟随全局">
      </div>
      <div><label>召回条数</label><input id="tuneTopK" type="number" min="0" max="20" value="${curTopK}" placeholder="跟随全局"></div>
    </div>
    <div class="desc" style="font-size:11.5px;color:var(--text-2);margin-top:-4px">常用预算：24k / 64k / 128k / 256k / 512k / 1M；留空 = 跟随全局</div>
    <label>半衰期（天，空 = 跟随全局）</label><input id="tuneHalf" type="number" min="0.5" max="3650" step="0.5" value="${curHalf}">
    <div class="foot">
      <button class="btn" data-tune-act="cancel">取消</button>
      <button class="btn primary" data-tune-act="save">保存</button>
    </div>`;
  document.body.appendChild(pop);
  let r = anchor.getBoundingClientRect();
  if (!r.width || !r.height) {
    const item = anchor.closest('.conv-item') || anchor.parentElement;
    if (item) r = item.getBoundingClientRect();
  }
  pop.style.top = Math.max(8, Math.min(window.innerHeight - pop.offsetHeight - 12, r.top - 8)) + 'px';
  const preferRight = r.right + 10;
  const left = preferRight + pop.offsetWidth + 12 <= window.innerWidth ? preferRight : Math.max(8, window.innerWidth - pop.offsetWidth - 12);
  pop.style.left = left + 'px';
  const close = () => pop.remove();
  const onDoc = ev => { if (!pop.contains(ev.target) && !anchor.contains(ev.target)) { close(); document.removeEventListener('mousedown', onDoc); } };
  setTimeout(() => document.addEventListener('mousedown', onDoc), 0);
  pop.addEventListener('click', async e => {
    const b = e.target.closest('[data-tune-act]');
    if (!b) return;
    if (b.dataset.tuneAct === 'cancel') { close(); return; }
    try {
      const rawBudget = pop.querySelector('#tuneBudget').value.trim();
      const rawTopK = pop.querySelector('#tuneTopK').value.trim();
      const rawHalf = pop.querySelector('#tuneHalf').value.trim();
      const ctxPatch = {};
      if (rawBudget !== '') ctxPatch.ctxBudget = Math.min(1000000, Math.max(4000, Math.round(Number(rawBudget)) || 0));
      if (rawTopK !== '') ctxPatch.ctxTopK = Math.min(20, Math.max(0, Math.round(Number(rawTopK)) || 0));
      if (rawHalf !== '') ctxPatch.ctxHalfLifeDays = Math.min(3650, Math.max(0.5, Number(rawHalf) || 0.5));
      const body = { model: pop.querySelector('#tuneModel').value, title: pop.querySelector('#tuneTitle').value.trim() || '新对话' };
      // 三项全留空 = 回到跟随全局（服务端收到 {} 会把手工覆盖整条删掉）
      body.ctx = ctxPatch;
      await api('/api/conversations/' + id, { method: 'PATCH', body });
      await refreshState();
      renderSidebar();
      if (S.conv && S.conv.id === id) {
        S.conv = (await api('/api/conversations/' + id)).conversation;
        renderMessages();
        updateTopbar();
        refreshCtxBadge();
      }
      toast(Object.keys(ctxPatch).length ? `改好了：预算 ${Math.round((ctxPatch.ctxBudget || 0) / 1000)}k` : '改好了：上下文回到跟随全局');
      close();
    } catch (err) {
      toast('改失败：' + err.message);
    }
  });
}

/* ---------------- 选中文字就能复制（不依赖 Ctrl+C） ---------------- */

function initSelectionCopy() {
  const bar = $('#selCopy');
  if (!bar) return;
  let selText = '';
  let hideTimer = 0;
  let offTimer = 0;

  const hide = () => {
    selText = '';
    bar.classList.add('hidden');
  };

  bar.addEventListener('mousedown', (e) => e.preventDefault());   // 别把选区弄丢
  bar.addEventListener('click', async () => {
    if (!selText) return;
    const text = selText;
    hide();
    await copyText(text);
  });

  const place = () => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) return hide();
    const text = sel.toString();
    if (!text || !text.trim()) return hide();
    // 只在正文区域里浮出（输入框有自己的右键菜单，不需要这条）
    const node = sel.anchorNode;
    const box = node && (node.nodeType === 1 ? node : node.parentElement);
    if (!box || !box.closest('#messages')) return hide();

    const rect = sel.getRangeAt(0).getBoundingClientRect();
    if (!rect || (!rect.width && !rect.height)) return hide();
    // 选区滚出视口 → 不立刻收，先等 300ms：正文区加载完会自动平滑滚动，滚过去的瞬间不该把条子吞掉
    if (rect.bottom < 0 || rect.top > window.innerHeight) {
      clearTimeout(offTimer);
      offTimer = setTimeout(() => {
        const s2 = window.getSelection();
        if (!s2 || s2.isCollapsed) return hide();
        const r2 = s2.getRangeAt(0).getBoundingClientRect();
        if (r2.bottom < 0 || r2.top > window.innerHeight) hide();
        else place();
      }, 300);
      return;
    }
    selText = text;
    bar.classList.remove('hidden');
    const w = bar.offsetWidth || 56;
    const h = bar.offsetHeight || 30;
    const left = Math.min(window.innerWidth - w - 10, Math.max(10, rect.right - w));
    const top = rect.top - h - 8 < 8 ? rect.bottom + 8 : rect.top - h - 8;
    bar.style.left = `${Math.round(left)}px`;
    bar.style.top = `${Math.round(top)}px`;
  };

  document.addEventListener('selectionchange', () => {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(place, 120);
  });
  document.addEventListener('mousedown', (e) => {
    if (e.target !== bar) hide();
  }, true);
  // 滚动时跟着选区走，而不是一滚就没（正文区会自动平滑滚动到底部）
  // 注意：即便条子当前是隐藏的也要重算，否则选区被自动滚动带出视口后
  // 再也没有事件把它带回来（列表加载完的那 1~2 秒一直在滚）。
  let scrollRaf = 0;
  const onScroll = () => {
    if (scrollRaf) return;
    scrollRaf = requestAnimationFrame(() => { scrollRaf = 0; place(); });
  };
  window.addEventListener('scroll', onScroll, true);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') hide(); });
}

/* ---------------- 悬停提示（圆角气泡） ---------------- */
// 系统那个 title 气泡是直角方块、还不可控；这里接管所有 [title] / [data-tip]：
// 悬停 300ms 弹圆角气泡，把 title 临时清空免得系统气泡跟着冒出来（文字留在 data-tip 里，
// 下次不用再读 DOM 属性）。
function initHoverTips() {
  const DELAY = 300;
  let tip = document.getElementById('hoverTip');
  if (!tip) {
    tip = document.createElement('div');
    tip.id = 'hoverTip';
    tip.className = 'hover-tip';
    tip.setAttribute('role', 'tooltip');
    document.body.appendChild(tip);
  }
  let cur = null;
  let timer = 0;
  let shown = false;
  const textOf = (el) => (el && el.dataset && el.dataset.tip) || (el && el.getAttribute('title')) || '';
  const pick = (node) => (node && node.closest ? node.closest('[title],[data-tip]') : null);
  function place(el) {
    const r = el.getBoundingClientRect();
    const tw = tip.offsetWidth;
    const th = tip.offsetHeight;
    const left = Math.min(window.innerWidth - tw - 8, Math.max(8, r.left + r.width / 2 - tw / 2));
    const above = r.top - th - 8;
    const top = above < 8 ? Math.min(window.innerHeight - th - 8, r.bottom + 8) : above;
    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(top)}px`;
  }
  function hide() {
    if (timer) { clearTimeout(timer); timer = 0; }
    cur = null;
    shown = false;
    tip.classList.remove('on');
  }
  function show(el) {
    const text = textOf(el);
    if (!text) return;
    if (el.getAttribute('title')) { el.dataset.tip = text; el.setAttribute('title', ''); }
    tip.textContent = text;
    tip.style.left = '-9999px';
    tip.style.top = '0px';
    tip.classList.add('on');
    place(el);
    shown = true;
  }
  document.addEventListener('mouseover', (e) => {
    const el = pick(e.target);
    if (el === cur) return;
    hide();
    if (!el || !textOf(el)) return;
    cur = el;
    timer = setTimeout(() => { timer = 0; if (cur === el) show(el); }, DELAY);
  });
  document.addEventListener('mouseout', (e) => {
    const el = pick(e.target);
    if (!el || el !== cur) return;
    if (e.relatedTarget && el.contains(e.relatedTarget)) return;
    hide();
  });
  document.addEventListener('focusin', (e) => { const el = pick(e.target); if (!el) return; cur = el; show(el); });
  document.addEventListener('focusout', hide);
  document.addEventListener('mousedown', hide, true);
  // 列表会在加载后自己滚一段，这里不能一滚就收起（那样永远弹不出来），改成跟着锚点重新定位
  window.addEventListener('scroll', () => { if (shown && cur) place(cur); }, true);
  window.addEventListener('resize', hide);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') hide(); });
}

/* ---------------- 导航与时钟 ---------------- */

function initClockButton() {
  tickClockMini();
}

initClockButton();
startQqWatch();
initMascot();
initDropZone();
initSelectionCopy();
initHoverTips();

boot();

// ---- 对话人格（新建时选一张 / 对话里改）----
function pmEsc(s) {
  return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
  });
}
function pmCurConvId() {
  const el = document.querySelector('.conv-item.active');
  return el && el.dataset ? String(el.dataset.id || '') : '';
}
function pmCloseModal() {
  const m = document.getElementById('personaModal');
  if (m) m.classList.add('hidden');
}
function pmOpenModal(mode) {
  const m = document.getElementById('personaModal');
  const title = document.getElementById('pmTitle');
  if (!m) return;
  m.dataset.mode = mode === 'edit' ? 'edit' : 'new';
  if (title) title.textContent = m.dataset.mode === 'new' ? '新对话的人格' : '这段对话的人格';
  m.classList.remove('hidden');
  pmPaint(m.dataset.mode);
}
async function pmCards() {
  try { const d = await api('/api/persona/cards'); return (d && d.cards) || []; } catch (e) { return []; }
}
async function pmPaint(mode) {
  const body = document.getElementById('pmBody');
  if (!body) return;
  const cards = await pmCards();
  const convId = pmCurConvId();
  let cur = null;
  if (mode === 'edit' && convId) {
    try { const d = await api('/api/conversations/persona?convId=' + encodeURIComponent(convId)); cur = (d && d.persona) || null; } catch (e) { cur = null; }
  }
  const cardHtml = cards.length
    ? cards.map(function (c) {
        return '<button class="pm-opt" data-card="' + pmEsc(c.id) + '"><b>' + pmEsc(c.name) + '</b><span>' + pmEsc(String(c.text || '').slice(0, 60)) + '</span></button>';
      }).join('')
    : '<div class="pm-empty">还没存过卡。写一张，或者从既往对话里读一张。</div>';
  const curHtml = cur ? '<div class="pm-cur">现在：<b>' + pmEsc(cur.name) + '</b><div class="pm-sub">' + pmEsc(cur.text || '') + '</div></div>' : '';
  const head = mode === 'new'
    ? '<div class="pm-hint">这段对话要不要带一个人格？</div>'
    : curHtml + '<div class="pm-hint">改这段对话的人格。</div>';
  const actions = mode === 'new'
    ? '<div class="pm-grid"><button class="btn" data-act="none">不用</button><button class="btn" data-act="inherit">继承上一个</button><button class="btn" data-act="derive">读既往对话</button><button class="btn primary" data-act="write">手写一张</button></div>'
    : '<div class="pm-grid"><button class="btn" data-act="derive">从既往对话读</button><button class="btn primary" data-act="write">手写 / 改</button><button class="btn" data-act="clear">清掉</button></div>';
  body.innerHTML = head + actions + '<div class="pm-list">' + cardHtml + '</div>';
}
function pmWriteForm() {
  const body = document.getElementById('pmBody');
  if (!body) return;
  body.innerHTML =
    '<div class="pm-form">' +
    '<input id="pmName" class="pm-input" maxlength="40" placeholder="名字（比如：老周）">' +
    '<textarea id="pmText" class="pm-input pm-area" maxlength="1200" placeholder="一段设定：他怎么说话、在意什么、不做什么"></textarea>' +
    '<div class="pm-grid"><button class="btn" data-act="back">返回</button><button class="btn primary" data-act="save">用上</button><button class="btn" data-act="save-card">存成卡并用上</button></div>' +
    '</div>';
}
async function pmDerive() {
  const body = document.getElementById('pmBody');
  const m = document.getElementById('personaModal');
  if (body) body.innerHTML = '<div class="pm-hint">正在读既往对话……</div>';
  let d = null;
  try { d = await api('/api/persona/derive', { method: 'POST', body: {} }); } catch (e) { d = null; }
  if (!d || !d.ok) {
    if (body) body.innerHTML = '<div class="pm-hint">读不出来：' + pmEsc((d && d.reason) || '没有够多的对话') + '</div><div class="pm-grid"><button class="btn" data-act="back">返回</button></div>';
    return;
  }
  const p = { name: (d.preset && d.preset.label) || '从既往对话读的人格', text: d.text, src: 'derived' };
  p.profile = { n: d.n, conf: d.conf, traits: d.traits, preset: d.preset, mood: d.mood };
  if (m) m.dataset.derived = JSON.stringify(p);
  if (body) {
    body.innerHTML =
      '<div class="pm-cur"><b>' + pmEsc(p.name) + '</b><div class="pm-sub">' + pmEsc(p.text) + '</div>' +
      '<div class="pm-sub">样本 ' + d.n + ' 条 · 置信 ' + Math.round((Number(d.conf) || 0) * 100) + '% · 情绪 ' + pmEsc((d.mood && d.mood.label) || '—') + '</div></div>' +
      '<div class="pm-grid"><button class="btn" data-act="back">返回</button><button class="btn primary" data-act="use-derived">用上</button><button class="btn" data-act="save-derived">存成卡并用上</button></div>';
  }
}
async function pmApply(persona, forNew) {
  const mode = forNew ? 'new' : 'edit';
  if (mode === 'new') {
    S.pendingPersona = persona || null;
    pmCloseModal();
    showWelcome();
    return;
  }
  const convId = pmCurConvId();
  if (!convId) { S.pendingPersona = persona || null; pmCloseModal(); return; }
  try { await api('/api/conversations/persona', { method: 'POST', body: { convId: convId, persona: persona || null } }); } catch (e) {}
  pmCloseModal();
}
document.addEventListener('click', async function (ev) {
  const m = document.getElementById('personaModal');
  const t = ev.target;
  if (!m || !t || !t.closest || m.classList.contains('hidden')) return;
  const mode = m.dataset.mode === 'edit' ? 'edit' : 'new';
  if (t.closest('#pmClose')) { pmCloseModal(); return; }
  const cardEl = t.closest('[data-card]');
  if (cardEl && m.contains(cardEl)) {
    const cards = await pmCards();
    const c = cards.filter(function (x) { return x.id === cardEl.dataset.card; })[0];
    if (c) await pmApply({ id: c.id, name: c.name, text: c.text, src: 'card' }, mode === 'new');
    return;
  }
  const actEl = t.closest('[data-act]');
  if (!actEl || !m.contains(actEl)) return;
  const act = actEl.dataset.act;
  if (act === 'none') { await pmApply(null, true); return; }
  if (act === 'clear') { await pmApply(null, false); return; }
  if (act === 'back') { await pmPaint(mode); return; }
  if (act === 'write') { pmWriteForm(); return; }
  if (act === 'derive') { await pmDerive(); return; }
  if (act === 'inherit') {
    const first = document.querySelector('.conv-item');
    const id = first && first.dataset ? String(first.dataset.id || '') : '';
    let p = null;
    if (id) { try { const d = await api('/api/conversations/persona?convId=' + encodeURIComponent(id)); p = (d && d.persona) || null; } catch (e) {} }
    const body = document.getElementById('pmBody');
    if (!p) { if (body) body.innerHTML = '<div class="pm-hint">上一个对话也没有人格。</div><div class="pm-grid"><button class="btn" data-act="back">返回</button></div>'; return; }
    await pmApply({ name: p.name, text: p.text, src: 'card' }, true);
    return;
  }
  if (act === 'save' || act === 'save-card') {
    const nameEl = document.getElementById('pmName');
    const textEl = document.getElementById('pmText');
    const name = String((nameEl && nameEl.value) || '').trim();
    const text = String((textEl && textEl.value) || '').trim();
    if (!name && !text) return;
    const p = { name: name || '未命名', text: text, src: 'manual' };
    let saved = null;
    if (act === 'save-card') { try { const d = await api('/api/persona/cards', { method: 'POST', body: { card: p } }); saved = (d && d.card) || null; } catch (e) {} }
    await pmApply(saved || p, mode === 'new');
    return;
  }
  if (act === 'use-derived' || act === 'save-derived') {
    let p = null;
    try { p = JSON.parse(m.dataset.derived || 'null'); } catch (e) { p = null; }
    if (!p) return;
    let saved = null;
    if (act === 'save-derived') { try { const d = await api('/api/persona/cards', { method: 'POST', body: { card: p } }); saved = (d && d.card) || null; } catch (e) {} }
    await pmApply(saved || p, mode === 'new');
    return;
  }
});
(function () {
  const chip = document.getElementById('convPersonaChip');
  if (chip) chip.addEventListener('click', function () { pmOpenModal('edit'); });
})();


/* more-menu: voice —— 顶栏的口径下拉已收进 ⋯ 菜单，这里复用同一套 PATCH 逻辑 */
async function applyVoice(v) {
  if (!S.conv) { toast('先打开一个对话', 1600); return; }
  try {
    const r = await api('/api/conversations/' + S.conv.id, { method: 'PATCH', body: { replyStyle: v } });
    if (r && r.conversation) S.conv.replyStyle = r.conversation.replyStyle;
    if (!v) delete S.conv.replyStyle;
    syncComposerMode();
    toast(v ? `这个会话改口径：${voiceLabel(v)}` : '这个会话改回跟随设置', 1800);
  } catch (err) {
    toast('改口径失败：' + err.message, 4000);
  }
}
function openVoiceMenu() {
  const own = (S.conv && S.conv.replyStyle) || '';
  const r = $('#moreBtn').getBoundingClientRect();
  const list = [['', '口径：跟随设置'], ['human', '活人感'], ['qq', 'QQ 熟人'], ['native', '原生'], ['custom', '只用自定义提示']];
  openMenu(r.right - 180, r.bottom + 6, list.map(([v, label]) => ({ label: (own === v ? '✓ ' : '') + label, act: () => applyVoice(v) })));
}
