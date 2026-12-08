/* ============================================================
 * app.js — 核心: 全局状态、API 封装、会话、左侧导航路由(Ajax 加载页面)
 * ============================================================ */

const State = {
  user: null,           // 当前登录用户
  token: null,          // session_token
  tab: 'mail',          // 当前标签
  availableAccounts: [], // 可用邮箱缓存(邮件查询用)
  mailAccounts: [],     // 我的邮箱缓存
  oauthTimer: null,     // OAuth 轮询定时器
  deviceTimer: null,    // 微软 Device Code 轮询定时器
  gDeviceTimer: null,   // 谷歌 Device Code 轮询定时器
  aliasMax: 5,          // 别名数量上限(服务端下发;0 = 不限,展示用 aliasQuotaMax() 转成 ∞)
  aliasMaxRaw: 5,       // 服务端原始值,0 表示不限,别用 `|| 5` 吞掉
  aliasTtlMs: 3600000,  // 别名有效期(服务端下发)
  planLabel: '',        // 当前用户套餐名称(服务端下发,来自管理员热配置)
  siteName: '',         // 站点名(来自 /api/public/config site.name)
  planMaxMailAccounts: 0, // 当前套餐可托管邮箱数(服务端下发;0 = 不限)
  planMaxDomains: 0,    // 当前套餐可托管域名数(服务端下发;0 = 不可托管)
  hostedDomainsEnabled: false, // 系统是否开放自助托管域名(服务端下发)
  aliasRenewable: true, // 当前套餐是否允许续期
  unsupportedDomains: [], // 不支持 + 别名的邮箱域名清单(服务端下发,不再写死前端)
};

// 别名上限展示值:0 表示不限 → '∞'
function aliasQuotaMax() {
  const raw = Number(State.aliasMaxRaw);
  return (Number.isFinite(raw) && raw > 0) ? raw : Infinity;
}
// 别名有效期文案:按小时/天自适应
function aliasTtlLabel() {
  const ms = Number(State.aliasTtlMs) || 3600000;
  const h = ms / 3600000;
  if (h >= 24 && h % 24 === 0) return (h / 24) + ' 天';
  if (h >= 1) return (h % 1 === 0 ? h : h.toFixed(1)) + ' 小时';
  return Math.max(1, Math.round(ms / 60000)) + ' 分钟';
}
// 从 /api/account/aliases 等接口的套餐视图同步到全局 State
function applyPlanView(data) {
  if (!data) return;
  if (typeof data.max === 'number') {
    State.aliasMaxRaw = data.max;
    State.aliasMax = data.max;
  }
  if (typeof data.ttl_ms === 'number' && data.ttl_ms > 0) State.aliasTtlMs = data.ttl_ms;
  if (typeof data.plan_label === 'string') State.planLabel = data.plan_label;
  if (typeof data.alias_renewable === 'boolean') State.aliasRenewable = data.alias_renewable;
  if (typeof data.max_mail_accounts === 'number') State.planMaxMailAccounts = data.max_mail_accounts;
  if (typeof data.max_domains === 'number') State.planMaxDomains = data.max_domains;
  if (Array.isArray(data.unsupported_domains)) State.unsupportedDomains = data.unsupported_domains;
  if (typeof renderMyMailboxQuota === 'function' && State.tab === 'mailbox') renderMyMailboxQuota();
  if (typeof renderPlanRow === 'function') renderPlanRow();
}

// localStorage 持久化键
const LS_TOKEN = 'mail_alias_token';
const LS_USER = 'mail_alias_user';

// 导航图标(内联 SVG,避免额外请求)
const NAV_ICONS = {
  mail: '<path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"/><polyline points="22,6 12,13 2,6"/>',
  account: '<path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
  webhook: '<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>',
  docs: '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/>',
  users: '<path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
  mailbox: '<polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>',
  pricing: '<rect x="1" y="4" width="22" height="16" rx="2"/><line x1="1" y1="10" x2="23" y2="10"/>',
  coupons: '<path d="M20 12 12 20 4 12V4h8z"/><circle cx="7.5" cy="7.5" r="1.5"/>',
  hosting: '<path d="M4 4h16v16H4z"/><path d="M4 9h16M9 9v11"/>',
  logs: '<path d="M4 4h16v16H4z"/><path d="M8 9h8M8 13h8M8 17h5"/>',
};

function svgIcon(name, size) {
  const s = size || 17;
  return `<svg viewBox="0 0 24 24" width="${s}" height="${s}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${NAV_ICONS[name] || ''}</svg>`;
}

/* ============ 多页面独立 URL 路由 ============ */
// 每个功能页拥有独立、可分享、可书签、刷新不 404 的路径
const TAB_PATHS = {
  mail: '/mail', account: '/account', mailbox: '/mailbox', webhook: '/webhook',
  docs: '/docs', users: '/users', settings: '/settings', pricing: '/pricing', coupons: '/coupons',
  hosting: '/hosting', logs: '/logs',
};
const PATH_TABS = Object.fromEntries(Object.entries(TAB_PATHS).map(([k, v]) => [v, k]));
function pathToTab(pathname) {
  const p = (pathname || '/').replace(/\/+$/, '') || '/';
  if (p === '/') return 'mail';
  return PATH_TABS[p] || 'mail';
}
// 导航点击: 拦截默认跳转,走 SPA 切换(同时 URL 已更新,支持书签/后退)
function navTo(key, e) {
  if (e && e.preventDefault) e.preventDefault();
  switchTab(key);
  return false;
}
// 浏览器前进/后退: 按 URL 还原对应 tab
window.addEventListener('popstate', () => {
  switchTab(pathToTab(location.pathname), { noPush: true });
});

/* ============ 统一 API 封装 ============
 * 浏览器和 nginx 之间复用 HTTP/2 长连接时,偶尔会遇到连接刚好被回收的竞态,
 * 表现就是 fetch 直接抛 TypeError "Failed to fetch"(请求根本没到服务器)。
 * 对只读请求做有限重试 + 超时 + no-store,写操作绝不重试(避免重复下单/重复扣款)。 */
const API_TIMEOUT_MS = 20000;
async function fetchWithRetry(path, init = {}, retries = 2) {
  let lastErr;
  for (let i = 0; i <= retries; i++) {
    const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ac ? setTimeout(() => ac.abort(), API_TIMEOUT_MS) : null;
    try {
      return await fetch(path, Object.assign({ cache: 'no-store' }, init, ac ? { signal: ac.signal } : {}));
    } catch (e) {
      if (e && e.name === 'AbortError') lastErr = new Error(`请求超时(${API_TIMEOUT_MS / 1000}秒)`);
      else lastErr = e;
      if (i >= retries) break;
      await new Promise(r => setTimeout(r, 220 * (i + 1)));
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  throw lastErr || new Error('网络请求失败');
}
async function api(path, opts = {}) {
  const method = (opts.method || 'GET').toUpperCase();
  const headers = Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {});
  if (State.token) headers['Authorization'] = 'Bearer ' + State.token;
  let res;
  try {
    // 只有幂等的 GET/HEAD 才重试;POST/PUT/DELETE 失败必须交给用户决定,防止重复提交
    res = await fetchWithRetry(path, {
      method,
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    }, method === 'GET' || method === 'HEAD' ? 2 : 0);
  } catch (e) {
    const detail = (e && e.message) || String(e);
    throw new Error('网络请求失败: ' + detail + (navigator.onLine === false ? '（浏览器当前处于离线状态）' : ''));
  }
  if (res.status === 401) {
    clearSession();
    showLoginView();
    throw new Error('会话已过期，请重新登录');
  }
  // 先读原始文本再解析:解析失败时抛出含 HTTP 状态码与响应片段的可读错误,
  // 便于定位"响应解析失败"(通常是 Worker 被平台以非 JSON 500 杀掉,如 IMAP 抓取超时/超配额)
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); }
  catch {
    throw new Error(`响应解析失败(HTTP ${res.status}): ${text ? text.slice(0, 200) : '空响应或非 JSON'}`);
  }
  if (!data || typeof data !== 'object' || data.code === undefined) {
    throw new Error(`响应格式异常(HTTP ${res.status}): ${text.slice(0, 200)}`);
  }
  if (data.code !== 0) {
    throw new Error(data.msg || '请求失败');
  }
  return data.data;
}

/* ============ 通用 UI 工具 ============ */
function toast(msg, type = 'info', duration = 2600) {
  const box = document.getElementById('toastBox');
  const el = document.createElement('div');
  el.className = 'toast ' + type;
  el.textContent = msg;
  box.appendChild(el);
  setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .3s'; setTimeout(() => el.remove(), 300); }, duration);
}

/* ===== 通用:可拖拽列宽表格 =====
 * 用法:渲染 <table class="table resizable-table"> 后调用 initResizableTable(tableEl)。
 * 列宽是绝对像素,表格宽度 = 各列之和,超出容器时 .table-wrap 出现横向滚动条。
 * 拖拽只改当前列,其它列保持不变;双击手柄只把当前列恢复默认宽度。
 * 列宽存 localStorage(键按 table 的 data-tid 或所在容器 id),下次进入保留用户调整。
 */
function initResizableTable(table) {
  if (!table || table.dataset.resizableReady === '1') return;
  const thead = table.querySelector('thead tr');
  if (!thead) return;
  const ths = Array.from(thead.children);
  const n = ths.length;
  // 持久化键:优先 data-tid,否则用所在容器 id + 列数,避免不同表互相覆盖
  const box = table.closest('[id]');
  const key = 'colw:' + (table.dataset.tid || (box ? box.id : '') || 'tbl') + ':v2:' + n;

  // 默认列宽:取表头与前 5 行该列内容中较长的,避免内容一进来就全是省略号
  const rows = Array.from(table.querySelectorAll('tbody tr')).slice(0, 5);
  const defaults = ths.map((th, i) => {
    const title = (th.textContent || '').replace('拖拽调整列宽 · 双击恢复此列默认宽度', '').trim();
    let sample = title.length;
    rows.forEach(tr => {
      const cell = tr.children[i];
      if (cell) sample = Math.max(sample, Math.min(60, (cell.textContent || '').trim().length));
    });
    const isActions = /操作|动作/.test(title) || !!th.querySelector('.actions');
    return Math.max(isActions ? 300 : 110, Math.min(420, 64 + sample * 13));
  });

  let colgroup = table.querySelector('colgroup');
  if (!colgroup) {
    colgroup = document.createElement('colgroup');
    ths.forEach(() => colgroup.appendChild(document.createElement('col')));
    table.insertBefore(colgroup, table.firstChild);
  }
  let cols = Array.from(colgroup.children);
  if (cols.length !== n) return;

  // 恢复已保存的列宽(只接受合法的像素值),否则用默认值
  let saved = null;
  try {
    const raw = JSON.parse(localStorage.getItem(key) || 'null');
    if (Array.isArray(raw) && raw.length === n && raw.every(w => Number(w) >= 44 && Number(w) <= 4000)) saved = raw.map(Number);
  } catch { /* ignore */ }
  const widths = defaults.map((w, i) => saved ? saved[i] : w);

  const apply = () => {
    widths.forEach((w, i) => { cols[i].style.width = w + 'px'; });
    // 固定像素总宽:拖拽时只有当前列变化,表格总宽随之增减,不会挤压其它列
    table.style.width = widths.reduce((a, b) => a + b, 0) + 'px';
  };
  const persist = () => {
    try { localStorage.setItem(key, JSON.stringify(widths.map(Math.round))); } catch { /* ignore */ }
  };
  apply();

  // 注入拖拽手柄(每个 th 右缘)
  ths.forEach((th, i) => {
    if (th.querySelector('.col-resizer')) return;
    const h = document.createElement('span');
    h.className = 'col-resizer';
    h.title = '拖拽调整列宽 · 双击恢复此列默认宽度';
    th.appendChild(h);
    h.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault(); e.stopPropagation();
      const startX = e.clientX;
      const startW = widths[i];
      th.classList.add('col-resizing');
      document.body.classList.add('col-resize-active');
      const onMove = (ev) => {
        widths[i] = Math.max(44, Math.min(1200, startW + (ev.clientX - startX)));
        cols[i].style.width = widths[i] + 'px';
        table.style.width = widths.reduce((a, b) => a + b, 0) + 'px';
      };
      const onUp = () => {
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
        th.classList.remove('col-resizing');
        document.body.classList.remove('col-resize-active');
        persist();
      };
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
    });
    h.addEventListener('dblclick', (e) => {
      e.preventDefault(); e.stopPropagation();
      widths[i] = defaults[i];
      apply();
      persist();
    });
  });
  table.dataset.resizableReady = '1';
}

// 转义 HTML,防 XSS
function esc(s) {
  if (s === null || s === undefined) return '';
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// 格式化时间(显示用) — 带时分秒,用于操作日志等需要精确到秒的场景
function fmtTime(iso) {
  if (!iso) return '-';
  try {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return iso;
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai', hour12: false,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit'
    }).format(d).replace(/\//g, '-');
  } catch { return iso; }
}

// 只显示年月日 — 表格里绝大多数时间列用这个,避免长长的一串时间撑宽列、导致换行。
// 需要精确到时分秒的只有「操作日志」,那里继续用 fmtTime。
function fmtDate(iso) {
  if (!iso) return '-';
  try {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric', month: '2-digit', day: '2-digit'
    }).format(d).replace(/\//g, '-');
  } catch { return String(iso); }
}

// 剩余时间的人类可读描述
function fmtRemain(ms) {
  if (!ms || ms <= 0) return '已过期';
  const total = Math.floor(ms / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  if (m >= 60) {
    const h = Math.floor(m / 60);
    return `${h} 小时 ${m % 60} 分`;
  }
  return m > 0 ? `${m} 分 ${s} 秒` : `${s} 秒`;
}

function showModal(title, bodyHtml, footerHtml = '', wide = false) {
  const root = document.getElementById('modalRoot');
  root.innerHTML = `<div class="modal-mask" onclick="if(event.target===this)closeModal()">
    <div class="modal${wide ? ' wide' : ''}">
      <div class="modal-header"><h3>${esc(title)}</h3><button class="close" onclick="closeModal()">&times;</button></div>
      <div class="modal-body">${bodyHtml}</div>
      ${footerHtml ? `<div class="modal-footer">${footerHtml}</div>` : ''}
    </div></div>`;
}
function closeModal() { document.getElementById('modalRoot').innerHTML = ''; }
function confirmDialog(msg, onOk) {
  showModal('确认操作', `<p>${esc(msg)}</p>`,
    `<button class="btn btn-secondary" onclick="closeModal()">取消</button><button class="btn btn-danger" id="confirmOkBtn">确定</button>`);
  const btn = document.getElementById('confirmOkBtn');
  if (btn) btn.onclick = () => { closeModal(); onOk(); };
}

function copyText(text) {
  if (navigator.clipboard) {
    navigator.clipboard.writeText(text).then(() => toast('已复制', 'success'))
      .catch(() => fallbackCopy(text));
  } else {
    fallbackCopy(text);
  }
}
function fallbackCopy(text) {
  const ta = document.createElement('textarea');
  ta.value = text; document.body.appendChild(ta); ta.select();
  try { document.execCommand('copy'); toast('已复制', 'success'); } catch { toast('复制失败', 'error'); }
  ta.remove();
}

/* ============================================================
 * 会话与登录
 * ============================================================ */
function saveSession(token, user) {
  State.token = token;
  State.user = user;
  localStorage.setItem(LS_TOKEN, token);
  localStorage.setItem(LS_USER, JSON.stringify(user));
}
function clearSession() {
  State.token = null;
  State.user = null;
  localStorage.removeItem(LS_TOKEN);
  localStorage.removeItem(LS_USER);
}

function showLoginView() {
  document.getElementById('loginView').classList.remove('hidden');
  document.getElementById('appView').classList.add('hidden');
  const bs = document.getElementById('bootSplash');
  if (bs) bs.classList.add('hidden');
}
function showAppView() {
  document.getElementById('loginView').classList.add('hidden');
  document.getElementById('appView').classList.remove('hidden');
  const bs = document.getElementById('bootSplash');
  if (bs) bs.classList.add('hidden');
  // 从 URL 还原当前 tab(支持深链接 / 书签 / 刷新)
  State.tab = pathToTab(location.pathname);
  // 规范化 URL: 根路径 / 登录页统一替换为对应 tab 路径,便于书签与分享
  if (location.pathname === '/' || location.pathname === '/index.html' || location.pathname === '/login') {
    history.replaceState({ tab: State.tab }, '', TAB_PATHS[State.tab]);
  }
  renderApp();
  // 后台预加载所有页面 HTML,使随后切换任意页面时无需再等待网络(静态资源,瞬时渲染)
  Object.keys(PAGE_INIT).forEach(p => {
    if (PAGE_HTML_CACHE[p]) return;
    loadPageHtml(p).then(h => { PAGE_HTML_CACHE[p] = h; }).catch(() => {});
  });
}

function switchLoginTab(which) {
  const isLogin = which === 'login';
  document.getElementById('tabLogin').classList.toggle('active', isLogin);
  document.getElementById('tabRegister').classList.toggle('active', !isLogin);
  document.getElementById('loginForm').classList.toggle('hidden', !isLogin);
  document.getElementById('registerForm').classList.toggle('hidden', isLogin);
  document.getElementById('loginError').style.display = 'none';
}

function showLoginError(msg) {
  const el = document.getElementById('loginError');
  el.textContent = msg;
  el.style.display = 'block';
}

async function doLogin(e) {
  if (e) e.preventDefault();
  const username = document.getElementById('loginUsername').value.trim();
  const password = document.getElementById('loginPassword').value;
  if (!username || !password) { showLoginError('请输入用户名和密码'); return false; }
  const btn = document.querySelector('#loginForm button[type=submit]');
  if (btn) { btn.disabled = true; btn.textContent = '登录中...'; }
  try {
    const data = await api('/api/auth/login', { method: 'POST', body: { username, password } });
    saveSession(data.session_token, data.user);
    toast('登录成功，正在进入系统...', 'success');
    showAppView();
  } catch {
    showLoginError('账户不存在,或是密码不匹配');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '登录'; }
  }
  return false;
}

async function doRegister(e) {
  if (e) e.preventDefault();
  const username = document.getElementById('regUsername').value.trim();
  const password = document.getElementById('regPassword').value;
  if (!username || username.length < 3) { showLoginError('用户名至少 3 个字符'); return false; }
  if (!password || password.length < 6) { showLoginError('密码至少 6 个字符'); return false; }
  try {
    await api('/api/auth/register', { method: 'POST', body: { username, password } });
    toast('注册成功，请登录', 'success');
    switchLoginTab('login');
    document.getElementById('loginUsername').value = username;
    document.getElementById('loginPassword').focus();
  } catch (err) {
    showLoginError(err.message);
  }
  return false;
}

async function doLogout() {
  try { await api('/api/auth/logout', { method: 'POST' }); }
  catch { /* 忽略登出错误 */ }
  clearSession();
  showLoginView();
}

async function checkRegistrationAllowed() {
  try {
    const data = await api('/api/admin/settings');
    const allowed = data && data.allow_registration;
    document.getElementById('tabRegister').style.display = allowed ? '' : 'none';
  } catch {
    document.getElementById('tabRegister').style.display = 'none';
  }
}

/* ============================================================
 * 主应用渲染 — 左侧导航 + 顶部条 + Ajax 加载页面
 * ============================================================ */

const PAGE_INIT = {
  mail: () => initMailPage(),
  account: () => initAccountPage(),
  mailbox: () => initMailboxPage(),
  webhook: () => initWebhookPage(),
  docs: () => initDocsPage(),
  users: () => initUsersPage(),
  settings: () => initSettingsPage(),
  pricing: () => initPricingPage(),
  coupons: () => initCouponsPage(),
  hosting: () => initHostingPage(),
  logs: () => initLogsPage(),
};

// 页面 HTML 本地缓存:首次加载后缓存,后续切换直接渲染,不再有转圈等待
const PAGE_HTML_CACHE = {};

const PAGE_META = {
  mail: { title: '邮件查询', desc: '聚合查询所有生效别名邮箱的收件，支持全文模糊搜索' },
  account: { title: '我的账户', desc: '个人信息、API Key、当前套餐与登录密码' },
  mailbox: { title: '托管邮箱', desc: '绑定主邮箱、查找共享邮箱、托管自己的域名' },
  webhook: { title: 'Webhook 订阅', desc: '新邮件主动推送到飞书 / 钉钉 / 自定义地址' },
  docs: { title: 'API 文档', desc: '接口说明与调用示例' },
  users: { title: '用户管理', desc: '管理系统用户、别名与绑定的邮箱' },
  settings: { title: '系统设置', desc: '运营配置、支付设置、托管域名、运行统计与调用日志' },
  pricing: { title: '订阅与账单', desc: '当前套餐、升级订阅与历史订单' },
  coupons: { title: '优惠券管理', desc: '创建优惠券、设置金额/数量/有效期并查看使用情况' },
  hosting: { title: '托管管理', desc: '统一查看与管理全站托管邮箱、托管域名的状态和访问策略' },
  logs: { title: '操作日志', desc: '用户、管理员与系统的关键操作记录' },
};

function toggleSidebar(open) {
  document.getElementById('sidebar').classList.toggle('open', !!open);
  document.getElementById('sidebarMask').classList.toggle('show', !!open);
}

async function loadPageHtml(pageName) {
  const resp = await fetchWithRetry('pages/' + pageName + '.html', {}, 2);
  if (!resp.ok) throw new Error('页面加载失败: ' + resp.status);
  return await resp.text();
}

function renderApp() {
  const u = State.user;
  if (!u) return;
  // 侧边栏用户信息
  document.getElementById('navUsername').textContent = u.username;
  document.getElementById('navAvatar').textContent = (u.username || 'U').slice(0, 1).toUpperCase();
  document.getElementById('navRole').innerHTML = u.is_admin
    ? '<span class="badge badge-primary">管理员</span>'
    : '<span class="badge badge-gray">普通用户</span>';

  // 导航项
  const groups = [
    {
      label: '邮箱服务',
      items: [
        { key: 'mail', label: '邮件查询', icon: 'mail' },
        { key: 'mailbox', label: '托管邮箱', icon: 'mailbox' },
        { key: 'webhook', label: 'Webhook 订阅', icon: 'webhook' },
        { key: 'docs', label: 'API 文档', icon: 'docs' },
      ],
    },
    {
      label: '账户',
      items: [
        { key: 'account', label: '我的账户', icon: 'account' },
        { key: 'pricing', label: '订阅与账单', icon: 'pricing' },
      ],
    },
  ];
  if (u.is_admin) {
    groups.push({
      label: '系统管理',
      items: [
        { key: 'users', label: '用户管理', icon: 'users' },
        { key: 'hosting', label: '托管管理', icon: 'hosting' },
        { key: 'coupons', label: '优惠券管理', icon: 'coupons' },
        { key: 'logs', label: '操作日志', icon: 'logs' },
        { key: 'settings', label: '系统设置', icon: 'settings' },
      ],
    });
  }

  const nav = document.getElementById('appNav');
  nav.innerHTML = groups.map(g => `
    <div class="nav-group-label">${esc(g.label)}</div>
    ${g.items.map(t => `
      <a class="nav-item ${State.tab === t.key ? 'active' : ''}" data-key="${t.key}" href="${TAB_PATHS[t.key]}" onclick="return navTo('${t.key}', event)">
        ${svgIcon(t.icon)}
        <span>${esc(t.label)}</span>
        ${t.key === 'mail' ? `<span class="tag" id="navAliasTag">${u.active_alias_count || 0}</span>` : ''}
      </a>`).join('')}
  `).join('');

  switchTab(State.tab, { noPush: true });
}

async function switchTab(key, opts = {}) {
  // 切换前清理当前页面(停止自动收件 / 轮询定时器等)
  if (State.tab === 'mail' && typeof cleanupMailPage === 'function') cleanupMailPage();
  if (typeof stopAllDevicePolling === 'function') stopAllDevicePolling();

  State.tab = key;
  toggleSidebar(false);

  // 更新地址栏(独立 URL,支持书签/分享/后退),初始渲染与浏览器前进后退不重复压栈
  if (!opts.noPush) {
    history.pushState({ tab: key }, '', TAB_PATHS[key]);
  }

  // 更新导航高亮
  document.querySelectorAll('#appNav .nav-item').forEach(btn => {
    btn.classList.toggle('active', btn.getAttribute('data-key') === key);
  });
  const meta = PAGE_META[key] || { title: key, desc: '' };
  document.getElementById('topbarTitle').textContent = meta.title;
  document.getElementById('topbarDesc').textContent = meta.desc;
  updateDocTitle();
  const actions = document.getElementById('topbarActions');
  if (actions) { actions.innerHTML = ''; renderTopThemeToggle(); }

  const main = document.getElementById('appMain');
  // 命中本地缓存: 直接渲染,零等待(首次加载后所有页面均会被预加载缓存)
  if (PAGE_HTML_CACHE[key]) {
    main.innerHTML = PAGE_HTML_CACHE[key];
    if (PAGE_INIT[key]) await PAGE_INIT[key]();
    return;
  }
  main.innerHTML = '<div class="loading"><span class="spinner"></span> 加载中...</div>';
  try {
    const html = await loadPageHtml(key);
    PAGE_HTML_CACHE[key] = html;
    main.innerHTML = html;
    if (PAGE_INIT[key]) await PAGE_INIT[key]();
  } catch (err) {
    main.innerHTML = '<div class="mail-empty">页面加载失败: ' + esc(err.message) + '</div>';
  }
}

/* ============================================================
 * 深浅色主题(控制台): html[data-theme=dark],选择持久化在 localStorage
 * ============================================================ */
const LS_THEME = 'mail_alias_theme';
const THEME_SVG = {
  dark: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/></svg>',
  light: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>',
};
// 顶栏的主题按钮会被 switchTab 重绘 t-actions 清掉,由 renderTopThemeToggle() 重新放入
function renderTopThemeToggle() {
  const actions = document.getElementById('topbarActions');
  if (!actions) return;
  let btn = document.getElementById('themeToggleTop');
  if (!btn) {
    btn = document.createElement('button');
    btn.id = 'themeToggleTop';
    btn.className = 'icon-btn sidebar-theme-toggle';
    btn.onclick = toggleTheme;
    actions.appendChild(btn);
  }
  const dark = document.documentElement.getAttribute('data-theme') === 'dark';
  btn.innerHTML = THEME_SVG[dark ? 'light' : 'dark'];
  btn.title = dark ? '切换到浅色' : '切换到深色';
  btn.setAttribute('aria-label', btn.title);
}
function applyTheme(theme) {
  const t = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', t);
  localStorage.setItem(LS_THEME, t);
  // 当前是深色 → 按钮显示「太阳」(点了变浅色)
  const btn = document.getElementById('themeToggle');
  if (btn) {
    btn.innerHTML = THEME_SVG[t === 'dark' ? 'light' : 'dark'];
    btn.title = t === 'dark' ? '切换到浅色' : '切换到深色';
    btn.setAttribute('aria-label', btn.title);
  }
  renderTopThemeToggle();
}
function toggleTheme() {
  applyTheme(document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark');
}

/* ============ 品牌名(管理员热配置 site.name / site.tagline) ============
 * 页面上带 data-site-name / data-site-tagline 的元素统一替换;
 * 公共配置接口不需要登录,失败时保留 HTML 里的默认文案。 */
function applySiteBrand(cfg) {
  if (!cfg || !cfg.site) return;
  const name = (cfg.site.name || '').trim();
  const tagline = (cfg.site.tagline || '').trim();
  if (name) {
    State.siteName = name;
    document.querySelectorAll('[data-site-name]').forEach(el => { el.textContent = name; });
  }
  if (tagline) document.querySelectorAll('[data-site-tagline]').forEach(el => { el.textContent = tagline; });
  updateDocTitle();
}
function updateDocTitle() {
  const meta = PAGE_META[State.tab];
  const name = State.siteName || '';
  document.title = meta ? (meta.title + (name ? ' · ' + name : '')) : (name || document.title);
}

/* ============================================================
 * 启动入口
 * ============================================================ */
(async function init() {
  applyTheme(localStorage.getItem(LS_THEME) || 'light');
  // 品牌名: 非阻塞
  fetch('api/public/config').then(r => r.json()).then(j => applySiteBrand(j && j.data)).catch(() => {});

  // OAuth / 设备码授权子窗口 postMessage: 全局只注册一次(绑定成功后刷新托管邮箱页)
  window.addEventListener('message', e => {
    if (!e.data || typeof e.data !== 'object') return;
    if (e.data.type === 'oauth_bind_success') {
      toast((e.data.email || '邮箱') + ' 绑定成功', 'success');
      if (typeof loadMyAccounts === 'function') loadMyAccounts(true);
      if (typeof loadAvailableAccounts === 'function') loadAvailableAccounts();
    } else if (e.data.type === 'oauth_bind_failed') {
      toast(e.data.message || '绑定失败', 'error', 5000);
    }
  });
  const themeBtn = document.getElementById('themeToggle');
  if (themeBtn) themeBtn.onclick = toggleTheme;

  const token = localStorage.getItem(LS_TOKEN);
  const userJson = localStorage.getItem(LS_USER);
  if (token && userJson) {
    State.token = token;
    try {
      State.user = JSON.parse(userJson);
    } catch (e) {
      clearSession();
    }
  }

  if (State.token && State.user) {
    // 已有会话: 先用本地缓存的用户信息秒渲染应用外壳(不再闪现登录页),
    // 再在后台静默校验会话有效性; 仅当校验确实失败时才回退到登录页。
    showAppView();
    api('/api/auth/me')
      .then(me => {
        State.user = me;
        localStorage.setItem(LS_USER, JSON.stringify(me));
        try { fillAccountInfo(); } catch (e) { /* 元素可能未加载,SPA 懒加载,容错 */ }
      })
      .catch(err => {
        // 只有明确的 401/会话错误才清 session; 其他异常(网络/JSON/UI 渲染)
        // 不应该误清 token 把用户踢回登录页。
        const msg = (err && err.message) || '';
        const isAuthError = msg.includes('会话已过期') || msg.includes('请重新登录') || msg.includes('Unauthorized');
        if (isAuthError) {
          clearSession();
          showLoginView();
        }
        // 非鉴权错误:静默忽略,保留 token,让用户继续停留在应用页
        // (后台静默校验失败不影响已经能用本地缓存数据呈现的页面)
      });
  } else {
    showLoginView();
    updateDocTitle();
    // 落地页「免费开始」带 ?mode=register 直达注册页
    if (/[?&]mode=register/.test(location.search)) switchLoginTab('register');
  }

  // 注册开关: 非阻塞,失败不影响主流程
  checkRegistrationAllowed().catch(() => {});
})();
