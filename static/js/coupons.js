/* 优惠券管理页：优惠券全部存在 Waffo 支付平台，本站只做管理员操作界面 */
let CouponState = { list: [], keyword: '', status: '' };

function couponMoney(c) {
  const a = c.amountOff || {};
  const k = Object.keys(a)[0];
  return k ? `${a[k]} ${k}` : (c.percentOff ? c.percentOff + '%' : '-');
}
function couponStatusRaw(c) {
  if (String(c.status || '').toLowerCase() !== 'active') return 'disabled';
  if (c.redeemable === false) return 'unredeemable';
  return 'active';
}
function couponStatus(c) {
  const s = couponStatusRaw(c);
  if (s === 'disabled') return '<span class="badge badge-secondary">已停用</span>';
  if (s === 'unredeemable') return '<span class="badge badge-warning">不可兑换：' + esc(String(c.notRedeemableReason || '')) + '</span>';
  return '<span class="badge badge-success">生效中</span>';
}
function fmtCouponTime(v) {
  return v ? fmtDate(v) : '不限';
}

// 复制券码:图标点击 / 双击券码都走这里
function copyCouponCode(btn, code) {
  copyText(code);
  if (btn && typeof btn.animate === 'function') {
    btn.animate([{ transform: 'scale(1)' }, { transform: 'scale(1.25)' }, { transform: 'scale(1)' }], { duration: 260 });
  }
}

async function initCouponsPage() {
  await loadCoupons();
}

async function loadCoupons() {
  const box = document.getElementById('couponList');
  if (!box) return;
  box.innerHTML = '<div class="loading"><span class="spinner"></span> 加载中...</div>';
  try {
    const r = await api('/api/admin/coupons');
    CouponState.list = r.list || [];
    renderCoupons();
  } catch (e) {
    box.innerHTML = '<div class="mail-empty">加载失败：' + esc(e.message || String(e)) + '</div>';
  }
}

function renderCoupons() {
  const box = document.getElementById('couponList');
  if (!box) return;
  if (!CouponState.list.length) {
    box.innerHTML = '<div class="mail-empty">还没有优惠券，点击右上角「新建优惠券」创建第一张。</div>';
    return;
  }
  // 模糊搜索:券码 / 名称 / 优惠金额都参与;状态过滤下拉
  const kw = CouponState.keyword.trim().toLowerCase();
  const rows = CouponState.list.filter(c => {
    if (CouponState.status && couponStatusRaw(c) !== CouponState.status) return false;
    if (!kw) return true;
    return [c.code, c.name, couponMoney(c)].some(v => String(v || '').toLowerCase().includes(kw));
  });
  if (!rows.length) {
    box.innerHTML = '<div class="mail-empty">没有符合搜索 / 过滤条件的优惠券</div>';
    return;
  }
  box.innerHTML = `<div class="table-wrap"><table class="table resizable-table coupon-table"><thead><tr>
    <th>券码</th><th>名称</th><th>优惠</th><th>已用 / 总量</th><th>有效期至</th><th>状态</th><th>操作</th>
  </tr></thead><tbody>${rows.map(c => {
    const code = String(c.code || '');
    return `<tr>
      <td class="mono"><span class="coupon-code" title="双击复制券码" ondblclick="copyCouponCode(this, '${esc(code)}')">${esc(code || '—')}</span>${code ? `<button class="copy-icon-btn" title="复制券码" aria-label="复制券码" onclick="copyCouponCode(this, '${esc(code)}')"><svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg></button>` : ''}</td>
      <td>${esc(c.name || '')}</td>
      <td>${esc(couponMoney(c))}${c.duration && c.duration !== 'once' ? ' / ' + esc(c.duration) : ''}</td>
      <td>${Number(c.timesRedeemed || 0)} / ${c.maxRedemptions == null ? '不限' : esc(String(c.maxRedemptions))}</td>
      <td class="mono">${esc(fmtCouponTime(c.redeemBy))}</td>
      <td>${couponStatus(c)}</td>
      <td>${String(c.status || '').toLowerCase() === 'active'
        ? `<button class="btn btn-danger btn-sm" onclick="deactivateCoupon('${esc(c.id)}', '${esc(c.code || c.name || '')}')">停用</button>`
        : '-'}</td>
    </tr>`;
  }).join('')}</tbody></table></div>`;
  if (typeof initResizableTable === 'function') initResizableTable(box.querySelector('table'));
}

function onCouponSearch(v) {
  CouponState.keyword = v || '';
  renderCoupons();
}
function onCouponStatusFilter(v) {
  CouponState.status = v || '';
  renderCoupons();
}

function openCouponModal() {
  const currency = (window.__pubPricing && window.__pubPricing.currency) || 'USD';
  showModal('新建优惠券', `
    <div class="form-group">
      <label class="form-label">名称（仅管理员可见）</label>
      <input type="text" id="cpName" class="form-control" placeholder="例如：19 美元测试券" maxlength="64">
    </div>
    <div class="form-group">
      <label class="form-label">券码 <span class="form-hint">留空由支付平台随机生成；用户结账时输入</span></label>
      <input type="text" id="cpCode" class="form-control" placeholder="例如：TEST19" maxlength="32" style="text-transform:uppercase">
    </div>
    <div class="grid-2">
      <div class="form-group">
        <label class="form-label">优惠类型</label>
        <select id="cpKind" class="form-control" onchange="couponKindChange()">
          <option value="fixed">固定金额抵扣</option>
          <option value="percent">百分比折扣</option>
        </select>
      </div>
      <div class="form-group" id="cpAmountGroup">
        <label class="form-label">抵扣金额（${esc(currency)}）</label>
        <input type="number" id="cpAmount" class="form-control" min="0.01" step="0.01" value="19">
      </div>
      <div class="form-group hidden" id="cpPercentGroup">
        <label class="form-label">折扣百分比（1–100）</label>
        <input type="number" id="cpPercent" class="form-control" min="1" max="100" value="20">
      </div>
    </div>
    <div class="grid-2">
      <div class="form-group">
        <label class="form-label">发放/使用数量 <span class="form-hint">0 或留空 = 不限</span></label>
        <input type="number" id="cpMax" class="form-control" min="0" step="1" value="1">
      </div>
      <div class="form-group">
        <label class="form-label">过期时间 <span class="form-hint">留空 = 永不过期</span></label>
        <input type="datetime-local" id="cpExp" class="form-control">
      </div>
    </div>
    <p class="form-hint">订阅订单默认只抵扣第一个账期；固定金额券仅对当前币种有效。</p>`,
    '<button class="btn btn-secondary" onclick="closeModal()">取消</button><button class="btn btn-primary" onclick="createCoupon()">创建</button>');
}

function couponKindChange() {
  const percent = document.getElementById('cpKind').value === 'percent';
  document.getElementById('cpAmountGroup').classList.toggle('hidden', percent);
  document.getElementById('cpPercentGroup').classList.toggle('hidden', !percent);
}

async function createCoupon() {
  const body = {
    name: document.getElementById('cpName').value.trim(),
    code: document.getElementById('cpCode').value.trim(),
    kind: document.getElementById('cpKind').value,
    amount: Number(document.getElementById('cpAmount').value),
    percent: Number(document.getElementById('cpPercent').value),
    max_redemptions: Number(document.getElementById('cpMax').value) || null,
    expires_at: document.getElementById('cpExp').value || null,
    duration: 'once',
  };
  try {
    const r = await api('/api/admin/coupons', { method: 'POST', body });
    toast('优惠券创建成功：' + (r.coupon?.code || body.code || '随机码'), 'success', 6000);
    closeModal();
    await loadCoupons();
  } catch (e) { toast(e.message || '创建失败', 'error', 5000); }
}

async function deactivateCoupon(id, code) {
  if (!confirmDialog) return;
  confirmDialog(`确认停用优惠券 ${code || id}？此操作不可恢复。`, async () => {
    try {
      await api('/api/admin/coupons/' + encodeURIComponent(id) + '/deactivate', { method: 'POST', body: {} });
      toast('已停用', 'success');
      await loadCoupons();
    } catch (e) { toast(e.message || '停用失败', 'error'); }
  });
}
