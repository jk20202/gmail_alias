/* ============================================================
 * hosting.js — 管理员: 托管管理(邮箱 + 域名统一视图)
 * ============================================================ */
const HOSTING_STATUS = {
  active:   ['可用', 'badge-success'],
  disabled: ['停用', 'badge-gray'],
  invalid:  ['失效', 'badge-danger'],
  pending:  ['待验证', 'badge-warning'],
};
const HOSTING_KIND_LABEL = { mail_account: '托管邮箱', domain: '托管域名' };
let hostingRows = [];

async function initHostingPage() {
  await loadHosting();
}

async function loadHosting() {
  const box = document.getElementById('hostingList');
  if (!box) return;
  box.innerHTML = '<div class="loading"><span class="spinner"></span> 加载中...</div>';
  try {
    const d = await api('/api/admin/hosting');
    hostingRows = (d && d.list) || [];
    const v = d.verification || {};
    const meta = document.getElementById('hostingVerifyMeta');
    if (meta) meta.textContent = v.enabled
      ? `健康检查：每 ${v.interval_minutes || 1} 分钟 · 告警 ${v.webhook_url ? '已配置' : '未配置'}`
      : '健康检查：已关闭（系统设置 → 运营配置）';
    renderHosting();
  } catch (err) {
    box.innerHTML = `<div class="mail-empty">${esc(err.message)} <button class="btn btn-sm" onclick="loadHosting()">重试</button></div>`;
  }
}

function hostingBadge(status) {
  const s = HOSTING_STATUS[status] || [status || '-', 'badge-gray'];
  return `<span class="badge ${s[1]}">${esc(s[0])}</span>`;
}

function renderHosting() {
  const box = document.getElementById('hostingList');
  if (!box) return;
  const kw = (document.getElementById('hostingKeyword')?.value || '').trim().toLowerCase();
  const kind = document.getElementById('hostingKind')?.value || '';
  const status = document.getElementById('hostingStatus')?.value || '';
  const rows = hostingRows.filter(r =>
    (!kind || r.kind === kind) && (!status || r.status === status) &&
    (!kw || [r.target, r.username, r.method, r.note].some(v => String(v || '').toLowerCase().includes(kw)))
  );
  if (!rows.length) {
    box.innerHTML = `<div class="mail-empty">${hostingRows.length ? '没有符合条件的托管目标' : '暂无托管邮箱或托管域名'}</div>`;
    return;
  }
  box.innerHTML = `<div class="table-wrap"><table class="table resizable-table" data-tid="hosting"><thead><tr>
    <th>托管目标</th><th>方式</th><th>用户</th><th>状态</th><th>访问策略</th>
    <th>添加日期</th><th>验证日期</th><th>上次检查</th><th>操作</th>
  </tr></thead><tbody>${rows.map(r => `
    <tr>
      <td class="mono" title="${esc(r.target)}"><span style="font-size:12px">${esc(r.target)}</span>
        ${r.error ? `<div class="text-danger" style="font-size:11px" title="${esc(r.error)}">${esc(r.error.slice(0, 40))}</div>` : ''}
        ${r.note && r.kind === 'mail_account' ? `<div class="text-light" style="font-size:11px">${esc(r.note)}</div>` : ''}
      </td>
      <td><span class="badge badge-gray">${esc(r.method)}</span><div class="text-light" style="font-size:11px">${HOSTING_KIND_LABEL[r.kind] || ''}</div></td>
      <td title="${esc(r.username || r.user_id || '')}">${esc(r.username || r.user_id || '-')}</td>
      <td>${hostingBadge(r.status)}</td>
      <td><span class="badge badge-secondary">${esc(accessLabel(r.access))}</span></td>
      <td class="mono">${fmtDate(r.created_at)}</td>
      <td class="mono">${r.verified_at ? fmtDate(r.verified_at) : '—'}</td>
      <td class="mono">${r.last_checked_at ? fmtDate(r.last_checked_at) : '未检查'}</td>
      <td><div class="actions">
        <button class="btn btn-sm" onclick="editHosting('${esc(r.id)}','${esc(r.kind)}')">编辑</button>
        <button class="btn btn-secondary btn-sm" onclick="verifyHosting('${esc(r.id)}','${esc(r.kind)}')">验证</button>
        ${r.status === 'active'
          ? `<button class="btn btn-secondary btn-sm" onclick="setHostingStatus('${esc(r.id)}','${esc(r.kind)}','disabled')">停用</button>`
          : `<button class="btn btn-sm" onclick="setHostingStatus('${esc(r.id)}','${esc(r.kind)}','active')">启用</button>`}
        <button class="btn btn-danger btn-sm" onclick="deleteHosting('${esc(r.id)}','${esc(r.kind)}','${esc(r.target)}')">删除</button>
      </div></td>
    </tr>`).join('')}</tbody></table></div>`;
  if (typeof initResizableTable === 'function') initResizableTable(box.querySelector('table'));
}

function findHosting(id, kind) {
  return hostingRows.find(r => r.id === id && r.kind === kind);
}

function editHosting(id, kind) {
  const r = findHosting(id, kind);
  if (!r) return;
  const accessOpts = [['private', '仅自己'], ['public', '公开免费'], ['subscriber', '仅订阅用户']]
    .map(([v, l]) => `<option value="${v}" ${v === r.access ? 'selected' : ''}>${l}</option>`).join('');
  const extra = kind === 'mail_account'
    ? `<div class="form-group"><label class="form-label">备注</label><input type="text" id="hzNotes" class="form-control" value="${esc(r.note || '')}" maxlength="120"></div>
       <div class="form-group"><label class="form-label">别名规则模板 <span class="form-hint">留空 = 使用系统默认</span></label><input type="text" id="hzAliasTpl" class="form-control mono" value="${esc(r.alias_template || '')}" placeholder="{local}+{label}@{domain}"></div>
       <div class="form-group"><label class="form-label">是否支持别名</label><label class="switch"><input type="checkbox" id="hzAliasOk" ${r.supports_alias ? 'checked' : ''}><span class="track"></span><span id="hzAliasOkText"></span></label></div>`
    : `<p class="form-hint">域名的托管目标为整域 MX 收信，验证结果以 MX 是否指向本站收信主机名为准。</p>`;
  showModal('编辑托管目标 · ' + r.target, `
    <div class="form-group"><label class="form-label">访问策略</label><select id="hzAccess" class="form-control" style="width:auto;min-width:180px">${accessOpts}</select></div>
    ${extra}
    <p class="form-hint" style="margin-top:10px">托管方式：${esc(r.method)} · 添加于 ${fmtTime(r.created_at)}</p>
  `, `<button class="btn btn-secondary" onclick="closeModal()">取消</button><button class="btn" onclick="saveHosting('${esc(id)}','${esc(kind)}')">保存</button>`);
}

async function saveHosting(id, kind) {
  const body = {
    kind,
    access: document.getElementById('hzAccess')?.value,
  };
  const notes = document.getElementById('hzNotes');
  if (notes) body.notes = notes.value;
  const tpl = document.getElementById('hzAliasTpl');
  if (tpl) body.alias_template = tpl.value;
  const aliasOk = document.getElementById('hzAliasOk');
  if (aliasOk) body.supports_alias = aliasOk.checked;
  try {
    await api('/api/admin/hosting/' + id, { method: 'PATCH', body });
    closeModal();
    toast('已保存', 'success');
    await loadHosting();
  } catch (err) { toast(err.message, 'error'); }
}

async function verifyHosting(id, kind) {
  const r = findHosting(id, kind);
  toast('正在验证 ' + (r ? r.target : '托管目标') + '…', 'info');
  try {
    const res = await api('/api/admin/hosting/' + id + '/verify', { method: 'POST', body: { kind } });
    toast(res.ok ? '验证通过' : '验证失败：' + res.reason, res.ok ? 'success' : 'error', 5000);
    await loadHosting();
  } catch (err) { toast(err.message, 'error'); }
}

async function setHostingStatus(id, kind, status) {
  try {
    await api('/api/admin/hosting/' + id, { method: 'PATCH', body: { kind, status } });
    toast(status === 'active' ? '已启用' : '已停用', 'success');
    await loadHosting();
  } catch (err) { toast(err.message, 'error'); }
}

function deleteHosting(id, kind, target) {
  confirmDialog('确认删除托管目标「' + target + '」？关联的别名与邮件元数据也会一并清理，操作不可恢复。', async () => {
    try {
      const url = kind === 'domain' ? '/api/admin/domains/' + id : '/api/admin/mail_accounts/' + id;
      await api(url, { method: 'DELETE' });
      toast('已删除', 'success');
      await loadHosting();
    } catch (err) { toast(err.message, 'error'); }
  });
}
