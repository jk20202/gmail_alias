/* ============================================================
 * logs.js — 管理员: 操作日志(用户 / 管理员 / 系统)
 * ============================================================ */
let logRows = [];

async function initLogsPage() {
  await loadLogs(1);
}

async function loadLogs(page) {
  page = Math.max(1, parseInt(page, 10) || 1);
  const box = document.getElementById('logsBox');
  if (!box) return;
  box.innerHTML = '<div class="loading"><span class="spinner"></span> 加载中...</div>';
  try {
    const data = await api('/api/admin/logs?page=' + page);
    logRows = (data && data.logs) || [];
    const total = (data && data.total) || 0;
    const totalPages = (data && data.total_pages) || 1;
    const currentPage = (data && data.page) || page;
    State.logPage = currentPage;
    State.logTotalPages = totalPages;
    const sel = document.getElementById('logAction');
    if (sel) {
      const current = sel.value;
      const actions = Array.from(new Set(logRows.map(l => l.action).filter(Boolean))).sort();
      sel.innerHTML = '<option value="">全部动作</option>' + actions.map(a => `<option value="${esc(a)}" ${a === current ? 'selected' : ''}>${esc(a)}</option>`).join('');
    }
    renderLogRows();
    if (!logRows.length) {
      box.innerHTML = '<div class="mail-empty">暂无日志</div>' + logPager(currentPage, totalPages, total);
      return;
    }
    box.insertAdjacentHTML('beforeend', logPager(currentPage, totalPages, total));
  } catch (err) {
    box.innerHTML = `<div class="mail-empty">${esc(err.message)} <button class="btn btn-sm" onclick="loadLogs(1)">重试</button></div>`;
  }
}

function logPager(currentPage, totalPages, total) {
  return `<div class="pagination">
    <button class="btn btn-sm" onclick="loadLogs(1)">首页</button>
    <button class="btn btn-sm" onclick="loadLogs(${currentPage - 1})" ${currentPage <= 1 ? 'disabled' : ''}>上一页</button>
    <span class="page-info">第 ${currentPage} / ${totalPages} 页 (共 ${total} 条)</span>
    <button class="btn btn-sm" onclick="loadLogs(${currentPage + 1})" ${currentPage >= totalPages ? 'disabled' : ''}>下一页</button>
    <input type="number" min="1" max="${totalPages}" value="${currentPage}" id="logPageInput">
    <button class="btn btn-sm" onclick="jumpLogPage()">跳转</button>
  </div>`;
}

function renderLogRows() {
  const box = document.getElementById('logsBox');
  if (!box || !logRows.length) return;
  const kw = (document.getElementById('logKeyword')?.value || '').trim().toLowerCase();
  const action = document.getElementById('logAction')?.value || '';
  const rows = logRows.filter(l =>
    (!action || l.action === action) &&
    (!kw || [l.username, l.action, l.target, l.detail].some(v => String(v || '').toLowerCase().includes(kw)))
  );
  const table = `<table class="table">
    <thead><tr><th>时间</th><th>操作者</th><th>目标</th><th>动作</th><th>详情</th></tr></thead>
    <tbody>${rows.length ? rows.map(l => `
      <tr>
        <td class="mono" style="font-size:11px">${fmtTime(l.created_at)}</td>
        <td>${esc(l.username || '系统')}</td>
        <td class="mono" style="font-size:11px">${esc(l.target || '-')}</td>
        <td><span class="badge badge-gray">${esc(l.action)}</span></td>
        <td>${esc(l.detail || '-')}</td>
      </tr>`).join('') : '<tr><td colspan="5" class="text-light">当前页无匹配记录</td></tr>'}</tbody>
  </table>`;
  const pager = box.querySelector('.pagination');
  box.innerHTML = table;
  if (pager) box.appendChild(pager);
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
