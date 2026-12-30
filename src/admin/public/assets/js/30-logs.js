// 管理台脚本 30：请求日志列表、筛选、分页、详情与导出。
// ---- 客户端请求日志 ----
let logTimer = null;
let logFilter = 'all';
let logPage = 1;
let logLoadSeq = 0;
let logLoading = false;
let logRenderKey = '';
let logLimits = null;
let logLimitsLoaded = false;
let logQ = '';
let logSource = '';
let logPlatform = '';
let logQuality = '';
let logError = '';
let logAnalyticsHoldUntil = 0;
let logPaused = false;
let logLastData = null;
let logSeenRids = new Set();
let logNewRids = new Set();
let logSeenReady = false;
let logNewTimer = null;
let logSearchTimer = null;
let logFacetKey = '';
let logStream = null;
let logStreamOpen = false;
const LOG_PAGE_SIZE = 50;
const LOG_PAGE_SIZES = [20, 50, 100];
let logPageSize = LOG_PAGE_SIZE;
let logLastPage = 0;

const LOG_FILTER_DEFS = [
  { key: 'all', label: '全部请求' },
  { key: 'playback', label: '播放请求' },
  { key: 'source', label: '音源日志' },
  { key: 'success', label: '换源成功' },
  { key: 'failed', label: '换源失败' },
  { key: 'upstream', label: '上游失败' },
  { key: 'blocked', label: '403 拦截' },
  { key: 'direct', label: '未触发换源' },
  { key: 'noise', label: '后台轮询' },
];

function renderLogFilters(counts, stats) {
  const c = Object.assign({}, counts || {});
  if (c.all == null) c.all = (stats && stats.total) || 0;
  if (c.source == null) c.source = (Number(c.success) || 0) + (Number(c.failed) || 0) + (Number(c.upstream) || 0);
  if (c.playback == null) c.playback = (stats && stats.playback) || 0;
  const defs = LOG_FILTER_DEFS.slice();
  if (Number(c.pending)) defs.push({ key: 'pending', label: '处理中' });
  const hints = {
    source: '只显示实际调用了外部音源的请求；原曲直出、普通 API 不在其中',
    playback: '所有播放取链请求：网易原曲直出、外部音源交付、换源失败都在这里',
    success: '外部音源取到地址并替换给客户端的请求',
    failed: '尝试了外部音源，但没有取到可用地址，或没有交付成功（不含从未调用音源的请求）',
    upstream: '从未调用外部音源的失败请求：网易上游 4xx/5xx、响应解析失败、客户端中断等',
    direct: '网易原曲直接可用，或普通 API 透传，没有触发换源',
    blocked: '没有可用音源，播放请求被 403 拦截',
    pending: '请求仍在处理中',
    noise: '客户端自动发起的后台轮询（自动续费、播放状态上报、时间校准等），已按分钟聚合，与音源无关',
  };
  $('logFilters').innerHTML = defs.map(item =>
    `<button type="button" class="log-filter${logFilter === item.key ? ' active' : ''}" data-filter="${item.key}" title="${esc(hints[item.key] || '')}">${item.label} <b>${Number(c[item.key]) || 0}</b></button>`
  ).join('');
}

function renderLogFacets(facets) {
  const data = facets || {};
  const key = [
    (data.sources || []).map(item => item.value + ':' + item.label).join('|'),
    (data.platforms || []).map(item => item.value + ':' + item.label).join('|'),
    (data.qualities || []).map(item => item.value + ':' + item.label).join('|'),
    (data.errors || []).map(item => item.value + ':' + item.label).join('|'),
  ].join('~');
  if (key === logFacetKey) return;
  logFacetKey = key;
  const fill = (id, items, label, value) => {
    const list = Array.isArray(items) ? items.slice() : [];
    if (value && !list.some(item => item.value === value)) list.push({ value, label: value });
    $(id).innerHTML = `<option value="">${label}</option>` + list.map(item =>
      `<option value="${esc(item.value)}">${esc(item.label || item.value)}</option>`
    ).join('');
    $(id).value = value || '';
  };
  fill('logSourceFilter', data.sources, '全部音源', logSource);
  fill('logPlatformFilter', data.platforms, '全部平台', logPlatform);
  fill('logQualityFilter', data.qualities, '全部音质', logQuality);
  fill('logErrorFilter', data.errors, '全部错误', logError);
}

function logPercent(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return '—';
  return (number * 100).toFixed(number < .01 ? 1 : 0) + '%';
}

function renderLogAnalytics(stats, storage) {
  // 高级/诊断默认折叠，折叠期间不做隐藏区域的重绘；展开时再用最新数据补一次。
  const advanced = $('logAdvanced');
  if (advanced && !advanced.open) return;
  // 自动刷新每 0.5s 会重建整张卡片的按钮；用户按下时先冻结 1.5s，
  // 避免 mousedown/mouseup 之间节点被替换导致 click 丢失。
  if (Date.now() < logAnalyticsHoldUntil) return;
  const s = stats || {};
  const performance = s.performance || {};
  const errors = Array.isArray(s.errorGroups) ? s.errorGroups : [];
  const series = Array.isArray(s.timeseries) ? s.timeseries : [];
  const sourceStats = Array.isArray(s.sourceStats) ? s.sourceStats : [];
  const failureRate = s.source ? Number(s.failed || 0) / Number(s.source || 1) : 0;
  const errorHtml = errors.length
    ? '<div class="log-error-chips">' + errors.slice(0, 4).map(item =>
      `<button type="button" class="log-error-chip${logError === item.key ? ' active' : ''}" data-error="${esc(item.key)}" aria-pressed="${logError === item.key ? 'true' : 'false'}" title="筛选该错误">${esc(item.label)} ${Number(item.count) || 0}</button>`
    ).join('') + '</div>'
    : '<div class="sub">当前筛选范围没有失败记录</div>';
  const failedSources = sourceStats.filter(item => Number(item.failed) > 0).slice(0, 3);
  const sourceHtml = failedSources.length
    ? `<div class="sub">失败源：${failedSources.map(item =>
      `<button type="button" class="log-source-chip${logSource === item.name ? ' active' : ''}" data-source="${esc(item.name)}" aria-pressed="${logSource === item.name ? 'true' : 'false'}" title="筛选该音源：${esc(item.name)}">${esc(item.name)} ${Number(item.failed) || 0}</button>`
    ).join(' · ')}</div>`
    : '';
  const max = Math.max(1, ...series.map(item => Number(item.all) || 0));
  const trendHtml = series.length
    ? series.map(item => {
      const all = Number(item.all) || 0;
      const height = all ? Math.max(8, Math.round(8 + all / max * 26)) : 2;
      const cls = Number(item.failed) ? 'has-fail' : (Number(item.success) ? 'has-success' : '');
      return `<span class="${cls}" style="height:${height}px" title="${esc(fmtTime(item.at))}：${all} 次，成功 ${Number(item.success) || 0}，失败 ${Number(item.failed) || 0}"></span>`;
    }).join('')
    : '<div class="sub">暂无趋势数据</div>';
  const storageText = storage && storage.mode === 'jsonl'
    ? `JSONL · ${Number(storage.files) || 0} 个文件 · ${fmtSize(storage.bytes)}`
    : 'JSONL 存储';
  const recentCount = series.reduce((sum, item) => sum + (Number(item.all) || 0), 0);
  const recentText = recentCount
    ? `${recentCount} 次 · ${storageText}`
    : (s.lastAt ? `近 30 分钟没有请求 · 最近 ${fmtTime(s.lastAt)} · ${storageText}` : `近 30 分钟没有请求 · ${storageText}`);
  $('logAnalytics').innerHTML = `
    <div class="log-analytic">
      <h4>请求性能</h4>
      <b>${performance.p95Ms != null ? fmtMs(performance.p95Ms) : '—'}</b>
      <div class="sub">P95 · 平均 ${performance.avgMs != null ? fmtMs(performance.avgMs) : '—'} · ${Number(performance.count) || 0} 条有耗时</div>
    </div>
    <div class="log-analytic">
      <h4>音源失败率</h4>
      <b>${s.source ? logPercent(failureRate) : '—'}</b>
      <div class="sub">${Number(s.failed) || 0} 失败 / ${Number(s.source) || 0} 条音源请求</div>
      ${errorHtml}
      ${sourceHtml}
    </div>
    <div class="log-analytic">
      <h4>近 30 分钟请求</h4>
      <div class="log-trend">${trendHtml}</div>
      <div class="sub">${recentText}</div>
    </div>`;
}

function logPageNumbers(page, pages) {
  const span = 2;
  const start = Math.max(1, page - span);
  const end = Math.min(pages, page + span);
  const list = [];
  for (let index = start; index <= end; index++) list.push(index);
  return list;
}

function renderLogPager(data) {
  const page = Number(data && data.page) || 1;
  const pages = Math.max(1, Number(data && data.pages) || 1);
  const total = Number(data && data.total) || 0;
  const events = Number(data && data.events) || total;
  const aggregated = Number(data && data.aggregated) || 0;
  const size = Number(data && data.pageSize) || logPageSize;
  const eventText = events === total ? `${total} 条记录` : `${total} 条记录 / ${events} 次请求`;
  const aggregateText = aggregated ? ` · ${aggregated} 组聚合` : '';
  const numbers = logPageNumbers(page, pages);
  const headGap = numbers[0] > 1 ? '<span class="pager-gap">…</span>' : '';
  const tailGap = numbers[numbers.length - 1] < pages ? '<span class="pager-gap">…</span>' : '';
  const sizes = LOG_PAGE_SIZES.includes(size) ? LOG_PAGE_SIZES : LOG_PAGE_SIZES.concat(size);
  $('logPager').innerHTML = `
    <div class="pager-side">
      <span>每页</span>
      <select data-page-size aria-label="每页条数">
        ${sizes.map(value => `<option value="${value}"${value === size ? ' selected' : ''}>${value}</option>`).join('')}
      </select>
      <span>条 · <span class="pager-total">${eventText}${aggregateText}</span></span>
    </div>
    <div class="pager-pages">
      <button type="button" class="pager-page" data-page="1" ${page <= 1 ? 'disabled' : ''} title="第一页">首页</button>
      <button type="button" class="pager-page" data-page="${page - 1}" ${page <= 1 ? 'disabled' : ''}>上一页</button>
      ${headGap}
      ${numbers.map(value => `<button type="button" class="pager-page${value === page ? ' active' : ''}" data-page="${value}"${value === page ? ' aria-current="page"' : ''}>${value}</button>`).join('')}
      ${tailGap}
      <button type="button" class="pager-page" data-page="${page + 1}" ${page >= pages ? 'disabled' : ''}>下一页</button>
      <button type="button" class="pager-page" data-page="${pages}" ${page >= pages ? 'disabled' : ''} title="最后一页">末页</button>
    </div>
    <div class="pager-side">
      <span>第 <b>${page}</b> / ${pages} 页</span>
      <input type="number" min="1" max="${pages}" step="1" value="${page}" data-page-jump aria-label="跳转页码" />
      <button type="button" class="btn ghost small" data-page-go>跳转</button>
    </div>`;
}

function jumpLogPage() {
  const input = $('logPager').querySelector('input[data-page-jump]');
  const raw = Number(input && input.value);
  if (!Number.isFinite(raw) || raw < 1) return;
  const pages = Math.max(1, Number(logLastData && logLastData.pages) || 1);
  const page = Math.max(1, Math.min(Math.floor(raw), pages));
  if (page === logPage) return;
  logPage = page;
  loadLogs(false, true);
}

function syncLogLimits(limits, force) {
  if (!limits) return;
  logLimits = limits;
  $('logMaxLimit').textContent = Number(limits.max) || 0;
  if (force || !logLimitsLoaded) {
    $('logSourceLimit').value = String(limits.source);
    $('logOtherLimit').value = String(limits.other);
    logLimitsLoaded = true;
  }
}

function fmtMs(ms) {
  const value = Number(ms) || 0;
  return value >= 1000 ? (value / 1000).toFixed(1) + ' s' : Math.round(value) + ' ms';
}

function logResult(item) {
  if (item.outcome === 'blocked') return '<span class="pill bad">403 拦截</span>';
  if (item.outcome === 'success') return '<span class="pill ok">换源成功</span>';
  if (item.outcome === 'failed' && item.matchState === 'interrupted') return '<span class="pill bad">请求中断</span>';
  if (item.outcome === 'failed' && item.failureSide === 'upstream') {
    return '<span class="pill bad">上游失败</span>';
  }
  if (item.outcome === 'failed') {
    const unmatched = ['match-error', 'no-data', 'parse-error'].includes(item.matchState);
    return `<span class="pill bad">${unmatched ? directLabelOf(item) : '换源失败'}</span>`;
  }
  if (item.outcome === 'direct') {
    const unmatched = ['match-error', 'no-data', 'parse-error'].includes(item.matchState);
    const ordinary = item.directKind === 'passthrough' || item.matchState === 'not-applicable';
    return `<span class="pill ${unmatched ? 'bad' : ordinary ? 'neutral' : 'warn'}">${directLabelOf(item)}</span>`;
  }
  return '<span class="pill warn">处理中</span>';
}

function directNoteOf(item) {
  if (item.outcome !== 'direct') return '';
  if (item.matchState === 'no-data') return '响应无歌曲数据';
  if (item.matchState === 'parse-error') return '响应解析失败';
  if (item.matchState === 'match-error') return '音源匹配失败';
  if (item.matchState === 'not-needed' || item.directReason === 'playable') return '网易原曲可用';
  return '';
}

function matchStateLabel(item) {
  if (item && item.failureSide === 'upstream' && item.matchState === 'failed') return '请求失败：未调用外部音源';
  const map = {
    matched: '已命中音源',
    failed: '音源尝试失败',
    'not-needed': '未触发换源：网易原曲可用',
    'not-applicable': '普通接口，无需音源',
    'no-data': '响应无歌曲数据，无法进入音源',
    'parse-error': '响应解析失败，无法进入音源',
    'match-error': '音源匹配失败：未拿到歌曲信息或可用地址',
    blocked: '没有可用音源，请求被 403 拦截',
    pending: '处理中',
    matching: '正在匹配音源',
    fallback: '上游失败，已用本地缓存/合成兜底回包',
    interrupted: '请求中断：客户端断开或未收到完整响应',
  };
  return map[item.matchState] || '';
}

function logTried(item) {
  const steps = Array.isArray(item.tried) ? item.tried : [];
  const names = (item.triedSources && item.triedSources.length)
    ? item.triedSources
    : steps.map(step => step.source).filter(Boolean);
  if (steps.length) {
    const chain = steps.map(step => `${step.source || '?'}:${platformNameOf(step.platform)}/${qualityLabel(step.quality)}${step.ok ? '✓' : '✗'}`);
    const short = steps.slice(0, 3).map(step => `${platformShortNameOf(step.platform)}/${qualityLabel(step.quality)}${step.ok ? '✓' : '✗'}`);
    if (steps.length > 3) short.push('…');
    return `<div class="log-tried" title="${esc(chain.join(' → '))}">尝试: ${esc(short.join(' → '))}</div>`;
  }
  if (!names.length) return '';
  const short = names.slice(0, 4).join(' → ') + (names.length > 4 ? ' → …' : '');
  return `<div class="log-tried" title="${esc(names.join(' → '))}">尝试: ${esc(short)}</div>`;
}

function renderLogs(data) {
  const page = Number(data && data.page) || 1;
  const pageChanged = page !== logLastPage;
  if (pageChanged) {
    logLastPage = page;
    const wrap = document.querySelector('#view-logs .table-wrap');
    if (wrap) wrap.scrollTop = 0;
  }
  const items = (data && data.items) || [];
  const stats = (data && data.stats) || { total: items.length, events: items.length, success: 0, failed: 0, direct: 0, blocked: 0, lastAt: null };
  const events = Number(stats.events) || Number(stats.total) || 0;
  const records = Number(stats.total) || 0;
  const aggregated = Number(stats.aggregated) || 0;
  const playback = Number(stats.playback) || 0;
  const playbackDirect = Number(stats.playbackDirect) || 0;
  const playbackSuccess = Number(stats.playbackSuccess) || 0;
  const playbackFailed = Number(stats.playbackFailed) || 0;
  const storage = (data && data.storage) || null;
  const limits = (data && data.limits) || logLimits || { max: 400, source: 300, other: 100 };
  syncLogLimits(limits);
  $('logStats').innerHTML = [
    `请求 <b>${events}</b> 条 · 记录 <b>${records}</b>${aggregated ? ` · 聚合 <b>${aggregated}</b> 组` : ''}`,
    playback
      ? `播放取链 <b>${playback}</b> 次 · 原曲直出 <b>${playbackDirect}</b> · 外部音源 <b>${playbackSuccess}</b> · 播放失败 <b>${playbackFailed}</b>`
      : '',
    `最后 <b>${stats.lastAt ? esc(fmtTime(stats.lastAt)) : '—'}</b>`,
    `配额 <b>音源 ${esc(limits.source)} / 其他 ${esc(limits.other)}</b>`,
    storage && storage.mode === 'jsonl' ? `存储 <b>JSONL · ${Number(storage.files) || 0} 文件 · ${fmtSize(storage.bytes)}</b>` : '',
  ].filter(Boolean).map(text => `<span class="log-stat">${text}</span>`).join('');

  if (!items.length) {
    const emptyTitle = {
      source: '暂无外部音源调用记录',
      playback: '暂无播放取链请求',
      success: '暂无换源成功日志',
      failed: '暂无换源失败日志',
      upstream: '暂无上游失败日志',
      blocked: '暂无 403 拦截日志',
      direct: '暂无未触发换源的请求',
      pending: '暂无处理中的请求',
      all: '还没有客户端请求日志',
    }[logFilter] || '暂无日志。';
    const emptyDesc = {
      source: '当前没有调用外部音源的播放请求。若“全部请求”里显示“原曲直出 / 网易原曲可用”，说明网易直接返回了可播放地址，未触发换源；“换源成功”只统计外部音源实际替换并交付的请求。',
      playback: '客户端切歌/播放时会请求 /song/enhance/player/url，这里会记录每一次，包括原曲直出。',
      success: '外部音源实际替换并交付的请求才会记在这里。',
      failed: '只有真正调用了外部音源却没取到地址的请求才会出现在这里；网易上游报错请到“上游失败”查看。',
      upstream: '这里只记录从未调用外部音源的失败请求（网易 4xx/5xx、解析失败、客户端中断等）。',
      blocked: '被 403 拦截的请求会记在这里。',
      direct: '普通接口透传和高频轮询仍会记录，供后续分析。',
      pending: '正在处理中的请求会记在这里。',
      all: '播放器连接代理后，歌单/搜索/播放/下载请求都会显示在这里。',
    }[logFilter] || '';
    const scopeParts = [];
    if (logQ) scopeParts.push(`关键词「${logQ}」`);
    if (logSource) scopeParts.push(`音源「${logSource}」`);
    if (logPlatform) scopeParts.push(`平台「${platformNameOf(logPlatform)}」`);
    if (logQuality) scopeParts.push(`音质「${qualityLabel(logQuality)}」`);
    if (logError) scopeParts.push(`错误「${logError}」`);
    const filterActive = scopeParts.length > 0;
    const scopeText = scopeParts.length ? `当前筛选：${scopeParts.map(esc).join(' · ')}` : '';
    const body = filterActive
      ? emptyStateHtml('没有符合当前筛选条件的日志', scopeText, '<button class="btn ghost small" id="logEmptyReset" type="button">清空筛选并查看全部</button>')
      : emptyStateHtml(emptyTitle, emptyDesc);
    $('logBody').innerHTML = `<tr><td colspan="6" class="empty">${body}</td></tr>`;
    const resetBtn = $('logEmptyReset');
    if (resetBtn) resetBtn.onclick = resetLogFilters;
    return;
  }

  // 自动刷新时新日志会从顶部插入；用户往下翻着看时按当前第一行做锚点，
  // 重绘后把它留在原位置，避免内容被新行一行行顶走。
  const wrapEl = document.querySelector('#view-logs .table-wrap');
  let scrollAnchor = null;
  if (wrapEl && wrapEl.clientHeight && !pageChanged && wrapEl.scrollTop > 0) {
    const wrapTop = wrapEl.getBoundingClientRect().top;
    const head = wrapEl.querySelector('thead');
    const headH = head ? head.getBoundingClientRect().height : 0;
    const row = Array.from(document.querySelectorAll('#logBody tr[data-rid]'))
      .find(item => item.getBoundingClientRect().bottom > wrapTop + headH);
    if (row) scrollAnchor = { rid: row.dataset.rid, delta: row.getBoundingClientRect().top - wrapTop, top: wrapEl.scrollTop };
  }
  $('logBody').innerHTML = items.map(logRowHtml).join('');
  if (scrollAnchor && wrapEl) {
    const row = wrapEl.querySelector(`#logBody tr[data-rid="${CSS.escape(scrollAnchor.rid)}"]`);
    if (row) {
      wrapEl.scrollTop = 0;
      const rowTop = row.getBoundingClientRect().top - wrapEl.getBoundingClientRect().top;
      wrapEl.scrollTop = Math.max(0, rowTop - scrollAnchor.delta);
    }
    else {
      wrapEl.scrollTop = scrollAnchor.top;
    }
  }
}

// 只把新到的几行插到顶部，并裁掉超出当前页容量的旧行。
// 相比整表 innerHTML 替换，滚动位置、选中文本和键盘焦点都不会被打断。
function prependLogRows(rows, keep) {
  const body = $('logBody');
  if (!body || !rows.length) return;
  body.insertAdjacentHTML('afterbegin', rows.map(logRowHtml).join(''));
  while (body.children.length > keep) body.lastElementChild.remove();
}

function logRowHtml(item) {
    const matched = item.matched;
    const matchedLine = matched && matched.name && matched.name !== item.name
      ? `<div class="log-subline">音源命中: ${esc(matched.name)}${matched.singer ? ' / ' + esc(matched.singer) : ''}</div>`
      : '';
    const platform = (item.platform || item.platformName)
      ? (item.platformName || platformNameOf(item.platform))
      : '';
    const duration = item.durationMs != null ? fmtMs(item.durationMs) : '';
    const repeat = Number(item.count) || 1;
    const repeatLine = repeat > 1
      ? `<div class="log-subline">聚合 ${repeat} 次 · ${esc(logClock(item.firstAt))}–${esc(logClock(item.lastAt))}</div>`
      : '';
    const trackIds = Array.isArray(item.trackIds) ? item.trackIds : [];
    const songLabel = item.name || (trackIds.length ? '#' + trackIds.join(', ') : '—');
    const actionLabel = item.noiseLabel || actionOf(item.path);
    const uaLabel = uaLabelOf(item.ua);
    const attemptedSources = (Array.isArray(item.attemptedSources) && item.attemptedSources.length)
      ? item.attemptedSources
      : (Array.isArray(item.triedSources) ? item.triedSources : []);
    // "未命中" only means matching actually ran and produced no usable url.
    // A broken upstream response (no-data / parse-error) is not a match miss.
    const matchAttempted = attemptedSources.length > 0 || Number(item.attempts) > 0;
    const matchMissed = item.matchState === 'match-error';
    const sourceLabel = item.source || (matchAttempted || matchMissed ? '未命中' : '—');
    const sourceTitle = item.source || (attemptedSources.length ? attemptedSources.join(' → ') : directNoteOf(item));
    const directNote = directNoteOf(item);
    const requestedLevel = String(item.requestedLevel || '').trim();
    const masterCompat = item.masterCompat === true;
    const qualityLine = masterCompat
      ? (item.quality === 'master' || item.quality === 'jymaster'
        ? 'Master（兼容）'
        : `Master → ${qualityLabel(item.quality) || '—'}（兼容）`)
      : [
        item.quality ? qualityLabel(item.quality) : '',
        requestedLevel ? '请求 ' + qualityLabel(requestedLevel) : '',
      ].filter(Boolean).join(' · ');
    const deliveryNote = deliveryLabelOf(item);
    const deliveryLine = deliveryNote && (item.outcome !== 'direct' || item.delivery === 'origin-degraded')
      ? `<div class="log-subline">交付: ${esc(deliveryNote)}</div>`
      : '';
    const tip = [item.error, item.ua, repeat > 1 ? `聚合 ${repeat} 次` : ''].filter(Boolean).join(' · ');
    return `
      <tr class="log-row${logNewRids.has(item.rid) ? ' is-new' : ''}" data-rid="${esc(item.rid)}" tabindex="0" role="button" aria-label="查看${esc(actionLabel)}请求详情"${tip ? ` title="${esc(tip)}"` : ''}>
        <td class="dim log-c-time" data-label="时间">
          <div class="log-time">${esc(logClock(item.at))}</div>
          <div class="log-date">${esc(logDay(item.at))}</div>
        </td>
        <td class="log-c-path" data-label="客户端接口">
          <div class="log-action" title="${esc(actionLabel)}">${esc(actionLabel)}</div>
          <span class="log-path" title="${esc(item.path || '')}"><span class="log-path-text">${esc(shortPath(item.path))}</span><span class="log-path-meta">${esc(item.method || '')}${item.status ? ' · HTTP ' + item.status : ''}</span></span>
          <div class="log-subline">${uaLabel ? esc(uaLabel) : ''}</div>
        </td>
        <td class="log-c-song${item.name || trackIds.length ? '' : ' is-empty'}" data-label="歌曲">
          <div class="log-song" title="${esc(item.name || (trackIds.length ? 'ID ' + trackIds.join(', ') : ''))}">${esc(songLabel)}</div>
          <div class="log-subline">${esc(item.singer || '')}${item.album ? ' · ' + esc(item.album) : ''}</div>
          ${matchedLine}
        </td>
        <td class="log-c-source${item.source || matchAttempted || matchMissed ? '' : ' is-empty'}" data-label="命中音源">
          <span class="log-source" title="${esc(sourceTitle || '')}">${esc(sourceLabel)}</span>
          <div class="log-subline">${item.source && item.attempts ? '尝试 ' + item.attempts + ' 次' : (matchAttempted ? '尝试音源' : (matchMissed ? '匹配失败' : ''))}</div>
          ${logTried(item)}
        </td>
        <td class="log-c-platform${(platform || qualityLine) ? '' : ' is-empty'}" data-label="平台 / 音质">
          ${esc(platform || '—')}
          <div class="log-subline">${esc(qualityLine)}</div>
        </td>
        <td class="log-c-result" data-label="结果">
          ${logResult(item)}
          ${repeatLine}
          ${directNote ? `<div class="log-subline">${esc(directNote)}</div>` : ''}
          ${deliveryLine}
          <div class="log-result-meta${item.error ? ' has-error' : ''}">
            ${duration ? `<span class="log-duration">${esc(duration)}</span>` : ''}
            ${item.error ? `<span class="log-error-text">${esc(item.error)}</span>` : ''}
          </div>
        </td>
      </tr>`;
}

let logLastViewKey = '';

function clearLogNewHighlights() {
  if (!logNewRids.size) return;
  logNewRids = new Set();
  if (logLastData && $('view-logs').classList.contains('active')) {
    renderLogs(logLastData);
  }
}

async function loadLogs(silent, force) {
  if (silent && logLoading && !force) return;
  logLoading = true;
  const seq = ++logLoadSeq;
  try {
    const query = new URLSearchParams({
      filter: logFilter,
      q: logQ,
      source: logSource,
      platform: logPlatform,
      quality: logQuality,
      error: logError,
      page: String(logPage),
      pageSize: String(logPageSize),
      _t: String(Date.now()),
    });
    const data = await api('/api/logs?' + query.toString());
    if (seq !== logLoadSeq) return;
    logPage = Number(data.page) || 1;
    const viewKey = [logFilter, logQ, logSource, logPlatform, logQuality, logError, logPageSize].join('|');
    const items = Array.isArray(data.items) ? data.items : [];
    // 先判断这次是不是“只在顶部多了几条”：是的话只插入新行，
    // 不再整表重绘（500ms 一次整表替换会闪、也会丢选中文本）。
    const previous = logLastData;
    const prevItems = previous && previous.page === 1 && Array.isArray(previous.items) ? previous.items : null;
    let prependItems = null;
    if (prevItems && prevItems.length && items.length > prevItems.length) {
      const added = items.length - prevItems.length;
      let sameTail = true;
      for (let index = 0; index < prevItems.length; index++) {
        if (!items[added + index] || items[added + index].rid !== prevItems[index].rid) { sameTail = false; break; }
      }
      const wrap = document.querySelector('#view-logs .table-wrap');
      const nearTop = !wrap || wrap.scrollTop < 24;
      if (sameTail && nearTop) prependItems = items.slice(0, added);
    }
    let newRids = new Set();
    if (viewKey !== logLastViewKey) {
      logLastViewKey = viewKey;
      logSeenRids = new Set(items.map(item => item.rid));
      logSeenReady = true;
      logNewRids = new Set();
    }
    else if (logSeenReady) {
      items.forEach(item => {
        if (!logSeenRids.has(item.rid)) {
          logSeenRids.add(item.rid);
          newRids.add(item.rid);
        }
      });
      logNewRids = newRids;
      if (newRids.size) {
        clearTimeout(logNewTimer);
        logNewTimer = setTimeout(clearLogNewHighlights, 10000);
      }
    }
    else {
      logSeenRids = new Set(items.map(item => item.rid));
      logSeenReady = true;
    }
    logLastData = data;
    const nextKey = [
      viewKey, data.page, data.pageSize, data.total, data.events, data.stats && data.stats.lastAt,
      data.stats && data.stats.performance && data.stats.performance.p95Ms,
      (data.stats && data.stats.errorGroups || []).map(item => item.key + ':' + item.count).join(','),
      data.counts && data.counts.all, data.counts && data.counts.source,
      data.counts && data.counts.success, data.counts && data.counts.failed,
      (items || []).map(item => [
        item.rid, item.name, item.singer, item.album, item.outcome, item.delivery, item.source,
        item.status, item.durationMs, item.error, item.errorKey, item.redacted,
      ].join(':')).join('~'),
    ].join('|');
    renderLogFacets(data.facets);
    renderLogAnalytics(data.stats, data.storage);
    if (nextKey !== logRenderKey) {
      logRenderKey = nextKey;
      if (prependItems && prependItems.length) prependLogRows(prependItems, items.length);
      else renderLogs(data);
      renderLogFilters(data.counts, data.stats);
      renderLogPager(data);
    }
  }
  catch (e) {
    if (seq === logLoadSeq) {
      const body = $('logBody');
      if (body) {
        body.innerHTML = `<tr><td colspan="6" class="empty">${errorStateHtml(e.message)}</td></tr>`;
        const btn = body.querySelector('[data-retry]');
        if (btn) retryHandlers.set(btn, () => loadLogs(false, true));
      }
    }
    if (!silent) toast(e.message, true);
  }
  finally {
    if (seq === logLoadSeq) logLoading = false;
  }
}

function setLogPolling(on) {
  if (on && !logPaused && !logStreamOpen && !logTimer) {
    logTimer = setInterval(() => {
      // 页面在后台时不再拉取：既省流量，也避免切回来时一次性重绘。
      if (document.hidden) return;
      if ($('view-logs').classList.contains('active')) loadLogs(true);
    }, 500);
  }
  else if ((!on || logPaused || logStreamOpen) && logTimer) {
    clearInterval(logTimer);
    logTimer = null;
  }
}

function openLogStream() {
  if (!window.EventSource || logStream) return;
  try {
    logStream = new EventSource('/api/logs/stream');
  }
  catch (e) { logStream = null; return; }
  logStream.onopen = () => {
    logStreamOpen = true;
    if (logTimer) {
      clearInterval(logTimer);
      logTimer = null;
    }
  };
  logStream.addEventListener('logs-update', () => {
    if (!logPaused && $('view-logs').classList.contains('active')) loadLogs(true);
  });
  logStream.onerror = () => {
    logStreamOpen = false;
    if ($('view-logs').classList.contains('active')) setLogPolling(true);
  };
}

function closeLogStream() {
  if (logStream) {
    logStream.close();
    logStream = null;
  }
  logStreamOpen = false;
}

// ---- 日志详情弹窗 ----
let logDetail = null;
const logModalMask = $('logModalMask');

function detailJson(value) {
  try { return JSON.stringify(value, null, 2); } catch (e) { return String(value); }
}

function responseBodyText(item) {
  const raw = item && item.responsePreview;
  if (typeof raw !== 'string' || !raw) return '';
  let text = raw;
  if (/json/i.test(String(item.responseContentType || ''))) {
    try { text = JSON.stringify(JSON.parse(raw), null, 2); } catch (e) {}
  }
  if (item.responseTruncated) text += '\n\n…（响应正文超过 12KB，仅显示前 12KB）';
  return text;
}

function fallbackLabel(value) {
  const labels = {
    'vip-cache': '本地会员缓存（同一登录态上次成功响应）',
    'vip-batch-parts': '按子接口拼回的本地会员缓存',
    'state-cache': '最近一次成功的歌单/歌曲响应',
    'vip-synthesized': '本地会员合成（仅结构，不含真实资料）',
    none: '无可用兜底（已返回 502 或断开连接）',
  };
  return labels[value] || String(value || '');
}

function responseSectionHtml(item, fallback, isAggregate, samples) {
  const text = responseBodyText(item);
  let html = '<div class="detail-section"><h3>响应内容</h3><div class="detail-grid">';
  if (item.status) html += detailRow('HTTP 状态', String(item.status));
  if (item.responseContentType) html += detailRow('Content-Type', item.responseContentType);
  if (item.responseBytes != null) html += detailRow('响应大小', fmtSize(item.responseBytes));
  if (item.fallback) html += detailRow('兜底方式', fallbackLabel(item.fallback));
  html += '</div>';
  if (text) {
    html += `<pre class="detail-pre">${esc(text)}</pre>`;
  }
  else if (fallback) {
    html += '<div class="detail-grid">' + detailRow('结果', fallback) + '</div>';
  }
  if (isAggregate && samples.length) {
    html += '<table class="detail-table"><colgroup><col style="width:5%" /><col style="width:40%" /><col style="width:12%" /><col style="width:15%" /><col style="width:28%" /></colgroup><thead><tr><th>#</th><th>时间</th><th>HTTP</th><th>耗时</th><th>请求 ID</th></tr></thead><tbody>';
    samples.forEach((sample, sampleIndex) => {
      html += `<tr><td>${sampleIndex + 1}</td><td>${esc(fmtTime(sample.at))}</td><td>${esc(sample.status || '—')}</td><td>${sample.durationMs != null ? fmtMs(sample.durationMs) : '—'}</td><td>${esc(sample.rid || '—')}</td></tr>`;
    });
    html += '</tbody></table>';
  }
  return html + '</div>';
}

function detailRow(label, value, cls) {
  if (value == null || value === '') return '';
  return `<div class="k">${esc(label)}</div><div class="v${cls ? ' ' + cls : ''}">${esc(value)}</div>`;
}

function openLogDetail(item) {
  logDetail = item;
  $('logModalTitle').textContent = (item.method || 'GET') + ' ' + (item.path || '请求详情');
  const badge = $('logModalStatus');
  const repeat = Number(item.count) || 1;
  const isAggregate = item.kind === 'aggregate' || item.aggregated;
  const labels = { success: '换源成功', failed: item.failureSide === 'upstream' ? '上游失败' : '换源失败', direct: directLabelOf(item), blocked: '403 拦截', pending: '处理中' };
  badge.className = 'pill ' + (item.outcome === 'success' ? 'ok' : item.outcome === 'direct' ? 'warn' : 'bad');
  badge.textContent = item.outcome === 'failed' && item.matchState === 'interrupted'
    ? '请求中断'
    : (labels[item.outcome] || '—');

  let html = '<div class="detail-section"><h3>请求</h3><div class="detail-grid">';
  html += detailRow('请求 ID', item.rid);
  html += detailRow('时间', fmtTime(item.at));
  if (item.redacted) html += detailRow('敏感信息', '已脱敏：token / uid / cookie 等已替换为 [redacted]');
  if (repeat > 1) {
    html += detailRow('记录方式', isAggregate ? `高频聚合（${item.noiseLabel || '重复请求'}）` : `重复 ${repeat} 次`);
    html += detailRow('请求次数', String(repeat));
    html += detailRow('时间范围', `${fmtTime(item.firstAt || item.at)} ~ ${fmtTime(item.lastAt || item.at)}`);
  }
  html += detailRow('接口', item.path || '');
  html += detailRow('用途', item.noiseLabel || actionOf(item.path));
  if (item.name) html += detailRow('歌曲', item.name);
  if (item.singer) html += detailRow('歌手', item.singer);
  if (item.album) html += detailRow('专辑', item.album);
  const metaLabel = item.metaSource === 'netease-detail'
    ? '网易云详情接口（不走外部音源、不扣音源次数）'
    : (item.source ? '外部音源匹配结果' : '');
  if (metaLabel) html += detailRow('歌曲信息来源', metaLabel);
  const trackIds = Array.isArray(item.trackIds) ? item.trackIds : [];
  if (trackIds.length) html += detailRow('歌曲 ID', trackIds.join(', '));
  const detailState = item.matchState
    || (item.outcome === 'success' ? 'matched'
      : item.outcome === 'failed' ? 'failed'
        : item.outcome === 'direct' ? (directLabelOf(item) === '原曲直出' ? 'not-needed' : 'not-applicable')
          : item.outcome);
  if (detailState && detailState !== 'matched' && detailState !== 'failed' && detailState !== 'blocked') {
    html += detailRow('音源判定', matchStateLabel({matchState: detailState}) || '');
  }
  html += detailRow('交付结果', deliveryLabelOf(item));
  if (item.masterCompat) {
    html += detailRow('母带兼容', '客户端请求 level=lossless，已按超清母带 (Master) 取链');
  }
  if (item.quality) html += detailRow('实际音质', item.quality);
  html += detailRow('Host', item.host || '');
  html += detailRow('HTTP 状态', item.status ? String(item.status) : '');
  html += detailRow(isAggregate ? '平均耗时' : '耗时', item.durationMs != null ? fmtMs(item.durationMs) : '');
  if (item.durationMinMs != null || item.durationMaxMs != null) {
    html += detailRow('耗时范围', `${item.durationMinMs != null ? fmtMs(item.durationMinMs) : '—'} ~ ${item.durationMaxMs != null ? fmtMs(item.durationMaxMs) : '—'}`);
  }
  html += detailRow('客户端 UA', item.ua || '');
  html += detailRow('错误', item.error || '', 'err');
  html += '</div>';
  if (item.query) html += `<div class="detail-section"><h3>原始 Query</h3><pre class="detail-pre">${esc(item.query)}</pre></div>`;
  if (item.param) html += `<div class="detail-section"><h3>解析参数</h3><pre class="detail-pre">${esc(detailJson(item.param))}</pre></div>`;
  html += '</div>';

  const matches = Array.isArray(item.matches) ? item.matches : [];
  const samples = Array.isArray(item.samples) ? item.samples : [];
  const ordinary = !isPlaybackPath(item.path);
  if (ordinary) {
    let fallback = '请求没有返回可展示的响应正文。';
    if (item.matchState === 'interrupted') fallback = '请求未完成：客户端连接断开或代理未收到完整响应。';
    else if (isAggregate) fallback = '该接口是客户端高频轮询，已按分钟聚合；未保留完整响应正文，下面是最近样本。';
    else if (item.outcome === 'pending') fallback = '请求仍在处理中，尚未收到完整响应。';
    else if (item.error) fallback = item.error;
    html += responseSectionHtml(item, fallback, isAggregate, samples);
  }
  if (!matches.length && !ordinary) {
    let noMatchText = '本次请求没有触发音源匹配。';
    if (item.outcome === 'blocked') noMatchText = '没有可用音源，请求被 403 拦截';
    else if (detailState === 'interrupted') noMatchText = '请求中断：客户端断开或未收到完整响应。';
    else if (item.outcome === 'pending') noMatchText = '请求仍在处理中，尚未返回音源匹配结果。';
    else if (isAggregate) noMatchText = '该接口是客户端高频轮询，已按分钟聚合；它不经过音源匹配，保留请求次数和时间跨度供后续分析。';
    else if (detailState === 'no-data') noMatchText = '响应里没有歌曲数据，无法进入音源匹配。';
    else if (detailState === 'parse-error') noMatchText = '响应解析失败，无法进入音源匹配。';
    else if (detailState === 'match-error') noMatchText = `音源匹配失败：没有拿到歌曲元数据或可用地址${trackIds.length ? `。歌曲 ID：${trackIds.join(', ')}` : ''}`;
    else if (detailState === 'not-needed') noMatchText = `未触发换源：网易返回的播放链接可直接使用，音源未参与${trackIds.length ? `。歌曲 ID：${trackIds.join(', ')}` : ''}`;
    else if (item.outcome === 'direct') noMatchText = '该接口是客户端普通 API 透传，不经过音源匹配。';

    html += '<div class="detail-section"><h3>音源匹配</h3><div class="detail-grid">' +
      detailRow('结果', noMatchText) +
      '</div>';
    if (isAggregate && samples.length) {
      html += '<table class="detail-table"><colgroup><col style="width:5%" /><col style="width:40%" /><col style="width:12%" /><col style="width:15%" /><col style="width:28%" /></colgroup><thead><tr><th>#</th><th>时间</th><th>HTTP</th><th>耗时</th><th>请求 ID</th></tr></thead><tbody>';
      samples.forEach((sample, sampleIndex) => {
        html += `<tr><td>${sampleIndex + 1}</td><td>${esc(fmtTime(sample.at))}</td><td>${esc(sample.status || '—')}</td><td>${sample.durationMs != null ? fmtMs(sample.durationMs) : '—'}</td><td>${esc(sample.rid || '—')}</td></tr>`;
      });
      html += '</tbody></table>';
    }
    html += '</div>';
  }
  matches.forEach((match, index) => {
    const steps = Array.isArray(match.tried) ? match.tried : [];
    html += `<div class="detail-section"><h3>音源匹配 #${index + 1} · ${esc(match.source || '无命中')}</h3><div class="detail-grid">`;
    html += detailRow('结果', match.ok ? '成功' : '失败', match.ok ? 'ok' : 'err');
    html += detailRow('音源', match.source || '');
    html += detailRow('平台', match.platformName || match.platform || '');
    html += detailRow('音质', match.quality || '');
    html += detailRow('耗时', match.ms != null ? fmtMs(match.ms) : '');
    html += detailRow('尝试次数', String(match.attempts || 0));
    if (match.cached) html += detailRow('交付方式', '成功链接缓存命中（未再次请求音源、不扣音源次数）', 'ok');
    html += detailRow('目标歌曲', [item.name || match.name, item.singer || match.singer].filter(Boolean).join(' / '));
    if (match.matched) html += detailRow('实际命中', [match.matched.name, match.matched.singer, match.matched.albumName].filter(Boolean).join(' / '));
    html += detailRow('错误', match.error || '', 'err');
    html += '</div>';
    if (steps.length) {
      html += '<table class="detail-table"><colgroup><col style="width:4%" /><col style="width:11%" /><col style="width:12%" /><col style="width:8%" /><col style="width:9%" /><col style="width:20%" /><col style="width:36%" /></colgroup><thead><tr><th>#</th><th>音源</th><th>平台/音质</th><th>结果</th><th>耗时</th><th>HTTP / 文件</th><th>地址 / 错误</th></tr></thead><tbody>';
      steps.forEach((step, stepIndex) => {
        const probe = step.probe || {};
        const size = probe.size ? fmtSize(probe.size) : '';
        // 有的源把真 FLAC 的响应头写成 audio/mpeg。日志里不能直接把这个
        // MIME 当成文件格式显示，否则会看成“MP3 却 .flac 后缀”。优先按
        // 链接/嗅探结果显示实际容器，MIME 只作为附注。
        const looksFlac = /\.flac(?:[?#]|$)/i.test(String(step.url || ''))
          || /^flac$/i.test(String(probe.container || ''))
          || /^flac$/i.test(String(probe.format || ''));
        const mime = String(probe.type || '');
        const format = looksFlac ? 'FLAC' : (probe.format || probe.container || '');
        const mimeNote = looksFlac && /audio\/mpeg/i.test(mime) ? `（响应头 ${mime}）` : '';
        const http = [probe.status ? 'HTTP ' + probe.status : '', size, format ? format + mimeNote : mime].filter(Boolean).join(' · ');
        const detail = step.ok ? (step.url || '') : (step.error || '');
        html += `<tr><td>${stepIndex + 1}</td><td>${esc(step.source || '')}</td><td>${esc((step.platform || '') + ' / ' + (step.quality || ''))}</td><td class="${step.ok ? 'ok' : 'bad'}">${step.ok ? '成功' : '失败'}</td><td>${step.ms != null ? fmtMs(step.ms) : '—'}</td><td>${esc(http || '—')}</td><td>${esc(detail || '—')}</td></tr>`;
      });
      html += '</tbody></table>';
    }
    html += '</div>';
  });

  $('logModalBody').innerHTML = html;
  logModalMask.hidden = false;
  if (typeof markOverlayOpened === 'function') markOverlayOpened(logModalMask);
}

function closeLogDetail() {
  logModalMask.hidden = true;
  logDetail = null;
}

async function openLogDetailByRid(rid) {
  rememberLayerReturnFallback(logModalMask, () => Array.from($('logBody').querySelectorAll('tr[data-rid]'))
    .find(row => row.dataset.rid === rid) || null);
  try {
    const data = await api('/api/logs/detail?rid=' + encodeURIComponent(rid));
    openLogDetail(data.item);
  }
  catch (e) {
    layerReturnFallback.delete(logModalMask);
    toast(e.message, true);
  }
}

$('logBody').addEventListener('click', event => {
  const row = event.target.closest('tr[data-rid]');
  if (!row) return;
  openLogDetailByRid(row.dataset.rid);
});
$('logBody').addEventListener('keydown', event => {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  const row = event.target.closest('tr[data-rid]');
  if (!row) return;
  event.preventDefault();
  openLogDetailByRid(row.dataset.rid);
});
$('logModalClose').onclick = closeLogDetail;
logModalMask.addEventListener('click', event => {
  if (event.target !== logModalMask) return;
  if (typeof overlayOpenedRecently === 'function' && overlayOpenedRecently(logModalMask)) return;
  closeLogDetail();
});

function legacyCopyText(text) {
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.top = '-9999px';
  area.style.left = '-9999px';
  document.body.appendChild(area);
  let ok = false;
  try {
    area.focus();
    area.select();
    area.setSelectionRange(0, area.value.length);
    ok = document.execCommand('copy');
  }
  finally {
    document.body.removeChild(area);
  }
  if (!ok) throw new Error('浏览器拒绝了剪贴板访问（非安全上下文或权限被拒）');
}

async function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    }
    catch (e) {
      // 落到兼容回退：execCommand。
    }
  }
  legacyCopyText(text);
}

$('logModalCopy').onclick = async () => {
  if (!logDetail) return;
  try {
    await copyText(JSON.stringify(logDetail, null, 2));
    toast('诊断包 JSON 已复制');
  }
  catch (e) {
    toast('复制失败：' + (e.message || '浏览器不允许访问剪贴板') + '。可手动选中详情内容复制。', true);
  }
};

function applyLogFilters() {
  logQ = ($('logSearch').value || '').trim();
  logSource = $('logSourceFilter').value || '';
  logPlatform = $('logPlatformFilter').value || '';
  logQuality = $('logQualityFilter').value || '';
  logError = $('logErrorFilter').value || '';
  logPage = 1;
  loadLogs(false, true);
}

function resetLogFilters() {
  $('logSearch').value = '';
  $('logSourceFilter').value = '';
  $('logPlatformFilter').value = '';
  $('logQualityFilter').value = '';
  $('logErrorFilter').value = '';
  logQ = '';
  logSource = '';
  logPlatform = '';
  logQuality = '';
  logError = '';
  logFilter = 'all';
  applyLogFilters();
}

function logExportUrl(format) {
  const query = new URLSearchParams({
    format,
    // Avoid `Content-Disposition: attachment` on the fetch path: current Chrome
    // turns such responses into a download and hands the page an empty 204.
    inline: '1',
    filter: logFilter,
    q: logQ,
    source: logSource,
    platform: logPlatform,
    quality: logQuality,
    error: logError,
  });
  return '/api/logs/export?' + query.toString();
}

async function exportLogs(format) {
  const label = format.toUpperCase();
  toast(`正在导出日志 ${label}`);
  try {
    const response = await fetch(logExportUrl(format));
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const blob = await response.blob();
    const encoded = response.headers.get('X-Export-Filename') || '';
    const disposition = response.headers.get('Content-Disposition') || '';
    const match = /filename="([^"]+)"/.exec(disposition);
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const filename = encoded ? decodeURIComponent(encoded) : match ? match[1] : `unm-logs-${stamp}.${format}`;
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.rel = 'noopener';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    toast(`已导出 ${filename}`);
  }
  catch (e) {
    toast(`导出失败：${(e && e.message) || e}`, true);
  }
}

$('applyLogFilters').onclick = applyLogFilters;
$('resetLogFilters').onclick = resetLogFilters;
['logSourceFilter', 'logPlatformFilter', 'logQualityFilter', 'logErrorFilter'].forEach(id => {
  $(id).addEventListener('change', applyLogFilters);
});
$('logSearch').addEventListener('keydown', event => {
  if (event.key === 'Enter') applyLogFilters();
});
$('logSearch').addEventListener('input', () => {
  clearTimeout(logSearchTimer);
  logSearchTimer = setTimeout(() => {
    if ($('view-logs').classList.contains('active')) applyLogFilters();
  }, 350);
});
const setChipState = (selector, attr, value) => {
  document.querySelectorAll(`#logAnalytics ${selector}`).forEach(element => {
    const on = (element.dataset[attr] || '') === value;
    element.classList.toggle('active', on);
    element.setAttribute('aria-pressed', String(on));
  });
};
$('logAnalytics').addEventListener('pointerdown', () => {
  logAnalyticsHoldUntil = Date.now() + 1500;
});
if ($('logAdvanced')) {
  $('logAdvanced').addEventListener('toggle', () => {
    if ($('logAdvanced').open && logLastData) renderLogAnalytics(logLastData.stats, logLastData.storage);
  });
}
$('logAnalytics').addEventListener('click', event => {
  const chip = event.target.closest('button[data-error]');
  if (chip) {
    const next = chip.dataset.error || '';
    logError = logError === next ? '' : next;
    $('logErrorFilter').value = logError;
    setChipState('.log-error-chip', 'error', logError);
    logPage = 1;
    loadLogs(false, true);
    toast(logError ? `已筛选错误：${chip.textContent.trim()}` : '已取消错误筛选');
    return;
  }
  const sourceChip = event.target.closest('button[data-source]');
  if (sourceChip) {
    const next = sourceChip.dataset.source || '';
    logSource = logSource === next ? '' : next;
    $('logSourceFilter').value = logSource;
    setChipState('.log-source-chip', 'source', logSource);
    logPage = 1;
    loadLogs(false, true);
    toast(logSource ? `已筛选音源：${logSource}` : '已取消音源筛选');
  }
});
$('exportLogCsv').onclick = () => exportLogs('csv');
$('exportLogJson').onclick = () => exportLogs('json');
$('toggleLogPause').onclick = () => {
  logPaused = !logPaused;
  $('toggleLogPause').textContent = logPaused ? '继续刷新' : '暂停刷新';
  setLogPolling(!logPaused);
  if (!logPaused) loadLogs(true, true);
};

$('logFilters').addEventListener('click', event => {
  const btn = event.target.closest('button[data-filter]');
  if (!btn || btn.dataset.filter === logFilter) return;
  logFilter = btn.dataset.filter;
  logPage = 1;
  loadLogs();
});

$('logPager').addEventListener('click', event => {
  if (event.target.closest('button[data-page-go]')) {
    jumpLogPage();
    return;
  }
  const btn = event.target.closest('button[data-page]');
  if (!btn || btn.disabled) return;
  const page = Number(btn.dataset.page);
  if (!page || page === logPage) return;
  logPage = page;
  loadLogs();
});

$('logPager').addEventListener('change', event => {
  const select = event.target.closest('select[data-page-size]');
  if (!select) return;
  const size = Number(select.value);
  if (!Number.isFinite(size) || size < 1) return;
  logPageSize = Math.min(size, 100);
  logPage = 1;
  loadLogs(false, true);
});

$('logPager').addEventListener('keydown', event => {
  if (!event.target.matches('input[data-page-jump]')) return;
  if (event.key === 'Enter') {
    event.preventDefault();
    jumpLogPage();
  }
});

$('refreshLogs').onclick = () => loadLogs();

$('saveLogLimits').onclick = async () => {
  const source = Number($('logSourceLimit').value);
  const other = Number($('logOtherLimit').value);
  if (!Number.isInteger(source) || source < 50 || source > 2000) {
    toast('音源日志上限需为 50–2000 的整数', true);
    return;
  }
  if (!Number.isInteger(other) || other < 20 || other > 1000) {
    toast('其他请求上限需为 20–1000 的整数', true);
    return;
  }
  const btn = $('saveLogLimits');
  btn.disabled = true;
  setLogPolling(false);
  try {
    const result = await api('/api/logs/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source, other }),
    });
    syncLogLimits(result.limits, true);
    toast(`配额已保存：音源 ${result.limits.source} / 其他 ${result.limits.other}，当前 ${result.stats.total} 条`);
    logPage = 1;
    await loadLogs(true);
  }
  catch (e) { toast(e.message, true); }
  finally {
    btn.disabled = false;
    if (!logPaused) setLogPolling(true);
  }
};

setLogPolling(false);
window.addEventListener('focus', () => {
  if ($('view-logs').classList.contains('active')) loadLogs(true, true);
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && $('view-logs').classList.contains('active')) loadLogs(true, true);
});

$('clearLogs').onclick = async () => {
  if (!await confirmDialog('清空客户端请求日志？', { title: '清空日志', message: '只清空管理台展示的日志，不会影响正在播放的请求；清空后不可恢复。', danger: true, okText: '清空' })) return;
  setLogPolling(false);
  logLoadSeq++;
  try {
    const result = await api('/api/logs/clear', { method: 'POST' });
    toast(`日志已清空，剩余 ${result.stats.total} 条`);
    logPage = 1;
    await loadLogs();
  }
  catch (e) { toast(e.message, true); }
  finally { if (!logPaused) setLogPolling(true); }
};
