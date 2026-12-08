/* ============================================================
 * pricing.js — v3 订阅与账单页
 *   · 当前套餐 + 权益一览(服务端 /api/billing)
 *   · 免费 / 订阅版对比卡(权益数值来自 /api/public/config plans,管理员热配置)
 *   · 月付 / 年付 → /api/billing/checkout 跳转 Waffo 托管结账页
 *   · 历史订单表;/pricing?upgraded=1 为支付成功回跳
 * ============================================================ */

function fmtMoney(amount, symbol) {
  const n = Number(amount);
  return (symbol || '$') + (Number.isFinite(n) ? (Number.isInteger(n) ? n : n.toFixed(2)) : '-');
}
function fmtQty(v, unit) {
  if (v === null || v === undefined) return '—';
  if (typeof v === 'boolean') return v ? '支持' : '不支持';
  if (typeof v === 'number') {
    if (v === 0) return unit === 'domain' ? '不可用' : '不限';
    return v + (unit ? ' ' + unit : '');
  }
  return String(v);
}
function fmtTtlMs(ms) {
  const h = Number(ms) / 3600000;
  if (!Number.isFinite(h) || h <= 0) return '—';
  return h >= 24 && h % 24 === 0 ? (h / 24) + ' 天' : (h % 1 === 0 ? h : h.toFixed(1)) + ' 小时';
}

async function initPricingPage() {
  if (/[?&]upgraded=1/.test(location.search)) {
    const b = document.getElementById('upgradedBanner');
    if (b) b.classList.remove('hidden');
    // 去掉 query,避免刷新时反复提示
    history.replaceState({ tab: 'pricing' }, '', '/pricing');
  }
  let data, pub;
  try { data = await api('/api/billing'); }
  catch (err) {
    const rows = document.getElementById('billingPlanRows');
    if (rows) rows.innerHTML = `<li class="info-row"><span class="info-value">${esc(err.message)}</span></li>`;
    return;
  }
  try { pub = (await api('/api/public/config')); } catch (e) { pub = null; }
  renderCurrentPlan(data);
  renderPlanCards(data, pub);
  renderOrders(data.orders || []);
  // 支付回跳后给 Webhook 一点处理时间再刷新一次状态
  if (document.getElementById('upgradedBanner') && !document.getElementById('upgradedBanner').classList.contains('hidden')) {
    setTimeout(() => initPricingPage(), 6000);
  }
}

function renderCurrentPlan(data) {
  const p = data.plan || {};
  const u = State.user || {};
  const badge = document.getElementById('billingPlanBadge');
  const label = p.plan_label || (p.plan === 'pro' ? 'Pro' : '免费版');
  if (badge) {
    if (u.is_admin) badge.innerHTML = `<span class="badge badge-primary">${esc(label)}</span> <span class="text-light" style="font-size:12px">管理员</span>`;
    else if (p.plan === 'pro') badge.innerHTML = p.plan_active ? `<span class="badge badge-primary">${esc(label)}</span>` : '<span class="badge badge-gray">订阅已过期</span>';
    else badge.innerHTML = `<span class="badge badge-gray">${esc(label)}</span>`;
  }
  const exp = u.is_admin ? '长期有效(管理员)'
    : (p.plan === 'pro' ? (p.plan_expires_at ? fmtTime(p.plan_expires_at) : '长期有效') : '—');
  const row = (k, v, mono) => `<li class="info-row"><span class="info-label">${esc(k)}</span><span class="info-value${mono ? ' mono' : ''}">${v}</span></li>`;
  const box = document.getElementById('billingPlanRows');
  if (!box) return;
  box.innerHTML = [
    row('套餐', esc(label)),
    row('状态', u.is_admin ? '生效中' : (p.plan === 'pro' ? (p.plan_active ? '生效中' : '<span class="text-danger">已过期,当前按免费版权益计</span>') : '免费使用中')),
    row('到期时间', esc(exp), true),
    row('同时生效的别名', esc(fmtQty(p.max, '个'))),
    row('别名有效期', esc(fmtTtlMs(p.ttl_ms)) + (p.alias_renewable ? ' · 可续期' : ' · 不可续期')),
    row('托管邮箱', esc(fmtQty(p.max_mail_accounts, '个'))),
    row('托管域名', esc(fmtQty(p.max_domains, 'domain'))),
    row('Webhook 订阅', esc(fmtQty(p.max_webhooks, '个'))),
    row('仅订阅用户资源', p.plan === 'pro' && (p.plan_active || u.is_admin) ? '可使用' : '不可使用'),
  ].join('');
}

// 对比卡: 左免费 / 右订阅版。权益行从 plans.<id>.* 的字段里挑出有意义的项
const PLAN_FEATURE_ROWS = [
  ['max_active_aliases', '同时生效的别名', '个'],
  ['alias_ttl_hours', '别名有效期', 'ttl'],
  ['alias_renewable', '别名续期', 'bool'],
  ['max_mail_accounts', '托管邮箱', '个'],
  ['max_domains', '托管域名', 'domain'],
  ['max_webhooks', 'Webhook 订阅', '个'],
];
function planFeatureCells(limits) {
  return PLAN_FEATURE_ROWS.map(([key, , kind]) => {
    const v = limits ? limits[key] : undefined;
    let text;
    if (kind === 'ttl') {
      const h = Number(v);
      text = !Number.isFinite(h) || h <= 0 ? '—' : (h >= 24 && h % 24 === 0 ? (h / 24) + ' 天' : h + ' 小时');
    } else if (kind === 'bool') text = v ? '支持' : '不支持';
    else text = fmtQty(v, kind);
    return `<li><svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.6"><path d="m2 6.5 2.5 2.5L10 3.5"/></svg><span>${esc(text)}</span></li>`;
  }).join('');
}

function renderPlanCards(data, pub) {
  const box = document.getElementById('pricingPlans');
  if (!box) return;
  const pricing = data.pricing || {};
  const pubPricing = (pub && pub.pricing) || pricing;
  window.__pubPricing = pubPricing;
  const symbol = pubPricing.symbol || '$';
  const plans = (pub && pub.plans) || {};
  const ids = Object.keys(plans);
  const freeId = ids.find(k => k !== 'pro') || 'free';
  const proId = ids.find(k => k === 'pro') || ids.find(k => k !== freeId) || 'pro';
  const free = plans[freeId] || {};
  const pro = plans[proId] || {};
  const cur = data.plan || {};
  const u = State.user || {};
  const monthly = Number(pubPricing.monthly_price), yearly = Number(pubPricing.yearly_price);
  const pm = document.getElementById('priceMonthly');
  const py = document.getElementById('priceYearly');
  if (pm) pm.textContent = fmtMoney(monthly, symbol) + ' / 月';
  if (py) py.textContent = pubPricing.yearly_enabled ? fmtMoney(yearly, symbol) + ' / 年' : '未开放';
  // 已验证的优惠券直接反映到卡片价格上,让用户一眼看到实付金额
  const cp = window.__couponResult && window.__couponResult.valid ? window.__couponResult : null;
  const apply = v => {
    if (!cp) return { price: v, old: null };
    if (cp.kind === 'fixed') return { price: Math.max(0, v - Number(cp.amount)), old: v };
    return { price: Math.round(v * (100 - Number(cp.percent)) / 100 * 100) / 100, old: v };
  };
  const m = apply(monthly), y = apply(yearly);
  const priceHTML = (r, unit) => r.old !== null && r.old !== r.price
    ? `${fmtMoney(r.price, symbol)}<small>${esc(unit)} · <s>${fmtMoney(r.old, symbol)}</s></small>`
    : `${fmtMoney(r.price, symbol)}<small>${esc(unit)}</small>`;

  const ready = !!(data.payment && data.payment.ready);
  const canBuy = ready && !u.is_admin;
  const isProActive = cur.plan === 'pro' && cur.plan_active;
  const buyBtn = (period, text, primary) => {
    const disabled = !canBuy || (period === 'year' && !pubPricing.yearly_enabled);
    const cls = primary ? 'btn btn-primary' : 'btn btn-secondary';
    return `<button class="${cls}" style="width:100%" ${disabled ? 'disabled' : ''} onclick="startCheckout('${period}')">${esc(text)}</button>`;
  };
  const monthlyEq = pubPricing.yearly_enabled && Number(monthly) > 0 ? Math.round((1 - Number(yearly) / (Number(monthly) * 12)) * 100) : 0;
  const yearNote = pubPricing.yearly_enabled && Number(yearly) > 0 ? `或 ${fmtMoney(yearly, symbol)} / 年${Number(monthly) > 0 ? `(折合 ${symbol}${(Number(yearly) / 12).toFixed(1)} / 月)` : ''}` : '';

  box.innerHTML = `
    <div class="price-card">
      <div class="price-head"><div class="price-name">${esc(free.label || '免费版')}</div>${cur.plan !== 'pro' ? '<span class="badge badge-primary">当前</span>' : ''}</div>
      <div class="price-amt">${fmtMoney(0, symbol)}<small>永久免费</small></div>
      <ul class="price-feats">${planFeatureCells(free)}</ul>
      <div class="price-extra">使用「公开免费」的邮箱与域名</div>
      <div class="price-foot"><span class="form-hint">${cur.plan !== 'pro' ? '你正在使用此套餐' : '订阅到期后自动回到此套餐'}</span></div>
    </div>
    <div class="price-card pro">
      <div class="price-head"><div class="price-name">${esc(pro.label || '订阅版')}</div>${monthlyEq > 0 ? `<span class="price-save">年付省 ${monthlyEq}%</span>` : ''}${cur.plan === 'pro' ? '<span class="badge badge-primary">当前</span>' : ''}</div>
      <div class="price-amt">${priceHTML(m, '/ 月')}</div>
      <div class="price-alt">${y.old !== null && y.old !== y.price ? `年付 ${fmtMoney(y.price, symbol)} / 年 · <s>${fmtMoney(y.old, symbol)}</s>` : esc(yearNote)}</div>
      <ul class="price-feats">${planFeatureCells(pro)}</ul>
      <div class="price-extra">使用「仅订阅用户」的邮箱与域名</div>
      <div class="coupon-zone">
        <div class="coupon-row">
          <div class="float-field">
            <input type="text" id="couponCode" class="form-control mono" placeholder=" " autocomplete="off"
                   value="${esc(cp ? cp.code : '')}" oninput="clearCouponResult()" onkeydown="if(event.key==='Enter')validateCouponCode()">
            <label for="couponCode">优惠券码（选填）</label>
          </div>
          <button class="btn btn-sm" onclick="validateCouponCode()">验证</button>
        </div>
        <div id="couponHint" class="coupon-hint"></div>
      </div>
      <div class="price-buy">
        ${buyBtn('month', isProActive ? '续费 1 个月' : '按月订阅')}
        ${pubPricing.yearly_enabled ? buyBtn('year', isProActive ? '续费 1 年' : '按年订阅', true) : ''}
      </div>
      <div class="price-spec">${ready ? '支付由 Waffo 提供 · 到期前再次购买即可顺延' : (u.is_admin ? '请先在「系统设置 → 支付设置」完成配置并同步产品' : '站长尚未开通在线支付')}</div>
    </div>`;

  const note = document.getElementById('paymentNote');
  if (note) {
    const test = ready && data.payment && data.payment.env === 'test';
    note.innerHTML = test
      ? '<span class="badge badge-warning">支付处于测试模式</span> 测试模式下不会产生真实扣款,权益照常生效。'
      : '订阅到期后不自动扣款,权益回到免费版;再次购买时从「当前有效期」与「现在」中较晚者顺延,不会损失剩余天数。';
  }

  renderCouponHint();
}


/* ============ 订阅卡内的优惠券验证(提交后即时改价) ============ */
function couponCodeValue() {
  const el = document.getElementById('couponCode');
  return el ? el.value.trim() : '';
}
function clearCouponResult() {
  window.__couponResult = null;
  const hint = document.getElementById('couponHint');
  if (hint) { hint.className = 'coupon-hint'; hint.textContent = ''; }
}
function renderCouponHint() {
  const hint = document.getElementById('couponHint');
  if (!hint) return;
  const cp = window.__couponResult;
  if (!cp) {
    hint.className = 'coupon-hint';
    hint.textContent = '';
    return;
  }
  if (cp.valid) {
    const desc = cp.kind === 'fixed'
      ? '立减 ' + fmtMoney(cp.amount, (window.__pubPricing || {}).symbol || '$')
      : '享 ' + cp.percent + '% 折扣';
    hint.className = 'coupon-hint ok';
    hint.textContent = '✓ 优惠券 ' + cp.code + ' 可用：' + desc + '，上方价格已更新。';
  } else {
    hint.className = 'coupon-hint error';
    hint.textContent = '✕ ' + (cp.reason || '优惠券不可用');
  }
}
async function validateCouponCode() {
  const code = couponCodeValue();
  const hint = document.getElementById('couponHint');
  if (hint) { hint.className = 'coupon-hint'; hint.textContent = '正在验证…'; }
  try {
    const r = await api('/api/coupons/validate', { method: 'POST', body: { code } });
    window.__couponResult = r;
    // 重绘卡片以应用新价格;renderPlanCards 会重新填回券码和验证结果
    const data = await api('/api/billing');
    let pub = null;
    try { pub = await api('/api/public/config'); } catch (e) { /* 用上次配置 */ }
    renderPlanCards(data, pub || { pricing: window.__pubPricing });
    if (!r.valid) {
      const h = document.getElementById('couponHint');
      if (h) { h.className = 'coupon-hint error'; h.textContent = '✕ ' + (r.reason || '优惠券不可用'); }
    }
  } catch (err) {
    window.__couponResult = null;
    const h = document.getElementById('couponHint');
    if (h) { h.className = 'coupon-hint error'; h.textContent = '✕ ' + err.message; }
  }
}

async function startCheckout(period) {
  const btns = document.querySelectorAll('#pricingPlans button[onclick^="startCheckout"]');
  btns.forEach(b => { b.disabled = true; });
  try {
    const codeEl = document.getElementById('couponCode');
    const body = { period };
    if (codeEl && codeEl.value.trim()) body.promotion_code = codeEl.value.trim();
    const r = await api('/api/billing/checkout', { method: 'POST', body });
    if (!r || !r.url) throw new Error('支付接口未返回结账地址');
    toast('正在跳转到支付页面…', 'info');
    location.href = r.url;
  } catch (err) {
    toast(err.message, 'error', 6000);
    btns.forEach(b => { b.disabled = false; });
  }
}

const ORDER_STATUS = {
  created: ['待支付', 'badge-warning'],
  paid: ['已支付', 'badge-success'],
  expired: ['已过期', 'badge-gray'],
  canceled: ['已取消', 'badge-gray'],
  past_due: ['付款逾期', 'badge-warning'],
  refunded: ['已退款', 'badge-danger'],
  failed: ['失败', 'badge-danger'],
};
function renderOrders(list) {
  const box = document.getElementById('billingOrders');
  if (!box) return;
  if (!list.length) { box.innerHTML = '<div class="mail-empty">还没有订单</div>'; return; }
  box.innerHTML = `<div class="table-wrap"><table class="table resizable-table">
    <thead><tr><th>订单号</th><th>类型</th><th>金额</th><th>状态</th><th>创建日期</th><th>支付日期</th><th>支付截止</th><th>操作</th></tr></thead>
    <tbody>${list.map(o => {
      // 待支付但会话已过期 → 显示「已过期」,但仍保留「继续支付」(重新生成链接)
      const isExpired = o.status === 'created' && o.expired === true;
      const st = isExpired ? ['已过期', 'badge-gray'] : (ORDER_STATUS[o.status] || [o.status || '-', 'badge-gray']);
      const canPay = o.status === 'created';
      return `<tr>
        <td class="mono" style="font-size:12px">${esc(o.id)}</td>
        <td>${o.period === 'year' ? '年付' : '月付'}</td>
        <td class="mono">${o.amount ? fmtMoney(o.amount, '') + ' ' + esc(o.currency || '') : '—'}</td>
        <td><span class="badge ${st[1]}">${esc(st[0])}</span></td>
        <td class="mono">${fmtDate(o.created_at)}</td>
        <td class="mono">${o.paid_at ? fmtDate(o.paid_at) : '—'}</td>
        <td class="mono">${o.pay_deadline ? fmtDate(o.pay_deadline) : '—'}</td>
        <td>${canPay ? `<button class="btn btn-sm btn-primary" id="repay-${esc(o.id)}" onclick="repayOrder('${esc(o.id)}')">继续支付</button>` : '—'}</td>
      </tr>`;
    }).join('')}</tbody>
  </table></div>`;
  if (typeof initResizableTable === 'function') initResizableTable(box.querySelector('table'));
}

// 待支付订单续付:重新生成结账链接(旧链接 24h 过期),成功后跳转
async function repayOrder(id) {
  const btn = document.getElementById('repay-' + id);
  if (btn) { btn.disabled = true; btn.textContent = '生成中…'; }
  try {
    const r = await api('/api/billing/orders/' + encodeURIComponent(id) + '/repay', { method: 'POST', body: {} });
    if (!r || !r.url) throw new Error('未返回结账地址');
    toast('正在跳转到支付页面…', 'info');
    location.href = r.url;
  } catch (err) {
    toast(err.message, 'error', 6000);
    if (btn) { btn.disabled = false; btn.textContent = '继续支付'; }
  }
}
