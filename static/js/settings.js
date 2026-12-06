/* ============================================================
 * settings.js — 管理员: 系统设置页
 * ============================================================ */

// 注: Google OAuth 凭据不再单独放在系统设置页,
// 改为在「我的账户 → 绑定 Gmail」弹窗内按需填写(普通用户也能填),详见 account.js。
async function initSettingsPage() {
  try {
    const s = await api('/api/admin/settings');
    document.getElementById('setAllowReg').checked = s.allow_registration;
    document.getElementById('setAllowRegText').textContent = s.allow_registration ? '已开启' : '已关闭';
  } catch (err) { toast(err.message, 'error'); }
  loadAppConfig();          // 不 await,让统计/日志先出
  loadWaffoAdmin();         // 支付设置(含远端状态查询,较慢,非阻塞)
  loadAdminDomains();       // 托管域名管理
  await loadStats();
  await loadLogs(1);
}

/* ============================================================
 * 支付设置(Waffo Pancake) —— 管理员
 * ============================================================ */
async function loadWaffoAdmin() {
  const remote = document.getElementById('waffoRemote');
  let d;
  try { d = await api('/api/admin/waffo'); }
  catch (err) {
    if (remote) remote.innerHTML = `<div class="mail-empty">${esc(err.message)}</div>`;
    return;
  }
  const c = d.config || {};
  const set = (id, v) => { const el = document.getElementById(id); if (el) el.value = v ?? ''; };
  set('wfMerchantId', c.merchant_id);
  set('wfStoreId', c.store_id);
  set('wfCurrency', c.currency);
  const envEl = document.getElementById('wfEnv'); if (envEl) envEl.value = c.env || 'test';
  const km = document.getElementById('wfKeyMasked'); if (km) km.textContent = c.private_key_set ? `已保存 ${c.private_key_masked || ''}` : '尚未保存';
  const wk = document.getElementById('wfWhKeyState'); if (wk) wk.textContent = c.webhook_key_override ? '已覆盖' : '使用内置公钥';
  const rb = document.getElementById('waffoReadyBadge');
  if (rb) rb.innerHTML = d.ready ? '<span class="badge badge-success">凭据已就绪</span>' : '<span class="badge badge-warning">凭据未配置</span>';
  const wu = document.getElementById('wfWebhookUrl'); if (wu) wu.textContent = d.webhook_url || '—';
  const pids = d.product_ids || {};
  if (remote) {
    const r = d.remote || {};
    const store = r.store || {};
    const prods = (r.products || []).map(p => `<tr><td class="mono">${esc(p.id || '-')}</td><td>${esc(p.name || '-')}</td><td class="mono">${esc(p.billingPeriod || '-')}</td><td class="mono">${(p.prices || []).map(x => esc(x.amount) + ' ' + esc(x.currency)).join(' / ') || '-'}</td></tr>`).join('');
    const hooks = (r.webhooks || []).map(h => `<tr><td class="mono">${esc(h.id || '-')}</td><td class="mono" style="word-break:break-all">${esc(h.url || '-')}</td><td>${esc(h.status || (h.enabled ? 'enabled' : 'disabled'))}</td><td>${esc(h.testMode ? 'test' : 'prod')}</td></tr>`).join('');
    remote.innerHTML = r.error
      ? `<div class="form-hint" style="color:var(--warning)">远端状态：${esc(r.error)}</div>`
      : `<div class="form-hint" style="margin-bottom:8px">远端状态：商店 <b>${esc(store.name || c.store_id || '-')}</b> · ${esc(store.status || '')} ${store.isLive ? '· live' : ''} · 本地产品号 月付 <span class="mono">${esc(pids.month || '未同步')}</span> / 年付 <span class="mono">${esc(pids.year || '未同步')}</span></div>
         <div class="grid-2" style="gap:16px">
           <div><div class="cell-label" style="margin-bottom:6px">远端订阅产品</div><table class="table"><thead><tr><th>ID</th><th>名称</th><th>周期</th><th>价格</th></tr></thead><tbody>${prods || '<tr><td colspan="4" class="text-light">无</td></tr>'}</tbody></table></div>
           <div><div class="cell-label" style="margin-bottom:6px">Webhooks</div><table class="table"><thead><tr><th>ID</th><th>URL</th><th>状态</th><th>模式</th></tr></thead><tbody>${hooks || '<tr><td colspan="4" class="text-light">无</td></tr>'}</tbody></table></div>
         </div>`;
  }
  const ev = document.getElementById('waffoEvents');
  if (ev) {
    const list = d.recent_events || [];
    ev.innerHTML = list.length ? `<table class="table"><thead><tr><th>时间</th><th>事件</th><th>订单</th><th>用户</th><th>结果</th></tr></thead><tbody>${list.map(e => `
      <tr><td class="mono">${fmtTime(e.created_at)}</td><td class="mono" style="font-size:12px">${esc(e.event_type)}</td><td class="mono" style="font-size:12px">${esc(e.order_id || '-')}</td><td class="mono">${esc(e.user_id || '-')}</td><td>${esc(e.result || '-')}</td></tr>`).join('')}</tbody></table>` : '<div class="mail-empty">还没有收到过回调</div>';
  }
  const ob = document.getElementById('waffoOrders');
  if (ob && typeof renderAdminOrders === 'function') renderAdminOrders(d.orders || []);
}

async function waffoSave() {
  const btn = document.getElementById('btnWaffoSave');
  const body = {
    merchant_id: document.getElementById('wfMerchantId').value.trim(),
    store_id: document.getElementById('wfStoreId').value.trim(),
    env: document.getElementById('wfEnv').value,
    currency: document.getElementById('wfCurrency').value.trim().toUpperCase(),
  };
  const pk = document.getElementById('wfPrivateKey').value.trim();
  const wk = document.getElementById('wfWebhookKey').value.trim();
  if (pk) body.private_key = pk;
  if (wk) body.webhook_public_key = wk;
  if (btn) { btn.disabled = true; btn.textContent = '保存中...'; }
  try {
    await api('/api/admin/waffo', { method: 'PUT', body });
    toast('支付设置已保存', 'success');
    document.getElementById('wfPrivateKey').value = '';
    loadWaffoAdmin();
  } catch (err) { toast('保存失败: ' + err.message, 'error', 6000); }
  finally { if (btn) { btn.disabled = false; btn.textContent = '保存支付设置'; } }
}

async function waffoSync() {
  const btn = document.getElementById('btnWaffoSync');
  if (btn) { btn.disabled = true; btn.textContent = '同步中...'; }
  try {
    const r = await api('/api/admin/waffo/sync', { method: 'POST' });
    toast('同步完成: 产品 ' + JSON.stringify(r.products || {}) + ',Webhook ' + ((r.webhook && r.webhook.id) || 'ok'), 'success', 6000);
    loadWaffoAdmin();
  } catch (err) { toast('同步失败: ' + err.message, 'error', 8000); }
  finally { if (btn) { btn.disabled = false; btn.textContent = '同步产品并注册 Webhook'; } }
}

const ADMIN_ORDER_STATUS = { created: ['待支付', 'badge-gray'], paid: ['已支付', 'badge-success'], expired: ['已过期', 'badge-gray'], refunded: ['已退款', 'badge-danger'], failed: ['失败', 'badge-danger'] };
function renderAdminOrders(list) {
  const box = document.getElementById('waffoOrders');
  if (!box) return;
  if (!list.length) { box.innerHTML = '<div class="mail-empty">还没有订单</div>'; return; }
  box.innerHTML = `<table class="table"><thead><tr><th>订单号</th><th>用户</th><th>类型</th><th>金额</th><th>状态</th><th>创建</th><th>支付</th><th>有效期至</th><th>Waffo 订单</th></tr></thead><tbody>${list.map(o => {
    const st = ADMIN_ORDER_STATUS[o.status] || [o.status || '-', 'badge-gray'];
    return `<tr><td class="mono" style="font-size:12px">${esc(o.id)}</td><td>${esc(o.username || o.user_id || '-')}</td><td>${o.period === 'year' ? '年付' : '月付'}</td><td class="mono">${o.amount ? esc(o.amount) + ' ' + esc(o.currency || '') : '—'}</td><td><span class="badge ${st[1]}">${esc(st[0])}</span></td><td class="mono">${fmtTime(o.created_at)}</td><td class="mono">${o.paid_at ? fmtTime(o.paid_at) : '—'}</td><td class="mono">${o.expires_at ? fmtTime(o.expires_at) : '—'}</td><td class="mono" style="font-size:11px">${esc(o.waffo_order_id || '—')}</td></tr>`;
  }).join('')}</tbody></table>`;
}

/* ============================================================
 * 托管域名管理 —— 管理员(启用 / 停用)
 * ============================================================ */
async function loadAdminDomains() {
  const box = document.getElementById('adminDomains');
  if (!box) return;
  let d;
  try { d = await api('/api/admin/domains'); }
  catch (err) { box.innerHTML = `<div class="mail-empty">${esc(err.message)}</div>`; return; }
  const list = (d && d.list) || [];
  if (!list.length) { box.innerHTML = '<div class="mail-empty">还没有用户托管域名</div>'; return; }
  box.innerHTML = `<table class="table"><thead><tr><th>域名</th><th>用户</th><th>状态</th><th>访问策略</th><th>MX 验证</th><th>上次检查</th><th>添加时间</th><th>操作</th></tr></thead><tbody>${list.map(x => `
    <tr>
      <td class="mono">${esc(x.domain)}</td>
      <td>${esc(x.username || '-')}</td>
      <td id="adm-dom-status-${esc(x.id)}">${domainStatusBadge(x.status)}</td>
      <td><span class="badge badge-gray">${esc(accessLabel(x.access))}</span></td>
      <td class="mono">${x.mx_verified_at ? fmtTime(x.mx_verified_at) : '—'}</td>
      <td class="mono">${x.last_checked_at ? fmtTime(x.last_checked_at) : '未检查'}</td>
      <td class="mono">${fmtTime(x.created_at)}</td>
      <td>
        ${x.status === 'disabled'
          ? `<button class="btn btn-sm" onclick="adminDomainStatus('${esc(x.id)}','active')">启用</button>`
          : `<button class="btn btn-secondary btn-sm" onclick="adminDomainStatus('${esc(x.id)}','disabled')">停用</button>`}
      </td>
    </tr>`).join('')}</tbody></table>`;
}

async function adminDomainStatus(id, status) {
  try {
    await api('/api/admin/domains/' + id, { method: 'PUT', body: { status } });
    toast('已' + (status === 'active' ? '启用' : '停用'), 'success');
  } catch (err) { toast(err.message, 'error'); }
  loadAdminDomains();
}

/* ============================================================
 * 运营配置(热更新) —— 表单完全由后端下发的 fields 驱动,
 * 后端新增字段时前端不需要改代码。
 * ============================================================ */
const APP_CONFIG_GROUPS = [
  { key: 'site',      title: '站点信息' },
  { key: 'pricing',   title: '定价' },
  { key: 'plans',     title: '套餐权益(左右两列对比)' },
  { key: 'resources', title: '资源访问策略' },
  { key: 'mail',      title: '收信' },
  { key: 'alias',     title: '别名规则' },
  { key: 'webhook',   title: 'Webhook 推送' },
];

function getPath(obj, path) {
  let cur = obj;
  for (const seg of path.split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = cur[seg];
  }
  return cur;
}

function cfgInputId(path) { return 'cfg_' + path.replace(/\./g, '__'); }

// 单个字段的输入控件。数值型带 min/max 提示;开关用项目统一 switch;string_list 用 textarea。
function cfgFieldHTML(spec, value) {
  const id = cfgInputId(spec.path);
  const unit = spec.unit ? `<span class="form-hint" style="margin-left:6px">${esc(spec.unit)}</span>` : '';
  const help = spec.help ? `<div class="form-hint">${esc(spec.help)}</div>` : '';
  let control = '';
  if (spec.type === 'boolean') {
    control = `<label class="switch" style="margin:0"><input type="checkbox" id="${id}" data-cfg-path="${esc(spec.path)}" ${value ? 'checked' : ''}><span class="track"></span><span id="${id}_text">${value ? '开启' : '关闭'}</span></label>`;
  } else if (spec.type === 'access') {
    const opts = [['private', '仅自己'], ['public', '公开免费'], ['subscriber', '仅订阅用户']];
    control = `<select id="${id}" class="form-control" style="width:auto; min-width:150px" data-cfg-path="${esc(spec.path)}">`
      + opts.map(([v, l]) => `<option value="${v}" ${v === value ? 'selected' : ''}>${l}</option>`).join('') + '</select>';
  } else if (spec.type === 'string_list') {
    control = `<textarea id="${id}" class="form-control" rows="5" style="font-family:var(--mono, monospace); font-size:12px" data-cfg-path="${esc(spec.path)}" placeholder="每行一个域名">${esc((value || []).join('\n'))}</textarea>`;
  } else if (spec.type === 'number') {
    control = `<input type="number" id="${id}" class="form-control" style="width:160px" data-cfg-path="${esc(spec.path)}" value="${esc(String(value ?? ''))}" ${spec.min !== undefined ? `min="${spec.min}"` : ''} ${spec.max !== undefined ? `max="${spec.max}"` : ''} step="any">`;
  } else {
    control = `<input type="text" id="${id}" class="form-control" data-cfg-path="${esc(spec.path)}" value="${esc(String(value ?? ''))}" ${spec.maxLen ? `maxlength="${spec.maxLen}"` : ''} placeholder="${spec.min ? '必填' : '可留空'}">`;
  }
  return `<div class="form-group" style="margin-bottom:14px">
    <label class="form-label">${esc(spec.label)}${unit}</label>
    ${control}${help}
  </div>`;
}

// 套餐对比表: 行 = 权益项, 列 = 各套餐。字段规范里 label 形如「免费版 · 同时生效的别名」,
// path 形如 plans.free.max_active_aliases
function cfgPlansTableHTML(specs, config) {
  const plans = Object.keys(config.plans || {});
  const firstPlan = plans[0];
  const rows = specs.filter(s => s.path.startsWith(`plans.${firstPlan}.`)).map(s => {
    const suffix = s.path.slice(`plans.${firstPlan}`.length);     // '.label'
    const rowLabel = s.label.split(' · ').slice(1).join(' · ') || s.label;
    const helpHTML = s.help ? `<div class="form-hint">${esc(s.help)}</div>` : '';
    const cells = plans.map(p => {
      const spec = specs.find(x => x.path === `plans.${p}${suffix}`);
      return `<td style="vertical-align:top">${spec ? cfgFieldHTML(spec, getPath(config, spec.path)) : '-'}</td>`;
    }).join('');
    return `<tr><td style="font-weight:600; white-space:nowrap; padding-right:16px; vertical-align:top">${esc(rowLabel)}${helpHTML}</td>${cells}</tr>`;
  });
  return `<table class="table" style="table-layout:auto">
    <thead><tr><th>权益项</th>${plans.map(p => `<th>${esc(getPath(config, `plans.${p}.label`) || p)}</th>`).join('')}</tr></thead>
    <tbody>${rows.join('')}</tbody></table>`;
}

async function loadAppConfig(showToast) {
  const box = document.getElementById('appConfigBox');
  if (!box) return;
  try {
    const data = await api('/api/admin/app_config');
    State.appConfig = data.config;
    State.appConfigDefaults = data.defaults;
    State.appConfigFields = data.fields;
    const meta = document.getElementById('appConfigMeta');
    if (meta) meta.textContent = data.updated_at ? ('上次修改 ' + fmtTime(data.updated_at)) : '尚未修改过,当前全部为默认值';
    const fields = data.fields || [];
    box.innerHTML = APP_CONFIG_GROUPS.map(g => {
      const specs = fields.filter(s => s.path.startsWith(g.key + '.'));
      if (!specs.length) return '';
      let inner;
      if (g.key === 'plans') inner = cfgPlansTableHTML(specs, data.config);
      else inner = specs.map(s => cfgFieldHTML(s, getPath(data.config, s.path))).join('');
      return `<div class="cfg-group" style="margin-bottom:22px">
        <div style="font-weight:700; margin-bottom:10px; padding-bottom:6px; border-bottom:1px solid var(--border)">${esc(g.title)}</div>
        <div class="grid-2" style="${g.key === 'plans' ? 'display:block' : ''}">${inner}</div>
      </div>`;
    }).join('');
    // 开关文字联动
    box.querySelectorAll('input[type=checkbox][data-cfg-path]').forEach(cb => {
      cb.addEventListener('change', () => {
        const t = document.getElementById(cb.id + '_text');
        if (t) t.textContent = cb.checked ? '开启' : '关闭';
      });
    });
    if (showToast) toast('已重新加载', 'info');
  } catch (err) {
    box.innerHTML = `<div class="mail-empty">${esc(err.message)}</div>`;
  }
}

// 从表单收集整份配置: 只收集 fields 里登记过的字段,按类型转换
function collectAppConfigForm() {
  const fields = State.appConfigFields || [];
  const patch = {};
  for (const spec of fields) {
    const el = document.getElementById(cfgInputId(spec.path));
    if (!el) continue;
    let v;
    if (spec.type === 'boolean') v = el.checked;
    else if (spec.type === 'number') {
      if (String(el.value).trim() === '') return { error: `${spec.label}: 不能为空` };
      v = Number(el.value);
      if (!Number.isFinite(v)) return { error: `${spec.label}: 必须是数字` };
    } else if (spec.type === 'string_list') v = el.value.split(/\r?\n/);
    else v = el.value;
    // 写入 patch 的嵌套路径
    const segs = spec.path.split('.');
    let cur = patch;
    for (let i = 0; i < segs.length - 1; i++) { if (!cur[segs[i]] || typeof cur[segs[i]] !== 'object') cur[segs[i]] = {}; cur = cur[segs[i]]; }
    cur[segs[segs.length - 1]] = v;
  }
  return { patch };
}

async function saveAppConfigForm() {
  const collected = collectAppConfigForm();
  if (collected.error) { toast(collected.error, 'error', 4000); return; }
  const btn = document.getElementById('btnAppConfigSave');
  if (btn) btn.disabled = true;
  try {
    const r = await api('/api/admin/app_config', { method: 'PUT', body: { config: collected.patch } });
    State.appConfig = r.config;
    const meta = document.getElementById('appConfigMeta');
    if (meta) meta.textContent = '上次修改 ' + fmtTime(r.updated_at);
    const n = (r.changed || []).length;
    toast(n ? `已保存,${n} 项配置立即生效` : '没有改动', n ? 'success' : 'info');
    // 套餐名 / 别名上限可能变了,邮件页和账户页下次打开会重新拉取;这里顺手刷新导航角标
    if (typeof loadAliases === 'function' && State.tab === 'mail') loadAliases();
  } catch (err) {
    toast('保存失败: ' + err.message, 'error', 5000);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function saveSettings() {
  const allow_registration = document.getElementById('setAllowReg').checked;
  try {
    await api('/api/admin/settings', { method: 'PUT', body: { allow_registration } });
    document.getElementById('setAllowRegText').textContent = allow_registration ? '已开启' : '已关闭';
    toast('设置已保存', 'success');
  } catch (err) { toast(err.message, 'error'); }
}

async function loadStats() {
  try {
    const data = await api('/api/admin/stats');
    const s = data.summary || {};
    const userCount = Object.keys(s.by_user || {}).length;
    const aliasCount = Object.keys(s.by_alias || {}).length;
    document.getElementById('statsCards').innerHTML = `
      <div class="stat-card"><div class="num">${s.total_calls || 0}</div><div class="lbl">总调用次数</div></div>
      <div class="stat-card"><div class="num">${userCount}</div><div class="lbl">活跃用户数</div></div>
      <div class="stat-card"><div class="num">${s.mail_account_count || 0}</div><div class="lbl">邮箱账号数</div></div>`;
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function loadLogs(page) {
  page = Math.max(1, parseInt(page, 10) || 1);
  const box = document.getElementById('logsBox');
  if (!box) return;
  box.innerHTML = '<div class="loading"><span class="spinner"></span> 加载中...</div>';
  try {
    const data = await api('/api/admin/logs?page=' + page);
    const logs = (data && data.logs) || [];
    const total = (data && data.total) || 0;
    const totalPages = (data && data.total_pages) || 1;
    const currentPage = (data && data.page) || page;
    State.logPage = currentPage;
    State.logTotalPages = totalPages;
    if (!logs.length) {
      box.innerHTML = '<div class="mail-empty">暂无日志</div>';
      return;
    }
    const rows = logs.map(l => `
        <tr>
          <td>${fmtTime(l.created_at)}</td>
          <td>${esc(l.username)}</td>
          <td class="mono" style="font-size:12px">${esc(l.target || '-')}</td>
          <td><span class="badge badge-gray">${esc(l.action)}</span></td>
          <td>${esc(l.detail || '-')}</td>
        </tr>`).join('');
    box.innerHTML = `<table class="table">
      <thead><tr><th>时间</th><th>用户</th><th>目标</th><th>动作</th><th>详情</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
    <div class="pagination">
      <button class="btn btn-sm" onclick="loadLogs(1)">首页</button>
      <button class="btn btn-sm" onclick="loadLogs(${currentPage - 1})" ${currentPage <= 1 ? 'disabled' : ''}>上一页</button>
      <span class="page-info">第 ${currentPage} / ${totalPages} 页 (共 ${total} 条)</span>
      <button class="btn btn-sm" onclick="loadLogs(${currentPage + 1})" ${currentPage >= totalPages ? 'disabled' : ''}>下一页</button>
      <input type="number" min="1" max="${totalPages}" value="${currentPage}" id="logPageInput">
      <button class="btn btn-sm" onclick="jumpLogPage()">跳转</button>
    </div>`;
  } catch (err) {
    box.innerHTML = `<div class="mail-empty">${esc(err.message)}</div>`;
  }
}

function jumpLogPage() {
  const input = document.getElementById('logPageInput');
  if (!input) return;
  let page = parseInt(input.value, 10);
  if (!page || page < 1) { toast('请输入有效页码', 'warning'); return; }
  const max = State.logTotalPages || 1;
  if (page > max) { toast('页码超出范围, 最大 ' + max + ' 页', 'warning'); return; }
  loadLogs(page);
}
