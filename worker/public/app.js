'use strict';

// 与扩展 background.js 中保持一致（由 manifest 的 key 决定，更换 key 时需同步修改）
const EXTENSION_ID = 'ojokkllejggilcghafadekmldpgcmphd';

const TOKEN_KEY = 'ls_token';
const THEME_KEY = 'ls_theme';
const SITE_MODE_KEY = 'ls_site_mode';
const SSO_SKIP_KEY = 'ls_sso_skip';
const LOGGED_OUT_KEY = 'ls_logged_out';
const PAGE_SIZE = 50;

function loadSiteMode() {
  try {
    return localStorage.getItem(SITE_MODE_KEY) === 'all' ? 'all' : 'categories';
  } catch {
    return 'categories';
  }
}

const state = {
  token: localStorage.getItem(TOKEN_KEY) || '',
  email: '',
  type: 'site', // site | article（链接） | text | image（片段） | ''（备注筛选的混合视图）
  siteMode: loadSiteMode(), // categories（分类总览） | all（全部网站平铺）
  catQuery: '',             // 侧栏分类列表的本地过滤词
  category: '',
  month: '',
  snipMonth: '', // 纯文本 / 图片视图的月份归档筛选
  note: '',      // 备注筛选：跨链接与片段的混合视图
  tag: '',       // 属性标签筛选：仅链接（纯文本 / 图片无标签）
  domain: '',    // 域名筛选：文章卡片点域名跳到该域名的网站
  days: 0,       // 日期快速筛选（近 N 天，0 = 全部时间）
  q: '',
  offset: 0,
  total: 0,
  linkOffset: 0,  // 备注混合视图下两个数据源各自的分页游标
  snipOffset: 0,
  linkTotal: null,  // 混合视图下两源各自的总数，null = 未加载过
  snipTotal: null,
  overview: null,
  loading: false,
  pendingReset: false,
  pendingMore: false, // 加载中被点击的「加载更多」，本轮完成后补发
  hasPassword: false,
};

const DAYS_LABEL = { 1: '近 24 小时', 7: '近 7 天', 30: '近 30 天', 90: '近 90 天' };
const isSnippetType = (t) => t === 'text' || t === 'image';
const isSnippetItem = (it) => it.type === 'text' || it.type === 'image';
// 旧数据的分类存的是域名：迁移前磁贴/卡片不显示分类角标（一键分类后自动出现）
const isLegacyDomainCategory = (cat, domain) => !!cat && cat === domain;

// 网站「分类总览」视图：按分类浏览且没有任何具体筛选（搜索 / 时间 / 分类 / 域名 / 备注 / 标签）
const isCategoryOverviewView = (view = state.type) =>
  view === 'site' && state.siteMode === 'categories'
  && !state.category && !state.month && !state.snipMonth && !state.domain
  && !state.note && !state.tag && !state.q && !state.days;

// 已转存图片需要带凭证读取，objectURL 按条目缓存，删除时释放
const snippetImgUrls = new Map();

const $ = (id) => document.getElementById(id);

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));
}

function showToast(msg, ms = 2200) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.add('hidden'), ms);
}

/* ---------------- API ---------------- */

async function api(path, { method = 'GET', body, auth = true } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (auth && state.token) headers['Authorization'] = `Bearer ${state.token}`;
  const res = await fetch(`/api${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let data = {};
  try { data = await res.json(); } catch { /* 非 JSON 响应 */ }
  if (!res.ok) {
    const err = new Error(data.error || `请求失败(${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

/* ---------------- 登录 / 注册 / 找回密码 ---------------- */

function setLoginStatus(msg, info = false) {
  const el = $('login-status');
  el.textContent = msg || '';
  el.classList.toggle('info', info);
}

let authTab = 'login';        // login | register | reset
let loginMethod = 'password'; // password | code
const countdownTimers = new Map();

function startCountdown(btn, sec) {
  clearInterval(countdownTimers.get(btn));
  const label = btn.dataset.label || '发送验证码';
  btn.disabled = true;
  const finish = () => {
    clearInterval(countdownTimers.get(btn));
    countdownTimers.delete(btn);
    btn.disabled = false;
    btn.textContent = label;
  };
  countdownTimers.set(btn, setInterval(() => {
    sec -= 1;
    if (sec <= 0) return finish();
    btn.textContent = `${sec}s 后可重发`;
  }, 1000));
  btn.textContent = `${sec}s 后可重发`;
}

function showAuthView(tab) {
  authTab = tab;
  for (const t of ['login', 'register', 'reset']) {
    $(`view-${t}`).classList.toggle('hidden', t !== tab);
    document.querySelector(`.auth-tab[data-tab="${t}"]`)?.classList.toggle('active', t === tab);
  }
  $('login-email').readOnly = false;
  $('reg-email').readOnly = false;
  $('reset-email').readOnly = false;
  if (tab === 'login') applyLoginMethod();
  setLoginStatus('');
}

function applyLoginMethod() {
  $('login-password-row').classList.toggle('hidden', loginMethod !== 'password');
  $('login-code-row').classList.toggle('hidden', loginMethod !== 'code');
  $('btn-login').textContent = loginMethod === 'password' ? '登录' : '验证码登录';
  $('btn-switch-login').textContent = loginMethod === 'password' ? '使用验证码登录' : '使用密码登录';
}

// 发送各类验证码；成功后锁定邮箱并进入 60s 重发倒计时
async function sendAuthCode(path, email, sendBtn, emailInput) {
  if (!email) return setLoginStatus('请输入邮箱地址');
  setLoginStatus('正在发送验证码…', true);
  try {
    const data = await api(path, { method: 'POST', body: { email }, auth: false });
    setLoginStatus(data.message || '验证码已发送', true);
    emailInput.readOnly = true;
    startCountdown(sendBtn, 60);
    return true;
  } catch (e) {
    setLoginStatus(e.message);
    return false;
  }
}

async function doPasswordLogin() {
  const email = $('login-email').value.trim();
  const password = $('login-password').value;
  if (!email || !password) return setLoginStatus('请输入邮箱和密码');
  setLoginStatus('正在登录…', true);
  try {
    const data = await api('/auth/login', { method: 'POST', body: { email, password }, auth: false });
    enterApp(data.token, data.email);
  } catch (e) {
    setLoginStatus(e.message);
  }
}

async function doCodeLogin() {
  const email = $('login-email').value.trim();
  const code = $('login-code').value.trim();
  if (!email) return setLoginStatus('请输入邮箱地址');
  if (!/^\d{6}$/.test(code)) return setLoginStatus('请输入 6 位数字验证码');
  setLoginStatus('正在登录…', true);
  try {
    const data = await api('/auth/verify', { method: 'POST', body: { email, code }, auth: false });
    enterApp(data.token, data.email);
  } catch (e) {
    setLoginStatus(e.message);
  }
}

async function doRegister() {
  const email = $('reg-email').value.trim();
  const password = $('reg-password').value;
  const code = $('reg-code').value.trim();
  if (!email) return setLoginStatus('请输入邮箱地址');
  if (!password) return setLoginStatus('请设置密码（至少 8 位，含字母和数字）');
  if (!/^\d{6}$/.test(code)) return setLoginStatus('请先获取并输入 6 位邮箱验证码');
  setLoginStatus('正在注册…', true);
  try {
    const data = await api('/auth/register', { method: 'POST', body: { email, password, code }, auth: false });
    enterApp(data.token, data.email);
  } catch (e) {
    setLoginStatus(e.message);
  }
}

async function doResetPassword() {
  const email = $('reset-email').value.trim();
  const code = $('reset-code').value.trim();
  const newPassword = $('reset-password').value;
  if (!email) return setLoginStatus('请输入注册邮箱');
  if (!/^\d{6}$/.test(code)) return setLoginStatus('请先获取并输入 6 位重置验证码');
  if (!newPassword) return setLoginStatus('请设置新密码（至少 8 位，含字母和数字）');
  setLoginStatus('正在重置密码…', true);
  try {
    const data = await api('/auth/reset-password', { method: 'POST', body: { email, code, new_password: newPassword }, auth: false });
    enterApp(data.token, data.email);
  } catch (e) {
    setLoginStatus(e.message);
  }
}

function logout() {
  // 退出即吊销所有已签发凭证（含扩展端）：旧 token 即使被拷走也立即作废。
  // 吊销失败（网络断等）也照常清除本地登录态。
  if (!confirm('退出并吊销所有登录凭证？\n网页与扩展端的现有登录都会失效，需要重新登录。')) return;
  const finish = () => {
    state.token = '';
    localStorage.removeItem(TOKEN_KEY);
    // 持久退出标记：网页端退出后保持退出状态，扩展 SSO 自动登录停用，
    // 直到在网页端重新登录。与插件的登录态互不影响。
    try {
      sessionStorage.setItem(SSO_SKIP_KEY, '1');
      localStorage.setItem(LOGGED_OUT_KEY, '1');
    } catch { /* 隐私模式等场景忽略 */ }
    location.reload();
  };
  api('/auth/revoke', { method: 'POST', body: {} }).then(finish).catch(finish);
}

// 会话过期（401）：清凭证并回到登录视图，不整页刷新——添加弹窗 / 密码弹窗里的
// 未提交草稿得以保留，用户重新登录后可继续操作。
function handle401() {
  state.token = '';
  localStorage.removeItem(TOKEN_KEY);
  showToast('登录已过期，请重新登录');
  showLogin();
}

/* ---------------- 扩展联动自动登录 ---------------- */

// 通过 URL 中的一次性令牌登录（扩展菜单跳转 / 兜底流程）
async function loginWithOtt(ott) {
  try {
    const data = await api('/sso/exchange', { method: 'POST', body: { ott }, auth: false });
    enterApp(data.token, data.email);
    api('/auth/me').then(applyAccountInfo).catch(() => {});
    return true;
  } catch {
    return false;
  }
}

// 已登录扩展在后台签发一次性令牌，页面直接换取正式凭证
function requestOttFromExtension() {
  return new Promise((resolve) => {
    if (!window.chrome || !chrome.runtime || typeof chrome.runtime.sendMessage !== 'function') {
      return resolve(null);
    }
    let settled = false;
    // 覆盖扩展 service worker 冷启动 + 网络往返的时间
    const timer = setTimeout(() => { if (!settled) { settled = true; resolve(null); } }, 3500);
    try {
      chrome.runtime.sendMessage(EXTENSION_ID, { type: 'LINK_SAVER_GET_OTT' }, (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        void chrome.runtime.lastError; // 未安装扩展时会设置 lastError，读取以避免控制台报错
        resolve(res && res.ok ? res.ott : null);
      });
    } catch {
      clearTimeout(timer);
      resolve(null);
    }
  });
}

/* ---------------- 视图切换 ---------------- */

function enterApp(token, email) {
  state.token = token;
  state.email = email || '';
  if (token) localStorage.setItem(TOKEN_KEY, token);
  // 重新登录成功后清除退出标记，自动登录恢复
  try {
    sessionStorage.removeItem(SSO_SKIP_KEY);
    localStorage.removeItem(LOGGED_OUT_KEY);
  } catch { /* 忽略 */ }
  $('login-view').classList.add('hidden');
  $('app-view').classList.remove('hidden');
  $('user-email').textContent = state.email;
  refreshOverview();
  loadList(true);
}

// /auth/me 之后调用：记录账号是否已设置密码（决定「设置密码」还是「修改密码」）
function applyAccountInfo(me) {
  if (!me) return;
  state.email = me.email || state.email;
  state.hasPassword = Boolean(me.hasPassword);
  $('user-email').textContent = state.email;
  $('btn-passwd').textContent = state.hasPassword ? '修改密码' : '设置密码';
}

async function bootstrap() {
  // 1. URL 携带一次性令牌：只有插件「打开 Web 端」能签发（插件已登录），属于显式登录凭据，
  //    优先级高于网页端的退出状态——从插件打开即视为要登录，成功后会清除退出标记。
  const urlOtt = new URLSearchParams(location.search).get('ott');
  if (urlOtt) {
    history.replaceState(null, '', location.pathname);
    if (await loginWithOtt(urlOtt)) return;
  }

  // 2. 网页端点过退出：保持退出状态，跳过其余自动登录（含扩展 SSO 消息桥），
  //    直到在网页端重新登录。插件本身的登录态不受影响。
  let loggedOut = false;
  try { loggedOut = localStorage.getItem(LOGGED_OUT_KEY) === '1'; } catch { /* 忽略 */ }
  if (loggedOut) return showLogin();

  // 3. 本地已有凭证
  if (state.token) {
    try {
      const me = await api('/auth/me');
      applyAccountInfo(me);
      enterApp(state.token, me.email);
      return;
    } catch (e) {
      if (e.status === 401) {
        state.token = '';
        localStorage.removeItem(TOKEN_KEY);
      }
    }
  }

  // 4. 尝试向已登录的扩展要凭证（消息桥；退出后的标签页不自动登录）
  let ssoSkipped = false;
  try { ssoSkipped = sessionStorage.getItem(SSO_SKIP_KEY) === '1'; } catch { /* 忽略 */ }
  if (!ssoSkipped) {
    const extOtt = await requestOttFromExtension();
    if (extOtt && (await loginWithOtt(extOtt))) return;
  }

  showLogin();
}

function showLogin() {
  $('login-view').classList.remove('hidden');
  $('app-view').classList.add('hidden');
}

/* ---------------- 列表 ---------------- */

let overviewPending = null;
function refreshOverview() {
  // 并发调用（enterApp + loadList 首屏等）复用同一请求，避免重复打 overview
  if (overviewPending) return overviewPending;
  overviewPending = (async () => {
    try {
      state.overview = await api('/links/overview');
      renderSidebar();
      renderTypeChips();
      // 分类总览完全由 overview 驱动：数据变化后重绘卡片；分类页则刷新头部计数
      if (isCategoryOverviewView() && !state.loading) renderList([], true, state.type);
      else renderCategoryBar();
    } catch (e) {
      if (e.status === 401) return handle401();
      console.error(e);
    }
  })().finally(() => { overviewPending = null; });
  return overviewPending;
}

function setMoreBusy(busy) {
  const btn = $('btn-more');
  btn.disabled = busy;
  btn.textContent = busy ? '加载中…' : '加载更多';
}

async function loadList(reset = false) {
  // 防竞态：加载未完成时到达的重置 / 追加请求记入待办，本轮完成后按最新意图重放
  if (state.loading) {
    if (reset) state.pendingReset = true;
    else state.pendingMore = true;
    return;
  }
  state.loading = true;
  setMoreBusy(true);
  // 快照发起时的视图：响应返回期间用户可能已切换类型，渲染仍按发起时的视图
  const view = state.type;
  try {
    // 分类总览直接由 overview 渲染（不请求列表接口，也避免一次加载全部网站）
    if (view === 'site' && reset && isCategoryOverviewView()) {
      if (!state.overview) await refreshOverview();
      state.total = 0;
      state.offset = 0;
      state.linkTotal = null;
      state.snipTotal = null;
      renderList([], true, view);
      return;
    }
    if (!view && (state.note || state.tag)) {
      // 备注 / 标签的混合视图：备注跨链接与片段两个来源，标签仅链接（片段无标签）
      const lOffset = reset ? 0 : state.linkOffset;
      const sOffset = reset ? 0 : state.snipOffset;
      // 已耗尽的数据源不再重复请求（每个"加载更多"都省一次无效往返）
      const needLinks = reset || state.linkTotal == null || lOffset < state.linkTotal;
      const needSnips = !state.tag && (reset || state.snipTotal == null || sOffset < state.snipTotal);
      const [lData, sData] = await Promise.all([
        needLinks
          ? api(`/links?${listQs({ type: 'all', limit: PAGE_SIZE, offset: lOffset })}`)
          : Promise.resolve({ items: [], total: state.linkTotal }),
        needSnips
          ? api(`/snippets?${listQs({ limit: PAGE_SIZE, offset: sOffset })}`)
          : Promise.resolve({ items: [], total: state.snipTotal }),
      ]);
      state.linkTotal = lData.total;
      state.snipTotal = sData.total;
      state.linkOffset = lOffset + lData.items.length;
      state.snipOffset = sOffset + sData.items.length;
      state.total = lData.total + sData.total;
      state.offset = state.linkOffset + state.snipOffset;
      const merged = [...lData.items, ...sData.items].sort((a, b) =>
        (b.created_at || '').localeCompare(a.created_at || '') || (b.id - a.id));
      renderList(merged, reset, view);
    } else {
      const offset = reset ? 0 : state.offset;
      const data = isSnippetType(view)
        ? await api(`/snippets?${listQs({ type: view, limit: PAGE_SIZE, offset })}`)
        : await api(`/links?${listQs({ type: view, limit: PAGE_SIZE, offset })}`);
      state.total = data.total;
      state.offset = offset + data.items.length;
      renderList(data.items, reset, view);
    }
  } catch (e) {
    if (e.status === 401) return handle401();
    showToast(e.message);
  } finally {
    state.loading = false;
    setMoreBusy(false);
    const replayReset = state.pendingReset;
    const replayMore = state.pendingMore;
    state.pendingReset = false;
    state.pendingMore = false;
    // 重置优先（追加在其后无意义）；会话已失效时不再重放
    if (state.token && (replayReset || replayMore)) void loadList(replayReset);
  }
}

// 列表接口公共筛选参数（搜索 / 日期 / 片段月份 / 备注 / 标签 / 域名）；分类与文章月份仅链接支持
function listQs(base) {
  const params = new URLSearchParams(base);
  if (state.q) params.set('q', state.q);
  if (state.days) params.set('days', String(state.days));
  if (state.note) params.set('note', state.note);
  if (state.tag) params.set('tag', state.tag);
  if (state.domain && !isSnippetType(state.type)) params.set('domain', state.domain);
  if (isSnippetType(state.type)) {
    if (state.snipMonth) params.set('month', state.snipMonth);
  } else {
    if (state.category) params.set('category', state.category);
    if (state.month) params.set('month', state.month);
  }
  return params;
}

function monthLabel(m) {
  const [y, mm] = m.split('-');
  return `${y} 年 ${Number(mm)} 月`;
}

function fmtDate(s) {
  const d = new Date(s.includes('T') ? s : s.replace(' ', 'T') + 'Z');
  if (Number.isNaN(d.getTime())) return s;
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const yesterday = new Date(now); yesterday.setDate(now.getDate() - 1);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (sameDay) return `今天 ${hm}`;
  if (d.toDateString() === yesterday.toDateString()) return `昨天 ${hm}`;
  const y = d.getFullYear() === now.getFullYear() ? '' : `${d.getFullYear()} 年 `;
  return `${y}${d.getMonth() + 1} 月 ${d.getDate()} 日`;
}

// favicon 兜底色：按域名哈希取 24 档色类（CSP 禁止内联 style，色调与旧实现一致）
const FAV_COLOR_COUNT = 24;

function faviconHtml(domain) {
  let hash = 0;
  for (const ch of domain) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  const letter = esc((domain.replace(/^www\./, '')[0] || '?').toUpperCase());
  // 走服务端代理回源（不把收藏的域名泄露给第三方），失败时由全局 error 委托摘除留字母底色
  const img = `<img src="/api/favicon?domain=${encodeURIComponent(domain)}" alt="" loading="lazy" data-fav />`;
  return `<span class="fav fav-c${hash % FAV_COLOR_COUNT}">${letter}${img}</span>`;
}

function itemHtml(it) {
  const badge = it.type === 'site' ? '<span class="badge site">网站</span>' : '<span class="badge article">文章</span>';
  const domain = it.type === 'article'
    ? `<span class="item-domain" data-domain="${esc(it.domain)}" title="查看该域名下的网站收藏">${esc(it.domain)}</span>`
    : esc(it.domain);
  // 网站卡片上的分类入口（点击按分类筛选）；旧数据以域名作分类时统一显示为「未分类」
  const catName = it.type === 'site'
    ? (isLegacyDomainCategory(it.category, it.domain) ? '未分类' : (it.category || '未分类'))
    : '';
  const cat = it.type === 'site'
    ? `<button class="tag-chip cat" data-cat-filter="${esc(catName)}" title="点击按分类查看">📁 ${esc(catName)}</button>`
    : '';
  const tag = it.tag
    ? `<button class="tag-chip" data-edit="tag" data-tag="${esc(it.tag)}" title="点击修改标签">${esc(it.tag)}</button>`
    : `<button class="tag-chip add" data-edit="tag" data-tag="" title="添加标签">＋ 标签</button>`;
  const note = it.note
    ? `<button class="item-note" data-edit="note" data-note="${esc(it.note)}" title="点击编辑备注">🏷 ${esc(it.note)}</button>`
    : `<button class="item-note add" data-edit="note" data-note="" title="添加备注">＋ 备注</button>`;
  return `<div class="item" data-id="${it.id}" data-kind="link">
    ${faviconHtml(it.domain)}
    <div class="item-main">
      <div class="item-title"><a href="${esc(it.url)}" target="_blank" rel="noopener noreferrer">${esc(it.title || it.url)}</a></div>
      <div class="item-meta">${badge}${cat}${tag}${note}<span>${domain}</span><span>${fmtDate(it.created_at)}</span></div>
    </div>
    <button class="item-del" title="删除" aria-label="删除">✕</button>
  </div>`;
}

function snippetHtml(it) {
  const badge = it.type === 'image' ? '<span class="badge image">图片</span>' : '<span class="badge text">纯文本</span>';
  let body;
  if (it.type === 'image') {
    // 已转存的图片走带凭证的接口；转存失败的直接用原始外链
    // 图片加载失败统一由 #list 的 capture 阶段 error 委托处理（CSP 禁止内联 onerror）
    body = it.storage_key
      ? `<div class="snip-img"><img class="snip-thumb" data-snip-id="${it.id}" alt="收藏图片" loading="lazy" /></div>`
      : `<div class="snip-img"><img class="snip-thumb" src="${esc(it.content)}" referrerpolicy="no-referrer" alt="收藏图片" loading="lazy" /></div>`;
  } else {
    body = `<div class="snip-text">${esc(it.content)}</div>`;
  }
  const note = it.note
    ? `<button class="item-note" data-edit="note" data-note="${esc(it.note)}" title="点击编辑备注">🏷 ${esc(it.note)}</button>`
    : `<button class="item-note add" data-edit="note" data-note="" title="添加备注">＋ 备注</button>`;
  const source = it.source_url
    ? `<a href="${esc(it.source_url)}" target="_blank" rel="noopener noreferrer" title="${esc(it.source_title || it.source_url)}">${esc(it.source_title || it.source_url)}</a>`
    : '';
  return `<div class="item snippet" data-id="${it.id}" data-kind="snippet">
    <div class="item-main">
      ${body}
      <div class="item-meta">${badge}${note}${source ? `<span class="snip-source">${source}</span>` : ''}<span>${fmtDate(it.created_at)}</span></div>
    </div>
    <button class="item-del" title="删除" aria-label="删除">✕</button>
  </div>`;
}

// 磁贴上的分类标记（左下角，点击可就地改分类）；旧数据以域名作分类时显示为「未分类」
function siteTileHtml(it) {
  const catName = isLegacyDomainCategory(it.category, it.domain) ? '未分类' : (it.category || '未分类');
  const cat = catName
    ? `<span class="site-tile-cat" data-edit="category" data-category="${esc(catName)}" title="分类：${esc(catName)}（点击修改分类）">${esc(catName)}</span>`
    : '';
  const note = it.note
    ? `<span class="site-tile-note" data-edit="note" data-note="${esc(it.note)}" title="${esc(it.note)}（点击编辑备注）">🏷</span>`
    : '';
  const meta = cat || note ? `<div class="site-tile-meta">${cat}${note}</div>` : '';
  const hasTitle = it.title && it.title !== it.domain;
  const titleLine = hasTitle ? `<span class="site-tile-title">${esc(it.title)}</span>` : '';
  const tip = [it.title || it.url, catName ? `分类：${catName}` : '', it.note ? `备注：${it.note}` : '']
    .filter(Boolean).join('｜');
  return `<div class="site-tile${meta ? ' has-meta' : ''}" data-id="${it.id}" data-kind="link" title="${esc(tip)}">
    <a class="site-tile-link" href="${esc(it.url)}" target="_blank" rel="noopener noreferrer">
      ${faviconHtml(it.domain)}
      <span class="site-tile-name">${esc(it.domain)}</span>
      ${titleLine}
    </a>
    ${meta}
    <button class="item-del site-tile-del" title="删除" aria-label="删除">✕</button>
  </div>`;
}

// 图片视图：瀑布流卡片，图片按原始比例展示，点击放大，悬停出现删除
function imageCardHtml(it) {
  const img = it.storage_key
    ? `<img class="snip-thumb" data-snip-id="${it.id}" alt="收藏图片" loading="lazy" />`
    : `<img class="snip-thumb" src="${esc(it.content)}" referrerpolicy="no-referrer" alt="收藏图片" loading="lazy" />`;
  const note = it.note
    ? `<span class="img-card-note" data-edit="note" data-note="${esc(it.note)}" title="${esc(it.note)}（点击编辑）">🏷 ${esc(it.note)}</span>`
    : '';
  const source = it.source_url
    ? `<a href="${esc(it.source_url)}" target="_blank" rel="noopener noreferrer" title="${esc(it.source_title || it.source_url)}">${esc(it.source_title || it.source_url)}</a>`
    : '';
  return `<figure class="img-card" data-id="${it.id}" data-kind="snippet">
    ${img}
    <button class="item-del" title="删除" aria-label="删除">✕</button>
    <figcaption class="img-card-meta">${note}<span>${fmtDate(it.created_at)}</span>${source ? `<span class="snip-source">${source}</span>` : ''}</figcaption>
  </figure>`;
}

// 已转存图片需带 Authorization 拉取二进制，这里统一换取 objectURL；
// 缓存命中直接回填，未命中的走 4 路并发拉取（逐张串行会让第 N 张等 N-1 个往返）
async function hydrateSnippetImages() {
  const imgs = Array.from(document.querySelectorAll('#list img.snip-thumb[data-snip-id]'));
  const tasks = [];
  for (const img of imgs) {
    const id = img.dataset.snipId;
    if (!id) continue;
    const cached = snippetImgUrls.get(id);
    if (cached) img.src = cached;
    else tasks.push([img, id]);
  }
  const CONCURRENCY = 4;
  let cursor = 0;
  const worker = async () => {
    while (cursor < tasks.length) {
      const [img, id] = tasks[cursor++];
      try {
        const res = await fetch(`/api/snippets/${id}/image`, { headers: { Authorization: `Bearer ${state.token}` } });
        if (res.status === 401) return handle401();
        if (!res.ok) throw new Error('加载失败');
        const url = URL.createObjectURL(await res.blob());
        snippetImgUrls.set(id, url);
        img.src = url;
      } catch {
        img.closest('.snip-img, .img-card')?.classList.add('broken');
        img.remove();
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, tasks.length) }, () => worker()));
}

// 网站 / 图片视图用网格容器承载，"加载更多"时追加进同一网格
function appendGrid(listEl, cls, nodesHtml) {
  if (!nodesHtml) return;
  let grid = listEl.querySelector(`:scope > .${cls}`);
  if (!grid) {
    grid = document.createElement('div');
    grid.className = cls;
    listEl.appendChild(grid);
  }
  grid.insertAdjacentHTML('beforeend', nodesHtml);
}

/* ---------------- 网站分类总览 ---------------- */

const CAT_HUE_COUNT = 12;
function categoryHueClass(name) {
  let hash = 0;
  for (const ch of String(name)) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return `cat-hue-${hash % CAT_HUE_COUNT}`;
}

// 取 overview 分类统计（旧数据已在服务端 SQL 归并入「未分类」）；
// 仍有旧数据未迁移时把「未分类」置顶，方便看到待归类入口。侧栏与分类总览共用。
function getSiteCategories(pinUncategorized = false) {
  const ov = state.overview;
  if (!ov) return [];
  const legacy = ov.unclassified ?? 0;
  const list = (ov.categories ?? [])
    .filter((c) => c.count > 0)
    .map((c) => ({ name: c.name, count: c.count }));
  list.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-Hans-CN'));
  if (pinUncategorized && legacy > 0) {
    const i = list.findIndex((c) => c.name === '未分类');
    if (i > 0) list.unshift(...list.splice(i, 1));
  }
  return list;
}

function renderCategoryOverview(listEl) {
  if (!state.overview) {
    listEl.innerHTML = '<div class="cat-overview-loading">正在加载分类…</div>';
    return;
  }
  const cats = getSiteCategories(true);
  if (!cats.length) return; // 无网站时交给统一空状态
  const totalSites = state.overview.typeCounts?.site ?? 0;
  const legacy = state.overview.unclassified ?? 0;
  const cards = cats.map((c) => {
    const name = c.name;
    const letter = name === '未分类' ? '?' : (Array.from(name)[0] || '·');
    return `<button type="button" class="cat-card ${categoryHueClass(name)}${name === '未分类' ? ' is-uncategorized' : ''}" data-cat-card="${esc(name)}">
      <span class="cat-card-icon" aria-hidden="true">${esc(letter)}</span>
      <span class="cat-card-body">
        <span class="cat-card-name">${esc(name)}</span>
        <span class="cat-card-count">${c.count} 个网站</span>
      </span>
      <span class="cat-card-arrow" aria-hidden="true">→</span>
    </button>`;
  }).join('');
  const banner = legacy > 0
    ? `<div class="cat-banner">
        <span class="cat-banner-text">有 ${legacy} 个网站还是旧数据未归类，一键归类后即可按主题浏览。</span>
        <button type="button" class="btn-ghost cat-banner-btn" data-action="auto-classify">一键归类</button>
      </div>`
    : '';
  listEl.innerHTML = `
    <div class="cat-overview-head">
      <div>
        <h1 class="cat-overview-title">网站分类</h1>
        <p class="cat-overview-sub">共 ${totalSites} 个网站 · ${cats.length} 个分类</p>
      </div>
    </div>
    ${banner}
    <div class="cat-grid">${cards}</div>`;
}

function renderCategoryBar() {
  const bar = $('site-cat-bar');
  if (!bar) return;
  const show = state.type === 'site' && !!state.category;
  bar.classList.toggle('hidden', !show);
  if (!show) return;
  const name = state.category;
  $('cat-bar-name').textContent = name;
  const icon = $('cat-bar-icon');
  icon.className = `cat-bar-icon ${categoryHueClass(name)}`;
  icon.textContent = name === '未分类' ? '?' : (Array.from(name)[0] || '·');
  const ovCount = getSiteCategories(false).find((c) => c.name === name)?.count ?? 0;
  const filtered = !!(state.q || state.days || state.note || state.tag);
  $('cat-bar-count').textContent = filtered
    ? `筛选结果 ${state.total} 个`
    : `共 ${ovCount || state.total} 个网站`;
}

function renderSiteMode() {
  const box = $('site-mode');
  if (!box) return;
  const show = state.type === 'site' && !state.q && !state.days && !state.note && !state.tag
    && !state.domain && !state.month && !state.snipMonth;
  box.classList.toggle('hidden', !show);
  if (!show) return;
  const active = state.category ? 'categories' : state.siteMode;
  box.querySelectorAll('button[data-site-mode]').forEach((btn) => {
    const on = btn.dataset.siteMode === active;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-pressed', String(on));
  });
}

// view 为发起请求时的视图快照：响应返回期间用户切走后，旧响应仍按原视图渲染，不串样式
function renderList(items, reset, view = state.type) {
  const listEl = $('list');
  // 备注筛选的混合视图没有类型，data-view 用 mixed（默认卡片样式，保留类型角标）
  listEl.dataset.view = view || 'mixed';
  listEl.classList.toggle('cat-page', view === 'site' && !!state.category);
  if (reset) listEl.innerHTML = '';

  if (view === 'site') {
    if (isCategoryOverviewView(view)) {
      renderCategoryOverview(listEl);
    } else {
      appendGrid(listEl, 'site-grid', items.map(siteTileHtml).join(''));
    }
  } else if (view === 'image') {
    // 图片视图：瀑布流
    appendGrid(listEl, 'image-grid', items.map(imageCardHtml).join(''));
  } else {
    let html = '';
    let lastMonth = null;
    // 文章视图按月份归档展示：追加页沿用上一页最后一个组头，避免跨页同月重复出组头
    const groupByMonth = view === 'article';
    if (groupByMonth && !reset) {
      const headers = listEl.querySelectorAll('.group-header[data-month]');
      const last = headers[headers.length - 1];
      lastMonth = last?.dataset.month || null;
    }
    for (const it of items) {
      if (groupByMonth) {
        const m = (it.created_at || '').slice(0, 7);
        if (m && m !== lastMonth) {
          html += `<div class="group-header" data-month="${esc(m)}">${esc(monthLabel(m))}</div>`;
          lastMonth = m;
        }
      }
      html += isSnippetItem(it) ? snippetHtml(it) : itemHtml(it);
    }
    listEl.insertAdjacentHTML('beforeend', html);
  }

  const empty = $('list-empty');
  if (listEl.children.length === 0) {
    // 「全部」视图已移除：没有任何数据时给新手引导，有数据但被筛空时提示换条件
    const tc = state.overview?.typeCounts;
    const sc = state.overview?.snippetCounts;
    const hasAny = ((tc?.site ?? 0) + (tc?.article ?? 0) + (sc?.text ?? 0) + (sc?.image ?? 0)) > 0;
    const filtered = !!(state.category || state.domain || state.month || state.snipMonth || state.q || state.days);
    if (!hasAny) {
      empty.textContent = '还没有收藏：安装扩展后右键「Send to Link Saver」，或点右上角「＋ 添加」手动保存';
    } else if (state.note) {
      empty.textContent = `备注「${state.note}」下还没有内容`;
    } else if (state.tag) {
      empty.textContent = `标签「${state.tag}」下还没有内容`;
    } else if (filtered) {
      empty.textContent = '没有符合条件的收藏';
    } else if (isSnippetType(view)) {
      empty.textContent = view === 'text'
        ? '还没有保存的纯文本，在网页里选中文字后右键「Send to Link Saver」'
        : '还没有保存的图片，在网页里右键图片「Send to Link Saver」';
    } else {
      empty.textContent = view === 'article' ? '还没有文章' : '还没有网站';
    }
    empty.classList.remove('hidden');
  } else {
    empty.classList.add('hidden');
  }

  renderCategoryBar();
  $('btn-more').classList.toggle('hidden', state.offset >= state.total);
  hydrateSnippetImages();
}

/* ---------------- 侧栏 / 筛选 ---------------- */

const FOLD_KEY = 'ls_side_fold';

function loadFoldState() {
  try { return JSON.parse(localStorage.getItem(FOLD_KEY)) || {}; } catch { return {}; }
}

// 当前筛选命中的板块强制展开，避免看不到选中项；其余按用户记忆的折叠状态恢复
function applyFoldStates() {
  const map = loadFoldState();
  const forced = {
    'sec-site-cats': !!state.category || !!state.domain,
    'sec-article-months': !!state.month,
    'sec-text-months': state.snipMonth && state.type === 'text',
    'sec-image-months': state.snipMonth && state.type === 'image',
    'sec-notes': !!state.note,
    'sec-tags': !!state.tag,
  };
  Object.keys(forced).forEach((id) => {
    const sec = $(id);
    if (!sec) return;
    const collapsed = forced[id] ? false : !!map[id];
    sec.classList.toggle('collapsed', collapsed);
    sec.querySelector('.side-head')?.setAttribute('aria-expanded', String(!collapsed));
  });
}

function toggleFold(sec) {
  const collapsed = !sec.classList.contains('collapsed');
  sec.classList.toggle('collapsed', collapsed);
  const map = loadFoldState();
  map[sec.id] = collapsed;
  try { localStorage.setItem(FOLD_KEY, JSON.stringify(map)); } catch {}
  sec.querySelector('.side-head')?.setAttribute('aria-expanded', String(!collapsed));
}

function bindSidebarFold() {
  document.querySelectorAll('.side-head').forEach((head) => {
    const sec = head.closest('.side-section');
    if (!sec) return;
    head.addEventListener('click', () => toggleFold(sec));
    head.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleFold(sec); }
    });
  });
}

function monthBtns(list, stype) {
  return list.length
    ? list.map((m) => `<button class="side-item${state.snipMonth === m.month && state.type === stype ? ' active' : ''}" data-smonth="${esc(m.month)}" data-stype="${stype}">
        <span class="side-name">${esc(monthLabel(m.month))}</span><span class="side-count">${m.count}</span></button>`).join('')
    : '<div class="side-empty">暂无内容</div>';
}

function renderSidebar() {
  const cats = getSiteCategories(true);
  const months = state.overview?.months ?? [];
  const textMonths = state.overview?.textMonths ?? [];
  const imageMonths = state.overview?.imageMonths ?? [];
  const notes = state.overview?.notes ?? [];
  const tags = state.overview?.tags ?? [];
  const untagged = state.overview?.untagged ?? 0;
  // 仍以域名为分类的旧数据行数（未迁移到主题分类）
  const unclassified = state.overview?.unclassified ?? 0;

  // 侧栏板块常驻（与文章归档一致），点击月份归档会切换到对应视图
  $('sec-site-cats').classList.remove('hidden');
  $('sec-article-months').classList.remove('hidden');
  $('sec-text-months').classList.remove('hidden');
  $('sec-image-months').classList.remove('hidden');
  $('sec-notes').classList.remove('hidden');
  $('sec-tags').classList.remove('hidden');

  // 「全部网站」常驻首位：清空分类筛选回到全部分类总览；仅在网站视图下高亮
  const siteTotal = (state.overview?.typeCounts?.site ?? 0);
  const catSearch = $('cat-search');
  if (catSearch) {
    const showSearch = cats.length > 8 || !!state.catQuery;
    catSearch.classList.toggle('hidden', !showSearch);
    if (catSearch.value !== state.catQuery) catSearch.value = state.catQuery;
  }
  const catQ = state.catQuery.trim().toLowerCase();
  let visibleCats = catQ ? cats.filter((c) => c.name.toLowerCase().includes(catQ)) : cats;
  // 当前选中的分类即使被本地过滤词隐藏，也保留在列表里避免看不到选中项
  if (catQ && state.category && !visibleCats.some((c) => c.name === state.category)) {
    const activeCat = cats.find((c) => c.name === state.category);
    if (activeCat) visibleCats = [activeCat, ...visibleCats];
  }
  $('site-cats').innerHTML = cats.length
    ? `<button class="side-item${state.type === 'site' && !state.category && !state.domain ? ' active' : ''}" data-cat="">
        <span class="side-name">全部网站</span><span class="side-count">${siteTotal}</span></button>`
      + (visibleCats.length
        ? visibleCats.map((c) => `<button class="side-item${state.category === c.name ? ' active' : ''}" data-cat="${esc(c.name)}">
        <span class="side-name">${esc(c.name)}</span><span class="side-count">${c.count}</span></button>`).join('')
        : '<div class="side-empty">没有匹配的分类</div>')
    : '<div class="side-empty">暂无网站</div>';

  // 「一键分类」角标：提示还有多少条旧数据未迁移，迁移完成后隐藏数字
  const classifyBtn = $('btn-auto-classify');
  classifyBtn.textContent = unclassified ? `⌖ 一键分类 · ${unclassified}` : '⌖ 一键分类';
  classifyBtn.title = unclassified
    ? `还有 ${unclassified} 个网站未归类到主题分类，点击自动完成（手动改过的分类不会被覆盖）`
    : '所有网站都已归类（手动改过的分类不会被覆盖）';

  $('month-list').innerHTML = months.length
    ? months.map((m) => `<button class="side-item${state.month === m.month ? ' active' : ''}" data-month="${esc(m.month)}">
        <span class="side-name">${esc(monthLabel(m.month))}</span><span class="side-count">${m.count}</span></button>`).join('')
    : '<div class="side-empty">暂无文章</div>';

  $('text-month-list').innerHTML = monthBtns(textMonths, 'text');
  $('image-month-list').innerHTML = monthBtns(imageMonths, 'image');

  // 备注去重列表：跨网站/文章/纯文本/图片，点击进混合视图
  $('note-list').innerHTML = notes.length
    ? notes.map((n) => `<button class="side-item${state.note === n.name ? ' active' : ''}" data-note="${esc(n.name)}">
        <span class="side-name">🏷 ${esc(n.name)}</span><span class="side-count">${n.count}</span></button>`).join('')
    : '<div class="side-empty">暂无备注</div>';

  // 属性标签列表：与备注同样的筛选方式；按钮一键识别未打标签的链接
  $('tag-list').innerHTML = tags.length
    ? tags.map((t) => `<button class="side-item${state.tag === t.name ? ' active' : ''}" data-tag="${esc(t.name)}">
        <span class="side-name">${esc(t.name)}</span><span class="side-count">${t.count}</span></button>`).join('')
    : '<div class="side-empty">暂无标签</div>';
  $('btn-auto-tag').textContent = untagged ? `⌖ 一键识别 · ${untagged}` : '⌖ 一键识别';
  $('btn-auto-tag').title = untagged
    ? `按域名和标题关键词识别 ${untagged} 条未打标签的文章（站点的主题分组走分类，不经此识别）`
    : '所有文章都已识别（手动改过的标签不会被覆盖）';

  // 折叠时标题上的板块计数仍可见，便于判断各收藏量
  $('cnt-site-cats').textContent = cats.length || '';
  $('cnt-article-months').textContent = months.length || '';
  $('cnt-text-months').textContent = textMonths.length || '';
  $('cnt-image-months').textContent = imageMonths.length || '';
  $('cnt-notes').textContent = notes.length || '';
  $('cnt-tags').textContent = tags.length || '';

  applyFoldStates();
}

function renderTypeChips() {
  const tc = state.overview?.typeCounts ?? { site: 0, article: 0 };
  const sc = state.overview?.snippetCounts ?? { text: 0, image: 0 };
  const counts = {
    site: tc.site,
    article: tc.article,
    text: sc.text,
    image: sc.image,
  };
  const labels = { site: '网站', article: '文章', text: '纯文本', image: '图片' };
  document.querySelectorAll('#type-chips .chip').forEach((chip) => {
    const t = chip.dataset.type;
    const n = counts[t] ?? 0;
    chip.textContent = `${labels[t] ?? t}${n ? ` ${n}` : ''}`;
    chip.classList.toggle('active', state.type === t && !state.category && !state.month && !state.domain);
  });
  renderSiteMode();
}

function renderActiveFilters() {
  const box = $('active-filters');
  const tags = [];
  // 分类筛选由内容区顶部的分类栏呈现，这里不重复显示 chip
  if (state.domain) tags.push({ key: 'domain', label: `域名：${state.domain}` });
  if (state.month) tags.push({ key: 'month', label: `归档：${monthLabel(state.month)}` });
  if (state.snipMonth) tags.push({ key: 'snipMonth', label: `归档：${monthLabel(state.snipMonth)}` });
  if (state.note) tags.push({ key: 'note', label: `备注：${state.note}` });
  if (state.tag) tags.push({ key: 'tag', label: `标签：${state.tag}` });
  if (state.days) tags.push({ key: 'days', label: `时间：${DAYS_LABEL[state.days] || `近 ${state.days} 天`}` });
  if (state.q) tags.push({ key: 'q', label: `搜索：${state.q}` });
  box.innerHTML = tags
    .map((t) => `<span class="filter-tag">${esc(t.label)}<button data-clear="${t.key}" aria-label="移除筛选">✕</button></span>`)
    .join('');
}

// 只有这些筛选会影响侧栏内容与高亮；q / days 只改列表，跳过侧栏全量重建
const SIDEBAR_AFFECTING_KEYS = new Set(['type', 'siteMode', 'category', 'month', 'snipMonth', 'note', 'tag', 'domain']);

async function applyFilter(patch) {
  Object.assign(state, patch);
  renderSiteMode();
  // 搜索 / 日期筛选每次防抖键入都会触发，跳过侧栏重建是高频路径上最大的 DOM 省耗
  const affectsSidebar = Object.keys(patch).some((k) => SIDEBAR_AFFECTING_KEYS.has(k));
  if (affectsSidebar) {
    renderSidebar();
    renderTypeChips();
  }
  renderActiveFilters();
  renderCategoryBar();
  await loadList(true);
}

/* ---------------- 事件绑定 ---------------- */

// 「一键分类」：把旧数据（分类仍为域名）的网站迁入主题分类；数据量大时服务端
// 单次最多 500 条（capped），这里自动续跑直至迁移完成，无需手动连点
async function runAutoClassify(btn) {
  if (btn.disabled) return;
  btn.disabled = true;
  const isSideBtn = btn.id === 'btn-auto-classify';
  const idleLabel = btn.textContent;
  let total = 0;
  const totals = {};
  try {
    for (;;) {
      const data = await api('/links/auto-classify', { method: 'POST', body: {} });
      total += data.classified || 0;
      for (const [t, n] of Object.entries(data.byCategory || {})) totals[t] = (totals[t] || 0) + n;
      // capped 且本轮无变更时也会终止，不会死循环
      if (!data.capped || !data.classified) break;
      btn.textContent = `归类中… 已归 ${total}`;
    }
    const parts = Object.entries(totals).map(([t, n]) => `${t} ${n}`);
    showToast(total
      ? `已归类 ${total} 个网站${parts.length ? `：${parts.join('、')}` : ''}`
      : '所有网站都已归类');
    window.scrollTo({ top: 0 });
    await Promise.all([refreshOverview(), loadList(true)]);
  } catch (e) {
    if (e.status === 401) return handle401();
    showToast(e.message);
  } finally {
    btn.disabled = false;
    if (isSideBtn) {
      const unclassified = state.overview?.unclassified ?? 0;
      btn.textContent = unclassified ? `⌖ 一键分类 · ${unclassified}` : '⌖ 一键分类';
    } else {
      btn.textContent = idleLabel || '一键归类';
    }
  }
}

function bindEvents() {
  document.querySelectorAll('.auth-tab').forEach((tab) => {
    tab.addEventListener('click', () => showAuthView(tab.dataset.tab));
  });
  $('btn-switch-login').addEventListener('click', () => {
    loginMethod = loginMethod === 'password' ? 'code' : 'password';
    applyLoginMethod();
  });
  $('link-forgot').addEventListener('click', (e) => { e.preventDefault(); showAuthView('reset'); });
  $('btn-back-login').addEventListener('click', () => showAuthView('login'));

  $('btn-login').addEventListener('click', () => (loginMethod === 'password' ? doPasswordLogin() : doCodeLogin()));
  $('btn-login-code-send').addEventListener('click', () => sendAuthCode('/auth/request-code', $('login-email').value.trim(), $('btn-login-code-send'), $('login-email')));
  $('btn-register').addEventListener('click', doRegister);
  $('btn-reg-send').addEventListener('click', () => sendAuthCode('/auth/register/request-code', $('reg-email').value.trim(), $('btn-reg-send'), $('reg-email')));
  $('btn-reset').addEventListener('click', doResetPassword);
  $('btn-reset-send').addEventListener('click', () => sendAuthCode('/auth/reset/request-code', $('reset-email').value.trim(), $('btn-reset-send'), $('reset-email')));

  $('login-password').addEventListener('keydown', (e) => { if (e.key === 'Enter') doPasswordLogin(); });
  $('login-code').addEventListener('keydown', (e) => { if (e.key === 'Enter') doCodeLogin(); });
  $('login-email').addEventListener('keydown', (e) => { if (e.key === 'Enter') (loginMethod === 'password' ? $('login-password') : $('login-code')).focus(); });
  $('reg-password').addEventListener('keydown', (e) => { if (e.key === 'Enter') doRegister(); });
  $('reg-code').addEventListener('keydown', (e) => { if (e.key === 'Enter') doRegister(); });
  $('reg-email').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('reg-password').focus(); });
  $('reset-code').addEventListener('keydown', (e) => { if (e.key === 'Enter') doResetPassword(); });
  $('reset-password').addEventListener('keydown', (e) => { if (e.key === 'Enter') doResetPassword(); });
  $('reset-email').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('reset-code').focus(); });

  $('btn-logout').addEventListener('click', logout);

  // 移动端侧栏（分类 / 筛选）抽屉开关；选中筛选项后自动收起
  const sidebar = $('sidebar');
  const filterToggle = $('btn-filter-toggle');
  const setSidebarOpen = (open) => {
    sidebar.classList.toggle('mobile-open', open);
    if (filterToggle) {
      filterToggle.setAttribute('aria-expanded', String(open));
      filterToggle.textContent = open ? '收起筛选' : '分类 / 筛选';
    }
    // 侧栏插在正文上方：页面已滚动时打开需要滚回侧栏顶部，否则看不到
    if (open) sidebar.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
  filterToggle?.addEventListener('click', () => setSidebarOpen(!sidebar.classList.contains('mobile-open')));

  // 点 logo = 回到默认视图：清空全部筛选并刷新列表
  const resetToHome = () => {
    $('search-input').value = '';
    $('date-select').value = '0';
    state.catQuery = '';
    if ($('cat-search')) $('cat-search').value = '';
    if (window.matchMedia('(max-width: 860px)').matches) setSidebarOpen(false);
    try { localStorage.setItem(SITE_MODE_KEY, 'categories'); } catch { /* 忽略 */ }
    window.scrollTo({ top: 0 });
    applyFilter({ type: 'site', siteMode: 'categories', category: '', month: '', snipMonth: '', note: '', tag: '', domain: '', days: 0, q: '' });
    showToast('已重置为网站分类总览');
  };
  const logo = $('logo-home');
  logo.addEventListener('click', resetToHome);
  logo.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); resetToHome(); }
  });

  $('type-chips').addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    applyFilter({ type: chip.dataset.type, category: '', month: '', snipMonth: '', domain: '' });
  });

  // 网站浏览方式：分类总览 / 全部网站平铺
  $('site-mode').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-site-mode]');
    if (!btn) return;
    const mode = btn.dataset.siteMode;
    try { localStorage.setItem(SITE_MODE_KEY, mode); } catch { /* 忽略 */ }
    applyFilter({ type: 'site', siteMode: mode, category: '', domain: '', month: '' });
  });

  // 分类页顶部「返回全部分类」
  $('btn-cat-back')?.addEventListener('click', () => applyFilter({ category: '', domain: '', month: '' }));

  // 侧栏分类本地过滤（不发请求）
  const catSearch = $('cat-search');
  if (catSearch) {
    catSearch.addEventListener('input', (e) => {
      state.catQuery = e.target.value;
      renderSidebar();
    });
  }

  $('btn-auto-classify').addEventListener('click', (e) => runAutoClassify(e.currentTarget));

  $('sidebar').addEventListener('click', (e) => {
    const closeMobile = () => {
      if (window.matchMedia('(max-width: 860px)').matches) setSidebarOpen(false);
    };
    const cat = e.target.closest('[data-cat]');
    if (cat) { closeMobile(); return applyFilter({ type: 'site', siteMode: 'categories', category: cat.dataset.cat, month: '', domain: '' }); }
    const month = e.target.closest('[data-month]');
    if (month) { closeMobile(); return applyFilter({ type: 'article', month: state.month === month.dataset.month ? '' : month.dataset.month, category: '' }); }
    const smonth = e.target.closest('[data-smonth]');
    if (smonth) {
      // 点击纯文本/图片的月份归档：切换到对应视图并按月份筛选，再点一次取消筛选
      const toggle = state.snipMonth === smonth.dataset.smonth && state.type === smonth.dataset.stype ? '' : smonth.dataset.smonth;
      closeMobile();
      return applyFilter({ type: smonth.dataset.stype, snipMonth: toggle, category: '', month: '' });
    }
    const noteItem = e.target.closest('[data-note]');
    if (noteItem) {
      // 点击备注：进入跨类型的混合视图，再点一次取消；备注下也可用类型 chip 继续筛选
      const n = noteItem.dataset.note;
      closeMobile();
      return applyFilter({ type: '', category: '', month: '', snipMonth: '', tag: '', domain: '', note: state.note === n ? '' : n });
    }
    const tagItem = e.target.closest('[data-tag]');
    if (tagItem) {
      // 点击标签：进入仅链接的筛选视图（纯文本 / 图片没有标签），与备注互斥
      const t = tagItem.dataset.tag;
      closeMobile();
      return applyFilter({ type: '', category: '', month: '', snipMonth: '', note: '', domain: '', tag: state.tag === t ? '' : t });
    }
  });

  bindSidebarFold();

  // 「一键识别」：对未打标签的网站 / 文章跑规则分类，手动改过的标签不覆盖
  $('btn-auto-tag').addEventListener('click', async () => {
    const btn = $('btn-auto-tag');
    btn.disabled = true;
    btn.textContent = '识别中…';
    try {
      const data = await api('/links/auto-tag', { method: 'POST', body: {} });
      const parts = Object.entries(data.byTag || {}).map(([t, n]) => `${t} ${n}`);
      showToast(data.tagged
        ? `已识别 ${data.tagged} 条${parts.length ? `：${parts.join('、')}` : ''}${data.skipped ? `；${data.skipped} 条未匹配到规则` : ''}`
        : '没有需要识别的文章');
      await Promise.all([refreshOverview(), loadList(true)]);
    } catch (e) {
      if (e.status === 401) return handle401();
      showToast(e.message);
    } finally {
      btn.disabled = false;
      // 与 renderSidebar 保持一致：有未识别条目时显示数量
      const untagged = state.overview?.untagged ?? 0;
      btn.textContent = untagged ? `⌖ 一键识别 · ${untagged}` : '⌖ 一键识别';
    }
  });

  $('active-filters').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-clear]');
    if (!btn) return;
    const key = btn.dataset.clear;
    // 同步清掉对应的表单控件，避免 chip 移除了但输入框还显示旧值
    if (key === 'q') $('search-input').value = '';
    if (key === 'days') $('date-select').value = '0';
    applyFilter({ [key]: key === 'days' ? 0 : '' });
  });

  $('date-select').addEventListener('change', (e) => {
    applyFilter({ days: Number(e.target.value) || 0 });
  });

  let searchTimer = null;
  $('search-input').addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => applyFilter({ q: e.target.value.trim() }), 400);
  });

  $('btn-more').addEventListener('click', () => loadList(false));

  $('list').addEventListener('click', async (e) => {
    const del = e.target.closest('.item-del');
    if (del) {
      e.preventDefault(); // 阻止按钮默认行为，避免误触卡片上的链接
      // 卡片列表 / 网站磁贴 / 瀑布流卡片三种结构统一按 data-id 定位
      const itemEl = del.closest('[data-id]');
      if (!itemEl) return;
      const isSnippet = itemEl.classList.contains('snippet') || itemEl.dataset.kind === 'snippet';
      if (!confirm(isSnippet ? '确定删除这条内容吗？' : '确定删除这条收藏吗？')) return;
      const id = itemEl.dataset.id;
      try {
        await api(`/${isSnippet ? 'snippets' : 'links'}/${id}`, { method: 'DELETE' });
        state.total -= 1;
        // 已加载条数同步回退，避免「加载更多」漏掉前移的一条
        if (state.offset > 0) state.offset -= 1;
        const url = snippetImgUrls.get(id);
        if (url) {
          URL.revokeObjectURL(url);
          snippetImgUrls.delete(id);
        }
        // 重拉当前视图：同步空状态/加载更多按钮/总数
        await Promise.all([refreshOverview(), loadList(true)]);
      } catch (err) {
        showToast(err.message);
      }
      return;
    }
    const snipText = e.target.closest('.snip-text');
    if (snipText) {
      snipText.classList.toggle('expanded');
      return;
    }
    const editChip = e.target.closest('[data-edit]');
    if (editChip) {
      e.preventDefault(); // 磁贴内的标记包在链接结构里，阻止跳转
      startInlineEdit(editChip);
      return;
    }
    const thumb = e.target.closest('.snip-thumb');
    if (thumb && thumb.src) {
      const box = $('img-lightbox');
      box.querySelector('img').src = thumb.src;
      box.classList.remove('hidden');
      return;
    }
    const catCard = e.target.closest('[data-cat-card]');
    if (catCard) return applyFilter({ type: 'site', siteMode: 'categories', category: catCard.dataset.catCard, month: '', domain: '' });
    const autoBtn = e.target.closest('[data-action="auto-classify"]');
    if (autoBtn) return runAutoClassify(autoBtn);
    const domainEl = e.target.closest('.item-domain');
    if (domainEl) return applyFilter({ type: 'site', domain: domainEl.dataset.domain, month: '', category: '' });
    const catFilter = e.target.closest('[data-cat-filter]');
    if (catFilter) return applyFilter({ type: 'site', siteMode: 'categories', category: catFilter.dataset.catFilter, month: '', domain: '' });
  });

  $('img-lightbox').addEventListener('click', () => {
    const box = $('img-lightbox');
    box.querySelector('img').src = '';
    box.classList.add('hidden');
  });

  $('btn-theme').addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    localStorage.setItem(THEME_KEY, next);
    applyTheme(next);
  });

  // 修改密码弹窗
  $('btn-passwd').addEventListener('click', () => {
    $('pw-modal-title').textContent = state.hasPassword ? '修改密码' : '设置密码';
    $('pw-old-row').classList.toggle('hidden', !state.hasPassword);
    $('pw-old').value = '';
    $('pw-new').value = '';
    $('pw-new2').value = '';
    setPwMsg('');
    $('pw-modal').classList.remove('hidden');
    (state.hasPassword ? $('pw-old') : $('pw-new')).focus();
  });
  const closePwModal = () => $('pw-modal').classList.add('hidden');
  $('btn-pw-cancel').addEventListener('click', closePwModal);
  $('pw-modal').addEventListener('click', (e) => { if (e.target === $('pw-modal')) closePwModal(); });
  $('pw-new2').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('btn-pw-save').click(); });
  $('btn-pw-save').addEventListener('click', async () => {
    const oldPw = $('pw-old').value;
    const newPw = $('pw-new').value;
    if (state.hasPassword && !oldPw) return setPwMsg('请输入当前密码');
    if (!newPw) return setPwMsg('请输入新密码');
    if (newPw !== $('pw-new2').value) return setPwMsg('两次输入的新密码不一致');
    setPwMsg('正在保存…', true);
    try {
      const data = await api('/auth/change-password', { method: 'POST', body: { old_password: oldPw, new_password: newPw } });
      closePwModal();
      // 改密码会吊销所有旧令牌：服务端返回新令牌，立即替换保持当前会话不掉线
      if (data.token) {
        state.token = data.token;
        localStorage.setItem(TOKEN_KEY, data.token);
      }
      state.hasPassword = true;
      $('btn-passwd').textContent = '修改密码';
      showToast(data.message || '密码已修改');
    } catch (e) {
      if (e.status === 401) return handle401();
      setPwMsg(e.message);
    }
  });
  // 图片加载失败统一处理（capture 阶段：error 事件不冒泡，祖先节点要用捕获才能收到）。
  // favicon 加载失败摘除留字母底色；未转存的收藏图失败打上「已失效」标记。
  document.addEventListener('error', (e) => {
    const img = e.target;
    if (!(img instanceof HTMLImageElement)) return;
    if (img.dataset.fav) {
      img.remove();
      return;
    }
    const holder = img.closest('.snip-img, .img-card');
    if (holder) {
      holder.classList.add('broken');
      img.remove();
    }
  }, true);

  // Esc 逐层关闭：添加弹窗 → 备份弹窗 → 密码弹窗 → 灯箱
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!$('add-modal').classList.contains('hidden')) {
      closeAddModal();
    } else if (!$('backup-modal').classList.contains('hidden')) {
      closeBackupModal();
    } else if (!$('pw-modal').classList.contains('hidden')) {
      closePwModal();
    } else if (!$('img-lightbox').classList.contains('hidden')) {
      $('img-lightbox').querySelector('img').src = '';
      $('img-lightbox').classList.add('hidden');
    }
  });

  bindAddEvents();
  bindBackupEvents();
}

/* ---------------- 备份 / 迁移 ---------------- */

function setBackupMsg(text, info = false) {
  const el = $('backup-msg');
  el.textContent = text || '';
  el.classList.toggle('info', info);
}

function openBackupModal() {
  setBackupMsg('');
  $('import-file').value = '';
  $('backup-modal').classList.remove('hidden');
}

function closeBackupModal() {
  $('backup-modal').classList.add('hidden');
}

async function downloadExport() {
  const btn = $('btn-export-json');
  btn.disabled = true;
  try {
    const res = await fetch('/api/backup/export', { headers: { Authorization: `Bearer ${state.token}` } });
    if (res.status === 401) return handle401();
    if (!res.ok) throw new Error(`导出失败(${res.status})`);
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `link-saver-export-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    setBackupMsg('导出已开始下载', true);
  } catch (e) {
    setBackupMsg(e.message);
  } finally {
    btn.disabled = false;
  }
}

async function importBackup(file) {
  if (!file) return;
  if (file.size > 32 * 1024 * 1024) return setBackupMsg('文件过大（上限 32MB）');
  setBackupMsg('正在导入…', true);
  try {
    let payload;
    try {
      payload = JSON.parse(await file.text());
    } catch {
      return setBackupMsg('文件不是有效的 JSON，请使用本服务导出的备份文件');
    }
    const data = await api('/backup/import', {
      method: 'POST',
      body: {
        links: Array.isArray(payload.links) ? payload.links : [],
        snippets: Array.isArray(payload.snippets) ? payload.snippets : [],
      },
    });
    setBackupMsg(
      `导入完成：新增链接 ${data.linksImported} 条（跳过重复 ${data.linksSkipped ?? 0} / 无效 ${data.linksRejected ?? 0}），片段 ${data.snippetsImported} 条（无效 ${data.snippetsRejected ?? 0}）`,
      true,
    );
    await Promise.all([refreshOverview(), loadList(true)]);
  } catch (e) {
    if (e.status === 401) return handle401();
    setBackupMsg(e.message);
  }
}

function bindBackupEvents() {
  $('btn-backup').addEventListener('click', openBackupModal);
  $('btn-backup-close').addEventListener('click', closeBackupModal);
  $('backup-modal').addEventListener('click', (e) => { if (e.target === $('backup-modal')) closeBackupModal(); });
  $('btn-export-json').addEventListener('click', downloadExport);
  $('btn-import').addEventListener('click', () => $('import-file').click());
  $('import-file').addEventListener('change', (e) => importBackup(e.target.files?.[0]));
}

/* ---------------- 修改密码弹窗 ---------------- */

function setPwMsg(text, info = false) {
  const el = $('pw-msg');
  el.textContent = text || '';
  el.classList.toggle('info', info);
}

/* ---------------- 手动添加（网址 / 纯文本 / 图片） ---------------- */

const addState = { tab: 'link', image: null };

function setAddMsg(text, info = false) {
  const el = $('add-msg');
  el.textContent = text || '';
  el.classList.toggle('info', info);
}

function openAddModal() {
  addState.tab = 'link';
  addState.image = null;
  for (const id of ['add-link-url', 'add-link-title', 'add-link-note', 'add-art-url', 'add-art-title', 'add-art-note', 'add-text-note', 'add-img-note']) {
    $(id).value = '';
  }
  $('add-text').value = '';
  $('add-text-src').value = '';
  $('add-img-file').value = '';
  $('add-img-preview').classList.add('hidden');
  $('add-img-drop').classList.remove('hidden');
  setAddMsg('');
  renderAddTabs();
  $('add-modal').classList.remove('hidden');
  $('add-link-url').focus();
}

function renderAddTabs() {
  document.querySelectorAll('#add-tabs button').forEach((b) => {
    b.classList.toggle('active', b.dataset.add === addState.tab);
  });
  document.querySelectorAll('.add-pane').forEach((pane) => {
    pane.classList.toggle('hidden', pane.id !== `add-pane-${addState.tab}`);
  });
}

function closeAddModal() {
  $('add-modal').classList.add('hidden');
}

// 读取图片文件为 data URL（≤5MB），进入预览态
function readImageFile(file) {
  if (!file) return;
  if (!file.type.startsWith('image/')) return setAddMsg('请选择图片文件');
  if (file.type === 'image/svg+xml') return setAddMsg('不支持 SVG 图片（可含脚本）');
  if (file.size > 5 * 1024 * 1024) return setAddMsg('图片过大（上限 5MB）');
  const reader = new FileReader();
  reader.onload = () => {
    addState.image = { dataUrl: String(reader.result), name: file.name || '剪贴板图片' };
    $('add-img-thumb').src = addState.image.dataUrl;
    $('add-img-name').textContent = `${addState.image.name}（${(file.size / 1024).toFixed(0)} KB）`;
    $('add-img-drop').classList.add('hidden');
    $('add-img-preview').classList.remove('hidden');
    setAddMsg('');
  };
  reader.onerror = () => setAddMsg('图片读取失败，请重试');
  reader.readAsDataURL(file);
}

function bindAddEvents() {
  $('btn-add').addEventListener('click', openAddModal);
  $('btn-add-cancel').addEventListener('click', closeAddModal);
  $('add-modal').addEventListener('click', (e) => { if (e.target === $('add-modal')) closeAddModal(); });

  $('add-tabs').addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    addState.tab = btn.dataset.add;
    setAddMsg('');
    renderAddTabs();
  });

  // 图片：选择 / 粘贴 / 拖拽
  $('btn-img-pick').addEventListener('click', (e) => { e.stopPropagation(); $('add-img-file').click(); });
  $('add-img-drop').addEventListener('click', (e) => { if (e.target.id !== 'btn-img-pick') $('add-img-file').click(); });
  $('add-img-file').addEventListener('change', (e) => readImageFile(e.target.files?.[0]));
  $('btn-img-clear').addEventListener('click', () => {
    addState.image = null;
    $('add-img-file').value = '';
    $('add-img-preview').classList.add('hidden');
    $('add-img-drop').classList.remove('hidden');
  });
  const drop = $('add-img-drop');
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('dragover'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('dragover'));
  drop.addEventListener('drop', (e) => {
    e.preventDefault();
    drop.classList.remove('dragover');
    readImageFile(e.dataTransfer?.files?.[0]);
  });
  // 弹窗打开且处于图片页签时，Ctrl+V 在任意位置粘贴图片都生效
  document.addEventListener('paste', (e) => {
    if ($('add-modal').classList.contains('hidden') || addState.tab !== 'image') return;
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const it of items) {
      if (it.kind === 'file' && it.type.startsWith('image/')) {
        e.preventDefault();
        readImageFile(it.getAsFile());
        return;
      }
    }
  });

  // 键盘提交：网址 / 文章页签 Enter、纯文本 Ctrl+Enter
  for (const id of ['add-link-url', 'add-link-title', 'add-link-note', 'add-art-url', 'add-art-title', 'add-art-note', 'add-text-src']) {
    $(id).addEventListener('keydown', (e) => { if (e.key === 'Enter') saveFromAddModal(); });
  }
  $('add-text').addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) saveFromAddModal(); });

  $('btn-add-save').addEventListener('click', saveFromAddModal);
}

async function saveFromAddModal() {
  const btn = $('btn-add-save');
  if (btn.disabled) return; // Enter 键与点击并发触发时防重复提交（文本 / 图片无服务端去重）
  btn.disabled = true;
  setAddMsg('正在保存…', true);
  try {
    if (addState.tab === 'link' || addState.tab === 'article') {
      // 网站 / 文章两个页签共用网址表单，显式指定保存类型（缺省协议自动补 https://）
      const type = addState.tab === 'article' ? 'article' : 'site';
      const p = type === 'article' ? 'art' : 'link';
      let url = $(`add-${p}-url`).value.trim();
      if (url && !/^https?:\/\//i.test(url)) {
        if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return setAddMsg('仅支持 http/https 网址');
        url = `https://${url}`;
      }
      const title = $(`add-${p}-title`).value.trim();
      const note = $(`add-${p}-note`).value.trim();
      if (!url) return setAddMsg('请输入网址');
      await api('/links', { method: 'POST', body: { url, title, note, type } });
      await afterManualSave(type === 'article' ? '已保存为文章' : '已保存为网站', type);
    } else if (addState.tab === 'text') {
      const content = $('add-text').value.trim();
      const sourceUrl = $('add-text-src').value.trim();
      const note = $('add-text-note').value.trim();
      if (!content) return setAddMsg('请输入内容');
      await api('/snippets', { method: 'POST', body: { type: 'text', content: content.slice(0, 10000), source_url: sourceUrl, note } });
      await afterManualSave(`已保存纯文本（${Math.min(content.length, 10000)} 字）`, 'text');
    } else {
      if (!addState.image) return setAddMsg('请先粘贴或选择图片');
      const note = $('add-img-note').value.trim();
      const data = await api('/snippets', { method: 'POST', body: { type: 'image', content: addState.image.dataUrl, note } });
      await afterManualSave(data.stored ? '图片已转存到服务端' : '图片已保存', 'image');
    }
  } catch (e) {
    if (e.status === 401) return handle401();
    setAddMsg(e.message);
  } finally {
    btn.disabled = false;
  }
}

async function afterManualSave(message, switchType) {
  showToast(message);
  closeAddModal();
  if (switchType && state.type !== switchType) applyFilter({ type: switchType, category: '', month: '', snipMonth: '', domain: '' });
  else await loadList(true);
  refreshOverview();
}

/* ---------------- 备注编辑 ---------------- */

// 点击备注 / 标签 / 分类 chip → 就地变为输入框：Enter 保存、Esc 取消、失焦取消
function startInlineEdit(chip) {
  // 卡片 / 磁贴 / 瀑布流三种结构都带 data-id；标签仅链接有，备注片段走 snippets 接口
  const itemEl = chip.closest('[data-id]');
  if (!itemEl) return;
  const id = itemEl.dataset.id;
  const field = chip.dataset.edit === 'tag' ? 'tag' : chip.dataset.edit === 'category' ? 'category' : 'note';
  const kind = field === 'note' && itemEl.dataset.kind === 'snippet' ? 'snippets' : 'links';
  const current = chip.dataset[field] || '';

  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'note-input';
  input.value = current;
  input.maxLength = field === 'note' ? 200 : 30;
  input.placeholder = field === 'note' ? '备注名称（留空清除）'
    : field === 'category' ? '分类名称（如：AI 工具）' : '标签名称（留空清除）';
  chip.replaceWith(input);
  input.focus();
  input.select();

  let settled = false;
  const finish = (save) => {
    if (settled) return;
    settled = true;
    const val = input.value.trim();
    input.replaceWith(chip);
    // 分类是网站的必填分组属性：留空视为取消（清空请改名为「未分类」）
    if (!save || val === current || (field === 'category' && !val)) return;
    api(`/${kind}/${id}`, { method: 'PATCH', body: { [field]: val } })
      .then((data) => {
        const v = data[field] ?? '';
        if (field === 'category') {
          chip.dataset.category = v;
          // 卡片上的分类 chip 带 📁 前缀，磁贴角标只显示分类名
          chip.textContent = chip.classList.contains('site-tile-cat') ? v : `📁 ${v}`;
          // 分类同时影响侧栏计数与列表分组 / 排序，总是重拉
          refreshOverview();
          loadList(true);
          return;
        }
        // 瀑布流 / 磁贴上的标记清空后直接摘掉，避免留下「＋ 备注」占位
        if (!v && chip.classList.contains('img-card-note')) {
          chip.remove();
        } else if (!v && chip.classList.contains('site-tile-note')) {
          const meta = chip.closest('.site-tile-meta');
          chip.remove();
          // 磁贴底部已无分类 / 备注时撤掉预留空间，恢复磁贴高度
          if (meta && meta.children.length === 0) {
            meta.closest('.site-tile')?.classList.remove('has-meta');
            meta.remove();
          }
        } else {
          chip.dataset[field] = v;
          chip.textContent = v ? (field === 'note' ? `🏷 ${v}` : v) : (field === 'note' ? '＋ 备注' : '＋ 标签');
          chip.classList.toggle('add', !v);
        }
        // 侧栏备注 / 标签列表与计数来自 overview，编辑后需刷新；对应筛选视图还要重拉列表
        refreshOverview();
        if (state[field]) loadList(true);
      })
      .catch((e) => {
        if (e.status === 401) return handle401();
        showToast(e.message);
      });
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') finish(true);
    else if (e.key === 'Escape') finish(false);
  });
  input.addEventListener('blur', () => finish(false));
}

/* ---------------- 暗黑模式 ---------------- */

function applyTheme(mode) {
  document.documentElement.dataset.theme = mode;
  const btn = $('btn-theme');
  if (btn) btn.textContent = mode === 'dark' ? '☀️' : '🌙';
}

function initTheme() {
  const saved = localStorage.getItem(THEME_KEY);
  const dark = saved ? saved === 'dark' : window.matchMedia('(prefers-color-scheme: dark)').matches;
  applyTheme(dark ? 'dark' : 'light');
}

bindEvents();
initTheme();
bootstrap();
