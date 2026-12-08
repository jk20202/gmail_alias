/* ============================================================
 * mailbox.js — v3 托管邮箱页
 *   · 我的邮箱(原「我的账户 → 邮箱绑定」卡,逻辑仍在 account.js)
 *   · 托管域名(添加 / 检查 MX / 策略 / 删除 + DNS 指引 + 套餐门槛)
 *
 * 共享邮箱不在本页管理:创建别名时从可用邮箱列表直接选用即可。
 * ============================================================ */

// 「我的邮箱」列表仍由 account.js 的 loadMyAccounts/renderMyAccounts 负责;
// 这里只负责页面装配与托管域名。
async function initMailboxPage() {
  // 套餐视图: 邮箱数上限 / 域名数上限(随 /api/account/aliases/limits 下发)
  try { applyPlanView(await api('/api/account/aliases/limits')); } catch (e) { /* 非关键 */ }
  loadCatchallConfig();
  loadMyAccounts(true);
  renderMyMailboxQuota();
  renderDomainAccessSelect();
  await loadDomains();
}

/* ============ 我的邮箱: 套餐配额提示 ============ */
function renderMyMailboxQuota() {
  const el = document.getElementById('myMailboxQuota');
  if (!el) return;
  const n = (State.mailAccounts || []).length;
  const max = Number(State.planMaxMailAccounts);
  el.textContent = Number.isFinite(max) && max > 0 ? `已托管 ${n} / ${max} 个邮箱` : `已托管 ${n} 个邮箱`;
}

/* ============ 托管域名 ============ */
const DOMAIN_STATUS = {
  pending: { label: '待验证 MX', cls: 'badge-warning', tip: '尚未检测到 MX 指向本站收信入口,添加后点「检查 MX」' },
  active: { label: '生效中', cls: 'badge-success', tip: '已验证 MX,任意名字@该域名 都可收信' },
  disabled: { label: '已停用', cls: 'badge-gray', tip: '管理员已停用该域名' },
  invalid: { label: '验证失效', cls: 'badge-danger', tip: '健康检查发现 MX 未指向本站,已自动停止收信;修正 DNS 后可点「检查 MX」恢复' },
};
function domainStatusBadge(status) {
  const s = DOMAIN_STATUS[status] || { label: status || '-', cls: 'badge-gray', tip: '' };
  return `<span class="badge ${s.cls}" title="${esc(s.tip)}">${esc(s.label)}</span>`;
}

function renderDomainAccessSelect() {
  const sel = document.getElementById('domainAccess');
  if (!sel) return;
  // 不选 = 跟随站长默认策略(后端 resources.domain_default_access 决定)
  sel.innerHTML = '<option value="">默认(跟随站长设置)</option>'
    + ACCESS_OPTIONS.map(o => `<option value="${o.value}">${o.label}</option>`).join('');
}

async function loadDomains(skipAutoCheck) {
  const box = document.getElementById('domainList');
  if (!box) return;
  let data;
  try { data = await api('/api/account/domains'); }
  catch (err) { box.innerHTML = `<div class="mail-empty">${esc(err.message)}</div>`; return; }
  const list = (data && data.list) || [];
  const max = Number(data && data.max);
  const enabled = !!(data && data.enabled);
  const mx = (data && data.smtp_hostname) || '';
  State.planMaxDomains = Number.isFinite(max) ? max : 0;
  State.hostedDomainsEnabled = enabled;
  const u = State.user || {};

  // 套餐门槛: max_domains 是唯一「0 = 不可托管」的数量项;系统未开放时同样锁住
  const allowed = u.is_admin || (enabled && State.planMaxDomains > 0);
  const addBox = document.getElementById('domainAddBox');
  const locked = document.getElementById('domainLocked');
  const quota = document.getElementById('domainQuota');
  if (addBox) addBox.classList.toggle('hidden', !allowed);
  if (locked) {
    locked.classList.toggle('hidden', allowed);
    if (!allowed) {
      const why = !enabled ? '站长尚未开放自助托管域名' : '托管域名是订阅版专属功能';
      locked.innerHTML = `<b>${esc(why)}</b>升级后可接入自己的域名，并选择是否公开给其他人使用。`
        + `<a href="/pricing" onclick="return navTo('pricing', event)">查看订阅方案 →</a>`;
    }
  }
  if (quota) {
    quota.textContent = allowed
      ? (State.planMaxDomains > 0 ? `已托管 ${list.length} / ${State.planMaxDomains} 个域名` : `已托管 ${list.length} 个域名`)
      : '';
  }

  // DNS 指引: 只在允许托管且配置了收信主机名时展示
  const guide = document.getElementById('domainDnsGuide');
  if (guide) {
    if (allowed && mx) {
      guide.classList.remove('hidden');
      guide.innerHTML = `
        <div class="dns-guide-title">DNS 设置(在你的域名服务商处添加)</div>
        <div class="dns-row"><span class="dns-type">MX</span><span class="mono">@</span><span class="dns-arrow">→</span><span class="mono">${esc(mx)}</span><span class="dns-prio">优先级 10</span></div>
        <div class="form-hint">MX 生效后回到这里点「检查 MX」,验证通过即开始收信。改 MX 不影响域名其它记录,随时可撤回。</div>`;
    } else {
      guide.classList.add('hidden');
    }
  }

  if (!list.length) {
    box.innerHTML = allowed
      ? '<div class="mail-empty">还没有托管域名。在上方输入域名并添加,然后按 DNS 指引把 MX 指向本站即可。</div>'
      : '';
    return;
  }
  box.innerHTML = `<div class="table-wrap"><table class="table resizable-table" data-tid="myDomains">
    <thead><tr><th>域名</th><th>状态</th><th>别名形式</th><th>访问策略</th><th>上次检查</th><th>操作</th></tr></thead>
    <tbody>${list.map(d => `
      <tr data-domain-id="${esc(d.id)}">
        <td class="mono">${esc(d.domain)}</td>
        <td id="dom-status-${esc(d.id)}">${domainStatusBadge(d.status)}</td>
        <td class="mono" style="color:var(--text-light)">{label}@${esc(d.domain)}</td>
        <td>${accessSelectHTML('dom-access-' + esc(d.id), d.access, `onchange="setDomainAccess('${esc(d.id)}', this.value)"`)}</td>
        <td class="mono" style="color:var(--text-light)">${d.last_checked_at ? fmtDate(d.last_checked_at) : '未检查'}</td>
        <td>
          <button class="btn btn-secondary btn-xs" id="dom-check-${esc(d.id)}" onclick="checkDomain('${esc(d.id)}')">检查 MX</button>
          ${d.status !== 'disabled' ? `<button class="btn btn-danger btn-xs" onclick="deleteDomain('${esc(d.id)}','${esc(d.domain)}')">删除</button>` : ''}
        </td>
      </tr>`).join('')}</tbody>
  </table></div>`;
  if (typeof initResizableTable === 'function') initResizableTable(box.querySelector('table'));
  // 待验证的域名在进入页面时自动检查一次(只跑一轮,避免 checkDomain → loadDomains 的递归)
  if (!skipAutoCheck) {
    list.filter(d => d.status === 'pending').forEach(d => checkDomain(d.id, true));
  }
}

async function addDomain() {
  const input = document.getElementById('domainInput');
  const sel = document.getElementById('domainAccess');
  const btn = document.getElementById('domainAddBtn');
  const domain = (input.value || '').trim().toLowerCase();
  if (!domain) { toast('请输入域名', 'warning'); return; }
  if (btn) { btn.disabled = true; btn.textContent = '添加中...'; }
  try {
    const d = await api('/api/account/domains', { method: 'POST', body: { domain, access: (sel && sel.value) || undefined } });
    toast('已添加 ' + d.domain + ',请按 DNS 指引设置 MX', 'success');
    input.value = '';
  } catch (err) { toast(err.message, 'error', 5000); }
  finally { if (btn) { btn.disabled = false; btn.textContent = '添加域名'; } }
  await loadDomains();
}

async function checkDomain(id, silent) {
  const btn = document.getElementById('dom-check-' + id);
  const cell = document.getElementById('dom-status-' + id);
  if (btn) { btn.disabled = true; btn.textContent = '检查中...'; }
  try {
    const d = await api('/api/account/domains/' + id + '/check', { method: 'POST' });
    const c = d.check || {};
    if (d.status === 'active') {
      if (cell) cell.innerHTML = domainStatusBadge('active');
      if (!silent) toast('✓ MX 验证通过,' + d.domain + ' 已生效', 'success');
    } else {
      const found = (c.found || []).join(', ');
      if (cell) cell.innerHTML = domainStatusBadge('pending');
      if (!silent) toast('✗ ' + (c.reason || 'MX 未生效') + (found ? '(当前 MX: ' + found + ')' : ''), 'warning', 6000);
    }
    if (btn) btn.textContent = '重新检查';
  } catch (err) {
    if (!silent) toast(err.message, 'error');
  } finally { if (btn) btn.disabled = false; }
  // 刷新「上次检查」时间与可能的状态变化(skipAutoCheck: 不再递归自动检查)
  await loadDomains(true);
}

async function setDomainAccess(id, access) {
  try {
    await api('/api/account/domains/' + id + '/access', { method: 'PUT', body: { access } });
    toast('访问策略已改为「' + accessLabel(access) + '」', 'success');
  } catch (err) { toast(err.message, 'error'); }
  loadDomains();
}

async function deleteDomain(id, domain) {
  confirmDialog(`确认删除域名 ${domain}？该域名下的别名与整域邮箱会一并清除,已收到的邮件保留`, async () => {
    try {
      await api('/api/account/domains/' + id, { method: 'DELETE' });
      toast('已删除域名', 'success');
    } catch (err) { toast(err.message, 'error'); }
    if (typeof loadAvailableAccounts === 'function') loadAvailableAccounts();
    loadDomains();
  });
}
