// 管理台脚本 20：音源版本检查、直链更新、去重与更新弹窗。
// ---- 音源版本检查与直链更新 ----
const updateModalMask = $('updateModalMask');

function updatePromptedKey(item) {
  if (item && item.officialAlert) return item.name + '@official:' + (item.officialAlert.log || '');
  return item.name + '@' + (item.remoteVersion || '');
}

function persistPrompted() {
  try { sessionStorage.setItem('unm-update-prompted', JSON.stringify(Array.from(updatePrompted))); } catch (e) {}
}

function openUpdateModal(item) {
  if (!item) return;
  const updateUrl = safeHttpUrl(item.updateUrl);
  const canAuto = Boolean(updateUrl && item.canAuto && (item.updateKind === 'script' || !item.updateKind));
  item = Object.assign({}, item, { updateUrl, canAuto });
  updateModalItem = item;
  const official = Boolean(item.official || item.officialAlert);
  const kindText = item.updateKind === 'page'
    ? '更新网站页面（不是脚本链接）'
    : item.updateKind === 'manifest'
      ? 'JSON 更新清单（未指向可下载脚本）'
      : item.updateKind === 'script'
        ? '音源脚本链接'
        : '无法识别';
  const identityWarning = canAuto && item.identityMatches === false
    ? `<div class="update-hint warn">远端脚本的 @name/@author 与本地不一致，正常更新会被拒绝；如确认要替换，请使用覆盖更新。</div>`
    : '';
  $('updateModalTitle').textContent = official ? '音源脚本更新提示' : (item.updateKind === 'page' ? '发现音源更新页面' : '发现音源更新');
  $('updateModalStatus').textContent = official ? '脚本提示' : (item.hasUpdate ? '可更新' : '版本信息');
  $('updateOpen').href = updateUrl || '#';
  $('updateOpen').style.display = updateUrl && !canAuto ? '' : 'none';
  $('updateOpen').className = 'btn small ' + (canAuto ? 'ghost' : 'primary');
  $('updateNow').style.display = canAuto ? '' : 'none';
  $('updateNow').disabled = !item.hasUpdate || !canAuto;
  $('updateNow').textContent = canAuto ? '正常更新' : '需手动更新';
  $('updateModalBody').innerHTML = [
    `<div class="kv"><span class="k">音源</span><span class="v">${esc(item.localName || item.name)}</span></div>`,
    official
      ? `<div class="kv"><span class="k">当前版本</span><span class="v">${esc(item.version || '未知')}</span></div>`
      : `<div class="kv"><span class="k">版本</span><span class="v">${esc(item.version || '未知')} → ${esc(item.remoteVersion || '未知')}</span></div>`,
    `<div class="kv"><span class="k">识别类型</span><span class="v">${esc(kindText)}</span></div>`,
    `<div class="kv"><span class="k">来源</span><span class="v">${official ? '脚本 lx.updateAlert 事件（官方）' : '项目扩展 @update_url 清单'}</span></div>`,
    `<div class="kv"><span class="k">更新方式</span><span class="v">${canAuto ? '脚本链接，可正常更新或覆盖更新，自动备份旧文件' : (item.updateKind === 'page' ? '更新网站页面，不是音源脚本链接，只能打开页面手动下载' : '没有可自动替换的脚本链接，请按来源地址手动处理')}</span></div>`,
    identityWarning,
    canAuto ? `<div class="update-mode" id="updateModePicker">
      <div class="update-mode-title">选择更新方式</div>
      <label class="update-mode-option"><input type="radio" name="updateMode" value="normal" checked><span><b>正常更新（推荐）</b><small>校验 @name / @author 一致且版本前进，保存前自动备份</small></span></label>
      <label class="update-mode-option"><input type="radio" name="updateMode" value="overwrite"><span><b>覆盖更新</b><small>跳过身份和版本校验，强制替换当前文件，保存前自动备份</small></span></label>
    </div>` : '',
    item.description ? `<div class="kv"><span class="k">更新说明</span><span class="v">${esc(item.description)}</span></div>` : '',
    item.updateUrl ? `<div class="kv"><span class="k">更新地址</span><span class="v">${esc(item.updateUrl)}</span></div>` : '',
    item.error ? `<div class="update-hint warn">${esc(item.error)}</div>` : '',
  ].join('');
  const picker = $('updateModePicker');
  if (picker) {
    picker.addEventListener('change', () => {
      const mode = picker.querySelector('input[name="updateMode"]:checked');
      $('updateNow').textContent = mode && mode.value === 'overwrite' ? '覆盖更新（强制）' : '正常更新';
    });
  }
  updateModalMask.hidden = false;
}

async function openOfficialAlertModal(source, alert) {
  if (!source || !alert) return;
  // 官方 updateAlert 的 updateUrl 官方定义是“引导用户去更新的页面地址”，
  // 不一定是 .js。必须交由后端内容嗅探，不能在这里硬编码 canAuto:true。
  await openUpdateForSource(source.name);
}

function closeUpdateModal() {
  updateModalMask.hidden = true;
  updateModalItem = null;
}

async function checkSourceUpdates(force, prompt) {
  const btn = $('checkAllUpdates');
  if (btn) { btn.disabled = true; btn.textContent = '检查中…'; }
  try {
    const data = await api('/api/sources/updates' + (force ? '?force=1' : ''));
    sourceUpdates = {};
    (data.items || []).forEach(item => { sourceUpdates[item.name] = item; });
    renderSources();
    if (prompt) {
      // 页面型更新也要让用户看到“更新页”提示，否则它会被误当成已是最新。
      const promptable = (data.items || []).filter(item => item.hasUpdate || item.updateKind === 'page');
      const next = promptable.find(item => !updatePrompted.has(updatePromptedKey(item)));
      if (next) {
        updatePrompted.add(updatePromptedKey(next));
        persistPrompted();
        openUpdateModal(next);
      }
    }
    return data;
  }
  catch (e) {
    toast('检查音源更新失败：' + e.message, true);
    throw e;
  }
  finally {
    if (btn) { btn.disabled = false; btn.textContent = '检查更新'; }
  }
}

let updateAutoChecked = false;

async function maybeAutoCheckUpdates() {
  if (updateAutoChecked) return;
  updateAutoChecked = true;
  // 首屏只在后台拉取更新信息、更新音源卡片上的“可更新”徽标，不自动弹窗打断主任务；
  // 需要查看更新时可在音源管理点“检查更新”，或在音源详情里点“检查更新”。
  try { await checkSourceUpdates(false, false); } catch (e) {}
}

async function openUpdateForSource(name) {  let item = sourceUpdates[name];
  if (!item || item.status === 'error') {
    const data = await checkSourceUpdates(true, false);
    (data.items || []).forEach(entry => { sourceUpdates[entry.name] = entry; });
    item = sourceUpdates[name];
  }
  if (!item) { toast('没有找到音源更新信息', true); return; }
  if (item.status === 'no-update-url') {
    // Official sources announce updates at runtime via lx.updateAlert. Load
    // this source once, then re-check so the cached event can be shown.
    toast('该音源没有 @update_url，正在解析脚本更新提示…');
    try {
      await api('/api/sources/inspect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) });
      const data = await checkSourceUpdates(true, false);
      (data.items || []).forEach(entry => { sourceUpdates[entry.name] = entry; });
      item = sourceUpdates[name];
    } catch (e) {
      toast('解析脚本更新提示失败：' + e.message, true);
      return;
    }
    if (item && item.status !== 'no-update-url') {
      openUpdateForSource(name);
      return;
    }
    toast('该音源没有 @update_url，脚本也没有发送 updateAlert', true);
    return;
  }
  if (item.status === 'error') { toast('检查失败：' + (item.error || '未知错误'), true); return; }
  if (!item.hasUpdate && item.updateKind !== 'page') { toast((item.localName || name) + ' 已是最新版本' + (item.remoteVersion ? '：' + item.remoteVersion : '')); return; }
  openUpdateModal(item);
}

async function applyCurrentUpdate() {
  if (!updateModalItem) return;
  const item = updateModalItem;
  if (!item.canAuto) {
    const updateUrl = safeHttpUrl(item.updateUrl);
    if (updateUrl) window.open(updateUrl, '_blank', 'noopener');
    return;
  }
  const modeInput = document.querySelector('#updateModePicker input[name="updateMode"]:checked');
  const mode = modeInput && modeInput.value === 'overwrite' ? 'overwrite' : 'normal';
  const btn = $('updateNow');
  btn.disabled = true;
  btn.textContent = mode === 'overwrite' ? '覆盖中…' : '更新中…';
  try {
    const data = await api('/api/sources/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: item.name, mode }),
    });
    if (!data.ok) {
      const updateUrl = safeHttpUrl(data.updateUrl);
      if (data.manual && updateUrl) window.open(updateUrl, '_blank', 'noopener');
      if (data.canOverwrite) {
        throw new Error((data.error || data.message || '正常更新被拒绝') + '。请选择“覆盖更新”后重试。');
      }
      throw new Error(data.message || data.error || '更新未完成');
    }
    const prefix = data.mode === 'overwrite' ? '已覆盖更新' : '已正常更新';
    toast(`${prefix} ${data.name}：${data.oldVersion || '?'} → ${data.version || data.remoteVersion || '?'}，旧文件已备份`);
    closeUpdateModal();
    await loadState();
    await checkSourceUpdates(true, false);
  }
  catch (e) {
    toast(e.message, true);
  }
  finally {
    btn.disabled = false;
    btn.textContent = mode === 'overwrite' ? '覆盖更新（强制）' : '正常更新';
  }
}

$('srcDisabledBtn').onclick = () => {
  showDisabled = !showDisabled;
  renderDisabled();
  if (showDisabled) $('disabledCard').scrollIntoView({ behavior: 'smooth', block: 'center' });
};

$('srcSearch').addEventListener('input', event => {
  sourceQuery = event.target.value;
  clearPickedSources();
  renderSources();
});
$('srcFilter').addEventListener('change', event => {
  sourceFilter = event.target.value;
  clearPickedSources();
  renderSources();
});
$('srcSort').addEventListener('change', event => {
  sourceSort = ['recent', 'name', 'health'].includes(event.target.value) ? event.target.value : 'recent';
  try { localStorage.setItem('unm-source-sort', sourceSort); } catch (e) {}
  clearPickedSources();
  renderSources();
});
$('openImportBtn').onclick = openImportModal;
$('openOnlineBtn').onclick = openOnlineModal;
document.querySelectorAll('[data-close]').forEach(button => {
  button.onclick = () => {
    const id = button.getAttribute('data-close');
    if (id === 'sourceDrawerMask') closeSourceDrawer();
    else if (id === 'importModalMask') closeImportModal();
    else if (id === 'dedupeModalMask') closeDedupeModal();
    else if (id === 'onlineModalMask') closeOnlineModal();
  };
});
['importModalMask', 'onlineModalMask', 'sourceDrawerMask', 'dedupeModalMask'].forEach(id => {
  $(id).addEventListener('click', event => {
    if (event.target !== $(id)) return;
    if (id === 'sourceDrawerMask') closeSourceDrawer();
    else if (id === 'importModalMask') closeImportModal();
    else if (id === 'dedupeModalMask') closeDedupeModal();
    else if (id === 'onlineModalMask') closeOnlineModal();
  });
});
document.querySelectorAll('[data-import-tab]').forEach(button => {
  button.onclick = () => {
    const tab = button.getAttribute('data-import-tab');
    document.querySelectorAll('[data-import-tab]').forEach(item => item.classList.toggle('active', item === button));
    $('importFilePane').hidden = tab !== 'file';
    $('importUrlPane').hidden = tab !== 'url';
  };
});

function setVisiblePickState(allPicked) {
  sourcePickAnchor = null;
  const boxes = document.querySelectorAll('#sourceList input[data-pick]');
  boxes.forEach(box => {
    box.checked = allPicked;
    const name = box.getAttribute('data-pick');
    if (allPicked) pickedSources.add(name);
    else pickedSources.delete(name);
  });
  updatePickHint();
}

$('srcPickAll').onclick = () => {
  const boxes = document.querySelectorAll('#sourceList input[data-pick]');
  const allPicked = boxes.length > 0 && pickedSources.size >= boxes.length;
  setVisiblePickState(!allPicked);
};

$('srcSelectAll').onclick = () => {
  setVisiblePickState($('srcSelectAll').checked);
};

$('srcBulkTestBtn').onclick = () => {
  if (!pickedSources.size) { toast('先勾选要测试的音源', true); return; }
  const names = Array.from(pickedSources);
  if (names.length === 1) { startSourceTest(names[0], false); return; }
  renderControls();
  const select = $('testSource');
  if (!Array.from(select.options).some(option => option.value === '__picked__')) {
    toast('已选音源已变化，请重新勾选', true);
    return;
  }
  select.value = '__picked__';
  $('testPlatform').value = 'all';
  $('testQuality').value = 'all';
  switchTab('test');
  toast(`已带入选中的 ${names.length} 个音源，确认平台和音质后点击“开始测试”`);
  $('startTest').focus();
};

$('srcBulkClearBtn').onclick = () => {
  pickedSources.clear();
  sourcePickAnchor = null;
  document.querySelectorAll('#sourceList input[data-pick]').forEach(box => { box.checked = false; });
  updatePickHint();
};

$('srcBulkDisableBtn').onclick = async () => {
  if (!pickedSources.size) { toast('先勾选要停用的音源', true); return; }
  const names = Array.from(pickedSources);
  const btn = $('srcBulkDisableBtn');
  const originalText = btn.textContent;
  if (!await confirmDialog(`停用选中的 ${names.length} 个音源？`, { title: '批量停用', message: '文件会移到 .disabled/，可随时恢复。', okText: '停用' })) return;
  btn.disabled = true;
  btn.textContent = '处理中…';
  try {
    const result = await api('/api/sources/disable', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ names }),
    });
    toast(`已停用 ${result.disabled.length} 个音源${result.failed.length ? `，${result.failed.length} 个失败` : ''}`);
    if (result.failed.length) console.warn('批量停用失败项', result.failed);
    pickedSources.clear();
    sourcePickAnchor = null;
    await loadState();
  } catch (e) { toast(e.message, true); }
  finally { btn.disabled = false; btn.textContent = originalText; }
};

$('srcBulkDeleteBtn').onclick = async () => {
  if (!pickedSources.size) { toast('先勾选要删除的音源', true); return; }
  const names = Array.from(pickedSources);
  const btn = $('srcBulkDeleteBtn');
  const originalText = btn.textContent;
  if (!await confirmDialog(`删除选中的 ${names.length} 个音源？`, { title: '批量删除', message: '文件会被直接删除，无法恢复。', danger: true, okText: '删除' })) return;
  btn.disabled = true;
  btn.textContent = '处理中…';
  try {
    const result = await api('/api/sources/delete-batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ names }),
    });
    toast(`已删除 ${result.removed.length} 个音源${result.failed.length ? `，${result.failed.length} 个失败` : ''}`);
    if (result.failed.length) console.warn('批量删除失败项', result.failed);
    pickedSources.clear();
    sourcePickAnchor = null;
    await loadState();
  } catch (e) { toast(e.message, true); }
  finally { btn.disabled = false; btn.textContent = originalText; }
};

$('runtimeResetAllBtn').onclick = async () => {
  if (!await confirmDialog('清空所有“音源×平台×音质”的失败记录和失败计数？', { title: '重置路由记录', okText: '清空' })) return;
  try {
    await api('/api/cells/reset', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    toast('已清空所有失败记录');
    await loadState();
  } catch (e) { toast(e.message, true); }
};

let dedupeScan = null;

function closeDedupeModal() {
  $('dedupeModalMask').hidden = true;
}

function dedupeSizeText(size) {
  const value = Number(size) || 0;
  if (value < 1024) return value + ' B';
  if (value < 1024 * 1024) return Math.round(value / 1024) + ' KB';
  return (value / 1024 / 1024).toFixed(1) + ' MB';
}

function dedupeVersion(v) {
  if (!v) return '';
  const text = String(v);
  const short = text.length > 22 ? text.slice(0, 21) + '…' : text;
  return /^v/i.test(short) ? short : 'v' + short;
}

function dedupeGroupHtml(group, kind) {
  const keep = (typeof group.keep === 'string' ? { name: group.keep } : group.keep) || {};
  const version = keep.version ? ` · ${dedupeVersion(keep.version)}` : '';
  const size = keep.size ? ` · ${dedupeSizeText(keep.size)}` : '';
  const warn = group.mixedAuthors ? ' <span class="dedupe-warn">同名但作者不同，默认不清理</span>' : '';
  const extras = group.extras
    .map(item => `${item.name}${item.version ? `（${dedupeVersion(item.version)}）` : ''}`)
    .join('、');
  const names = group.extras.map(item => item.name).join('\n');
  return `<label class="dedupe-group">
    <input type="checkbox" data-dedupe-group="${kind}" data-names="${esc(names)}"${group.mixedAuthors ? '' : ' checked'} />
    <div>
      <div class="dedupe-keep">保留 <b>${esc(keep.name || '—')}</b>${esc(version)}${esc(size)}${warn}</div>
      <div class="dedupe-extra-list">多余 ${group.extras.length} 个：${esc(extras)}</div>
    </div>
  </label>`;
}

function updateDedupeButton() {
  const count = [...document.querySelectorAll('#dedupeList input[data-dedupe-group]:checked')]
    .reduce((total, box) => total + (box.dataset.names || '').split('\n').filter(Boolean).length, 0);
  const button = $('dedupeApply');
  button.disabled = !count;
  button.textContent = count ? `清理选中（${count}）` : '清理选中';
}

function renderDedupeReport() {
  const exact = (dedupeScan && dedupeScan.exact) || { groups: [], extras: 0 };
  const named = (dedupeScan && dedupeScan.named) || { groups: [], extras: 0 };
  const total = exact.extras + named.extras;
  $('dedupeSummary').textContent = total
    ? `完全相同 ${exact.groups.length} 组 ${exact.extras} 个，同名多版本 ${named.groups.length} 组 ${named.extras} 个`
    : '没有发现重复或同名多版本音源';
  if (!total) {
    $('dedupeList').innerHTML = '<div class="empty">目录里没有字节完全相同的文件，也没有同名多版本。<br>如果仍然觉得音源偏多，可以按名字逐个停用。</div>';
    updateDedupeButton();
    return;
  }
  const sections = [];
  if (named.groups.length) {
    sections.push(`<div class="dedupe-section"><h4>同名多版本 · ${named.groups.length} 组</h4>${named.groups.map(group => dedupeGroupHtml(group, 'name')).join('')}</div>`);
  }
  if (exact.groups.length) {
    sections.push(`<div class="dedupe-section"><h4>字节完全相同 · ${exact.groups.length} 组</h4>${exact.groups.map(group => dedupeGroupHtml(group, 'exact')).join('')}</div>`);
  }
  $('dedupeList').innerHTML = sections.join('');
  $('dedupeList').querySelectorAll('input[data-dedupe-group]').forEach(box => {
    box.onchange = updateDedupeButton;
  });
  updateDedupeButton();
}

$('srcDedupeBtn').onclick = async () => {
  $('dedupeModalMask').hidden = false;
  $('dedupeSummary').textContent = '正在比对文件内容与脚本声明…';
  $('dedupeList').innerHTML = '<div class="empty">正在比对文件内容与脚本声明…</div>';
  $('dedupeApply').disabled = true;
  try {
    dedupeScan = await api('/api/sources/duplicates');
    renderDedupeReport();
  }
  catch (e) {
    $('dedupeSummary').textContent = '扫描失败';
    $('dedupeList').innerHTML = `<div class="empty">${esc(e.message)}</div>`;
  }
};

$('dedupeApply').onclick = async () => {
  const names = [...document.querySelectorAll('#dedupeList input[data-dedupe-group]:checked')]
    .flatMap(box => (box.dataset.names || '').split('\n').filter(Boolean));
  if (!names.length) return;
  if (!await confirmDialog(`清理 ${names.length} 个多余文件？`, { title: '去重', message: '文件会移到 sources/.disabled/dedupe-时间/，不会删除。', okText: '移到停用区' })) return;
  const button = $('dedupeApply');
  button.disabled = true;
  try {
    const result = await api('/api/sources/dedupe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'all', names }),
    });
    toast(`清理完成：移动 ${result.moved.length} 个文件${result.failed.length ? `，${result.failed.length} 个失败` : ''}`);
    closeDedupeModal();
    await loadState();
  }
  catch (e) { toast(e.message, true); button.disabled = false; }
};

$('checkAllUpdates').onclick = async () => {
  const data = await checkSourceUpdates(true, false);
  if ((data.updates || []).length) openUpdateModal(data.updates[0]);
  else toast('所有音源都检查完毕，没有发现新版本');
};
$('updateNow').onclick = applyCurrentUpdate;
$('updateModalClose').onclick = closeUpdateModal;
$('updateLater').onclick = closeUpdateModal;
updateModalMask.addEventListener('click', event => { if (event.target === updateModalMask) closeUpdateModal(); });

// 刷新音源状态时会重建测试下拉框；保留用户已经选中的范围，
// 否则“全部音源/平台/音质”会被悄悄重置成默认项。
function fillSelect(select, html, fallback) {
  const previous = select.value;
  select.innerHTML = html;
  select.value = Array.from(select.options).some(option => option.value === previous) ? previous : fallback;
}

function renderControls() {
  const srcSel = $('testSource');
  const picked = Array.from(pickedSources || []).filter(name => state.sources.some(s => s.name === name));
  const pickedOption = picked.length > 1 ? `<option value="__picked__">已选音源（${picked.length} 个）</option>` : '';
  const opts = ['<option value="all">全部音源</option>', pickedOption];
  state.sources.forEach(s => {
    const label = s.displayName && s.displayName !== s.name ? `${s.displayName}（${s.name}）` : s.name;
    opts.push(`<option value="${esc(s.name)}">${esc(label)}</option>`);
  });
  fillSelect(srcSel, opts.join(''), 'all');

  fillSelect($('testPlatform'), '<option value="all">全部平台（5 大）</option>' +
    state.platforms.map(p => `<option value="${esc(p.code)}">${esc(p.name)}</option>`).join(''), 'all');

  const qualityLabelOf = q => (qualityMeta().label || {})[q] || q;
  fillSelect($('testQuality'), '<option value="all">全部音质</option>' +
    state.qualities.map(q => `<option value="${esc(q)}">${esc(qualityLabelOf(q))}</option>`).join(''), 'all');
}

function fmtDuration(ms) {
  const value = Math.max(0, Number(ms) || 0);
  if (value < 1000) return Math.round(value) + 'ms';
  if (value < 60000) return Math.round(value / 1000) + 's';
  return Math.round(value / 60000) + 'm';
}

function runtimeBadge(r) {
  if (!r) return '';
  const total = (r.successes || 0) + (r.failures || 0);
  if (!total) return '<span class="badge">暂无样本</span>';
  if ((r.successes || 0) === 0) return '<span class="badge bad">暂无成功</span>';
  const rate = Math.round((r.successes || 0) / total * 100);
  return `<span class="badge on">成功率 ${rate}%</span>`;
}

function qualityLabel(q) {
  return (qualityMeta().label || {})[q] || q;
}

// 服务端“全部音质”按实际取链档位上报（jymaster 报 master），矩阵列用的是
// 客户端档位。映射回来，否则母带结果会落在不存在的 master 列，Master 列永远空白。
function clientColumnQuality(quality) {
  const stages = (qualityMeta().stage) || {};
  for (const [client, stage] of Object.entries(stages)) {
    if (stage === quality) return client;
  }
  return quality;
}

const switchHtmlCache = new WeakMap();
function setHtmlIfChanged(el, html) {
  if (!el || switchHtmlCache.get(el) === html) return false;
  switchHtmlCache.set(el, html);
  el.innerHTML = html;
  return true;
}

// 定时刷新时如果内容没变就不动 DOM；内容变了也保留内部滚动位置，
// 避免取链顺序列表每 2 秒被拉回顶部。
function setHtmlKeepingScroll(el, html, innerSelector) {
  if (!el || switchHtmlCache.get(el) === html) return false;
  switchHtmlCache.set(el, html);
  const inner = innerSelector ? el.querySelector(innerSelector) : null;
  const top = inner ? inner.scrollTop : el.scrollTop;
  const left = inner ? inner.scrollLeft : el.scrollLeft;
  el.innerHTML = html;
  const nextInner = innerSelector ? el.querySelector(innerSelector) : null;
  if (nextInner) {
    nextInner.scrollTop = top;
    nextInner.scrollLeft = left;
  }
  else if (!innerSelector) {
    el.scrollTop = top;
    el.scrollLeft = left;
  }
  return true;
}

function renderRoutingColumns() {
  const wrap = $('routingColumns');
  if (!wrap) return;
  const payload = state.qualityBans || {};
  const failedAt = new Map();
  const successAt = new Map();
  const failureCount = new Map();
  const keyOf = (quality, source, platform) => `${quality}|${source}|${platform || ''}`;
  // 客户端档位 -> 实际取链档位。jymaster 列挂 master 的格子（请求会折叠成
  // master 取链），否则这一列会长期空白，看起来像“没有音源支持”。
  const stageOf = quality => (qualityMeta().stage || {})[quality] || quality;
  // 已剔除单元格：测试判不支持/失败/降级，或真实请求失败。它们不再出现在取链列里。
  const excludedMap = new Map();
  const excludedByStage = new Map();
  for (const item of (payload.excluded || [])) {
    if (!item || !item.source || !item.platform || !item.quality) continue;
    const stage = stageOf(item.quality);
    const key = keyOf(stage, item.source, item.platform);
    const bucket = excludedMap.get(key) || [];
    bucket.push(item);
    excludedMap.set(key, bucket);
    excludedByStage.set(stage, (excludedByStage.get(stage) || 0) + 1);
  }
  for (const item of (payload.cells || [])) {
    if (!item || !item.quality || !item.source) continue;
    failedAt.set(keyOf(item.quality, item.source, item.platform), item.failedAt || 1);
  }
  for (const item of (payload.successes || [])) {
    if (!item || !item.quality || !item.source) continue;
    const at = Number(item.lastSuccessAt) || 0;
    if (at > 0) {
      const stage = (qualityMeta().stage || {})[item.quality] || item.quality;
      successAt.set(keyOf(stage, item.source, item.platform), at);
    }
  }
  for (const item of (payload.pairs || [])) {
    if (!(item.consecutiveFailures > 0) || !item.quality || !item.source) continue;
    failureCount.set(keyOf(item.quality, item.source, item.platform), item.consecutiveFailures);
  }
  const platformOrder = (state.platforms || []).map(p => p.code);
  const qualities = (qualityMeta().order || []).slice().reverse();
  const nameCount = new Map();
  for (const source of state.sources) {
    const label = source.displayName || source.name;
    nameCount.set(label, (nameCount.get(label) || 0) + 1);
  }
  const labelOf = new Map();
  const nameSeen = new Map();
  for (const source of state.sources) {
    const base = source.displayName || source.name;
    if ((nameCount.get(base) || 0) > 1) {
      const seq = (nameSeen.get(base) || 0) + 1;
      nameSeen.set(base, seq);
      labelOf.set(source.name, `${base} #${seq}`);
    }
    else labelOf.set(source.name, base);
  }
  const columns = qualities.map(quality => {
    const stage = stageOf(quality);
    const cells = [];
    state.sources.forEach((source, index) => {
      const platforms = (source.capabilities && source.capabilities.platforms) || {};
      for (const code of Object.keys(platforms)) {
        const declared = (platforms[code] || {}).qualitys;
        if (!Array.isArray(declared) || !declared.includes(stage)) continue;
        const key = keyOf(stage, source.name, code);
        if (excludedMap.has(key)) continue;
        cells.push({ source: source.name, label: labelOf.get(source.name) || source.name, platform: code, index, key });
      }
    });
    for (const key of failedAt.keys()) {
      const parts = key.split('|');
      if (parts[0] !== stage) continue;
      if (excludedMap.has(key)) continue;
      if (cells.some(cell => cell.key === key)) continue;
      cells.push({ source: parts[1], label: parts[1], platform: parts[2], index: 999, key });
    }
    cells.sort((a, b) => {
      const fa = failedAt.has(a.key) ? 1 : 0;
      const fb = failedAt.has(b.key) ? 1 : 0;
      if (fa !== fb) return fa - fb;
      if (fa) {
        // 失败组按失败时间升序：越早失败的越靠前，最近失败的压到列尾。
        const ta = Number(failedAt.get(a.key)) || 0;
        const tb = Number(failedAt.get(b.key)) || 0;
        if (ta !== tb) return ta - tb;
      }
      else {
        // 非失败组：最近成功的排前面，其余保持原顺位。
        const sa = Number(successAt.get(a.key)) || 0;
        const sb = Number(successAt.get(b.key)) || 0;
        if (sa !== sb) return sb - sa;
      }
      const ia = a.index - b.index;
      if (ia) return ia;
      const pa = platformOrder.indexOf(a.platform);
      const pb = platformOrder.indexOf(b.platform);
      return (pa < 0 ? 999 : pa) - (pb < 0 ? 999 : pb) || String(a.platform).localeCompare(String(b.platform));
    });
    return { quality, cells };
  });
  if (!columns.length) {
    renderExcludedCells(payload);
    setHtmlKeepingScroll(wrap, '<div class="empty">还没有音源能力数据，先在“音源管理”读取能力。</div>', '.routing-table-wrap');
    return;
  }
  const qualityLabelCount = new Map();
  for (const column of columns) {
    const label = qualityLabel(column.quality);
    qualityLabelCount.set(label, (qualityLabelCount.get(label) || 0) + 1);
  }
  const shortSource = label => {
    const seq = /^(.*) (#\d+)$/.exec(label);
    const base = (seq ? seq[1] : label).trim();
    const seqSuffix = seq ? seq[2] : '';
    let out = base;
    // 不剥离括号/方括号内的平台与版本注释；超长时保留首尾关键段，消序号 #n 强制留在末尾。
    if (out.length > 10) out = `${out.slice(0, 6)}…${out.slice(-3)}`;
    return seqSuffix ? `${out}${seqSuffix}` : out;
  };
  // 固定保留 5 个客户端音质列：即使某个档位暂时没有音源声明，也显示空列，
  // 避免用户以为“客户端菜单里的 Hi-Res/超清母带消失了”。
  const rowCount = Math.max(1, columns.reduce((max, column) => Math.max(max, column.cells.length), 0));
  const head = columns.map(column => {
    const heading = qualityLabel(column.quality);
    const code = (qualityLabelCount.get(heading) || 0) > 1 ? `<em>${esc(column.quality)}</em>` : '';
    const stage = stageOf(column.quality);
    const stageNote = stage !== column.quality ? ` · 取链 ${esc(stage)}` : '';
    const dropped = excludedByStage.get(stage) || 0;
    const droppedNote = dropped ? ` · 已剔除 ${dropped}` : '';
    const emptyNote = column.cells.length ? '' : (dropped ? ' · 已全部剔除' : ' · 暂无音源声明');
    return `<th><span class="rt-qhead">${esc(heading)}${code}<small>${column.cells.length} 个${droppedNote}${stageNote}${emptyNote}</small></span></th>`;
  }).join('');
  const rows = [];
  for (let r = 0; r < rowCount; r++) {
    const tds = columns.map(column => {
      const cell = column.cells[r];
      if (!cell) return '<td class="rt-empty">—</td>';
      const failed = failedAt.has(cell.key);
      const count = failureCount.get(cell.key) || 0;
      const lastOk = Number(successAt.get(cell.key)) || 0;
      const tail = failed ? `已排到末尾${count ? `（连续失败 ${count} 次）` : ''}` : (lastOk ? '最近成功，排在本列前排' : '本列前排');
      const sourceNote = cell.label === cell.source ? '' : `（${cell.source}）`;
      const title = `${cell.label}${sourceNote} · ${platformNameOf(cell.platform)} · ${qualityLabel(column.quality)} · 第 ${r + 1} 顺位；${tail}`;
      return `<td><span class="rt-chip${failed ? ' tail' : ''}" data-rt-source="${esc(cell.source)}" title="${esc(title)}">${esc(shortSource(cell.label))}<b>${esc(platformShortNameOf(cell.platform))}</b></span></td>`;
    }).join('');
    rows.push(`<tr><th class="rt-rownum">${r + 1}</th>${tds}</tr>`);
  }
  renderExcludedCells(payload);
  setHtmlKeepingScroll(wrap, `<div class="routing-table-wrap"><table class="routing-table"><thead><tr><th class="rt-rownum">顺位</th>${head}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`, '.routing-table-wrap');
}

function renderExcludedCells(payload) {
  const host = $('excludedCells');
  if (!host) return;
  const items = (payload && Array.isArray(payload.excluded) ? payload.excluded : []).slice()
    .sort((a, b) => (Number(b.excludedAt) || 0) - (Number(a.excludedAt) || 0));
  if (!items.length) {
    setHtmlIfChanged(host, '');
    return;
  }
  const reasonLabel = {
    unsupported: '不支持', failed: '测试失败', degraded: '降级',
    request: '请求失败', 'rate-limit': '限流', lie: '虚标',
  };
  const labelOf = new Map();
  for (const source of state.sources) labelOf.set(source.name, source.displayName || source.name);
  const now = Date.now();
  const chips = items.map(item => {
    const reason = reasonLabel[item.reason] || item.reason || '失败';
    const remain = item.expiresAt ? Math.max(0, Number(item.expiresAt) - now) : 0;
    const expireText = item.expiresAt ? `约 ${fmtDuration(remain)} 后自动恢复` : '需手动恢复';
    const label = labelOf.get(item.source) || item.source;
    const title = `${label} · ${platformNameOf(item.platform)} · ${qualityLabel(item.quality)}｜${reason}${item.by ? '（' + item.by + '）' : ''}｜${expireText}${item.lastError ? '｜' + item.lastError : ''}`;
    return `<span class="excluded-chip" title="${esc(title)}">
      <span class="excluded-name">${esc(label)} · ${esc(platformShortNameOf(item.platform))} · ${esc(qualityLabel(item.quality))}</span>
      <em>${esc(reason)}</em>
      <small>${esc(expireText)}</small>
      <button type="button" class="btn ghost small" data-excluded-reset data-source="${esc(item.source)}" data-platform="${esc(item.platform)}" data-quality="${esc(item.quality)}" title="立即恢复该单元格参与取链">恢复</button>
    </span>`;
  }).join('');
  setHtmlIfChanged(host, `<div class="excluded-panel">
    <div class="excluded-head">
      <h3>已剔除单元格 <b>${items.length}</b></h3>
      <span class="sub">测试判定不支持 / 失败 / 降级，或客户端取链失败的单元格已从上方取链列移除；到期、探测成功、重新测试通过或点“恢复”后重新参与。</span>
    </div>
    <div class="excluded-list">${chips}</div>
  </div>`);
}

function renderSwitch() {
  renderRoutingColumns();
  const wrap = $('switchList');
  if (!wrap) return;
  const runtime = state.runtime || {};
  const banPayload = state.qualityBans || {};
  const pairs = (banPayload.pairs || []).filter(item => item && item.source && item.quality);
  const limit = Number(banPayload.failureLimit) || 3;
  const list = state.sources.slice();
  // 列尾单元格：内存里的失败顺序（cells）+ 持久化的连续失败计数（pairs）。
  const tailCells = new Map();
  const tailKey = item => `${item.quality}|${item.source}|${item.platform || ''}`;
  for (const item of (banPayload.cells || [])) {
    tailCells.set(tailKey(item), { quality: item.quality, source: item.source, platform: item.platform, failedAt: item.failedAt, failures: 0 });
  }
  for (const item of pairs) {
    if (!(item.consecutiveFailures > 0)) continue;
    const key = tailKey(item);
    const cell = tailCells.get(key) || { quality: item.quality, source: item.source, platform: item.platform, failedAt: item.lastFailureAt || 0, failures: 0 };
    cell.failures = item.consecutiveFailures;
    if (!cell.failedAt) cell.failedAt = item.lastFailureAt || 0;
    tailCells.set(key, cell);
  }
  const cellsBySource = new Map();
  for (const cell of tailCells.values()) {
    const bucket = cellsBySource.get(cell.source) || [];
    bucket.push(cell);
    cellsBySource.set(cell.source, bucket);
  }
  const affected = list.filter(s => (cellsBySource.get(s.name) || []).length).length;
  const expandAll = list.length > 0 && list.every(s => expandedRuntimeSources.has(s.name));
  const expandBtn = $('runtimeExpandAllBtn');
  if (expandBtn) expandBtn.textContent = expandAll ? '收起全部' : '展开全部';

  const excludedCount = Array.isArray(banPayload.excluded) ? banPayload.excluded.length : 0;
  setHtmlIfChanged($('runtimeStats'), [
    { label: '参与路由', value: list.length, cls: '' },
    { label: '已剔除单元格', value: excludedCount, cls: excludedCount ? 'is-attention' : '' },
    { label: '失败记录', value: tailCells.size, cls: tailCells.size ? 'is-attention' : '' },
    { label: '涉及音源', value: affected, cls: affected ? 'is-attention' : '' },
    { label: '链接缓存', value: fmtDuration((state.runtimeConfig || {}).urlCacheTtlMs || 300000), cls: '' },
  ].map(item => `<div class="stat ${item.cls}"><span>${item.label}</span><b>${item.value}</b></div>`).join(''));

  const filters = [
    { key: 'all', label: '全部音源', count: list.length },
    { key: 'banned', label: '有失败记录', count: list.filter(s => (cellsBySource.get(s.name) || []).length).length },
    { key: 'healthy', label: '无失败记录', count: list.filter(s => !(cellsBySource.get(s.name) || []).length).length },
  ];
  setHtmlIfChanged($('runtimeSummary'), filters.map(item =>
    `<button type="button" class="runtime-pill filter${runtimeFilter === item.key ? ' active' : ''}" data-rfilter="${item.key}" aria-pressed="${runtimeFilter === item.key ? 'true' : 'false'}">${item.label} <b>${item.count}</b></button>`
  ).join(''));

  if (!list.length) {
    setHtmlKeepingScroll(wrap, emptyStateHtml('还没有音源', '先在「音源管理」导入音源脚本，再回到这里查看取链与失败记录。'));
    return;
  }

  const visible = list.filter(s => {
    const cells = cellsBySource.get(s.name) || [];
    if (runtimeFilter === 'banned') return cells.length > 0;
    if (runtimeFilter === 'healthy') return cells.length === 0;
    return true;
  });
  if (!visible.length) {
    setHtmlKeepingScroll(wrap, emptyStateHtml('当前筛选没有匹配的音源', '点「全部音源」即可恢复显示。'));
  }
  else {
    const rows = visible.map(s => {
      const r = runtime[s.name] || {};
      const total = (r.successes || 0) + (r.failures || 0);
      const rate = total ? Math.round((r.successes || 0) / total * 100) : null;
      const score = Math.round((r.score || 0) * 100);
      const last = r.lastSuccessAt || r.lastFailureAt;
      const sourceCells = cellsBySource.get(s.name) || [];
      const expanded = expandedRuntimeSources.has(s.name);
      const groups = new Map();
      for (const item of sourceCells) {
        const platform = item.platform || '';
        const bucket = groups.get(platform) || [];
        bucket.push(item);
        groups.set(platform, bucket);
      }
      for (const items of groups.values()) {
        items.sort((a, b) => qualityRank(a.quality) - qualityRank(b.quality)
          || a.quality.localeCompare(b.quality));
      }
      const platformOrder = (state.platforms || []).map(item => item.code);
      const groupedPairs = Array.from(groups.entries()).sort((a, b) => {
        const ia = platformOrder.indexOf(a[0]);
        const ib = platformOrder.indexOf(b[0]);
        return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib) || a[0].localeCompare(b[0]);
      });

      const platformBadges = groupedPairs.map(([platform, items]) => {
        const hint = items.map(item => qualityLabel(item.quality)
          + (item.failures ? ` 连续失败 ${item.failures}/${limit}，已剔除出取链` : ' 已剔除出取链')).join('；');
        return `<span class="rt-platform-badge warn" title="${esc(platformNameOf(platform) + '：' + hint)}">${esc(platformShortNameOf(platform))}<b>${items.length}</b></span>`;
      }).join('');

      const health = sourceCells.length
        ? `<div class="rt-ban-summary">
            <div class="rt-ban-line">
              <span class="rt-ban-number"><b>${sourceCells.length}</b> 个已剔除单元格</span>
              <span class="rt-note">${sourceCells.length} 条失败记录</span>
              <button type="button" class="rt-detail-toggle" data-rtoggle="${esc(s.name)}" aria-expanded="${expanded}">${expanded ? '收起' : '详情'}<i>${expanded ? '▴' : '▾'}</i></button>
            </div>
            <div class="rt-platform-badges">${platformBadges}</div>
          </div>`
        : '<span class="rt-ok">全部单元格在本列前排</span>';

      const detailRows = groupedPairs.map(([platform, items]) => `
        <div class="rt-platform-row">
          <span class="ban-platform">${esc(platformNameOf(platform))}</span>
          <div class="ban-chips">${items.map(item => `
            <button type="button" class="ban-pair warn" data-rprobe-pair data-source="${esc(s.name)}" data-platform="${esc(platform)}" data-quality="${esc(item.quality)}" title="${esc(`点击探测：${platformNameOf(platform)} / ${qualityLabel(item.quality)}`)}">
              <span class="bp-quality">${esc(qualityLabel(item.quality))}</span>
              <small>${item.failures ? `连续 ${item.failures}/${limit}，已剔除` : '已剔除出取链'}</small>
            </button>`).join('')}</div>
          <button type="button" class="btn ghost small rt-platform-reset" data-rreset-platform data-source="${esc(s.name)}" data-platform="${esc(platform)}">恢复该平台单元格</button>
        </div>`).join('');
      const detail = sourceCells.length ? `
        <div class="rt-detail" ${expanded ? '' : 'hidden'}>
          <div class="rt-platforms">${detailRows}</div>
          <p class="rt-detail-hint">点击音质标签探测该单元格是否可用，探测成功会立即恢复该单元格；点“恢复该平台单元格”可手动解除剔除。</p>
        </div>` : '';

      const actions = sourceCells.length
        ? `<button type="button" class="btn ghost small" data-rprobe-source="${esc(s.name)}" title="逐个探测该音源当前被剔除的单元格">探测已剔除单元格</button>
           <button type="button" class="btn ghost small" data-ract="reset" data-name="${esc(s.name)}" title="恢复该音源所有被剔除的单元格">恢复全部</button>`
        : '';
      return `
        <div class="runtime-item${sourceCells.length ? ' has-ban' : ''}${expanded ? ' expanded' : ''}" data-rt-source="${esc(s.name)}">
          <div class="runtime-name rt-source">
            <span class="nm" title="${esc(s.name)}">${esc(s.displayName || s.name)}</span>
            ${runtimeBadge(r)}
          </div>
          <div class="rt-cell rt-score" data-label="历史成功率">
            <b>${score}%</b>
            <div class="runtime-meter" role="meter" aria-label="历史成功率（不参与路由排序）" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.max(0, Math.min(100, score))}"><i style="width:${Math.max(0, Math.min(100, score))}%"></i></div>
            ${total ? '' : '<span class="rt-note">初始</span>'}${r.consecutiveFailures ? `<span class="rt-note">连续失败 ${r.consecutiveFailures}</span>` : ''}
          </div>
          <div class="rt-cell rt-rate" data-label="成功率">
            <b>${rate == null ? '—' : rate + '%'}</b>
            <span>${rate == null ? '无样本' : `${r.successes || 0} 成功 / ${r.failures || 0} 失败`}</span>
          </div>
          <div class="rt-cell rt-latency" data-label="耗时"><b>${r.avgLatencyMs ? fmtDuration(r.avgLatencyMs) : '—'}</b></div>
          <div class="rt-cell rt-last" data-label="最近活动"><b>${last ? fmtTime(last) : '—'}</b></div>
          <div class="rt-cell rt-health" data-label="失败概览">${health}</div>
          <div class="rt-actions">${actions}</div>
          ${detail}
        </div>`;
    }).join('');
    setHtmlKeepingScroll(wrap, `<div class="runtime-head">
      <span>音源</span><span>评分</span><span>成功率</span><span>耗时</span><span>最近活动</span><span>失败概览</span><span>操作</span>
    </div>` + rows);
  }

  const probe = state.qualityProbe || {};
  setHtmlIfChanged($('switchHint'), `请求哪一档就只在该档列内尝试；测试判定不支持 / 失败 / 降级的单元格，以及客户端取链失败的单元格会立即从取链矩阵剔除（不再参与取链），到期、探测成功或重新测试通过后恢复。后台探测${probe.enabled === false ? '已关闭' : `每 ${fmtDuration(probe.intervalMs || 300000)} 跑 ${probe.batch || 3} 个单元格`}，链接缓存 <b>${fmtDuration((state.runtimeConfig || {}).urlCacheTtlMs || 300000)}</b>。`);
}

