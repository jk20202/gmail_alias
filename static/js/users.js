/* ============================================================
 * users.js — 管理员: 用户管理页
 * ============================================================ */

async function initUsersPage() {
  await loadUsers();
}

async function loadUsers() {
  const box = document.getElementById('usersList');
  if (!box) return;
  try {
    const list = await api('/api/admin/users');
    State.adminUsers = list || [];
    box.innerHTML = `<div class="table-wrap"><table class="table resizable-table" data-tid="users">
      <thead><tr><th>用户名</th><th>角色</th><th>套餐</th><th>状态（开关）</th><th>API Key</th><th>邮箱数</th><th>创建日期</th><th>操作</th></tr></thead>
      <tbody>${list.map(u => `
        <tr>
          <td><strong class="cell-ellipsis" title="${esc(u.username)}">${esc(u.username)}</strong></td>
          <td>${u.is_admin ? '<span class="badge badge-primary">管理员</span>' : '<span class="badge badge-gray">用户</span>'}</td>
          <td>${planBadgeHTML(u)}</td>
          <td>
            <label class="switch" title="${u.disabled ? '已禁用，点击启用' : '正常，点击禁用'}">
              <input type="checkbox" ${u.disabled ? '' : 'checked'} onchange="toggleDisableUser('${esc(u.id)}', !this.checked)">
              <span class="track"></span>
              <span>${u.disabled ? '禁用' : '正常'}</span>
            </label>
          </td>
          <td><span class="cell-ellipsis mono" style="font-size:12px" title="${esc(u.api_key)}">${esc(u.api_key)}</span></td>
          <td>${u.mail_accounts ? u.mail_accounts.length : 0}</td>
          <td>${fmtDate(u.created_at)}</td>
          <td>
            <div class="actions">
              <button class="btn btn-sm" onclick="showEditUserModal('${esc(u.id)}')">编辑</button>
              <button class="btn btn-secondary btn-sm" onclick="showPlanModal('${esc(u.id)}')">套餐</button>
              ${u.is_admin ? '' : `<button class="btn btn-danger btn-sm" onclick="deleteUser('${esc(u.id)}','${esc(u.username)}')">删除</button>`}
            </div>
          </td>
        </tr>`).join('')}</tbody>
    </table></div>`;
    if (typeof initResizableTable === 'function') initResizableTable(box.querySelector('table'));
  } catch (err) {
    box.innerHTML = `<div class="mail-empty">${esc(err.message)}</div>`;
  }
}

async function loadAllAccounts() {
  const box = document.getElementById('allAccountsList');
  if (!box) return;
  try {
    const list = await api('/api/admin/mail_accounts');
    if (!list.length) {
      box.innerHTML = '<div class="mail-empty">暂无任何用户绑定的邮箱</div>';
      return;
    }
    box.innerHTML = `<div class="table-wrap"><table class="table resizable-table" data-tid="usersAccounts">
      <thead><tr><th>邮箱</th><th>类型</th><th>归属用户</th><th>访问策略</th><th>创建日期</th><th>操作</th></tr></thead>
      <tbody>${list.map(a => {
        const access = a.access || (a.is_public ? 'public' : 'private');
        return `
        <tr>
          <td><span class="mono">${esc(a.email)}</span></td>
          <td><span class="badge ${a.provider === 'gmail' ? 'badge-primary' : 'badge-warning'}">${esc(a.provider)}</span></td>
          <td>${esc(a.owner_username || '-')}</td>
          <td>
            <select class="form-control" style="width:auto; min-width:132px; padding:4px 8px" onchange="adminSetAccess('${esc(a.id)}', this.value)" title="管理员可设任意策略;三态说明见「我的账户」页">
              ${[['private','仅自己'],['public','公开免费'],['subscriber','仅订阅用户']].map(([v, l]) => `<option value="${v}" ${v === access ? 'selected' : ''}>${l}</option>`).join('')}
            </select>
          </td>
          <td>${fmtDate(a.created_at)}</td>
          <td><button class="btn btn-danger btn-sm" onclick="adminDeleteAccount('${esc(a.id)}','${esc(a.email)}')">删除</button></td>
        </tr>`; }).join('')}</tbody>
    </table></div>`;
    if (typeof initResizableTable === 'function') initResizableTable(box.querySelector('table'));
  } catch (err) {
    box.innerHTML = `<div class="mail-empty">${esc(err.message)}</div>`;
  }
}

async function adminSetAccess(id, access) {
  try {
    await api('/api/admin/mail_accounts/' + id, { method: 'PUT', body: { access } });
    toast('访问策略已改为「' + ({ private: '仅自己', public: '公开免费', subscriber: '仅订阅用户' }[access] || access) + '」', 'success');
  } catch (err) { toast(err.message, 'error'); }
  loadAllAccounts();
}

// 兼容旧调用:布尔 → 三态
async function adminTogglePublic(id, isPublic) { adminSetAccess(id, isPublic ? 'public' : 'private'); }

/* ============ 套餐管理 ============ */
function planBadgeHTML(u) {
  if (u.is_admin) return '<span class="badge badge-primary" title="管理员始终享有订阅版权益">管理员</span>';
  if (u.plan === 'pro' && u.plan_active) {
    return `<span class="badge badge-primary" title="${u.plan_expires_at ? '到期 ' + fmtTime(u.plan_expires_at) : '长期有效'}">订阅版${u.plan_expires_at ? ' · ' + esc(fmtDate(u.plan_expires_at)) : ''}</span>`;
  }
  if (u.plan === 'pro' && !u.plan_active) {
    return '<span class="badge badge-danger" title="订阅已到期,当前按免费版权益">已过期</span>';
  }
  return '<span class="badge badge-gray">免费版</span>';
}

function fmtDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

function showPlanModal(id) {
  const u = (State.adminUsers || []).find(x => x.id === id);
  if (!u) return;
  if (u.is_admin) { toast('管理员始终享有订阅版权益,无需设置', 'info'); return; }
  const isPro = u.plan === 'pro';
  const exp = u.plan_expires_at ? fmtDate(u.plan_expires_at) : '';
  showModal('设置套餐 - ' + u.username, `
    <div class="form-group">
      <label class="form-label">套餐</label>
      <select id="planSel" class="form-control">
        <option value="free" ${!isPro ? 'selected' : ''}>免费版</option>
        <option value="pro" ${isPro ? 'selected' : ''}>订阅版(Pro)</option>
      </select>
    </div>
    <div class="form-group" id="planExpGroup">
      <label class="form-label">到期时间 <span class="form-hint" style="font-weight:normal">(留空 = 不过期)</span></label>
      <input type="datetime-local" id="planExpInput" class="form-control" value="${esc(exp ? toLocalDT(u.plan_expires_at) : '')}">
      <p class="form-hint" id="planExpHint"></p>
    </div>
    <p class="form-hint">到期后自动回落为免费版权益,数据保留;续费只需再改到期时间。</p>`,
    `<button class="btn btn-secondary" onclick="closeModal()">取消</button><button class="btn" onclick="saveUserPlan('${esc(id)}')">保存</button>`);
  const sel = document.getElementById('planSel');
  const sync = () => {
    const pro = sel.value === 'pro';
    document.getElementById('planExpGroup').style.display = pro ? '' : 'none';
    const inp = document.getElementById('planExpInput');
    if (pro && !inp.value) inp.value = toLocalDT(Date.now() + 30 * 86400000);
    document.getElementById('planExpHint').textContent = pro ? '默认赠送 30 天,可自行调整' : '';
  };
  sel.onchange = sync;
  sync();
}

function toLocalDT(v) {
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return '';
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + 'T' + p(d.getHours()) + ':' + p(d.getMinutes());
}

async function saveUserPlan(id) {
  const plan = document.getElementById('planSel').value;
  const expRaw = document.getElementById('planExpInput').value;
  const body = { plan };
  if (plan === 'pro' && expRaw) {
    const t = new Date(expRaw).getTime();
    if (Number.isNaN(t)) { toast('到期时间格式无效', 'warning'); return; }
    if (t <= Date.now()) { toast('到期时间已过去,保存后将立即视为过期', 'warning'); }
    body.expires_at = new Date(t).toISOString();
  }
  try {
    await api('/api/admin/users/' + id + '/plan', { method: 'PUT', body });
    toast('套餐已更新', 'success');
    closeModal();
    loadUsers();
  } catch (err) { toast(err.message, 'error'); }
}

async function adminDeleteAccount(id, email) {
  confirmDialog(`确认删除邮箱 ${email}？`, async () => {
    try {
      await api('/api/admin/mail_accounts/' + id, { method: 'DELETE' });
      toast('邮箱已删除', 'success');
      loadAllAccounts();
      loadUsers();
    } catch (err) { toast(err.message, 'error'); }
  });
}

function showCreateUserModal() {
  showModal('新建用户', `
    <div class="form-group">
      <label class="form-label">用户名 <span class="req">*</span></label>
      <input type="text" id="newUsername" class="form-control" placeholder="至少 3 个字符">
    </div>
    <div class="form-group">
      <label class="form-label">密码 <span class="req">*</span></label>
      <input type="password" id="newPassword" class="form-control" placeholder="至少 6 个字符">
    </div>
    <div class="form-group">
      <label class="switch"><input type="checkbox" id="newIsAdmin"><span class="track"></span><span>设为管理员</span></label>
    </div>`,
    `<button class="btn btn-secondary" onclick="closeModal()">取消</button><button class="btn" onclick="createUser()">创建</button>`);
  setTimeout(() => document.getElementById('newUsername').focus(), 50);
}

async function createUser() {
  const username = document.getElementById('newUsername').value.trim();
  const password = document.getElementById('newPassword').value;
  const is_admin = document.getElementById('newIsAdmin').checked;
  if (!username || username.length < 3) { toast('用户名至少 3 个字符', 'warning'); return; }
  if (!password || password.length < 6) { toast('密码至少 6 个字符', 'warning'); return; }
  try {
    await api('/api/admin/users', { method: 'POST', body: { username, password, is_admin } });
    toast('用户创建成功', 'success');
    closeModal();
    loadUsers();
  } catch (err) { toast(err.message, 'error'); }
}

function showEditUserModal(id) {
  const u = (State.adminUsers || []).find(x => x.id === id);
  if (!u) return;
  const aliasMailId = u.alias ? u.alias.mail_account_id : (u.mail_accounts[0] ? u.mail_accounts[0].id : '');
  const mailOpts = (u.mail_accounts || []).map(a =>
    `<option value="${esc(a.id)}" ${a.id === aliasMailId ? 'selected' : ''}>${esc(a.email)}</option>`
  ).join('');
  showModal('编辑用户 - ' + u.username, `
    <div class="form-group">
      <label class="form-label">用户名 <span class="req">*</span></label>
      <input type="text" id="editUsername" class="form-control" value="${esc(u.username)}">
    </div>
    <div class="form-group">
      <label class="form-label">新密码 <span class="form-hint" style="font-weight:normal">(留空则不修改)</span></label>
      <input type="password" id="editPassword" class="form-control" placeholder="至少 6 个字符">
    </div>
    <div class="form-group">
      <label class="switch"><input type="checkbox" id="editIsAdmin" ${u.is_admin ? 'checked' : ''}><span class="track"></span><span>管理员</span></label>
    </div>
    <hr style="border:none; border-top:1px solid var(--border); margin:16px 0">
    <div class="form-group">
      <label class="form-label">设置别名 (选择该用户的邮箱 + 标签)</label>
      <div style="display:flex; gap:8px">
        <select id="editAliasMail" class="form-control" style="flex:2">${mailOpts || '<option value="">无邮箱</option>'}</select>
        <input type="text" id="editAliasLabel" class="form-control" style="flex:2" placeholder="别名标签" value="${esc(u.alias ? u.alias.label : '')}">
      </div>
    </div>`,
    `<button class="btn btn-secondary" onclick="closeModal()">取消</button><button class="btn" onclick="saveEditUser('${esc(id)}')">保存</button>`);
}

async function saveEditUser(id) {
  const username = document.getElementById('editUsername').value.trim();
  const password = document.getElementById('editPassword').value;
  const is_admin = document.getElementById('editIsAdmin').checked;
  if (!username || username.length < 3) { toast('用户名至少 3 个字符', 'warning'); return; }
  if (password && password.length < 6) { toast('新密码至少 6 个字符', 'warning'); return; }
  const body = { username, is_admin };
  if (password) body.password = password;
  try {
    await api('/api/admin/users/' + id, { method: 'PUT', body });
    const mailId = document.getElementById('editAliasMail').value;
    const label = document.getElementById('editAliasLabel').value.trim();
    if (mailId && label) {
      await api('/api/admin/users/' + id + '/alias', { method: 'POST', body: { mail_account_id: mailId, label } });
    }
    toast('用户信息已更新', 'success');
    closeModal();
    loadUsers();
  } catch (err) { toast(err.message, 'error'); }
}

async function toggleDisableUser(id, disable) {
  try {
    await api('/api/admin/users/' + id, { method: 'PUT', body: { disabled: disable } });
    toast(disable ? '用户已禁用' : '用户已启用', 'success');
    loadUsers();
  } catch (err) { toast(err.message, 'error'); }
}

async function deleteUser(id, username) {
  confirmDialog(`确认删除用户 ${username}？此操作不可恢复`, async () => {
    try {
      await api('/api/admin/users/' + id, { method: 'DELETE' });
      toast('用户已删除', 'success');
      loadUsers();
    } catch (err) { toast(err.message, 'error'); }
  });
}
