// 管理台脚本 40：标签页、音源测试矩阵、测试流控制与命令面板。
// ---- tabs ----
const TOP_VIEWS = ['sources', 'test', 'switch', 'logs'];
const KNOWN_VIEW_HASHES = ['manage', 'test', 'sources', 'switch', 'logs'];
function switchTab(view, nav = 'push') {
  const known = KNOWN_VIEW_HASHES.includes(view);
  const topView = TOP_VIEWS.includes(view) ? view : 'sources';
  if (!importModalMask.hidden) closeImportModal();
  if (!onlineModalMask.hidden) closeOnlineModal();
  if (drawerSourceName) closeSourceDrawer();
  if (!modalMask.hidden) closeModal();
  if (!logModalMask.hidden) closeLogDetail();
  if (!updateModalMask.hidden) closeUpdateModal();
  document.querySelectorAll('.tab').forEach(t => {
    const active = t.getAttribute('data-view') === topView;
    t.classList.toggle('active', active);
    t.setAttribute('aria-selected', active ? 'true' : 'false');
    t.tabIndex = active ? 0 : -1;
  });
  document.querySelectorAll('.view').forEach(v => v.classList.toggle('active', v.id === 'view-' + topView));
  const targetHash = '#' + topView;
  if (location.hash !== targetHash) {
    // 用户主动切页时写入历史条目，后退能回到上一页而不是离开管理台；未知/旧 hash 一律规整。
    if (nav === 'replace' || !known) history.replaceState(null, '', targetHash);
    else history.pushState(null, '', targetHash);
  }
  window.scrollTo({ top: 0, behavior: 'smooth' });
  if (topView === 'test' && typeof restoreMatrixView === 'function') restoreMatrixView();
  if (topView === 'logs') {
    openLogStream();
    loadLogs(true);
    setLogPolling(true);
  }
  else {
    closeLogStream();
    setLogPolling(false);
  }
  if (topView === 'sources') maybeAutoCheckUpdates();
  // 切到取链顺序页时先对齐一次后端快照，避免停留在上次 loadState 的陈旧列尾/计数。
  if (topView === 'switch' && typeof syncOnForeground === 'function') syncOnForeground();
}
document.querySelectorAll('.tab').forEach(t => t.onclick = () => switchTab(t.getAttribute('data-view')));
document.querySelector('.tabs').addEventListener('keydown', event => {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  const tabs = Array.from(document.querySelectorAll('.tab'));
  const current = tabs.indexOf(document.activeElement);
  if (current < 0) return;
  event.preventDefault();
  let next = current;
  if (event.key === 'ArrowLeft') next = (current - 1 + tabs.length) % tabs.length;
  if (event.key === 'ArrowRight') next = (current + 1) % tabs.length;
  if (event.key === 'Home') next = 0;
  if (event.key === 'End') next = tabs.length - 1;
  tabs[next].focus();
  switchTab(tabs[next].getAttribute('data-view'));
});
function handleHashNav() {
  const view = location.hash.replace('#', '');
  const target = 'view-' + (TOP_VIEWS.includes(view) ? view : 'sources');
  const active = document.querySelector('.view.active');
  const canonical = '#' + target.replace('view-', '');
  if (active && active.id === target) {
    // hashchange 与 popstate 常在栈回退时同时触发；视图已一致时只规整非规范 hash
    // （含旧别名 #manage → #sources），避免地址栏残留旧值。
    if (location.hash !== canonical) history.replaceState(null, '', canonical);
    return;
  }
  switchTab(view, 'replace');
}
window.addEventListener('hashchange', handleHashNav);
window.addEventListener('popstate', handleHashNav);

// ---- file input ----
const drop = $('drop'), fileInput = $('fileInput');
drop.onclick = () => fileInput.click();
fileInput.onchange = () => { importFiles(fileInput.files); fileInput.value = ''; };
['dragover','dragenter'].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.add('over'); }));
['dragleave','drop'].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.remove('over'); }));
drop.addEventListener('drop', e => importFiles(e.dataTransfer.files));
$('importUrlBtn').onclick = importUrls;

// ---- test ----
let es = null;
let replacePending = false;
const stopActiveTest = message => {
  const stream = es;
  const wasActive = Boolean(stream);
  if (stream) stream.close();
  es = null;
  if (wasActive) replacePending = true;
  $('startTest').disabled = false;
  const cancel = $('cancelTest');
  if (cancel) cancel.hidden = true;
  // 所有中止路径（取消、改条件、换音源）都把进度条归零，避免旧百分比残留（flow-b F3）。
  const bar = $('progressBar');
  if (bar) bar.style.width = '0%';
  if (message) {
    $('statusLine').textContent = message;
  }
  return wasActive;
};
$('testSource').addEventListener('change', () => {
  if (stopActiveTest()) $('statusLine').textContent = '已停止上一轮测试，可以测试当前选择的音源。';
});
// 平台、档位或关键词在测试运行中被修改时，旧 SSE 仍在跑旧条件，界面会显示
// 新条件但结果对不上。发现条件变化就停掉旧任务，下一次开始测试重新建立参数。
['testPlatform', 'testQuality', 'testKeyword', 'testKeywordWy'].forEach(id => {
  const element = $(id);
  if (!element) return;
  element.addEventListener(id === 'testKeyword' || id === 'testKeywordWy' ? 'input' : 'change', () => {
    if (stopActiveTest()) $('statusLine').textContent = '测试条件已更改，已停止上一轮测试。';
  });
});
const syncTestProgress = () => {
  const bar = $('progressBar');
  const progress = $('testProgress');
  if (!bar || !progress) return;
  const value = Math.max(0, Math.min(100, parseFloat(bar.style.width) || 0));
  progress.setAttribute('aria-valuenow', String(Math.round(value)));
  progress.dataset.running = $('startTest').disabled ? 'true' : 'false';
};
const progressObserver = new MutationObserver(syncTestProgress);
progressObserver.observe($('progressBar'), { attributes: true, attributeFilter: ['style'] });
progressObserver.observe($('startTest'), { attributes: true, attributeFilter: ['disabled'] });
syncTestProgress();
const groups = new Map();
const testSearches = new Map();
const renderTestMeta = () => {
  const el = $('testMetaLine');
  if (!el) return;
  const rows = [];
  testSearches.forEach((entry, platform) => {
    if (!entry) return;
    const platformName = entry.platformName || platform;
    if (entry.found && entry.item) {
      const name = entry.item.name || '';
      const singer = entry.item.singer || '';
      rows.push(`${platformName} ${name}${singer ? ' / ' + singer : ''}`.trim());
    }
    else rows.push(`${platformName} 无结果`);
  });
  el.textContent = rows.length ? `测试歌曲：${rows.join(' · ')}` : '测试歌曲：等待搜索…';
};
let groupCount = 0;
let testColumns = [];
let testSourceCount = 0;
let testResultsLoaded = false;
let testResultsRestoring = false;
let testLoadSeq = 0;
// 音质显示顺序由后端 /api/state 的 qualityMeta.rank 统一下发（见上方 qualityRank）。

// 测试矩阵视图记忆：删除音源 / 刷新结果 / 切回测试页后保留滚动位置。
// 除了 scrollTop/scrollLeft，还记录当前可见的音源组作为锚点——上方删掉一个音源时，
// 让下面顺位上来的那一组停在原来的位置，而不是整表跳回顶部。
let matrixViewMemory = { top: 0, left: 0, anchors: [], windowTop: 0, hasWindow: false };

function readMatrixView() {
  const wrap = document.querySelector('#view-test .table-wrap');
  if (!wrap || !wrap.clientHeight) return null;
  const wrapRect = wrap.getBoundingClientRect();
  const anchors = [];
  document.querySelectorAll('#resultBody tr.tm-group-start').forEach(row => {
    if (anchors.length >= 8) return;
    const rect = row.getBoundingClientRect();
    if (rect.bottom <= wrapRect.top) return;
    anchors.push({ key: row.dataset.source || '', delta: rect.top - wrapRect.top });
  });
  return { top: wrap.scrollTop, left: wrap.scrollLeft, anchors, windowTop: window.scrollY, hasWindow: true };
}

function rememberMatrixView() {
  const view = readMatrixView();
  if (view) matrixViewMemory = view;
  return matrixViewMemory;
}

function forgetMatrixView() {
  matrixViewMemory = { top: 0, left: 0, anchors: [], windowTop: 0, hasWindow: false };
}

function restoreMatrixView(view, syncWindow) {
  const wrap = document.querySelector('#view-test .table-wrap');
  const saved = view || matrixViewMemory;
  if (!wrap || !saved || !wrap.clientHeight) return;
  wrap.scrollLeft = saved.left || 0;
  const anchors = Array.isArray(saved.anchors) ? saved.anchors : [];
  const rows = Array.from(document.querySelectorAll('#resultBody tr.tm-group-start'));
  if (anchors.length && rows.length) {
    const byKey = new Map();
    rows.forEach(row => {
      const key = row.dataset.source || '';
      if (!byKey.has(key)) byKey.set(key, row);
    });
    wrap.scrollTop = 0;
    const wrapTop = wrap.getBoundingClientRect().top;
    let applied = false;
    for (const anchor of anchors) {
      const row = byKey.get(anchor.key);
      if (!row) continue;
      const rowTop = row.getBoundingClientRect().top - wrapTop;
      wrap.scrollTop = Math.max(0, rowTop - anchor.delta);
      applied = true;
      break;
    }
    if (!applied) wrap.scrollTop = saved.top || 0;
  }
  else {
    wrap.scrollTop = saved.top || 0;
  }
  if (syncWindow && saved.hasWindow) {
    const target = saved.windowTop || 0;
    if (Math.abs(window.scrollY - target) > 1) window.scrollTo({ top: target, left: window.scrollX, behavior: 'instant' });
  }
}

// force: 音源列表变化（删除/重命名/更新等）后的强制刷新。先拿到新结果再一次性重建
// 表格，不先清空 DOM 造成高度塌陷，并在重建后恢复之前的滚动位置。
async function loadTestResults(options) {
  const force = Boolean(options && options.force);
  if (!force && (testResultsLoaded || testResultsRestoring || groups.size || es)) return;
  const seq = ++testLoadSeq;
  testResultsRestoring = true;
  const view = force ? rememberMatrixView() : null;
  if (force) {
    stopActiveTest();
    invalidateSourceTestReport();
  }
  try {
    const data = await api('/api/test/results');
    if (seq !== testLoadSeq) return;
    if (!force && (groups.size || es)) return;
    if (!data || !Array.isArray(data.results) || !data.results.length) {
      testResultsLoaded = true;
      if (force) clearResults();
      const body = $('resultBody');
      if (body && seq === testLoadSeq) body.innerHTML = '<tr><td colspan="3" class="empty"><div class="state-empty"><div class="state-empty-title">暂无测试结果</div><div class="state-empty-desc">点击「开始测试」逐个平台核验音源的实际音频。</div></div></td></tr>';
      if (force) restoreMatrixView(view, true);
      return;
    }
    restoreTestResults(data);
    testResultsLoaded = true;
    if (force) restoreMatrixView(view, true);
  }
  catch (error) {
    if (force && groups.size) {
      // 刷新失败保留旧表格，下次刷新再重试。
      toast('刷新测试结果失败：' + (error.message || '请求失败'), true);
      return;
    }
    testResultsLoaded = true;
    const body = $('resultBody');
    if (body && seq === testLoadSeq) mountErrorState(body, error.message, () => { testResultsLoaded = false; loadTestResults(); });
  }
  finally {
    if (seq === testLoadSeq) testResultsRestoring = false;
  }
}

function restoreTestResults(data) {
  const plan = data.plan || {};
  const results = data.results || [];
  testSearches.clear();
  (data.searches || []).forEach(item => {
    if (item && item.platform) testSearches.set(item.platform, item);
  });
  renderTestMeta();
  const sources = Array.isArray(plan.sources) && plan.sources.length
    ? plan.sources
    : [...new Set(results.map(item => item.source).filter(Boolean))];
  const platforms = Array.isArray(plan.platforms) && plan.platforms.length
    ? plan.platforms
    : [...new Set(results.map(item => item.platform).filter(Boolean))];
  if (!sources.length || !platforms.length) return;
  // 结果里的 source 是展示名，删除音源接口需要真实文件名；优先用 plan.sourceFiles（与 sources 同序），
  // 旧报告没有 sourceFiles 时再从当前音源列表按展示名反查。
  const sourceFiles = Array.isArray(plan.sourceFiles) && plan.sourceFiles.length
    ? plan.sourceFiles
    : sources.map(name => resolveSourceFile(name));
  prepareGrid(sources, platforms, plan.quality || 'all', sourceFiles);
  results.forEach(item => addResult(item));
  const done = data.done;
  if (done) {
    const passed = Number(done.passed) || 0;
    const degraded = Number(done.degraded) || 0;
    const failed = Number(done.failed) || 0;
    const skipped = Number(done.skipped) || 0;
    const usable = passed + degraded;
    const aborted = Boolean(done.aborted);
    const completed = Number(done.completed) || (Number(done.total) || 0) + skipped;
    const planned = Number(done.planned) || completed;
    const summary = `可用 ${usable} / 已测 ${Number(done.total) || 0}${skipped ? ` + 跳过 ${skipped}` : ''}（通过 ${passed} · 降级 ${degraded} · 失败 ${failed}）`;
    const reasonText = aborted && done.reason ? `（${done.reason}）` : '';
    $('statusLine').textContent = aborted
      ? `已恢复上次中止的测试${reasonText}：完成 ${completed} / 计划约 ${planned} · 失败 ${failed}${skipped ? ` · 跳过 ${skipped}` : ''} · 耗时 ${(Number(done.ms || 0) / 1000).toFixed(1)}s`
      : `已恢复上次测试：${summary} · 耗时 ${(Number(done.ms || 0) / 1000).toFixed(1)}s`;
    $('progressBar').style.width = aborted ? Math.min(100, Math.round(completed / Math.max(1, planned) * 100)) + '%' : '100%';
  }
  else {
    $('statusLine').textContent = data.error
      ? `已恢复上次未完成的测试（${data.error.message || '连接中断'}）`
      : `已恢复上次测试的 ${results.length} 条结果`;
    $('progressBar').style.width = '0%';
  }
}

function clearResults() {
  stopActiveTest();
  invalidateSourceTestReport();
  if (typeof forgetMatrixView === 'function') forgetMatrixView();
  groups.clear();
  testSearches.clear();
  renderTestMeta();
  groupCount = 0;
  testColumns = [];
  testSourceCount = 0;
  latestTestResults.clear();
  const table = $('resultTable');
  if (table) table.querySelector('thead').innerHTML = '<tr><th class="tm-source">音源</th><th class="tm-platform">平台</th><th>音质（开始测试后按音质展开）</th></tr>';
  $('resultBody').innerHTML = '<tr><td colspan="3" class="empty"><div class="state-empty"><div class="state-empty-title">暂无测试结果</div><div class="state-empty-desc">点击「开始测试」逐个平台核验音源的实际音频。</div></div></td></tr>';
  $('progressBar').style.width = '0%';
  $('statusLine').textContent = '就绪。';
  if (typeof updateWeakSkipHint === 'function') updateWeakSkipHint([], null);
  updateTestCounts();
}

async function clearTestResults() {
  if (!await confirmDialog('清空当前所有测试结果和失败记录？', {
    title: '清空测试结果',
    message: '会删除已保存的测试结果和失败记录，且无法恢复。',
    danger: true,
    okText: '清空',
  })) return;
  testLoadSeq++;
  testResultsLoaded = true;
  clearResults();
  try { await api('/api/test/results/clear', { method: 'POST' }); }
  catch (e) { toast('清空持久化结果失败：' + (e.message || '请求失败'), true); }
}
$('clearTest').onclick = clearTestResults;

// ---- 音质详情弹窗 ----
let modalResult = null;
const modalMask = $('modalMask');

function openModal(r) {
  const url = safeHttpUrl(r.url);
  modalResult = Object.assign({}, r, { url });
  $('mQuality').textContent = (qualityMeta().label || {})[r.quality] || r.quality || '—';
  const st = $('mStatus');
  const reason = testFailureLabel(r);

  // Single-source results follow the LX-M checker: open the modal to inspect
  // the probe size, measured bitrate, detected format and validation reason.
  st.className = 'pill ' + (r.skipped ? 'warn' : (r.degraded ? 'warn' : (r.ok ? 'ok' : 'bad')));
  const statusText = r.skipped ? (reason ? `跳过 · ${reason}` : '跳过')
    : (r.degraded ? (r.verified ? '降级（大小核对）' : '降级可用')
      : (r.ok ? (r.verified ? '档位核对通过' : '成功（码率校验）')
        : (reason || (/防盗/.test(r.error || '') ? '防盗链'
          : (/不是音频/.test(r.error || '') ? '非音频'
            : (/格式不符/.test(r.error || '') ? '格式不符'
              : (/音质不符|无法匹配|疑似/.test(r.error || '') ? '音质不符' : '失败')))))));
  st.textContent = statusText;
  const failedLabel = reason || '不可用';
  const labelOf = qualityMeta().label || {};
  const actualLabel = r.actualQuality ? (labelOf[r.actualQuality] || r.actualQuality) : '—';
  const verifiedResult = r.ok || r.degraded || r.verified || r.actualQuality;
  const judgment = r.skipped
    ? (r.failureKind === 'unsupported' ? '未测试（卡密/权限不支持该平台或音质）'
      : r.failureKind === 'search' ? '未测试（搜索无匹配）'
        : r.failureKind === 'rate-limit' || r.failureKind === 'budget' ? '未测试（本轮不消耗预算/限流）'
          : '未测试（源未声明或不适用）')
    : r.degraded ? '可播放，但实际档位低于请求；客户端可用，但不是目标档位'
      : r.ok ? (r.verified ? '音质匹配（大小已核对）' : '音质匹配（码率校验）')
        : failedLabel;
  const rows = [
    ['原因分类', reason || '—'],
    ['大小', r.size ? fmtSize(r.size) : '—'],
    ['实测码率', r.kbps ? `${r.kbps} kbps` : '未测得'],
    ['格式', r.format || '—'],
    ['实际档位', actualLabel],
    ['档位核对', (r.skipped || !verifiedResult) ? '未测试（未获得可验证链接）' : (r.verified ? (r.actualQuality ? `按声明大小比对（${actualLabel}）` : '已比对声明大小') : '无声明大小，按码率/格式校验')],
    ...(r.expectedSize != null ? [['预期大小', `${r.expectedSize} MB`]] : []),
    ...(r.actualSize != null ? [['实测大小', `${r.actualSize} MB`]] : []),
    ...(r.range ? [['码率区间', r.range]] : []),
    ['耗时', r.ms != null ? r.ms + ' ms' : '—'],
    ['HTTP 状态', r.status ? String(r.status) : '—'],
    ['判定', judgment, !r.ok && !r.degraded && !r.skipped],
    ['原始错误', r.error || (r.ok ? '无' : '—'), !r.ok && !r.degraded && !r.skipped],
    ...(r.hint ? [['处理建议', r.hint + (r.retryable ? '；该错误可重试' : '；该错误不建议直接重试')]] : []),
  ];
  $('mBody').innerHTML = rows.map(([k, v, isErr]) => `<div class="kv${isErr ? ' err' : (r.degraded && k === '判定' ? ' warn' : '')}"><span class="k">${esc(k)}</span><span class="v">${esc(v)}</span></div>`).join('');
  const hasUrl = Boolean(url);
  $('mOpen').style.display = hasUrl ? '' : 'none';
  $('mCopy').style.display = hasUrl ? '' : 'none';
  const deleteBtn = $('mDeleteSource');
  if (deleteBtn && deleteBtn.dataset) {
    const sourceName = r.source || '';
    deleteBtn.hidden = !sourceName;
    deleteBtn.dataset.source = sourceName;
    if (typeof deleteBtn.setAttribute === 'function') {
      deleteBtn.setAttribute('aria-label', sourceName ? `删除音源 ${sourceName}（不可恢复）` : '删除音源');
    }
  }
  if (hasUrl) $('mOpen').href = url;
  const audioWrap = $('mAudioWrap');
  const audio = $('mAudio');
  if (audio && audioWrap) {
    if (hasUrl) {
      const current = typeof audio.getAttribute === 'function' ? audio.getAttribute('src') : audio.src;
      if (current !== url) audio.src = url;
      audioWrap.hidden = false;
    }
    else {
      if (typeof audio.pause === 'function') audio.pause();
      if (typeof audio.removeAttribute === 'function') audio.removeAttribute('src');
      try { if (typeof audio.load === 'function') audio.load(); } catch (e) {}
      audioWrap.hidden = true;
    }
  }
  modalMask.hidden = false;
  if (typeof markOverlayOpened === 'function') markOverlayOpened(modalMask);
}

function closeModal() {
  const audio = $('mAudio');
  if (audio && typeof audio.pause === 'function') {
    audio.pause();
    try { audio.currentTime = 0; } catch (e) {}
  }
  if (audio && typeof audio.removeAttribute === 'function') audio.removeAttribute('src');
  const audioWrap = $('mAudioWrap');
  if (audioWrap) audioWrap.hidden = true;
  modalMask.hidden = true;
  modalResult = null;
  document.querySelectorAll('.tm-cell.open').forEach(el => el.classList.remove('open'));
}

$('mClose').onclick = closeModal;
modalMask.addEventListener('click', e => { if (e.target === modalMask) closeModal(); });
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;
  const layer = activeLayer();
  if (!layer) return;
  if (layer.id === 'cmdkMask') closeCmdk();
  else if (layer.id === 'logModalMask') closeLogDetail();
  else if (layer.id === 'sourceDrawerMask') closeSourceDrawer();
  else if (layer.id === 'importModalMask') closeImportModal();
  else if (layer.id === 'dedupeModalMask') closeDedupeModal();
  else if (layer.id === 'onlineModalMask') closeOnlineModal();
  else if (layer.id === 'modalMask') closeModal();
  else if (layer.id === 'updateModalMask') closeUpdateModal();
  else if (layer.id === 'weakSkipMask') closeWeakSkipPanel();
});
$('mCopy').onclick = async () => {
  if (!modalResult || !modalResult.url) return;
  try {
    await copyText(modalResult.url);
    toast('链接已复制');
  }
  catch (e) {
    toast('复制失败：浏览器未授权剪贴板，可手动复制链接，或点「打开链接」查看。', true);
  }
};
$('mDeleteSource').onclick = () => {
  const source = $('mDeleteSource').dataset.source;
  if (!source) return;
  closeModal();
  deleteTestSources([source]);
};

function matrixQualityLabel(q) {
  return (qualityMeta().label || {})[q] || q;
}

function matrixQualityList(quality) {
  if (quality && quality !== 'all') return [quality];
  return (state.qualities || []).slice();
}

function testStatusOf(r) {
  if (!r) return null;
  if (r.skipped && r.failureKind === 'unsupported') return { cls: 'unsupported', text: '不支持', sub: '' };
  if (r.skipped) return { cls: 'skip', text: '跳过', sub: testFailureLabel(r) || '' };
  if (r.degraded) return { cls: 'warn', text: '降级', sub: r.actualQuality ? matrixQualityLabel(r.actualQuality) : (r.kbps ? r.kbps + 'k' : '') };
  if (r.ok) return { cls: 'ok', text: '通过', sub: r.kbps ? r.kbps + 'k' : '' };
  return { cls: 'bad', text: testFailureLabel(r) || '失败', sub: r.kbps ? r.kbps + 'k' : '' };
}

// 状态 → el-tag 形态（ok/warn/bad/info），失败原因直接写在标签里，不再靠色点猜。
function testTagClass(st) {
  if (!st) return 'info';
  if (st.cls === 'ok') return 'ok';
  if (st.cls === 'warn') return 'warn';
  if (st.cls === 'bad') return 'bad';
  return 'info';
}

function renderTestCell(cell, r) {
  const st = testStatusOf(r);
  cell.td.className = 'tm-cell' + (st ? ' ' + st.cls : ' tm-empty');
  if (!st) {
    cell.td.innerHTML = '<span class="tm-empty-mark" aria-hidden="true">—</span>';
    cell.td.removeAttribute('title');
    cell.td.removeAttribute('aria-label');
    return;
  }
  const tag = testTagClass(st);
  const label = st.text || '未知';
  cell.td.innerHTML = `<span class="tm-tag ${tag}" role="img" aria-label="${esc(label)}${st.sub ? ' ' + esc(st.sub) : ''}">${esc(label)}${st.sub ? `<em>${esc(st.sub)}</em>` : ''}</span>`;
  cell.td.title = [
    matrixQualityLabel(r.quality),
    st.text,
    st.sub ? `实际 ${st.sub}` : '',
    r.actualQuality ? `实际 ${matrixQualityLabel(r.actualQuality)}` : '',
    testFailureLabel(r),
    r.format,
    r.kbps ? r.kbps + ' kbps' : '',
    r.error,
    r.hint,
  ].filter(Boolean).join(' · ');
  cell.td.setAttribute('aria-label', `${matrixQualityLabel(r.quality)}：${st.text}${st.sub ? ' ' + st.sub : ''}`);
}

// 音质列头下的副标题，只对已知档位给一句人话解释（Element 表头双行样式）。
const QUALITY_HINTS = { master: '最高', jymaster: '母带', hires: '高清', flac24bit: '24bit', flac: '无损', '320k': '有损', '128k': '标准' };

function rebuildTestHead() {
  const table = $('resultTable');
  if (!table) return;
  const head = testColumns.map(q => {
    const hint = QUALITY_HINTS[q] || '';
    return `<th class="tm-q" title="${esc(q)}">${esc(matrixQualityLabel(q))}${hint ? `<small>${esc(hint)}</small>` : ''}</th>`;
  }).join('');
  table.querySelector('thead').innerHTML = `<tr><th class="tm-source">音源</th><th class="tm-platform">平台</th>${head}</tr>`;
}

function openTestCell(td) {
  const tr = td.closest('tr');
  if (!tr) return;
  const key = (tr.dataset.source || '') + '\u0000' + (tr.dataset.platform || '');
  const g = groups.get(key);
  if (!g) return;
  const cell = td.dataset.quality ? g.cells.get(td.dataset.quality) : null;
  const result = (cell && cell.result) || (td.classList.contains('tm-row-note') ? g.platformResult : null);
  if (!result) {
    toast('该单元格还没有测试结果，先运行测试再来查看。', true);
    return;
  }
  document.querySelectorAll('.tm-cell.open').forEach(el => el.classList.remove('open'));
  td.classList.add('open');
  openModal(result);
}

// ---- 音源详情抽屉：最近一次测试结果 ----
// /api/test/results 只有“最近一轮”报告，抽屉里按音源过滤后展示，避免把
// 其它音源的结果混进来。短期缓存 10 秒，同一次打开不会重复拉整份报告。
const SOURCE_TEST_CACHE_MS = 10000;
let sourceTestReport = null;
let sourceTestReportAt = 0;
let sourceTestReportLoading = null;

function invalidateSourceTestReport() {
  sourceTestReport = null;
  sourceTestReportAt = 0;
}

async function loadSourceTestReport(force) {
  if (!force && sourceTestReport && Date.now() - sourceTestReportAt < SOURCE_TEST_CACHE_MS) return sourceTestReport;
  if (sourceTestReportLoading) return sourceTestReportLoading;
  sourceTestReportLoading = api('/api/test/results')
    .then(data => {
      sourceTestReport = data || null;
      sourceTestReportAt = Date.now();
      return sourceTestReport;
    })
    .finally(() => { sourceTestReportLoading = null; });
  return sourceTestReportLoading;
}

function sourceTestRowsOf(report, source) {
  const rows = report && Array.isArray(report.results) ? report.results : [];
  const file = String((source && source.name) || '');
  const display = String((source && (source.displayName || source.name)) || '');
  return rows.filter(item => {
    const itemFile = String((item && item.sourceFile) || '');
    // 新记录带 sourceFile，按文件名精确匹配；旧记录没有这个字段，退回按展示名。
    if (itemFile) return itemFile === file;
    return Boolean(display) && String((item && item.source) || '') === display;
  });
}

function sourceTestDoneOf(report, source) {
  const list = report && report.done && Array.isArray(report.done.sources) ? report.done.sources : [];
  const file = String((source && source.name) || '');
  return list.find(item => String((item && item.sourceFile) || '') === file) || null;
}

function sourceTestChip(r) {
  const st = testStatusOf(r);
  // 与测试矩阵同一套标签形态：颜色表示状态，标签正文写音质，非通过状态在 em 里补原因。
  const tag = !st ? 'info' : (st.cls === 'ok' ? 'ok' : st.cls === 'warn' ? 'warn' : st.cls === 'bad' ? 'bad' : 'info');
  const quality = clientColumnQuality(r.quality) || r.quality;
  const label = quality ? matrixQualityLabel(quality) : (st ? st.text : '未测');
  const em = !quality
    ? ''
    : (tag === 'warn' ? (st.sub || '降级') : (tag === 'bad' || tag === 'info' ? (st.text || '') : ''));
  const title = [
    quality ? matrixQualityLabel(quality) : '平台级结果',
    st ? st.text : '未测',
    r.actualQuality && r.actualQuality !== quality ? `实际 ${matrixQualityLabel(r.actualQuality)}` : '',
    r.format || '',
    r.kbps ? r.kbps + ' kbps' : '',
    r.error || '',
    r.hint || '',
  ].filter(Boolean).join(' · ');
  return `<span class="drawer-test-chip" title="${esc(title)}"><span class="tm-tag ${tag}">${esc(label)}${em ? `<em>${esc(em)}</em>` : ''}</span></span>`;
}

function renderSourceTestSection(source, report) {
  const rows = sourceTestRowsOf(report, source);
  const at = report && Number(report.updatedAt) ? fmtTime(report.updatedAt) : '';
  if (!rows.length) {
    const hasReport = Boolean(report && ((Array.isArray(report.results) && report.results.length) || report.plan || report.done));
    if (!hasReport) {
      return '<h4>最近测试</h4><p class="drawer-test-note">还没有测试记录。点下方「测试音源」跑一轮，各平台与音质的结果会显示在这里。</p>';
    }
    return `<h4>最近测试</h4><p class="drawer-test-note">${report && report.running ? '正在测试中，' : ''}最近一轮测试${at ? `（${at}）` : ''}没有包含这个音源。</p>`;
  }
  const done = sourceTestDoneOf(report, source);
  const countOf = cls => rows.filter(item => (testStatusOf(item) || {}).cls === cls).length;
  const passed = done ? Number(done.passed) || 0 : countOf('ok');
  const degraded = done ? Number(done.degraded) || 0 : countOf('warn');
  const skipped = done ? Number(done.skipped) || 0 : countOf('skip') + countOf('unsupported');
  const failed = done
    ? (Number(done.failed) || Math.max(0, (Number(done.total) || 0) - passed - degraded))
    : countOf('bad');
  const usable = passed + degraded;
  const total = done ? Number(done.total) || 0 : passed + degraded + failed;
  const order = (state.platforms || []).map(item => item.code);
  const grouped = new Map();
  rows.forEach(item => {
    const code = item.platform || '';
    if (!grouped.has(code)) grouped.set(code, []);
    grouped.get(code).push(item);
  });
  const codes = Array.from(grouped.keys()).sort((a, b) => {
    const ia = order.indexOf(a);
    const ib = order.indexOf(b);
    return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib) || String(a).localeCompare(String(b));
  });
  const groups = codes.map(code => {
    const list = grouped.get(code).slice().sort((a, b) =>
      qualityRank(a.quality) - qualityRank(b.quality) || String(a.quality || '').localeCompare(String(b.quality || '')));
    return `<div class="drawer-test-group">
      <span class="drawer-test-platform">${esc(platformNameOf(code))}</span>
      <span class="drawer-test-chips">${list.map(sourceTestChip).join('')}</span>
    </div>`;
  }).join('');
  const summary = [
    `${at || '最近一轮'}`,
    total ? `可用 ${usable}/${total}` : '只有平台级结果',
    `通过 ${passed}`,
    degraded ? `降级 ${degraded}` : '',
    failed ? `失败 ${failed}` : '',
    skipped ? `跳过 ${skipped}` : '',
    report && report.running ? '测试进行中' : '',
  ].filter(Boolean).join(' · ');
  return `<h4>最近测试</h4><p class="drawer-test-summary">${esc(summary)}</p><div class="drawer-test-groups">${groups}</div>`;
}

async function mountSourceTestSection(name) {
  const host = $('sourceDrawerBody');
  const section = host && host.querySelector('[data-drawer-tests]');
  if (!section) return;
  section.dataset.for = name;
  const source = (state.sources || []).find(item => item.name === name);
  if (!source) return;
  const isCurrent = () => {
    const live = $('sourceDrawerBody');
    const target = live && live.querySelector('[data-drawer-tests]');
    return Boolean(target && target.dataset.for === name && drawerSourceName === name);
  };
  const apply = html => {
    const live = $('sourceDrawerBody');
    const target = live && live.querySelector('[data-drawer-tests]');
    if (!target || target.dataset.for !== name || drawerSourceName !== name) return;
    if (target.innerHTML !== html) target.innerHTML = html;
  };
  try {
    const report = await loadSourceTestReport();
    if (!isCurrent()) return;
    apply(renderSourceTestSection(source, report));
  }
  catch (error) {
    apply(`<h4>最近测试</h4><p class="drawer-test-note">读取测试结果失败：${esc(error.message || '请求失败')}</p>`);
  }
}

function platformNameOf(code) {
  const item = state.platforms.find(platform => platform.code === code);
  return item ? item.name : (code || '—');
}

function platformShortNameOf(code) {
  const name = platformNameOf(code);
  return name.replace(/音乐$/, '') || name;
}

// ---- 音源 × 平台 × 音质 矩阵表 ----
// 结果里的 source 是展示名，删除音源接口需要真实文件名。把展示名解析成当前列表里的文件名。
function resolveSourceFile(name) {
  const value = String(name || '');
  if (!value) return '';
  const list = state.sources || [];
  if (list.some(item => item.name === value)) return value;
  const hit = list.find(item => (item.displayName || item.name) === value);
  return hit ? hit.name : value;
}

// 删除按钮放在音源列名字下方（多个平台行共用 rowspan 单元格），不再单开“操作”列。
function testSourceCellHtml(source, sourceFile, rowspan) {
  const span = rowspan && rowspan > 1 ? ` rowspan="${rowspan}"` : '';
  const file = sourceFile || resolveSourceFile(source);
  return `<td class="tm-source"${span} title="${esc(source || '')}">
      <div class="tm-source-inner">
        <span class="tm-source-name">${esc(source || '')}</span>
        <button type="button" class="tm-source-delete" tabindex="-1" data-test-delete-source="${esc(file || source || '')}" title="删除音源 ${esc(source || '')}（不可恢复）" aria-label="删除音源 ${esc(source || '')}">删除</button>
      </div>
    </td>`;
}

function ensureTestRow(source, platform, platformName, sourceFile) {
  const key = (source || '') + '\u0000' + (platform || '');
  let g = groups.get(key);
  if (g) return g;
  const tbody = $('resultBody');
  if (tbody.querySelector('td.empty')) tbody.innerHTML = '';
  const tr = document.createElement('tr');
  tr.dataset.source = source || '';
  tr.dataset.platform = platform || '';
  const file = sourceFile || resolveSourceFile(source);
  tr.innerHTML = testSourceCellHtml(source, file, 1)
    + `<td class="tm-platform">${esc(platformName || platformNameOf(platform))}</td>`;
  tbody.appendChild(tr);
  g = { source, sourceFile: file, platform, row: tr, cells: new Map(), results: [], platformResult: null };
  testColumns.forEach(q => {
    const td = document.createElement('td');
    td.className = 'tm-cell';
    td.dataset.quality = q;
    tr.appendChild(td);
    g.cells.set(q, { td, result: null });
  });
  groups.set(key, g);
  groupCount += 1;
  return g;
}

// 一个音源占多行（每个平台一行），左侧音源单元格用 rowspan 合并，和 Excel 一样紧凑。
function prepareGrid(sources, platforms, quality, sourceFiles) {
  groups.clear();
  groupCount = 0;
  testSourceCount = sources.length;
  testColumns = matrixQualityList(quality);
  rebuildTestHead();
  const tbody = $('resultBody');
  tbody.innerHTML = '';
  sources.forEach((source, sourceIndex) => {
    const sourceFile = (Array.isArray(sourceFiles) && sourceFiles[sourceIndex]) || resolveSourceFile(source);
    platforms.forEach((code, index) => {
      const tr = document.createElement('tr');
      tr.dataset.source = source || '';
      tr.dataset.platform = code || '';
      if (index === 0) {
        tr.classList.add('tm-group-start');
        if (sourceIndex === sources.length - 1) tr.classList.add('tm-group-last-start');
      }
      const sourceCell = index === 0 ? testSourceCellHtml(source, sourceFile, platforms.length) : '';
      const cells = testColumns.map(q => `<td class="tm-cell" data-quality="${esc(q)}"></td>`).join('');
      tr.innerHTML = `${sourceCell}<td class="tm-platform">${esc(platformNameOf(code))}</td>${cells}`;
      tbody.appendChild(tr);
      const g = { source, sourceFile, platform: code, row: tr, cells: new Map(), results: [], platformResult: null };
      testColumns.forEach(q => {
        g.cells.set(q, { td: tr.querySelector(`td[data-quality="${q}"]`), result: null });
      });
      groups.set((source || '') + '\u0000' + (code || ''), g);
      groupCount += 1;
    });
  });
  if (!groupCount) {
    tbody.innerHTML = `<tr><td colspan="${testColumns.length + 2}" class="empty"><div class="state-empty"><div class="state-empty-title">没有可测试的音源或平台</div><div class="state-empty-desc">先在「音源管理」导入音源，或检查平台与音质筛选条件。</div></div></td></tr>`;
  }
  updateTestCounts();
}

// 平台级结果（如「该音源未声明此平台」）没有音质档位，占不到任何一列；
// 把整行合并成一格提示，避免出现一行空白、看起来像漏测。
function renderPlatformRowNote(g, r) {
  if (g.results.some(item => item && item.quality)) return;
  const st = testStatusOf(r);
  const text = st && st.cls === 'unsupported'
    ? '不支持 · 该音源未声明此平台'
    : (st ? st.text : (testFailureLabel(r) || '未测试'));
  const td = document.createElement('td');
  td.className = 'tm-cell tm-row-note' + (st ? ' ' + st.cls : '');
  td.colSpan = Math.max(1, testColumns.length);
  td.innerHTML = `<span class="tm-row-note-text">${esc(text)}</span>`;
  td.title = [r.error, r.hint].filter(Boolean).join(' · ');
  td.setAttribute('aria-label', text);
  g.platformResult = r;
  g.cells.forEach(cell => cell.td.remove());
  g.cells.clear();
  g.row.appendChild(td);
}

function addResult(r) {
  const key = (r.source || '') + '\u0000' + (r.platform || '');
  let g = groups.get(key);
  if (!g) g = ensureTestRow(r.source, r.platform, r.platformName || platformNameOf(r.platform), r.sourceFile);
  rememberTestResult(r);
  g.results.push(r);
  const columnQuality = clientColumnQuality(r.quality);
  const cell = g.cells.get(columnQuality);
  if (cell) {
    cell.result = Object.assign({}, r, { quality: columnQuality });
    renderTestCell(cell, cell.result);
  }
  else if (!columnQuality && !g.platformResult) {
    renderPlatformRowNote(g, r);
  }
  updateTestCounts();
}

// 键盘导航：只把有结果的单元格放进 Tab 顺序（roving tabindex），
// 方向键在矩阵内移动，Enter/Space 打开详情（flow-b F1）。
function refreshCellTabStops(active) {
  const body = $('resultBody');
  if (!body) return;
  const cells = Array.from(body.querySelectorAll('td.tm-cell'));
  const openable = cells.filter(td => !td.classList.contains('tm-empty'));
  cells.forEach(td => { td.tabIndex = -1; });
  const pick = active && openable.includes(active) ? active : openable[0];
  if (pick) {
    pick.tabIndex = 0;
    if (!pick.getAttribute('role')) pick.setAttribute('role', 'button');
  }
  return openable;
}

function updateTestCounts() {
  const count = $('testResultCount');
  if (!count) return;
  refreshCellTabStops();
  if (!groupCount) { count.textContent = ''; return; }
  count.textContent = `${testSourceCount} 个音源 · ${groupCount} 行（音源×平台） · ${testColumns.length} 个音质 · 点击单元格看详情`;
}

const testResultBody = $('resultBody');
if (testResultBody) {
  testResultBody.addEventListener('click', e => {
    const weakOpen = e.target.closest('button[data-weak-sourcefile]');
    if (weakOpen) {
      e.preventDefault();
      openWeakSkipPanel(weakOpen.getAttribute('data-weak-sourcefile'));
      return;
    }
    const del = e.target.closest('button[data-test-delete-source]');
    if (del) {
      e.preventDefault();
      e.stopPropagation();
      deleteTestSources([del.getAttribute('data-test-delete-source')], del);
      return;
    }
    const td = e.target.closest('td.tm-cell');
    if (td) openTestCell(td);
  });
  const moveCellFocus = (cell, key) => {
    const row = cell.closest('tr');
    if (!row) return null;
    const rowCells = Array.from(row.querySelectorAll('td.tm-cell'));
    const col = rowCells.indexOf(cell);
    if (key === 'Home') return rowCells[0] || null;
    if (key === 'End') return rowCells[rowCells.length - 1] || null;
    if (key === 'ArrowLeft' || key === 'ArrowRight') {
      return rowCells[col + (key === 'ArrowRight' ? 1 : -1)] || null;
    }
    const rows = Array.from(testResultBody.querySelectorAll('tr'));
    const step = key === 'ArrowDown' ? 1 : -1;
    for (let index = rows.indexOf(row) + step; index >= 0 && index < rows.length; index += step) {
      const candidate = Array.from(rows[index].querySelectorAll('td.tm-cell'))[col];
      if (candidate) return candidate;
    }
    return null;
  };
  testResultBody.addEventListener('focusin', e => {
    const cell = e.target.closest('td.tm-cell');
    if (cell && !cell.classList.contains('tm-empty')) refreshCellTabStops(cell);
  });
  testResultBody.addEventListener('keydown', e => {
    const cell = e.target.closest('td.tm-cell');
    if (!cell) return;
    if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
      if (cell.classList.contains('tm-empty')) return;
      e.preventDefault();
      openTestCell(cell);
      return;
    }
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) return;
    const target = moveCellFocus(cell, e.key);
    if (!target) return;
    e.preventDefault();
    refreshCellTabStops(target);
    target.focus();
    testResultBody.querySelectorAll('td.tm-cell.is-focus').forEach(td => {
      if (td !== target) td.classList.remove('is-focus');
    });
    target.classList.add('is-focus');
  });
}

let lastWeakSkipped = [];
let weakHintHours = 12;
let skipWeakOnce = false;
let weakPanelData = null;

function weakRemainText(timestamp) {
  const until = Number(timestamp) || 0;
  if (!until) return '—';
  const left = until - Date.now();
  if (left <= 0) return '可重测';
  return `剩余 ${Math.max(1, Math.ceil(left / 3600000))} 小时`;
}

function fmtWeakTime(timestamp) {
  const at = Number(timestamp) || 0;
  if (!at) return '—';
  try { return new Date(at).toLocaleString('zh-CN', { hour12: false }); }
  catch (e) { return '—'; }
}

function updateWeakSkipHint(list, settings) {
  lastWeakSkipped = Array.isArray(list) ? list.slice() : [];
  const hours = Number(settings && settings.retestHours);
  if (hours) weakHintHours = hours;
  const btn = $('weakSkipBtn');
  if (!btn) return;
  btn.hidden = !lastWeakSkipped.length;
  btn.textContent = lastWeakSkipped.length ? `查看弱源（${lastWeakSkipped.length}）` : '查看弱源（0）';
  if (typeof btn.setAttribute === 'function') {
    btn.setAttribute('aria-label', lastWeakSkipped.length ? `查看 ${lastWeakSkipped.length} 个被跳过的弱源` : '查看弱源');
  }
}

function weakHintText() {
  if (typeof lastWeakSkipped === 'undefined') return '';
  return lastWeakSkipped.length ? ` · ${lastWeakSkipped.length} 个弱源跳过（${weakHintHours} 小时内不重测）` : '';
}

function renderWeakGridRows(items) {
  const body = $('resultBody');
  if (!body || !items || !items.length) return;
  const columns = Math.max(1, (testColumns || []).length);
  const rows = items.map(item => {
    const file = String(item.sourceFile || '');
    const name = String(item.source || file || '未知音源');
    const streak = Number(item.zeroStreak) || 0;
    const long = item.longWeak ? ' · 长期弱源' : '';
    return '<tr class="tm-weak-row">' +
      `<td class="tm-weak-source"><span class="tm-source-name">${esc(name)}</span> <span class="badge weak-badge">弱源</span></td>` +
      '<td class="tm-weak-platform">全部平台</td>' +
      `<td class="tm-weak-cell" colspan="${columns}"><button type="button" class="tm-weak-btn" data-weak-sourcefile="${esc(file)}">本轮跳过：连续 ${streak} 轮 0 通过 · ${weakRemainText(item.skipUntil)}${long} · 查看</button></td>` +
      '</tr>';
  }).join('');
  body.querySelectorAll('tr.tm-weak-row').forEach(row => row.remove());
  body.insertAdjacentHTML('beforeend', rows);
}

function closeWeakSkipPanel() {
  const mask = $('weakSkipMask');
  if (!mask) return;
  mask.hidden = true;
  if (typeof syncLayerIsolation === 'function') syncLayerIsolation();
  const btn = $('weakSkipBtn');
  if (btn && typeof btn.focus === 'function' && !btn.hidden) btn.focus();
}

async function openWeakSkipPanel(highlightSource) {
  const mask = $('weakSkipMask');
  if (!mask) return;
  mask.hidden = false;
  if (typeof markOverlayOpened === 'function') markOverlayOpened(mask);
  if (typeof syncLayerIsolation === 'function') syncLayerIsolation();
  try { await loadWeakSkipPanel(); }
  catch (e) { toast('弱源列表加载失败：' + (e.message || '网络错误'), true); }
  if (!highlightSource) return;
  const target = Array.from($('weakBody').querySelectorAll('tr'))
    .find(row => row.dataset && row.dataset.weakFile === highlightSource);
  if (target) {
    target.classList.add('is-highlight');
    if (typeof target.scrollIntoView === 'function') target.scrollIntoView({ block: 'nearest' });
  }
}

async function loadWeakSkipPanel() {
  const data = await api('/api/test/weak');
  weakPanelData = data || {};
  const settings = weakPanelData.settings || {};
  const hours = $('weakRetestHours');
  if (hours) hours.value = String(Number(settings.retestHours) || 12);
  const days = $('weakLongDays');
  if (days) {
    const value = String(Number(settings.longWeakDays) || 30);
    if (!Array.from(days.options).some(option => option.value === value)) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = value + ' 天';
      days.appendChild(option);
    }
    days.value = value;
  }
  const items = Array.from(weakPanelData.skipped || []);
  const body = $('weakBody');
  if (body) {
    body.innerHTML = items.length ? items.map(item => {
      const file = String(item.sourceFile || '');
      const name = String(item.source || file || '未知音源');
      const long = item.longWeak
        ? ` <span class="badge weak-long">长期弱源（${Number(settings.longWeakDays) || 30} 天）</span>`
        : '';
      return '<tr data-weak-file="' + esc(file) + '">' +
        `<td class="weak-name"><span class="tm-source-name">${esc(name)}</span>${long}</td>` +
        `<td class="weak-streak mono">${Number(item.zeroStreak) || 0} 轮</td>` +
        `<td class="weak-last mono">${fmtWeakTime(item.lastFullRunAt)}</td>` +
        `<td class="weak-until mono">${weakRemainText(item.skipUntil)}</td>` +
        `<td class="weak-actions"><button class="btn ghost small" data-weak-reset="${esc(file)}">解除</button><button class="btn small" data-weak-retest="${esc(file)}">重测</button></td>` +
        '</tr>';
    }).join('') : '<tr><td colspan="5" class="weak-empty">当前没有被跳过的弱源。</td></tr>';
  }
  $('weakSkipCount').textContent = items.length ? `${items.length} 个音源` : '暂无';
  updateWeakSkipHint(items, settings);
}

async function resetWeakSource(file) {
  try {
    await api('/api/test/weak/reset', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceFile: file }),
    });
    toast('已解除弱源跳过，下一轮测试会重新纳入');
    const row = Array.from($('weakBody').querySelectorAll('tr'))
      .find(item => item.dataset && item.dataset.weakFile === file);
    if (row) row.remove();
    const remaining = Array.from($('weakBody').querySelectorAll('tr')).filter(tr => !tr.querySelector('.weak-empty')).length;
    $('weakSkipCount').textContent = remaining ? `${remaining} 个音源` : '暂无';
    loadState().catch(() => {});
  } catch (e) { toast('解除失败：' + (e.message || '网络错误'), true); }
}

function retestWeakSource(file, name) {
  closeWeakSkipPanel();
  const select = $('testSource');
  if (select) {
    const option = Array.from(select.options).find(item => item.value === name || item.value === file);
    if (option) select.value = option.value;
  }
  skipWeakOnce = true;
  startTest();
}

function retestAllWithWeak() {
  if (!Array.from(weakPanelData && weakPanelData.skipped || []).length) {
    toast('当前没有被跳过的弱源', true);
    return;
  }
  closeWeakSkipPanel();
  skipWeakOnce = true;
  startTest();
}

if ($('weakSkipBtn')) $('weakSkipBtn').onclick = () => openWeakSkipPanel();
if ($('weakSkipClose')) $('weakSkipClose').onclick = closeWeakSkipPanel;
if ($('weakSkipClose2')) $('weakSkipClose2').onclick = closeWeakSkipPanel;
if ($('weakSkipMask')) {
  $('weakSkipMask').addEventListener('click', e => {
    if (e.target === $('weakSkipMask')) closeWeakSkipPanel();
  });
}
if ($('weakSaveSettings')) {
  $('weakSaveSettings').onclick = async () => {
    const retestHours = Number($('weakRetestHours') && $('weakRetestHours').value) || 12;
    const longWeakDays = Number($('weakLongDays') && $('weakLongDays').value) || 30;
    try {
      const data = await api('/api/test/weak/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ retestHours, longWeakDays }),
      });
      const saved = (data && data.settings) || { retestHours, longWeakDays };
      weakHintHours = Number(saved.retestHours) || retestHours;
      toast(`设置已保存：跳过 ${weakHintHours} 小时，长期弱源 ${Number(saved.longWeakDays) || longWeakDays} 天`);
      await loadWeakSkipPanel();
    } catch (e) { toast('保存失败：' + (e.message || '网络错误'), true); }
  };
}
if ($('weakRetestAll')) $('weakRetestAll').onclick = retestAllWithWeak;
if ($('weakBody')) {
  $('weakBody').addEventListener('click', e => {
    const reset = e.target.closest('button[data-weak-reset]');
    if (reset) { resetWeakSource(reset.getAttribute('data-weak-reset')); return; }
    const retest = e.target.closest('button[data-weak-retest]');
    if (retest) {
      const file = retest.getAttribute('data-weak-retest');
      const item = Array.from(weakPanelData && weakPanelData.skipped || [])
        .find(source => String(source.sourceFile || '') === file);
      retestWeakSource(file, item ? String(item.source || '') : '');
    }
  });
}

function startTest() {
  const source = $('testSource').value;
  if (!source) {
    toast('请选择要测试的音源；若列表为空，请先在音源管理里启用一个音源', true);
    return;
  }
  const picked = source === '__picked__'
    ? Array.from(pickedSources).filter(name => !state.sources || !state.sources.length || state.sources.some(item => item.name === name))
    : null;
  if (picked && !picked.length) {
    toast('已选音源为空，请回到音源列表重新勾选', true);
    return;
  }
  stopActiveTest();
  testLoadSeq++;
  testResultsLoaded = true;
  clearResults();
  const params = new URLSearchParams({
    platform: $('testPlatform').value,
    quality: $('testQuality').value,
    keyword: $('testKeyword').value || '晴天',
    keywordWy: $('testKeywordWy').value || '十年',
    replace: replacePending ? 'true' : 'false',
  });
  if (typeof skipWeakOnce !== 'undefined' && skipWeakOnce) {
    params.set('skipWeak', '0');
    skipWeakOnce = false;
  }
  if (picked && picked.length > 1) picked.forEach(name => params.append('source', name));
  else params.set('source', picked ? picked[0] : source);
  $('startTest').disabled = true;
  const cancelBtn = $('cancelTest');
  if (cancelBtn) { cancelBtn.hidden = false; cancelBtn.disabled = false; }
  $('statusLine').textContent = '正在准备测试…';
  let stream;
  try { stream = new EventSource('/api/test/stream?' + params.toString()); }
  catch (error) {
    $('startTest').disabled = false;
    if (cancelBtn) cancelBtn.hidden = true;
    $('statusLine').textContent = '无法启动测试：' + (error.message || '浏览器不支持 EventSource');
    return;
  }
  es = stream;
  replacePending = false;
  let total = 0, done = 0;
  const isCurrent = () => es === stream;
  const finish = message => {
    stream.close();
    if (!isCurrent()) return false;
    es = null;
    $('startTest').disabled = false;
    const cancel = $('cancelTest');
    if (cancel) cancel.hidden = true;
    if (message) $('statusLine').textContent = message;
    return true;
  };

  stream.addEventListener('plan', e => {
    if (!isCurrent()) return;
    const p = JSON.parse(e.data);
    prepareGrid(p.sources, p.platforms, p.quality, p.sourceFiles);
    total = Number(p.planned) || p.sources.length * p.platforms.length * (p.quality === 'all' ? (state.qualities.length || 4) : 1);
    const qualityHint = p.quality === 'all' ? `全部音质（最多 ${p.qualityCount || state.qualities.length} 档）` : (qualityMeta().label || {})[p.quality] || p.quality;
    if (typeof updateWeakSkipHint === 'function') updateWeakSkipHint(p.weakSkipped, p.weakSettings);
    if (typeof renderWeakGridRows === 'function') renderWeakGridRows(lastWeakSkipped);
    $('statusLine').textContent = `计划：${p.sources.length} 个音源 × ${p.platforms.length} 个平台 × ${qualityHint} · 最多 ${total} 项 · 并发 ${p.concurrency || 6}` + (typeof weakHintText === 'function' ? weakHintText() : '');
  });
  stream.addEventListener('search', e => {
    if (!isCurrent()) return;
    const p = JSON.parse(e.data);
    testSearches.set(p.platform, p);
    renderTestMeta();
    const keyword = p.keyword || (p.platform === 'wy' ? $('testKeywordWy').value : $('testKeyword').value);
    const hit = p.found && p.item ? ` ${p.item.name || ''}${p.item.singer ? ' / ' + p.item.singer : ''}`.trimEnd() : '';
    $('statusLine').textContent = `搜索「${keyword}」→ ${p.platformName} ${p.found ? '✓' + hit : '无结果'}`;
  });
  stream.addEventListener('result', e => {
    if (!isCurrent()) return;
    const r = JSON.parse(e.data);
    done++;
    addResult(r);
    if (total) { $('progressBar').style.width = Math.min(100, Math.round(done / total * 100)) + '%'; }
    $('statusLine').textContent = `已测 ${done}${total ? ' / 约 ' + total : ''} 项…`;
  });
  stream.addEventListener('done', e => {
    if (!isCurrent()) return;
    // 本轮结束后抽屉里的“最近测试”必须重新拉取，不能继续用开测前的缓存。
    invalidateSourceTestReport();
    const s = JSON.parse(e.data);
    if (typeof updateWeakSkipHint === 'function') updateWeakSkipHint(s.weakSkipped, s.weakSettings);
    const passed = Number(s.passed) || 0;
    const degraded = Number(s.degraded) || 0;
    const failed = Number(s.failed) || 0;
    const skipped = Number(s.skipped) || 0;
    const testedTotal = Number(s.total) || 0;
    const usable = passed + degraded;
    const completed = Number(s.completed) || testedTotal + skipped;
    const planned = Number(s.planned) || total || completed;
    const aborted = Boolean(s.aborted);
    const reasonText = aborted && s.reason ? `（${s.reason}）` : '';
    const kindTop = Object.entries(s.failureKinds || {})
      .filter(([kind]) => kind && kind !== 'degraded')
      .sort((a, b) => b[1] - a[1]).slice(0, 3)
      .map(([kind, count]) => `${testFailureLabels[kind] || kind} ${count}`).join(' · ');
    const summary = `可用 ${usable} / 已测 ${testedTotal}${skipped ? ` + 跳过 ${skipped}` : ''}（通过 ${passed} · 降级 ${degraded} · 失败 ${failed}）`;
    $('progressBar').style.width = (aborted ? Math.min(100, Math.round(completed / Math.max(1, planned) * 100)) : 100) + '%';
    const message = aborted
      ? `已中止${reasonText}：完成 ${completed} / 计划约 ${planned}${skipped ? ` · 跳过 ${skipped}` : ''} · 失败 ${failed} · 剩余约 ${Number(s.remaining) || Math.max(0, planned - completed)} · 耗时 ${(s.ms / 1000).toFixed(1)}s${kindTop ? ` · 分类 ${kindTop}` : ''}${typeof weakHintText === 'function' ? weakHintText() : ''}`
      : `完成：${summary} · 耗时 ${(s.ms / 1000).toFixed(1)}s${kindTop ? ` · 分类 ${kindTop}` : ''}${typeof weakHintText === 'function' ? weakHintText() : ''}`;
    if (finish(message)) loadState().catch(() => {});
  });
  stream.addEventListener('error', e => {
    let msg = '连接中断';
    try { const d = JSON.parse(e.data); if (d && d.message) msg = d.message; } catch (err) {}
    finish(msg);
  });
  stream.onerror = () => finish('连接中断，请重试。');
}
$('startTest').onclick = startTest;

// 测试页“删除音源”：删除结果矩阵里音源名字下方的删除按钮所指向的音源。
// 删除前先停掉正在跑的测试并二次确认；删除后 loadState 会重建音源下拉框与结果矩阵。
async function deleteTestSources(names, trigger) {
  names = (names || []).map(name => resolveSourceFile(name)).filter(Boolean);
  if (!names.length) { toast('没有可删除的音源', true); return false; }
  const displayOf = file => {
    const hit = (state.sources || []).find(item => item.name === file);
    return (hit && (hit.displayName || hit.name)) || file;
  };
  const label = names.length === 1 ? `「${displayOf(names[0])}」` : `选中的 ${names.length} 个音源`;
  const impact = await buildDeleteImpactMessage(names);
  if (!await confirmDialog(`删除${label}？\n${impact}`, { title: '删除音源', danger: true, okText: '删除' })) return false;
  const btn = trigger || null;
  const originalText = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = '删除中…'; }
  try {
    if (es) {
      try { await api('/api/test/cancel', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }); }
      catch (error) { /* 服务端可能已经结束 */ }
      stopActiveTest('已取消测试。');
    }
    if (names.length === 1) {
      await api('/api/sources/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: names[0] }) });
      toast('已删除：' + displayOf(names[0]));
    }
    else {
      const result = await api('/api/sources/delete-batch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ names }) });
      toast(`已删除 ${result.removed.length} 个音源${result.failed.length ? `，${result.failed.length} 个失败` : ''}`);
      if (result.failed.length) console.warn('批量删除失败项', result.failed);
    }
    invalidateSourceTestReport();
    pickedSources.clear();
    sourcePickAnchor = null;
    testResultsLoaded = false;
    await loadState();
    return true;
  }
  catch (error) { toast(error.message, true); return false; }
  finally { if (btn) { btn.disabled = false; btn.textContent = originalText; } }
}

// 固定音源列的投影只在横向滚离起点时出现，滚回最左就收起（Element 固定列的做法）。
(function bindMatrixScrollShadow() {
  const table = $('resultTable');
  const wrap = table && table.closest('.table-wrap');
  if (!wrap) return;
  const sync = () => {
    const scrolled = wrap.scrollLeft > 0;
    table.classList.toggle('is-scrolled', scrolled);
  };
  wrap.addEventListener('scroll', () => {
    sync();
    rememberMatrixView();
  }, { passive: true });
  window.addEventListener('resize', () => { sync(); rememberMatrixView(); }, { passive: true });
  sync();
})();

// 取消测试：先通知服务端置中止位，再关闭本地 SSE。
// 已完成的结果保留；后台 tester 会在当前这一项返回后收尾。
const cancelTestBtn = $('cancelTest');
if (cancelTestBtn) cancelTestBtn.onclick = async () => {
  cancelTestBtn.disabled = true;
  $('statusLine').textContent = '正在取消测试…';
  try {
    await api('/api/test/cancel', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  }
  catch (error) { /* 服务端可能已经结束，关闭本地流即可 */ }
  stopActiveTest('已取消测试，保留已完成的结果。');
};

// ---- 命令面板（Ctrl / ⌘ + K）----
const cmdkMask = $('cmdkMask');
const cmdkInput = $('cmdkInput');
const cmdkList = $('cmdkList');
const CMDK_ITEMS = [
  { label: '音源列表', hint: '导入 / 在线音源 / 停用', alias: 'sources manage source import online disable list', run: () => switchTab('manage') },
  { label: '测试矩阵', hint: '按音源、平台、音质测试', alias: 'test tester matrix diagnose quality platform', run: () => switchTab('test') },
  { label: '取链顺序', hint: '音质列与失败记录', alias: 'switch routing chain order column failure', run: () => switchTab('switch') },
  { label: '客户端日志', hint: '请求、耗时、失败分析', alias: 'logs log request latency duration error', run: () => switchTab('logs') },
  { label: '检查音源更新', hint: '拉取脚本更新提示', alias: 'update updates check refresh version', run: () => { switchTab('manage'); $('checkAllUpdates').click(); } },
  { label: '停用不可用音源', hint: '按最近测试结果清理', alias: 'prune disable ban cleanup dead unavailable', run: () => { switchTab('manage'); $('ghPruneBtn').click(); } },
  { label: '检索 GitHub 音源', hint: '一键跑多关键词检索', alias: 'github search discover fetch online', run: () => { switchTab('manage'); openOnlineModal(); ghDiscover(); } },
  { label: '刷新状态', hint: '重新读取 /api/state', alias: 'refresh state status reload sync', run: () => { loadState().then(() => toast('状态已刷新')).catch(e => toast('刷新失败：' + e.message, true)); } },
  { label: '切换外观主题', hint: '自动 / 浅色 / 深色 轮换', alias: 'theme appearance dark light auto mode skin color', run: () => {
    const order = ['auto', 'light', 'dark'];
    const current = document.documentElement.getAttribute('data-theme-pref') || 'auto';
    const next = order[(order.indexOf(current) + 1) % order.length];
    const btn = Array.from(document.querySelectorAll('.theme-btn')).find(item => item.getAttribute('data-pref') === next);
    if (btn) btn.click();
    toast('主题：' + (next === 'auto' ? '跟随系统' : next === 'light' ? '浅色' : '深色'));
  } },
];
let cmdkMatches = [];
let cmdkCursor = 0;

function paintCmdk() {
  cmdkList.innerHTML = cmdkMatches.length
    ? cmdkMatches.map((item, index) => `<div class="cmdk-item${index === cmdkCursor ? ' on' : ''}" id="cmdk-option-${index}" data-cmdk="${index}" role="option" aria-selected="${index === cmdkCursor}"><span class="t">${esc(item.label)}</span><span class="h">${esc(item.hint)}</span></div>`).join('')
    : '<div class="cmdk-empty">没有匹配的命令</div>';
  if (cmdkMatches.length) cmdkInput.setAttribute('aria-activedescendant', `cmdk-option-${cmdkCursor}`);
  else cmdkInput.removeAttribute('aria-activedescendant');
}
function filterCmdk() {
  const q = cmdkInput.value.trim().toLowerCase();
  cmdkMatches = CMDK_ITEMS.filter(item => !q || (item.label + ' ' + item.hint + ' ' + (item.alias || '')).toLowerCase().includes(q));
  cmdkCursor = 0;
  paintCmdk();
}
function openCmdk() {
  cmdkMask.hidden = false;
  cmdkInput.value = '';
  filterCmdk();
  setTimeout(() => cmdkInput.focus(), 30);
}
function closeCmdk() { cmdkMask.hidden = true; }
function runCmdk(index) {
  const item = cmdkMatches[index];
  if (!item) return;
  closeCmdk();
  item.run();
}
cmdkInput.addEventListener('input', filterCmdk);
cmdkInput.addEventListener('keydown', event => {
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    if (cmdkMatches.length) { cmdkCursor = (cmdkCursor + 1) % cmdkMatches.length; paintCmdk(); }
  } else if (event.key === 'ArrowUp') {
    event.preventDefault();
    if (cmdkMatches.length) { cmdkCursor = (cmdkCursor - 1 + cmdkMatches.length) % cmdkMatches.length; paintCmdk(); }
  } else if (event.key === 'Enter') {
    event.preventDefault();
    runCmdk(cmdkCursor);
  } else if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    closeCmdk();
  }
});
cmdkList.addEventListener('mouseover', event => {
  const row = event.target.closest('[data-cmdk]');
  if (!row) return;
  const index = Number(row.getAttribute('data-cmdk'));
  if (index !== cmdkCursor) { cmdkCursor = index; paintCmdk(); }
});
cmdkList.addEventListener('click', event => {
  const row = event.target.closest('[data-cmdk]');
  if (row) runCmdk(Number(row.getAttribute('data-cmdk')));
});
cmdkMask.addEventListener('click', event => { if (event.target === cmdkMask) closeCmdk(); });
document.addEventListener('keydown', event => {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    if (cmdkMask.hidden) openCmdk(); else closeCmdk();
  } else if (event.key === 'Escape' && !cmdkMask.hidden) {
    event.stopPropagation();
    closeCmdk();
  }
});

$('runtimeSummary').addEventListener('click', event => {
  const btn = event.target.closest('button[data-rfilter]');
  if (!btn) return;
  const next = btn.getAttribute('data-rfilter');
  if (!next || next === runtimeFilter) return;
  runtimeFilter = next;
  renderSwitch();
});

// D-09 取链顺序宽表 ↔ 音源明细卡悬停联动：同音源双向高亮，点击芯片定位并展开明细。
function rtHighlightSource(name, on) {
  if (!name) return;
  const selector = `[data-rt-source="${CSS.escape(name)}"]`;
  document.querySelectorAll(selector).forEach(el => el.classList.toggle('is-linked', on));
}
function rtLinkFromEvent(event, closestSelector) {
  const node = event.target.closest(closestSelector);
  return node ? node.getAttribute('data-rt-source') : null;
}
$('switchList').addEventListener('pointerover', event => { rtHighlightSource(rtLinkFromEvent(event, '.runtime-item[data-rt-source]'), true); });
$('switchList').addEventListener('pointerout', event => { rtHighlightSource(rtLinkFromEvent(event, '.runtime-item[data-rt-source]'), false); });
$('routingColumns').addEventListener('pointerover', event => { rtHighlightSource(rtLinkFromEvent(event, '.rt-chip[data-rt-source]'), true); });
$('routingColumns').addEventListener('pointerout', event => { rtHighlightSource(rtLinkFromEvent(event, '.rt-chip[data-rt-source]'), false); });
$('routingColumns').addEventListener('click', event => {
  const chip = event.target.closest('.rt-chip[data-rt-source]');
  if (!chip) return;
  const name = chip.getAttribute('data-rt-source');
  if (!name) return;
  if (!expandedRuntimeSources.has(name)) {
    expandedRuntimeSources.add(name);
    renderSwitch();
  }
  const target = document.querySelector(`#switchList .runtime-item[data-rt-source="${CSS.escape(name)}"]`);
  if (target) {
    target.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    target.classList.add('is-flash');
    setTimeout(() => target.classList.remove('is-flash'), 1200);
  }
});

$('switchList').addEventListener('click', async event => {
  const toggleBtn = event.target.closest('button[data-rtoggle]');
  if (toggleBtn) {
    const name = toggleBtn.getAttribute('data-rtoggle');
    if (name) {
      if (expandedRuntimeSources.has(name)) expandedRuntimeSources.delete(name);
      else expandedRuntimeSources.add(name);
      renderSwitch();
    }
    return;
  }
  const resetBtn = event.target.closest('button[data-ract="reset"]');
  if (resetBtn) {
    const name = resetBtn.getAttribute('data-name');
    if (!name || !await confirmDialog('清空「' + name + '」所有平台、所有音质的失败记录与失败计数？', { title: '重置路由记录', okText: '清空' })) return;
    resetBtn.disabled = true;
    try {
      await api('/api/cells/reset', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ source: name }) });
      toast('已重置：' + name);
      await loadState();
    } catch (e) { toast(e.message, true); }
    finally { resetBtn.disabled = false; }
    return;
  }
  const platformReset = event.target.closest('button[data-rreset-platform]');
  if (platformReset) {
    const source = platformReset.getAttribute('data-source');
    const platform = platformReset.getAttribute('data-platform');
    if (!source || !platform || !await confirmDialog(`只清空「${source}」在 ${platformNameOf(platform)} 平台的失败记录？`, { title: '重置平台记录', okText: '清空' })) return;
    platformReset.disabled = true;
    try {
      await api('/api/cells/reset', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source, platform }),
      });
      toast(`已重置：${source} · ${platformNameOf(platform)}`);
      await loadState();
    } catch (e) { toast(e.message, true); }
    finally { platformReset.disabled = false; }
    return;
  }
  const probeOne = event.target.closest('button[data-rprobe-pair]');
  const probeSource = event.target.closest('button[data-rprobe-source]');
  if (!probeOne && !probeSource) return;
  const source = probeOne ? probeOne.getAttribute('data-source') : probeSource.getAttribute('data-rprobe-source');
  if (!source) return;
  const pairs = ((state.qualityBans || {}).pairs || []).filter(item => item.source === source
    && (probeOne
      ? item.quality === probeOne.getAttribute('data-quality') && item.platform === probeOne.getAttribute('data-platform')
      : true));
  const cellList = ((state.qualityBans || {}).cells || []).filter(item => item.source === source
    && (probeOne
      ? item.quality === probeOne.getAttribute('data-quality') && item.platform === probeOne.getAttribute('data-platform')
      : true));
  const targets = new Map();
  for (const item of cellList) targets.set(`${item.quality}|${item.platform}`, item);
  for (const item of pairs) targets.set(`${item.quality}|${item.platform}`, item);
  if (!targets.size) { toast('该音源没有需要探测的单元格'); return; }
  const trigger = probeOne || probeSource;
  trigger.disabled = true;
  let recovered = 0;
  try {
    for (const item of targets.values()) {
      const data = await api('/api/quality-bans/probe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source: item.source, platform: item.platform, quality: item.quality }),
      });
      if (data.result && data.result.ok) recovered += 1;
    }
    toast(recovered ? `探测完成，${recovered} 个单元格当前可用（失败顺序未变）` : '探测完成，暂未恢复，仍排在末尾');
    await loadState();
  } catch (e) { toast(e.message, true); }
  finally { trigger.disabled = false; }
});

loadState();
$('runtimeExpandAllBtn').onclick = () => {
  // 只看确实有失败明细的音源；没有可展开内容时给提示而不是伪装成“收起全部”。
  const ban = state.qualityBans || {};
  const names = new Set();
  for (const item of (ban.cells || [])) if (item && item.source) names.add(item.source);
  for (const item of (ban.pairs || [])) if (item && item.source && (Number(item.consecutiveFailures) || 0) > 0) names.add(item.source);
  const expandable = Array.from(names).filter(name => state.sources.some(source => source.name === name));
  if (!expandable.length) {
    toast('当前没有可展开的失败明细', true);
    return;
  }
  const allExpanded = expandable.every(name => expandedRuntimeSources.has(name));
  expandedRuntimeSources.clear();
  if (!allExpanded) expandable.forEach(name => expandedRuntimeSources.add(name));
  renderSwitch();
};
$('refreshRuntime').onclick = async () => {
  try { await loadState(); toast('运行时状态已刷新'); }
  catch (e) { toast('刷新失败：' + e.message, true); }
};
const initialView = location.hash.replace('#', '');
const srcSortSelect = $('srcSort');
if (srcSortSelect) srcSortSelect.value = sourceSort;
// 初始 hash 未知时规整为 #sources；已知值用 replace，刷新时不往历史里再塞一条。
switchTab(KNOWN_VIEW_HASHES.includes(initialView) ? initialView : 'sources', 'replace');
