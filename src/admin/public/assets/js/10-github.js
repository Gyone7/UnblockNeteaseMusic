// 管理台脚本 10：在线音源（GitHub 自动检索、扫描、批量拉取）。
// ---- 在线音源（GitHub 自动检索） ----
// 音质中文名与排序档位由后端 /api/state 的 qualityMeta 统一下发（单一来源），
// 前端不再各自硬编码一份，避免与 provider/lx/quality.js 的 QUALITY_RANK 漂移。
const qualityMeta = () => (state && state.qualityMeta) || { rank: {}, label: {}, order: [] };
const qualityRank = q => {
  const value = String(q || '');
  if (!value) return 999;
  const rank = qualityMeta().rank[value];
  return rank === undefined ? 900 : rank;
};

let ghaData = null;
let ghaTimer = null;
let ghaSelected = new Set();

const ghaPhaseLabel = {
  discover: '检索仓库',
  analyze: '分析仓库',
  refresh: '检查更新',
  test: '并发测试音源',
  done: '完成',
  error: '出错',
};

function ghaStopPoll() {
  if (ghaTimer) clearInterval(ghaTimer);
  ghaTimer = null;
}

function ghaStatus(text, isErr, id) {
  const el = $(id || 'ghaRepoStatus');
  if (!el) return;
  el.textContent = text;
  el.classList.toggle('err', Boolean(isErr));
}

function ghaFillForm(settings) {
  if (!settings) return;
  $('ghaEnabled').checked = Boolean(settings.enabled);
  $('ghaTimes').value = (settings.times || []).join(', ');
  $('ghaConcurrency').value = settings.concurrency || 4;
  $('ghaRepoLimit').value = settings.repoLimit || 10;
  $('ghaScriptLimit').value = settings.scriptLimit || 6;
  $('ghaRefreshTracked').checked = settings.refreshTracked !== false;
}

function ghaRenderStateLine(settings, nextRunAt) {
  const line = $('ghaStateLine');
  if (!line) return;
  const times = (settings && settings.times) || [];
  if (settings && settings.enabled) {
    line.textContent = `定时已开启：每天 ${times.join(' / ')}${nextRunAt ? `，下次 ${fmtTime(nextRunAt)}` : ''}。到点会自动检索、分析、测试并导入可用音源。`;
    line.classList.remove('err');
  }
  else {
    line.textContent = '定时已关闭，只能手动点“立即检索”。';
  }
}

function ghaRenderProgress(p) {
  const wrap = $('ghaProgress');
  if (!wrap) return;
  if (!p || (!p.running && !p.finishedAt)) {
    wrap.hidden = true;
    return;
  }
  wrap.hidden = false;
  const phase = ghaPhaseLabel[p.phase] || (p.running ? '运行中' : '完成');
  const total = Number(p.total) || 0;
  const index = Number(p.index) || 0;
  const percent = !p.running && p.phase === 'done' ? 100 : (total ? Math.min(100, Math.round(index / total * 100)) : 12);
  $('ghaBarFill').style.width = percent + '%';
  $('ghaBarFill').classList.toggle('done', !p.running);
  const c = p.counters || {};
  const bits = [];
  if (c.imported) bits.push(`通过并导入 ${c.imported}`);
  if (c.rejected) bits.push(`未通过 ${c.rejected}`);
  if (c.updated) bits.push(`更新 ${c.updated}`);
  if (c.failed) bits.push(`失败 ${c.failed}`);
  const detail = bits.length ? `｜${bits.join(' · ')}` : '';
  $('ghaProgressText').textContent = `${phase}${total ? ` ${index}/${total}` : ''}${p.current ? ` · ${p.current}` : ''}${detail}`;
  $('ghaStopBtn').hidden = !p.running;
  $('ghaScanBtn').disabled = Boolean(p.running);
  ghaRenderImported(p);
}

function ghaRenderImported(p) {
  const box = $('ghaImported');
  if (!box) return;
  const imported = (p && p.imported) || [];
  const rejected = (p && p.rejected) || [];
  if (!imported.length && !rejected.length) { box.innerHTML = ''; return; }
  const importedHtml = imported.length ? `<div class="gha-imported-title">本轮通过并导入</div>` + imported.slice().reverse().map(item => `
    <div class="gha-imported-item on">
      <span class="badge on">已通过</span>
      <span class="gha-imported-name">${esc(item.name)}</span>
      <span class="gha-imported-repo">${esc(item.repo || '')}</span>
      <span class="gha-imported-facts">${item.passed || 0}/${item.total || 0}${item.degraded ? ` · 降级 ${item.degraded}` : ''}</span>
    </div>`).join('') : '';
  const rejectedHtml = rejected.length ? `<div class="gha-imported-title">本轮未通过（未导入）</div>` + rejected.slice().reverse().map(item => `
    <div class="gha-imported-item off">
      <span class="badge bad">未通过</span>
      <span class="gha-imported-name">${esc(item.name)}</span>
      <span class="gha-imported-repo">${esc(item.repo || '')}</span>
      <span class="gha-imported-facts">${esc(item.error || `${item.passed || 0}/${item.total || 0}`)}</span>
    </div>`).join('') : '';
  box.innerHTML = importedHtml + rejectedHtml;
}

function ghaSyncButtons() {
  const count = ghaSelected.size;
  const rows = (ghaData && ghaData.repos) || [];
  const refreshBtn = $('ghaRefreshBtn');
  const removeBtn = $('ghaRemoveBtn');
  const selectAllBtn = $('ghaSelectAllBtn');
  const busy = Boolean(ghaData && ghaData.progress && ghaData.progress.running);
  if (refreshBtn) {
    refreshBtn.disabled = !count || busy;
    refreshBtn.title = count ? `重新拉取选中的 ${count} 个仓库` : '先勾选要重新拉取的仓库记录';
    refreshBtn.textContent = count ? `批量重新拉取（${count}）` : '批量重新拉取';
  }
  if (removeBtn) {
    removeBtn.disabled = !count;
    removeBtn.title = count ? `删除选中的 ${count} 条仓库记录` : '先勾选要删除的仓库记录';
    removeBtn.textContent = count ? `删除选中（${count}）` : '删除选中';
  }
  if (selectAllBtn) {
    const allSelected = rows.length > 0 && rows.every(item => ghaSelected.has(item.fullName));
    selectAllBtn.textContent = allSelected ? '取消全选' : '全选';
    selectAllBtn.disabled = !rows.length;
  }
}

function ghaRenderRepos() {
  const wrap = $('ghaRepos');
  if (!wrap) return;
  const rows = (ghaData && ghaData.repos) || [];
  if (!rows.length) {
    wrap.innerHTML = emptyStateHtml('还没有记录任何仓库', '点上面的「立即检索」，系统会把找到的仓库自动记录下来。');
    ghaStatus('共 0 个仓库。');
    ghaSyncButtons();
    return;
  }
  wrap.innerHTML = `<div class="table-wrap" tabindex="0" role="region" aria-label="已记录仓库，可滚动">
    <table class="res gha-table">
      <thead><tr>
        <th class="gha-check"><input type="checkbox" id="ghaAllBox" aria-label="全选仓库" /></th>
        <th>仓库</th>
        <th>脚本</th>
        <th>已导入</th>
        <th>最后检索</th>
        <th>最后更新</th>
        <th class="gha-actions">操作</th>
      </tr></thead>
      <tbody>${rows.map(item => `
        <tr>
          <td class="gha-check"><input type="checkbox" data-gha-repo="${esc(item.fullName)}" ${ghaSelected.has(item.fullName) ? 'checked' : ''} aria-label="选择 ${esc(item.fullName)}" /></td>
          <td>
            <a href="${esc(safeHttpUrl(item.htmlUrl) || '#')}" target="_blank" rel="noopener">${esc(item.fullName)}</a>
            <div class="gha-repo-sub">★ ${item.stars || 0}${item.description ? ` · ${esc(String(item.description).slice(0, 60))}` : ''}</div>
          </td>
          <td>${item.usableScripts || 0}/${item.scripts || 0}</td>
          <td>${item.originCount || 0}</td>
          <td>${fmtTime(item.lastScanAt)}</td>
          <td>${fmtTime(item.lastRefreshAt || item.lastPullAt)}</td>
          <td class="gha-actions">
            <button class="btn ghost small" data-gha-refresh="${esc(item.fullName)}">重新拉取</button>
            <button class="btn danger small" data-gha-remove="${esc(item.fullName)}">删除</button>
          </td>
        </tr>`).join('')}</tbody>
    </table></div>`;
  const all = $('ghaAllBox');
  if (all) {
    all.checked = rows.length > 0 && rows.every(item => ghaSelected.has(item.fullName));
    all.onchange = () => {
      ghaSelected = all.checked ? new Set(rows.map(item => item.fullName)) : new Set();
      ghaRenderRepos();
    };
  }
  wrap.querySelectorAll('input[data-gha-repo]').forEach(box => {
    box.onchange = () => {
      const name = box.getAttribute('data-gha-repo');
      if (box.checked) ghaSelected.add(name);
      else ghaSelected.delete(name);
      const allBox = $('ghaAllBox');
      if (allBox) allBox.checked = rows.every(item => ghaSelected.has(item.fullName));
      ghaSyncButtons();
    };
  });
  wrap.querySelectorAll('button[data-gha-refresh]').forEach(btn => {
    btn.onclick = () => ghaRefresh([btn.getAttribute('data-gha-refresh')]);
  });
  wrap.querySelectorAll('button[data-gha-remove]').forEach(btn => {
    btn.onclick = () => ghaRemove([btn.getAttribute('data-gha-remove')]);
  });
  const usable = rows.reduce((sum, item) => sum + (item.originCount || 0), 0);
  ghaStatus(`共 ${rows.length} 个仓库，已导入 ${usable} 个音源。`);
  ghaSyncButtons();
}

async function ghaLoad() {
  try {
    const data = await api('/api/github/auto/state');
    ghaData = data;
    ghaFillForm(data.settings);
    ghaRenderStateLine(data.settings, data.nextRunAt);
    ghaRenderRepos();
    ghaRenderProgress(data.progress);
    if (data.progress && data.progress.running) ghaStartPoll();
  } catch (e) {
    ghaStatus('读取状态失败：' + e.message, true, 'ghaStateLine');
  }
}

function ghaStartPoll() {
  if (ghaTimer) return;
  ghaTimer = setInterval(async () => {
    let data;
    try { data = await api('/api/github/auto/state'); }
    catch (e) { return; }
    ghaData = data;
    ghaRenderProgress(data.progress);
    if (!data.progress.running) {
      ghaStopPoll();
      ghaRenderRepos();
      ghaRenderStateLine(data.settings, data.nextRunAt);
      const c = (data.progress.counters || {});
      toast(`检索完成：通过并导入 ${c.imported || 0}，未通过 ${c.rejected || 0}，失败 ${c.failed || 0}`);
    }
  }, 2500);
}

async function ghaSave() {
  const times = $('ghaTimes').value.split(/[,，\s]+/).map(v => v.trim()).filter(Boolean);
  if (!times.length) { toast('请至少填写一个检索时间（HH:MM，例如 03:00）', true); return; }
  const bad = times.find(v => {
    const match = /^(\d{1,2}):(\d{2})$/.exec(v);
    return !match || Number(match[1]) > 23 || Number(match[2]) > 59;
  });
  if (bad) { toast(`时间格式不对：${bad}（用 HH:MM，00:00–23:59，例如 03:00）`, true); return; }
  $('ghaSaveBtn').disabled = true;
  try {
    const data = await api('/api/github/auto/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        enabled: $('ghaEnabled').checked,
        times,
        concurrency: Number($('ghaConcurrency').value),
        repoLimit: Number($('ghaRepoLimit').value),
        scriptLimit: Number($('ghaScriptLimit').value),
        refreshTracked: $('ghaRefreshTracked').checked,
      }),
    });
    ghaFillForm(data.settings);
    ghaRenderStateLine(data.settings, data.nextRunAt);
    toast('设置已保存');
  } catch (e) { toast(e.message, true); }
  finally { $('ghaSaveBtn').disabled = false; }
}

async function ghaScan() {
  $('ghaScanBtn').disabled = true;
  ghaStatus('已开始检索，后台执行中…', false, 'ghaStateLine');
  try {
    await api('/api/github/auto/scan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    ghaStartPoll();
  } catch (e) {
    $('ghaScanBtn').disabled = false;
    toast(e.message, true);
  }
}

async function ghaRefresh(repos) {
  const list = repos || Array.from(ghaSelected);
  if (!list.length) { toast('先勾选仓库', true); return; }
  if (!await confirmDialog(`重新拉取 ${list.length} 个仓库？`, { title: '批量重新拉取', message: '会检查已跟踪脚本的更新，并导入仓库里新出现的可用音源。', okText: '开始拉取' })) return;
  try {
    await api('/api/github/auto/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repos: list }),
    });
    ghaStatus(`正在重新拉取 ${list.length} 个仓库…`);
    ghaStartPoll();
  } catch (e) { toast(e.message, true); }
}

async function ghaRemove(repos) {
  const list = repos || Array.from(ghaSelected);
  if (!list.length) { toast('先勾选仓库', true); return; }
  if (!await confirmDialog(`删除 ${list.length} 条仓库记录？`, { title: '移除仓库记录', message: '只删记录，不删除已经导入的音源。', danger: true, okText: '移除' })) return;
  try {
    const data = await api('/api/github/auto/remove', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repos: list }),
    });
    list.forEach(name => ghaSelected.delete(name));
    toast(`已删除 ${data.removed} 条记录`);
    await ghaLoad();
  } catch (e) { toast(e.message, true); }
}

$('ghaSaveBtn').onclick = ghaSave;
$('ghaScanBtn').onclick = ghaScan;
$('ghaStopBtn').onclick = async () => {
  try {
    const data = await api('/api/github/auto/stop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    toast(data.message || '已请求停止');
  } catch (e) { toast(e.message, true); }
};
$('ghaSelectAllBtn').onclick = () => {
  const rows = (ghaData && ghaData.repos) || [];
  const allSelected = rows.length > 0 && rows.every(item => ghaSelected.has(item.fullName));
  ghaSelected = allSelected ? new Set() : new Set(rows.map(item => item.fullName));
  ghaRenderRepos();
};
$('ghaRefreshBtn').onclick = () => ghaRefresh();
$('ghaRemoveBtn').onclick = () => ghaRemove();

function renderDisabled() {
  const card = $('disabledCard');
  const list = (state && state.disabled) || [];
  const jump = $('srcDisabledBtn');
  if (jump) {
    jump.style.display = list.length ? '' : 'none';
    jump.textContent = showDisabled ? `隐藏已停用 ${list.length} 个` : `已停用 ${list.length} 个`;
    jump.classList.toggle('primary', showDisabled);
    jump.classList.toggle('ghost', !showDisabled);
  }
  if (card) card.hidden = !showDisabled || !list.length;
  const clearBtn = $('ghDisabledClearBtn');
  if (clearBtn && !clearBtn.dataset.busy) {
    clearBtn.disabled = !list.length;
    clearBtn.textContent = list.length ? `全部删除（${list.length}）` : '全部删除';
    clearBtn.title = list.length ? `永久删除全部 ${list.length} 个已停用音源` : '没有已停用的音源';
  }
  const title = card && card.querySelector('h2');
  if (title) title.textContent = `已停用音源${list.length ? `（${list.length}）` : ''}`;
  const box = $('disabledList');
  if (!box) return;
  if (!list.length) {
    if (box.dataset.disabledSig !== 'empty') {
      box.innerHTML = emptyStateHtml('没有已停用的音源', '被停用的音源会移到 sources/.disabled/ 目录，不会被删除；需要时可以在服务器上移回。');
      box.dataset.disabledSig = 'empty';
    }
    return;
  }
  const disabledSignature = list.map(item => `${item.name}\u0000${item.mtime}\u0000${item.size}`).join('\u0001');
  if (box.dataset.disabledSig === disabledSignature) return;
  box.dataset.disabledSig = disabledSignature;
  box.innerHTML = `<div class="table-wrap"><table class="res">
    <thead><tr><th>音源</th><th>大小</th><th>停用时间</th><th></th></tr></thead>
    <tbody>${list.map(item => `<tr>
      <td>${esc(item.name)}</td>
      <td>${fmtSize(item.size)}</td>
      <td>${fmtTime(item.mtime)}</td>
      <td><button class="btn ghost small" data-enable="${esc(item.name)}">恢复</button>
        <button class="btn danger small" data-remove-disabled="${esc(item.name)}">删除</button></td>
    </tr>`).join('')}</tbody>
  </table></div>`;
  box.querySelectorAll('button[data-remove-disabled]').forEach(btn => {
    btn.onclick = async () => {
      const name = btn.getAttribute('data-remove-disabled');
      if (!await confirmDialog('永久删除停用音源「' + name + '」？', { title: '永久删除', message: '删除后无法恢复。', danger: true, okText: '永久删除' })) return;
      const originalText = btn.textContent;
      btn.disabled = true;
      btn.textContent = '处理中…';
      try {
        await api('/api/sources/delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name, disabled: true }),
        });
        toast('已删除：' + name);
        await loadState();
      } catch (e) { toast(e.message, true); }
      finally { btn.disabled = false; btn.textContent = originalText; }
    };
  });
  box.querySelectorAll('button[data-enable]').forEach(btn => {
    btn.onclick = async () => {
      const originalText = btn.textContent;
      btn.disabled = true;
      btn.textContent = '处理中…';
      try {
        await api('/api/sources/enable', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: btn.getAttribute('data-enable') }),
        });
        toast('已恢复：' + btn.getAttribute('data-enable'));
        await loadState();
      } catch (e) { toast(e.message, true); }
      finally { btn.disabled = false; btn.textContent = originalText; }
    };
  });
}

// 已停用音源整段清理：一次确认后由服务端删除 .disabled/ 下的全部脚本。
// 只清 .disabled/ 根目录里的 .js（去重/历史归档在子目录，不受影响）。
$('ghDisabledClearBtn').onclick = async () => {
  const btn = $('ghDisabledClearBtn');
  const list = (state && state.disabled) || [];
  if (!list.length) { toast('没有已停用的音源', true); return; }
  if (!await confirmDialog(`永久删除全部 ${list.length} 个已停用音源？文件会从 sources/.disabled/ 直接删除，无法恢复；要保留的先点「恢复」。`, {
    title: '删除全部停用音源',
    danger: true,
    okText: '全部删除',
  })) return;
  btn.dataset.busy = '1';
  btn.disabled = true;
  btn.textContent = '删除中…';
  try {
    const data = await api('/api/sources/delete-disabled', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    const removed = (data.removed || []).length;
    const failed = data.failed || [];
    if (failed.length) {
      toast(`已删除 ${removed} 个，${failed.length} 个失败：${failed.map(item => item.name).join('、')}`, true);
    }
    else if (removed) toast(`已删除 ${removed} 个停用音源`);
    else toast(data.error || '没有可删除的停用音源', true);
    await loadState();
  } catch (e) { toast(e.message, true); }
  finally {
    delete btn.dataset.busy;
    btn.disabled = false;
    btn.textContent = '全部删除';
    renderDisabled();
  }
};

$('ghPruneBtn').onclick = async () => {
  if (!await confirmDialog('把所有最近测试“全失败”的音源移到 .disabled/？可随时恢复。', { title: '批量隔离', okText: '隔离' })) return;
  try {
    const data = await api('/api/sources/prune', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    toast(`已停用 ${data.disabled.length} 个不可用音源`);
    await loadState();
  } catch (e) { toast(e.message, true); }
};

// ---- 精选音源站同步 ----
let curatedData = null;
let curatedTimer = null;

const curatedPhaseLabel = {
  idle: '空闲',
  manifest: '读取清单',
  download: '下载校验',
  test: '本地实测',
  import: '导入通过项',
  done: '完成',
  error: '出错',
};

function curatedStopPoll() {
  if (curatedTimer) clearInterval(curatedTimer);
  curatedTimer = null;
}

function curatedStatus(text, isErr) {
  const el = $('curatedStateLine');
  if (!el) return;
  el.textContent = text;
  el.classList.toggle('err', Boolean(isErr));
}

function curatedFillSettings(settings) {
  if (!settings) return;
  $('curatedEnabled').checked = Boolean(settings.enabled);
  $('curatedIntervalHours').value = settings.intervalHours || 12;
  $('curatedConcurrency').value = settings.concurrency || 2;
  $('curatedCandidateLimit').value = settings.candidateLimit || 20;
}

function curatedRenderStateLine(data) {
  const line = $('curatedStateLine');
  if (!line) return;
  const settings = (data && data.settings) || {};
  if (!settings.enabled) {
    line.textContent = '定时自动同步已关闭，仍可手动同步单个站点或全部启用站点。';
    line.classList.remove('err');
    return;
  }
  const next = data && data.nextRunAt ? `，下次 ${fmtTime(data.nextRunAt)}` : '，首次同步后按间隔自动运行';
  line.textContent = `定时已开启：每 ${settings.intervalHours || 12} 小时自动读取清单、本地实测并导入通过项${next}。`;
  line.classList.remove('err');
}

function curatedRenderProgress(p) {
  const wrap = $('curatedProgress');
  if (!wrap) return;
  if (!p || (!p.running && !p.finishedAt)) {
    wrap.hidden = true;
  } else {
    wrap.hidden = false;
    const phase = curatedPhaseLabel[p.phase] || (p.running ? '运行中' : '完成');
    const total = Number(p.total) || 0;
    const index = Number(p.index) || 0;
    const percent = !p.running && p.phase === 'done' ? 100 : (total ? Math.min(100, Math.round(index / total * 100)) : 10);
    $('curatedBarFill').style.width = percent + '%';
    $('curatedBarFill').classList.toggle('done', !p.running);
    const c = p.counters || {};
    const bits = [];
    if (c.imported) bits.push(`导入 ${c.imported}`);
    if (c.updated) bits.push(`更新 ${c.updated}`);
    if (c.rejected) bits.push(`未通过 ${c.rejected}`);
    if (c.duplicate) bits.push(`重复 ${c.duplicate}`);
    if (c.unchanged) bits.push(`未变化 ${c.unchanged}`);
    if (c.failed) bits.push(`失败 ${c.failed}`);
    const detail = bits.length ? `｜${bits.join(' · ')}` : '';
    $('curatedProgressText').textContent = `${phase}${total ? ` ${Math.min(index, total)}/${total}` : ''}${p.current ? ` · ${p.current}` : ''}${detail}`;
  }
  const stopBtn = $('curatedStopBtn');
  const syncBtn = $('curatedSyncAllBtn');
  if (stopBtn) stopBtn.hidden = !(p && p.running);
  if (syncBtn) syncBtn.disabled = Boolean(p && p.running);
  curatedRenderResults(p);
}

function curatedRenderResults(p) {
  const box = $('curatedResult');
  if (!box) return;
  const imported = (p && p.imported) || [];
  const rejected = (p && p.rejected) || [];
  if (!imported.length && !rejected.length) { box.innerHTML = ''; return; }
  const importedHtml = imported.length ? '<div class="gha-imported-title">本轮通过并导入 / 更新</div>' + imported.slice().reverse().map(item => `
    <div class="gha-imported-item on">
      <span class="badge on">${item.action === 'updated' ? '已更新' : '已导入'}</span>
      <span class="gha-imported-name">${esc(item.label || item.name)}</span>
      <span class="gha-imported-repo">${esc(item.title || '')} · ${esc(item.name || '')}</span>
      <span class="gha-imported-facts">${item.passed || 0}/${item.total || 0}${item.degraded ? ` · 降级 ${item.degraded}` : ''}</span>
    </div>`).join('') : '';
  const rejectedHtml = rejected.length ? '<div class="gha-imported-title">本轮本地实测未通过（未导入）</div>' + rejected.slice().reverse().map(item => `
    <div class="gha-imported-item off">
      <span class="badge bad">未通过</span>
      <span class="gha-imported-name">${esc(item.name)}</span>
      <span class="gha-imported-repo">${esc(item.title || '')}</span>
      <span class="gha-imported-facts">${esc(item.error || `${item.passed || 0}/${item.total || 0}`)}</span>
    </div>`).join('') : '';
  box.innerHTML = importedHtml + rejectedHtml;
}

const curatedKindLabel = { 'cf-status': '状态清单', 'release-zip': 'Release ZIP', 'readme-remote': 'README 在线列表', 'json-list': 'JSON 清单', 'lx-page': '页面音源目录' };

function curatedResultText(result) {
  if (!result) return '还没同步过';
  if (result.ok === false) return `同步失败：${result.error || '未知错误'}`;
  const bits = [];
  if (result.candidates) bits.push(`候选 ${result.candidates}`);
  if (result.imported) bits.push(`导入 ${result.imported}`);
  if (result.updated) bits.push(`更新 ${result.updated}`);
  if (result.rejected) bits.push(`未通过 ${result.rejected}`);
  if (result.unchanged) bits.push(`未变化 ${result.unchanged}`);
  if (result.duplicate) bits.push(`重复 ${result.duplicate}`);
  if (result.deferred) bits.push(`顺延 ${result.deferred}`);
  if (result.failed) bits.push(`失败 ${result.failed}`);
  return bits.length ? bits.join(' · ') : '清单为空或没有可用项';
}

function curatedRenderSites() {
  const wrap = $('curatedSites');
  if (!wrap) return;
  const sites = (curatedData && curatedData.sites) || [];
  if (!sites.length) {
    wrap.innerHTML = emptyStateHtml('还没有配置精选源站', '在下方添加整理并检测过音源的站点，同步通过后才会导入可用音源。');
    return;
  }
  wrap.innerHTML = `<div class="curated-sites">${sites.map(site => {
    const running = curatedData && curatedData.progress && curatedData.progress.running;
    const link = safeHttpUrl(site.homepage || site.url);
    return `<div class="curated-site ${site.enabled ? '' : 'off'}" data-curated-site="${esc(site.id)}">
      <div class="curated-site-main">
        <label class="check-label" title="启用或停用这个精选源"><input type="checkbox" data-curated-toggle="${esc(site.id)}" ${site.enabled ? 'checked' : ''} aria-label="启用 ${esc(site.title)}" /></label>
        <div class="curated-site-info">
          <div class="curated-site-title">${esc(site.title)} <span class="badge mute">${esc(curatedKindLabel[site.kind] || site.kind)}</span>${site.preset ? '<span class="badge mute">内置</span>' : '<span class="badge mute">自定义</span>'}</div>
          <div class="curated-site-desc">${esc(site.description || '')}${link ? ` · <a href="${esc(link)}" target="_blank" rel="noopener">查看站点 ↗</a>` : ''}</div>
          <div class="curated-site-meta">已导入 ${site.originCount || 0} 个 · 上次同步 ${site.lastSyncAt ? fmtTime(site.lastSyncAt) : '从未'} · ${esc(curatedResultText(site.lastResult))}</div>
        </div>
      </div>
      <div class="row curated-site-actions">
        <button class="btn ghost small" data-curated-sync="${esc(site.id)}" ${running || !site.enabled ? 'disabled' : ''}>立即同步</button>
        ${site.preset ? '' : `<button class="btn danger small" data-curated-remove="${esc(site.id)}">删除</button>`}
      </div>
    </div>`;
  }).join('')}</div>`;
  wrap.querySelectorAll('input[data-curated-toggle]').forEach(box => {
    box.onchange = async () => {
      try {
        await curatedSaveSite({ id: box.getAttribute('data-curated-toggle'), enabled: box.checked });
        toast(box.checked ? '已启用精选源' : '已停用精选源');
        await curatedLoad();
      } catch (e) { box.checked = !box.checked; toast(e.message, true); }
    };
  });
  wrap.querySelectorAll('button[data-curated-sync]').forEach(btn => {
    btn.onclick = () => curatedSync(btn.getAttribute('data-curated-sync'));
  });
  wrap.querySelectorAll('button[data-curated-remove]').forEach(btn => {
    btn.onclick = () => curatedRemoveSite(btn.getAttribute('data-curated-remove'));
  });
}

async function curatedLoad() {
  try {
    const data = await api('/api/curated/state');
    curatedData = data;
    curatedFillSettings(data.settings);
    curatedRenderStateLine(data);
    curatedRenderSites();
    curatedRenderProgress(data.progress);
    if (data.progress && data.progress.running) curatedStartPoll();
  } catch (e) {
    curatedStatus('读取精选源状态失败：' + e.message, true);
  }
}

function curatedStartPoll() {
  if (curatedTimer) return;
  curatedTimer = setInterval(async () => {
    let data;
    try { data = await api('/api/curated/state'); }
    catch (e) { return; }
    curatedData = data;
    curatedRenderProgress(data.progress);
    if (!data.progress.running) {
      curatedStopPoll();
      curatedRenderSites();
      curatedRenderStateLine(data);
      const c = data.progress.counters || {};
      toast(`精选源同步完成：导入 ${c.imported || 0}，更新 ${c.updated || 0}，未通过 ${c.rejected || 0}`);
      if (typeof loadState === 'function') loadState();
    }
  }, 2500);
}

async function curatedSave() {
  $('curatedSaveBtn').disabled = true;
  try {
    const data = await api('/api/curated/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        enabled: $('curatedEnabled').checked,
        intervalHours: Number($('curatedIntervalHours').value),
        concurrency: Number($('curatedConcurrency').value),
        candidateLimit: Number($('curatedCandidateLimit').value),
      }),
    });
    curatedFillSettings(data.settings);
    curatedRenderStateLine({ settings: data.settings, nextRunAt: data.nextRunAt });
    toast('精选源设置已保存');
  } catch (e) { toast(e.message, true); }
  finally { $('curatedSaveBtn').disabled = false; }
}

async function curatedSync(siteId) {
  const label = siteId ? '该精选源' : '全部启用的精选源';
  if (!await confirmDialog(`立即同步${label}？`, { title: '同步精选源', message: '会读取站点清单、下载候选并在本地沙箱实测，只有通过的音源才会导入。', okText: '开始同步' })) return;
  $('curatedSyncAllBtn').disabled = true;
  curatedStatus('已开始同步，后台执行中…', false);
  try {
    await api('/api/curated/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(siteId ? { siteId } : {}),
    });
    curatedStartPoll();
  } catch (e) {
    $('curatedSyncAllBtn').disabled = false;
    toast(e.message, true);
  }
}

async function curatedStop() {
  try {
    const data = await api('/api/curated/stop', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    toast(data.message || '已请求停止');
  } catch (e) { toast(e.message, true); }
}

async function curatedSaveSite(payload) {
  return api('/api/curated/sites/save', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

async function curatedAddSite() {
  const title = $('curatedSiteTitle').value.trim();
  const url = $('curatedSiteUrl').value.trim();
  if (!title) { toast('请填写站点名称', true); return; }
  if (!/^https?:\/\//i.test(url)) { toast('请填写有效的 http(s) 地址', true); return; }
  $('curatedSiteAddBtn').disabled = true;
  try {
    await curatedSaveSite({ title, kind: $('curatedSiteKind').value, url });
    $('curatedSiteTitle').value = '';
    $('curatedSiteUrl').value = '';
    toast('已添加精选源');
    await curatedLoad();
  } catch (e) { toast(e.message, true); }
  finally { $('curatedSiteAddBtn').disabled = false; }
}

async function curatedRemoveSite(id) {
  if (!await confirmDialog('删除这个自定义精选源？已导入的音源不会被删除。', { title: '删除精选源', danger: true, okText: '删除' })) return;
  try {
    await api('/api/curated/sites/remove', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id }),
    });
    toast('已删除精选源');
    await curatedLoad();
  } catch (e) { toast(e.message, true); }
}

$('curatedSaveBtn').onclick = curatedSave;
$('curatedSyncAllBtn').onclick = () => curatedSync('');
$('curatedStopBtn').onclick = curatedStop;
$('curatedSiteAddBtn').onclick = curatedAddSite;

// D-18 在线音源弹窗分区导航：点击锚点滚动定位，滚动时高亮当前所在节。
(function initOnlineNav() {
  const navButtons = Array.from(document.querySelectorAll('[data-online-nav]'));
  if (!navButtons.length) return;
  const body = document.querySelector('#onlineModalMask .modal-body');
  const sections = navButtons.map(btn => document.getElementById(btn.getAttribute('data-online-nav'))).filter(Boolean);
  const setActive = id => navButtons.forEach(btn => btn.classList.toggle('active', btn.getAttribute('data-online-nav') === id));
  let pinnedId = null
  let pinTimer = null
  const updateActiveByScroll = () => {
    if (!body || !sections.length || !body.clientHeight) return
    const bodyRect = body.getBoundingClientRect()
    // 滚到底部时最后一节往往比视口矮、顶不到判定线，直接高亮最后一节。
    if (body.scrollTop + body.clientHeight >= body.scrollHeight - 4) {
      setActive(sections[sections.length - 1].id)
      return
    }
    // 判定线取容器顶部下方一段（约三成视口、上限 120px），初始状态第一节 82px 的偏移也能命中。
    const line = bodyRect.top + Math.min(120, Math.max(48, body.clientHeight * 0.3))
    let current = sections[0]
    for (const section of sections) {
      if (section.getBoundingClientRect().top <= line) current = section
    }
    setActive(current.id)
  }
  navButtons.forEach(btn => {
    btn.onclick = () => {
      const section = document.getElementById(btn.getAttribute('data-online-nav'))
      if (section) {
        // 平滑滚动期间先钉住点击的目标节，避免滚动过程中被 scroll-spy 改回上一节。
        pinnedId = section.id
        setActive(section.id)
        clearTimeout(pinTimer)
        pinTimer = setTimeout(() => { pinnedId = null }, 700)
        section.scrollIntoView({ block: 'start', behavior: 'smooth' })
      }
    }
  })
  if (body) {
    body.addEventListener('scroll', () => {
      if (pinnedId) { setActive(pinnedId); return }
      updateActiveByScroll()
    }, { passive: true })
    const mask = document.getElementById('onlineModalMask')
    if (mask && typeof MutationObserver === 'function') {
      new MutationObserver(() => { if (!mask.hidden) updateActiveByScroll() }).observe(mask, { attributes: true, attributeFilter: ['hidden'] })
    }
    updateActiveByScroll()
  }
})();
