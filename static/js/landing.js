/* ============================================================
 * landing.js — 落地页(首页)
 *   · 已登录用户直接进控制台(不展示落地页)
 *   · 定价 / 套餐权益 / 站点名 全部来自 /api/public/config(管理员热配置)
 *   · Hero 内控制台示意按容器宽度等比缩放
 * ============================================================ */
(function () {
  // 已有会话 → 直接进控制台
  try {
    if (localStorage.getItem('mail_alias_token') && localStorage.getItem('mail_alias_user')) {
      location.replace('/mail');
      return;
    }
  } catch (e) { /* localStorage 不可用则照常展示 */ }

  var CHECK = '<svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.6"><path d="m2 6.5 2.5 2.5L10 3.5"/></svg>';
  function money(n, symbol) { n = Number(n); return (symbol || '$') + (Number.isFinite(n) ? (Number.isInteger(n) ? n : n.toFixed(2)) : '—'); }
  function qty(v, kind) {
    if (v === null || v === undefined || v === '') return '—';
    if (typeof v === 'boolean') return v ? '支持' : '不支持';
    if (typeof v === 'number') {
      if (v === 0) return kind === 'domain' ? '不可用' : '不限';
      return kind === 'ttl' ? (v >= 24 && v % 24 === 0 ? (v / 24) + ' 天' : v + ' 小时') : String(v);
    }
    return String(v);
  }
  var ROWS = [
    ['max_active_aliases', '同时生效的别名', '个'],
    ['max_mail_accounts', '托管主邮箱', '个'],
    ['max_domains', '托管域名', 'domain'],
    ['max_webhooks', 'Webhook 订阅', '个'],
    ['alias_ttl_hours', '别名有效期', 'ttl'],
  ];
  function feats(limits, extra) {
    return ROWS.map(function (r) {
      var v = limits ? limits[r[0]] : undefined;
      var unit = (r[2] === '个' || r[2] === 'domain') ? ' 个' : '';
      return '<li>' + CHECK + '<span>' + r[1] + ' <span class="v">' + qty(v, r[2]) + (qty(v, r[2]) !== '—' ? unit : '') + '</span></span></li>';
    }).join('') + '<li>' + CHECK + '<span>' + extra + '</span></li>';
  }

  function renderPricing(cfg) {
    var grid = document.getElementById('priceGrid');
    if (!grid) return;
    var p = (cfg && cfg.pricing) || {};
    var plans = (cfg && cfg.plans) || {};
    var ids = Object.keys(plans);
    var freeId = ids.filter(function (k) { return k !== 'pro'; })[0] || 'free';
    var proId = ids.indexOf('pro') >= 0 ? 'pro' : ids.filter(function (k) { return k !== freeId; })[0];
    var free = plans[freeId] || { label: '免费版' }, pro = plans[proId] || { label: '订阅版' };
    var sym = p.symbol || '$';
    var m = Number(p.monthly_price), y = Number(p.yearly_price);
    var save = (p.yearly_enabled && m > 0 && y > 0) ? Math.round((1 - y / (m * 12)) * 100) : 0;
    var alt = p.yearly_enabled ? ('或 ' + money(y, sym) + ' / 年' + (m > 0 ? '(折合 ' + sym + (y / 12).toFixed(1) + ' / 月)' : '')) : '仅开放月付';
    grid.innerHTML =
      '<div class="plan">' +
        '<div class="name"><span>' + esc(free.label) + '</span></div>' +
        '<div class="amt">' + money(0, sym) + '<small>永久免费</small></div><div class="alt">免费档无需付款信息</div>' +
        '<ul>' + feats(free, '使用「公开免费」的邮箱与域名') + '</ul>' +
        '<a class="btn btn-ghost" href="/login?mode=register">免费开始</a>' +
      '</div>' +
      '<div class="plan pro">' +
        '<div class="name"><span>' + esc(pro.label) + '</span>' + (save > 0 ? '<span class="save">年付省 ' + save + '%</span>' : '') + '</div>' +
        '<div class="amt">' + money(m, sym) + '<small>/ 月</small></div><div class="alt">' + esc(alt) + '</div>' +
        '<ul>' + feats(pro, '托管域名可自选是否公开<br>使用「仅订阅用户」的邮箱与域名') + '</ul>' +
        '<a class="btn btn-acc" href="/login?mode=register">升级到 ' + esc(pro.label) + '</a>' +
        '<div class="spec">支付由 Waffo 提供 · 到期不自动扣款,续费从当前有效期顺延</div>' +
      '</div>';
  }

  function esc(s) {
    return String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  // 公共配置: 站点名 / 口号 / 定价 / 收信入口主机名(公开配置不暴露 smtp 主机名时保留占位)
  fetch('api/public/config').then(function (r) { return r.json(); }).then(function (j) {
    var cfg = j && j.data;
    if (!cfg) return;
    if (cfg.site && cfg.site.name) {
      var t = document.title.replace(/^[^·]*/, cfg.site.name);
      document.querySelectorAll('[data-site-name]').forEach(function (el) { el.textContent = cfg.site.name; });
      document.title = t;
    }
    if (cfg.site && cfg.site.tagline) {
      var lead = document.querySelector('.hero p.lead');
      if (lead && lead.hasAttribute('data-site-tagline')) lead.textContent = cfg.site.tagline;
    }
    renderPricing(cfg);
  }).catch(function () {
    // 配置接口不可用时仍给出默认定价卡的提示,而不是留空
    var grid = document.getElementById('priceGrid');
    if (grid) grid.innerHTML = '<div class="plan"><div class="alt">定价暂时无法加载,请稍后刷新。</div></div>';
  });

  // Hero 控制台示意等比缩放
  var inner = document.querySelector('.shot-inner');
  function fit() {
    if (!inner) return;
    var w = inner.parentElement.clientWidth || 1120;
    inner.style.setProperty('--sc', String(w / 1120));
    inner.parentElement.style.height = Math.round((inner.firstElementChild ? inner.firstElementChild.getBoundingClientRect().height : 600)) + 'px';
  }
  fit(); window.addEventListener('resize', fit); setTimeout(fit, 300);
})();
