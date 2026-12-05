
const $ = id => document.getElementById(id);

const layerElements = Array.from(document.querySelectorAll('.cmdk-mask, .drawer-mask, .modal-mask'));
const layerZIndex = layer => Number.parseFloat(getComputedStyle(layer).zIndex) || 0;
const visibleLayers = () => layerElements
  .filter(layer => !layer.hidden)
  .sort((a, b) => layerZIndex(a) - layerZIndex(b));
const activeLayer = () => visibleLayers().pop() || null;
const layerReturnFocus = new WeakMap();
const layerReturnFallback = new WeakMap();
const rememberLayerReturnFallback = (layer, getTarget) => layerReturnFallback.set(layer, getTarget);
const focusableIn = layer => Array.from(layer.querySelectorAll('button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex="0"]'))
  .filter(element => element.getClientRects().length > 0);
const syncLayerIsolation = () => {
  const layers = visibleLayers();
  const top = layers[layers.length - 1] || null;
  $('mainContent').inert = Boolean(top);
  for (const layer of layerElements) {
    const inactive = !layer.hidden && layer !== top;
    layer.inert = inactive;
    if (inactive) layer.setAttribute('aria-hidden', 'true');
    else layer.removeAttribute('aria-hidden');
  }
};
const returnTargetOf = layer => {
  const fallback = layerReturnFallback.get(layer);
  const fallbackTarget = fallback ? fallback() : null;
  const target = fallbackTarget && fallbackTarget.isConnected ? fallbackTarget : layerReturnFocus.get(layer);
  return target && target.isConnected ? target : null;
};
const layerObserver = new MutationObserver(records => {
  const closedTargets = [];
  for (const record of records) {
    const layer = record.target;
    if (!layer.hidden) {
      if (!layerReturnFocus.has(layer)) layerReturnFocus.set(layer, document.activeElement);
      const target = layer.querySelector('[autofocus]') || focusableIn(layer)[0];
      if (target) target.focus();
    }
    else {
      closedTargets.push(returnTargetOf(layer));
      layerReturnFocus.delete(layer);
      layerReturnFallback.delete(layer);
    }
  }
  syncLayerIsolation();
  const top = activeLayer();
  const returnTarget = closedTargets.find(item => item && (!top || top.contains(item)));
  if (returnTarget) returnTarget.focus();
  else if (top && !top.contains(document.activeElement)) {
    const first = focusableIn(top)[0];
    if (first) first.focus();
  }
});
layerElements.forEach(layer => {
  layerObserver.observe(layer, { attributes: true, attributeFilter: ['hidden'] });
});
document.addEventListener('keydown', event => {
  if (event.key !== 'Tab') return;
  const layer = activeLayer();
  if (!layer) return;
  const focusable = focusableIn(layer);
  if (!focusable.length) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (event.shiftKey && (document.activeElement === first || !layer.contains(document.activeElement))) {
    event.preventDefault();
    last.focus();
  }
  else if (!event.shiftKey && (document.activeElement === last || !layer.contains(document.activeElement))) {
    event.preventDefault();
    first.focus();
  }
});

// ---- 外观主题：自动（跟随系统）/ 浅色 / 深色 ----
const THEME_KEY = 'unm-theme';
const themeMedia = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
let themePref = 'auto';

function resolvedTheme(pref) {
  if (pref === 'dark' || pref === 'light') return pref;
  return themeMedia && themeMedia.matches ? 'dark' : 'light';
}
function paintTheme() {
  document.documentElement.setAttribute('data-theme', resolvedTheme(themePref));
  document.documentElement.setAttribute('data-theme-pref', themePref);
  document.querySelectorAll('#themeSwitch .theme-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.pref === themePref);
    btn.setAttribute('aria-pressed', btn.dataset.pref === themePref ? 'true' : 'false');
  });
}
function setThemePref(pref) {
  themePref = (pref === 'light' || pref === 'dark') ? pref : 'auto';
  try { localStorage.setItem(THEME_KEY, themePref); } catch (e) {}
  paintTheme();
}
function initTheme() {
  let saved = 'auto';
  try { saved = localStorage.getItem(THEME_KEY) || 'auto'; } catch (e) {}
  themePref = (saved === 'light' || saved === 'dark') ? saved : 'auto';
  const box = $('themeSwitch');
  if (box) {
    box.querySelectorAll('.theme-btn').forEach(btn => {
      btn.addEventListener('click', () => setThemePref(btn.dataset.pref));
    });
  }
  if (themeMedia) {
    const onChange = () => { if (themePref === 'auto') paintTheme(); };
    if (themeMedia.addEventListener) themeMedia.addEventListener('change', onChange);
    else if (themeMedia.addListener) themeMedia.addListener(onChange);
  }
  paintTheme();
}
initTheme();

const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmtSize = n => { if (!n) return '—'; const u = ['B','KB','MB','GB']; let i = 0, v = n; while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; } return v.toFixed(v >= 100 || i === 0 ? 0 : 1) + ' ' + u[i]; };
const fmtTime = ms => { if (!ms) return '—'; const d = new Date(ms); return d.toLocaleString('zh-CN', { hour12: false }); };
const pad2 = n => String(n).padStart(2, '0');
const logClock = ms => { if (!ms) return '—'; const d = new Date(ms); return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`; };
const logDay = ms => { if (!ms) return ''; const d = new Date(ms); return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; };
const shortPath = p => {
  if (!p) return '—';
  return String(p).split('?')[0].replace(/^\/api\//, '').replace(/^song\/enhance\//, '');
};
const actionRules = [
  [/song\/enhance\/download\/url/i, '下载取链'],
  [/song\/enhance\/player\/url/i, '播放取链'],
  [/song\/lyric/i, '歌词'],
  [/song\/red\/count/i, '红心数量'],
  [/song\/red/i, '红心状态'],
  [/song\/like/i, '收藏操作'],
  [/pl\/count/i, '歌单数量'],
  [/playlist\/track/i, '歌单歌曲'],
  [/playlist/i, '歌单详情'],
  [/search/i, '搜索'],
  [/commentInfo/i, '评论信息'],
  [/comment\/pc\/song\/mode\/carousel/i, '评论轮播'],
  [/comment/i, '评论'],
  [/relay\/play\/state/i, '播放状态上报'],
  [/user\/(playlist|detail|account|follow)/i, '用户信息'],
  [/login|logout/i, '登录状态'],
  [/autopay/i, '自动续费'],
  [/im\/service/i, '消息服务'],
  [/link\/(position|scene)/i, '链接资源'],
  [/delivery\/deliver/i, '推荐下发'],
  [/music\/dislike/i, '不喜欢'],
  [/pendant/i, '挂件'],
  [/batch/i, '批量请求'],
  [/personalized|recommend/i, '推荐'],
  [/clock|time/i, '时间校准'],
];
const actionOf = p => {
  const value = String(p || '');
  for (const [rule, label] of actionRules) {
    if (rule.test(value)) return label;
  }
  return value ? '其他 API' : '—';
};
const uaLabelOf = ua => {
  const value = String(ua || '');
  if (/doubao[-_ ]?test/i.test(value)) return '测试请求';
  if (/NeteaseMusicDesktop|NeteaseMusic\/|netease-cloud-music|PC/i.test(value)) return '桌面端';
  if (/android/i.test(value)) return 'Android';
  if (/iphone|ipad|ios/i.test(value)) return 'iOS';
  if (/mozilla|chrome|safari/i.test(value)) return '网页';
  return value ? '其他客户端' : '';
};
const isPlaybackPath = p => /\/song\/enhance\/(player|download)\/url/i.test(String(p || ''));
const directLabelOf = item => {
  if (!item) return '未触发换源';
  if (item.delivery === 'origin-degraded') return '原曲降级';
  if (item.matchState === 'no-data') return '响应无歌曲数据';
  if (item.matchState === 'parse-error') return '响应解析失败';
  if (item.matchState === 'match-error') return '未命中音源';
  if (item.matchState === 'matching') return '匹配中';
  if (item.directKind === 'playback') return '原曲直出';
  if (item.directKind === 'passthrough') return '普通请求';
  return isPlaybackPath(item.path) ? '原曲直出' : '普通请求';
};
const deliveryLabelOf = item => {
  if (!item) return '';
  return {
    source: '外部音源',
    origin: '网易原曲',
    'origin-degraded': '网易原曲（降级）',
    failed: '未替换',
  }[item.delivery] || '';
};

let state = { sources: [], platforms: [], qualities: [], runtime: {}, runtimeConfig: {}, routingConfig: null, qualityMeta: null, qualityBans: null, qualityProbe: null };
let runtimeFilter = 'all';
const expandedRuntimeSources = new Set();
const pickedSources = new Set();
let sourceQuery = '';
let sourceFilter = 'all';
let showDisabled = false;
let drawerSourceName = null;
let lastImportResults = [];
let lastSourceState = null;
function updatePickHint() {
  const el = $('srcPickHint');
  if (el) el.textContent = `已选 ${pickedSources.size} 个`;
  const bar = $('srcBulkBar');
  if (bar) bar.hidden = pickedSources.size === 0;
}
// 搜索/筛选后不再保留筛选外的勾选，避免“看不见的音源”被批量删除或停用。
function clearPickedSources() {
  if (!pickedSources.size) return;
  pickedSources.clear();
  updatePickHint();
}
let sourceUpdates = {};
let updatePrompted = new Set();
// Latest test results indexed by source/platform/quality. Used by the source
// cards so their capability list can show the last outcome in place.
const latestTestResults = new Map();
const testResultKey = (source, platform, quality) => `${source || ''}\u0000${platform || ''}\u0000${quality || ''}`;
function rememberTestResult(r) {
  if (!r || !r.source || !r.platform || !r.quality) return;
  latestTestResults.set(testResultKey(r.source, r.platform, r.quality), r);
  if (r.sourceFile && r.sourceFile !== r.source)
    latestTestResults.set(testResultKey(r.sourceFile, r.platform, r.quality), r);
}
function latestTestResult(source, platform, quality) {
  return latestTestResults.get(testResultKey(source, platform, quality)) || null;
}
const testFailureLabels = {
  unsupported: '不支持',
  'rate-limit': '限流',
  budget: '预算用尽',
  timeout: '超时',
  http: '接口错误',
  encrypted: '加密容器',
  html: '反爬页',
  network: '网络错误',
  'anti-theft': '防盗链',
  'non-audio': '非音频',
  quality: '档位不符',
  'source-load': '加载失败',
  search: '无匹配',
  probe: '探测失败',
  upstream: '源接口',
  source: '取链失败',
  degraded: '降级',
};
function testFailureLabel(r) {
  return (r && testFailureLabels[r.failureKind]) || '';
}
function testResultState(r) {
  if (!r) return { cls: '', text: '' };
  if (r.skipped) return { cls: 'skip', text: testFailureLabel(r) || '跳过' };
  if (r.degraded) return { cls: 'warn', text: '降级可用' };
  if (r.ok) return { cls: 'ok', text: '通过' };
  return { cls: 'bad', text: testFailureLabel(r) || '失败' };
}
try {
  const saved = JSON.parse(sessionStorage.getItem('unm-update-prompted') || '[]');
  if (Array.isArray(saved)) updatePrompted = new Set(saved);
} catch (e) {}
let updateModalItem = null;

function toast(msg, isErr) {
  const t = $('toast');
  t.textContent = msg;
  t.setAttribute('role', isErr ? 'alert' : 'status');
  t.setAttribute('aria-live', isErr ? 'assertive' : 'polite');
  t.className = 'toast show' + (isErr ? ' err' : '');
  clearTimeout(t._t);
  t._t = setTimeout(() => { t.className = 'toast'; }, 2600);
}

async function api(path, opts) {
  const res = await fetch(path, Object.assign({ cache: 'no-store' }, opts));
  let data = null;
  try { data = await res.json(); } catch (e) {}
  if (!res.ok) {
    const err = new Error((data && data.error) || ('HTTP ' + res.status));
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

let stateLoadSeq = 0;
let autoRefreshTimer = null;
let autoRetryTimer = null;
const autoNotified = new Set();

function notifyAutoResults() {
  const auto = state && state.auto;
  if (!auto) return;
  const recent = stamp => Number(stamp) > 0 && Date.now() - Number(stamp) < 10 * 60 * 1000;
  for (const job of auto.jobs || []) {
    if (job.phase !== 'quarantined' || !recent(job.finishedAt)) continue;
    const key = `q:${job.name}:${job.finishedAt || 0}`;
    if (autoNotified.has(key)) continue;
    autoNotified.add(key);
    toast(`自动隔离：${job.name} 连续两轮体检全部失败，已移到停用区`, true);
  }
  const dedupe = auto.lastDedupe;
  if (!dedupe || !recent(auto.lastRunAt)) return;
  for (const item of dedupe.moved || []) {
    const key = `d:${item.name}:${dedupe.dir || ''}`;
    if (autoNotified.has(key)) continue;
    autoNotified.add(key);
    toast(`自动去重：${item.name} 与 ${item.kept} 重复，已移到停用区`);
  }
}

function autoJobOf(name) {
  const auto = state && state.auto;
  if (!auto || !Array.isArray(auto.jobs)) return null;
  return auto.jobs.find(job => job.name === name) || null;
}

function autoJobPhaseText(job) {
  if (!job) return '';
  if (job.phase === 'queued') return '等待自动解析';
  if (job.phase === 'inspecting') return '正在解析能力';
  if (job.phase === 'testing') return '正在自动体检';
  if (job.phase === 'warning') return '体检未通过，等待复测';
  if (job.phase === 'quarantined') return '已自动隔离';
  if (job.phase === 'error') return '自动处理失败';
  return '';
}

// 流水线在跑时每 2 秒刷新一次；队列清空后自动停，不会无休止轮询。
// 首轮体检失败会有一个 retryAt，到点前不再高频轮询，只挂一个一次性刷新。
function scheduleAutoRefresh() {
  const auto = state && state.auto;
  const active = Boolean(auto && (auto.running || (auto.pending || []).length));
  if (active && !autoRefreshTimer) {
    autoRefreshTimer = setInterval(() => { loadState().catch(() => {}); }, 2000);
  }
  if (!active && autoRefreshTimer) {
    clearInterval(autoRefreshTimer);
    autoRefreshTimer = null;
  }
  if (autoRetryTimer) { clearTimeout(autoRetryTimer); autoRetryTimer = null; }
  if (!active && auto && auto.nextRetryAt) {
    const delay = Math.max(1000, Math.min(10 * 60 * 1000, Number(auto.nextRetryAt) - Date.now() + 1000));
    autoRetryTimer = setTimeout(() => { autoRetryTimer = null; loadState().catch(() => {}); }, delay);
  }
}
function sourceStateMap(sources) {
  const map = new Map();
  for (const source of sources || []) {
    map.set(source.name, `${Number(source.size) || 0}:${Number(source.mtime) || 0}`);
  }
  return map;
}
function testSourcesChanged(previous, next) {
  if (!previous) return false;
  for (const name of previous.keys()) if (!next.has(name)) return true;
  for (const [name, stamp] of next) if (previous.has(name) && previous.get(name) !== stamp) return true;
  return false;
}
async function loadState() {
  const seq = ++stateLoadSeq;
  const sourceList = $('sourceList');
  if (sourceList) sourceList.setAttribute('aria-busy', 'true');
  try {
    const next = await api('/api/state');
    if (seq !== stateLoadSeq) return;
    state = next;
    const adminPort = $('adminPort');
    if (adminPort) adminPort.textContent = String(state.adminPort || '—');
    const proxyPort = $('proxyPort');
    if (proxyPort) proxyPort.textContent = String(state.proxyPort || '—');
    const nextSourceState = sourceStateMap(state.sources);
    const previousSourceState = lastSourceState;
    lastSourceState = nextSourceState;
    renderSources();
    renderControls();
    renderSwitch();
    renderDisabled();
    notifyAutoResults();
    await loadTestResults();
    if (state.sources.length) renderSources();
    // 删除、重命名或更新已有音源后，测试页的来源下拉框和结果表也必须跟着变，
    // 不能继续显示已经不存在的文件名。正在跑的测试会先停止，避免旧任务回写。
    if (testSourcesChanged(previousSourceState, nextSourceState)) {
      clearResults();
      testResultsLoaded = false;
      await loadTestResults();
      renderSources();
    }
    if (drawerSourceName) {
      if (state.sources.some(source => source.name === drawerSourceName)) openSourceDetail(drawerSourceName);
      else closeSourceDrawer();
    }
  }
  finally {
    if (seq === stateLoadSeq && sourceList) sourceList.setAttribute('aria-busy', 'false');
  }
  scheduleAutoRefresh();
}

function sourceUpdateBadge(s) {
  const item = sourceUpdates[s.name];
  if (!item) return '';
  if (item.status === 'error') return '<span class="badge bad">检查失败</span>';
  if (item.status === 'official-alert') return '<span class="badge warn">脚本提示更新</span>';
  if (item.hasUpdate) return `<span class="badge warn">可更新 ${esc(item.remoteVersion || '')}</span>`;
  if (item.status === 'latest') return '<span class="badge on">已是最新</span>';
  if (item.status === 'no-update-url') return '';
  return '';
}

function safeHttpUrl(value) {
  try {
    const url = new URL(String(value || ''));
    return (url.protocol === 'http:' || url.protocol === 'https:') ? url.href : '';
  } catch (e) { return ''; }
}

function sourceCapabilitiesHtml(s) {
  const cap = s.capabilities;
  if (!cap) {
    return '<div class="src-caps"><span class="cap-empty">暂无平台/音质</span></div>';
  }
  const platforms = cap.platforms || {};
  const keys = Object.keys(platforms).sort((a, b) => {
    const list = (state.platforms || []).map(item => item.code);
    const ia = list.indexOf(a);
    const ib = list.indexOf(b);
    return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib) || a.localeCompare(b);
  });
  if (!keys.length) {
    return '<div class="src-caps"><span class="cap-empty">未声明平台</span></div>';
  }
  const rows = keys.map(code => {
    const item = platforms[code] || {};
    const qualitys = Array.isArray(item.qualitys) ? item.qualitys.slice() : [];
    qualitys.sort((a, b) => qualityRank(a) - qualityRank(b) || String(a).localeCompare(String(b)));
    const label = code === 'local' ? '本地 local（不支持）' : platformNameOf(code);
    const qualityHtml = qualitys.length
      ? qualitys.map(quality => {
        const result = latestTestResult(s.name, code, quality);
        const resultState = testResultState(result);
        const title = resultState.text
          ? `${label} · ${quality} · 最近测试：${resultState.text}`
          : `${label} · ${quality}`;
        return `<span class="cap-q${resultState.cls ? ' ' + resultState.cls : ''}" title="${esc(title)}">${esc(quality)}</span>`;
      }).join('')
      : '<span class="cap-q">无音质声明</span>';
    return `<div class="cap-row${code === 'local' ? ' local' : ''}" title="${esc(label)}"><span class="cap-name">${esc(label)}</span><span class="cap-qualitys">${qualityHtml}</span></div>`;
  });
  const alert = (cap.updateAlerts || []).length ? '<div class="meta"><span class="badge warn">脚本提示更新</span></div>' : '';
  return `<div class="src-caps">${rows.join('')}</div>${alert}`;
}

function sourceMetaWarnings(s) {
  const warnings = Array.isArray(s.metaWarnings) ? s.metaWarnings : [];
  if (!warnings.length) return '';
  return `<span class="badge warn" title="${esc(warnings.join('；'))}">元数据提示</span>`;
}

function renderSourceSummary() {
  const banPayload = state.qualityBans || {};
  const failedCells = new Set(
    (banPayload.cells || []).map(item => `${item.quality}|${item.source}|${item.platform}`)
  );
  for (const item of (banPayload.pairs || [])) {
    if (item.consecutiveFailures > 0) failedCells.add(`${item.quality}|${item.source}|${item.platform}`);
  }
  const affectedSources = new Set(Array.from(failedCells).map(key => key.split('|')[1]));
  const tested = state.sources.filter(item => item.health && item.health.total > 0).length;
  const available = state.sources.filter(item => !item.runtime || item.runtime.available !== false).length;
  $('statAvailable').textContent = `${available}/${state.sources.length}`;
  $('statTested').textContent = String(tested);
  $('statCooling').textContent = String(failedCells.size);
  $('statDisabled').textContent = String((state.disabled || []).length);
  $('statAvailable').parentElement.classList.toggle('is-attention', available < state.sources.length);
  $('statTested').parentElement.classList.toggle('is-attention', tested < state.sources.length);
  $('statCooling').parentElement.classList.toggle('is-attention', failedCells.size > 0);
  $('statCooling').title = failedCells.size
    ? `${failedCells.size} 个单元格失败过，已排到各自音质列的最后；下次请求先试同列其他单元格（不是封禁）`
    : '没有单元格失败记录，所有列都按“音源 → 平台”原序取链';
}

function sourceCapabilitySummary(s) {
  const cap = s.capabilities;
  if (!cap) {
    const job = autoJobOf(s.name);
    if (job && (job.phase === 'queued' || job.phase === 'inspecting')) {
      return '<strong>解析中…</strong><small>导入后自动读取平台与音质</small>';
    }
    if (job && job.phase === 'testing') {
      return '<strong>解析完成 · 体检中…</strong><small>正在自动验证直链</small>';
    }
    if (job && job.phase === 'warning') {
      return '<strong>体检未通过</strong><small>等待第二轮复测</small>';
    }
    if (job && job.phase === 'error') {
      return `<strong>自动解析失败</strong><small title="${esc(job.error || '')}">点击详情手动重试</small>`;
    }
    return '<strong>尚未读取能力</strong><small>导入后先解析脚本声明</small>';
  }
  const platforms = Object.keys(cap.platforms || {}).filter(code => code !== 'local');
  if (!platforms.length) return '<strong>未声明可用平台</strong><small>可在详情中查看脚本提示</small>';
  const qualities = new Set();
  platforms.forEach(code => (cap.platforms[code]?.qualitys || []).forEach(quality => qualities.add(quality)));
  const labels = [...qualities]
    .sort((a, b) => qualityRank(a) - qualityRank(b))
    .map(quality => qualityMeta().label[quality] || quality);
  return `<strong>${platforms.length} 个平台</strong><small>${esc(labels.slice(-4).join(' · ') || '未声明音质')}</small>`;
}

function sourceHealthSummary(s) {
  const job = autoJobOf(s.name);
  if (job && job.phase === 'testing') return '<strong>体检中…</strong><small>自动验证代表档位</small>';
  if (job && job.phase === 'warning') return '<strong>体检全失败（1/2）</strong><small>稍后自动复测</small>';
  const h = s.health;
  if (h && h.total > 0) {
    const usable = Number(h.passed || 0) + Number(h.degraded || 0);
    return `<strong>${usable}/${h.total} 可用</strong><small>${h.degraded ? `含降级 ${h.degraded} · ` : ''}${fmtTime(h.at)}</small>`;
  }
  return '<strong>未测试</strong><small>参与路由，按默认评分调度</small>';
}

function filteredSources() {
  const query = sourceQuery.trim().toLowerCase();
  return state.sources.filter(source => {
    const haystack = [source.displayName, source.name, source.author, source.description].join(' ').toLowerCase();
    if (query && !haystack.includes(query)) return false;
    const tested = Boolean(source.health && source.health.total > 0);
    if (sourceFilter === 'tested') return tested;
    if (sourceFilter === 'untested') return !tested;
    if (sourceFilter === 'attention') {
      return !tested || (source.runtime && source.runtime.available === false) || (source.health && source.health.passed === 0 && source.health.degraded === 0);
    }
    return true;
  });
}

function sourceBadges(s) {
  const h = s.health;
  const badges = [];
  if (h && h.total > 0) {
    const cls = h.passed === h.total ? 'on' : ((h.passed || h.degraded) ? 'warn' : 'bad');
    badges.push(`<span class="badge ${cls}">通过 ${h.passed}/${h.total}${h.degraded ? ` · 降级 ${h.degraded}` : ''}</span>`);
  }
  const update = sourceUpdateBadge(s);
  if (update) badges.push(update);
  const warnings = sourceMetaWarnings(s);
  if (warnings) badges.push(warnings);
  return badges.join(' ');
}

function renderSources() {
  const wrap = $('sourceList');
  const known = new Set(state.sources.map(source => source.name));
  for (const name of Array.from(pickedSources)) if (!known.has(name)) pickedSources.delete(name);
  renderSourceSummary();
  const list = filteredSources();
  if (!state.sources.length) {
    pickedSources.clear();
    wrap.innerHTML = '<div class="empty" role="listitem">还没有音源。导入后会先校验脚本，再参与智能路由。<br><button class="btn primary small" data-act="open-import" style="margin-top:12px">导入第一个音源</button></div>';
  }
  else if (!list.length) {
    wrap.innerHTML = '<div class="empty" role="listitem">没有符合当前筛选条件的音源。</div>';
  }
  else {
    wrap.innerHTML = list.map(source => {
      const displayName = source.displayName || source.name;
      return `<div class="source-row" role="listitem" data-source="${esc(source.name)}">
        <div class="source-identity">
          <input type="checkbox" data-pick="${esc(source.name)}" aria-label="选择 ${esc(displayName)}"${pickedSources.has(source.name) ? ' checked' : ''} />
          <div style="min-width:0">
            <button class="source-name-btn" type="button" data-act="details" data-name="${esc(source.name)}"><span class="source-name">${esc(displayName)}</span></button>
            <span class="source-file" title="${esc(source.name)}">${esc(source.name)}</span>
            <div class="source-badges">${sourceBadges(source)}</div>
          </div>
        </div>
        <div class="source-capability">${sourceCapabilitySummary(source)}</div>
        <div class="source-health">${sourceHealthSummary(source)}</div>
        <div class="source-actions"><button class="btn ghost small" data-act="test" data-name="${esc(source.name)}">测试</button></div>
      </div>`;
    }).join('');
  }

  wrap.querySelectorAll('button[data-act]').forEach(button => {
    button.onclick = () => runSourceAction(button.getAttribute('data-act'), button.getAttribute('data-name'));
  });
  wrap.querySelectorAll('input[data-pick]').forEach(box => {
    box.onchange = () => {
      const name = box.getAttribute('data-pick');
      if (box.checked) pickedSources.add(name);
      else pickedSources.delete(name);
      updatePickHint();
    };
  });
  wrap.setAttribute('aria-busy', 'false');
  updatePickHint();
}

async function runSourceAction(action, name) {
  if (action === 'open-import') { openImportModal(); return; }
  const source = state.sources.find(item => item.name === name);
  if (!source) { toast('音源已不存在，请刷新列表', true); return; }
  const button = document.activeElement;
  if (button && button.disabled !== undefined) button.disabled = true;
  try {
    if (action === 'details') { openSourceDetail(name); return; }
    if (action === 'inspect') { await inspectSource(name); return; }
    if (action === 'inspect-test') { await startSourceTest(name, true); return; }
    else if (action === 'show-alert') {
      const alert = source.capabilities?.updateAlerts?.[0];
      if (!alert) { toast('没有找到脚本更新提示', true); return; }
      openOfficialAlertModal(source, alert);
      return;
    }
    else if (action === 'check-update') { await openUpdateForSource(name); return; }
    else if (action === 'rename') {
      const nextName = prompt('输入新的音源文件名（.js 可省略）', name);
      if (nextName == null) return;
      const value = nextName.trim();
      if (!value) return;
      const data = await api('/api/sources/rename', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, nextName: value }) });
      toast('已重命名：' + name + ' → ' + data.name);
      closeSourceDrawer();
    }
    else if (action === 'disable') {
      if (!confirm('停用 ' + name + '？文件会移到 .disabled/，可随时恢复。')) return;
      await api('/api/sources/disable', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) });
      toast('已停用：' + name);
      closeSourceDrawer();
    }
    else if (action === 'delete') {
      if (!confirm('确定删除 ' + name + '？此操作不可恢复。')) return;
      await api('/api/sources/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) });
      toast('已删除：' + name);
      closeSourceDrawer();
    }
    else if (action === 'test') { await startSourceTest(name, false); return; }
    await loadState();
    if (drawerSourceName) openSourceDetail(drawerSourceName);
  }
  catch (error) { toast(error.message, true); }
  finally { if (button) button.disabled = false; }
}

async function inspectSource(name) {
  const data = await api('/api/sources/inspect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) });
  const count = Object.keys(data.capabilities?.platforms || {}).length;
  toast(`已读取 ${name}：声明 ${count} 个平台`);
  await loadState();
  if (drawerSourceName === name) openSourceDetail(name);
  return data;
}

async function startSourceTest(name, inspectFirst) {
  if (inspectFirst) await inspectSource(name);
  const select = $('testSource');
  const exists = Array.from(select?.options || []).some(option => option.value === name);
  if (!exists) { toast(`无法测试「${name}」：音源已停用或不在当前列表`, true); return; }
  closeSourceDrawer();
  closeImportModal();
  switchTab('test');
  select.value = name;
  $('testPlatform').value = 'all';
  const source = state.sources.find(item => item.name === name);
  const declaredByPlatform = Object.values(source?.capabilities?.platforms || {}).map(item => item.qualitys || []);
  const declared = [...new Set(declaredByPlatform.flat())];
  const preference = ['flac', '320k', 'flac24bit', '128k'];
  const representative = declared.slice().sort((a, b) => {
    const coverage = q => declaredByPlatform.filter(items => items.includes(q)).length;
    return coverage(b) - coverage(a) || preference.indexOf(a) - preference.indexOf(b);
  })[0];
  const selectable = Array.from($('testQuality').options).some(option => option.value === representative);
  $('testQuality').value = selectable ? representative : 'all';
  toast('正在测试音源：' + name + (selectable ? '（代表音质）' : '（全部音质）'));
  startTest();
}

function openSourceDetail(name) {
  const source = state.sources.find(item => item.name === name);
  if (!source) return;
  drawerSourceName = name;
  $('sourceDrawerTitle').textContent = source.displayName || source.name;
  $('sourceDrawerFile').textContent = source.name;
  const homepage = safeHttpUrl(source.homepage);
  const health = source.health;
  const runtime = source.runtime;
  const facts = [
    ['文件名', esc(source.name)],
    ['版本', esc(source.version ? 'v' + String(source.version).replace(/^v/i, '') : '未知')],
    ['作者', esc(source.author || '未提供')],
    ['主页', homepage ? `<a href="${esc(homepage)}" target="_blank" rel="noopener">打开主页 ↗</a>` : '未提供'],
    ['文件大小', fmtSize(source.size)],
    ['导入时间', fmtTime(source.mtime)],
  ];
  const sourceCells = new Map();
  for (const item of ((state.qualityBans || {}).cells || [])) {
    if (item.source !== source.name) continue;
    sourceCells.set(`${item.quality}|${item.platform}`, { quality: item.quality, platform: item.platform, failures: 0 });
  }
  for (const item of ((state.qualityBans || {}).pairs || [])) {
    if (item.source !== source.name || item.consecutiveFailures <= 0) continue;
    const key = `${item.quality}|${item.platform}`;
    const cell = sourceCells.get(key) || { quality: item.quality, platform: item.platform, failures: 0 };
    cell.failures = item.consecutiveFailures;
    sourceCells.set(key, cell);
  }
  const status = [
    ['取链规则', '严格按音质列推进：同列内按“音源 → 平台”取，整列不响应才降一档'],
    ['手动测试', health && health.total ? `通过 ${health.passed}/${health.total}${health.degraded ? ` · 降级 ${health.degraded}` : ''}` : '尚未测试'],
    ['运行评分', runtime && Number.isFinite(runtime.score) ? esc(runtime.score) : '—'],
    ['列尾单元格', sourceCells.size ? Array.from(sourceCells.values()).map(item => `${platformNameOf(item.platform)} / ${qualityLabel(item.quality)}${item.failures ? `（连续 ${item.failures} 次）` : ''}`).join('、') : '无，全部单元格都在本列前排'],
  ];
  const description = source.description ? `<p>${esc(source.description)}</p>` : '<p>脚本未提供描述。</p>';
  const autoJob = autoJobOf(name);
  const next = source.capabilities
    ? (autoJob && autoJob.phase === 'testing'
      ? '<p>能力已解析，正在自动体检；体检结果会直接写入健康度。</p>'
      : '<p>能力已解析。系统会按真实结果调整路由优先级，也可以手动做一次全量测试。</p>')
    : (autoJob && ['queued', 'inspecting', 'testing'].includes(autoJob.phase)
      ? `<p>正在自动处理：${esc(autoJobPhaseText(autoJob))}，完成后无需再点“读取能力”。</p>`
      : (autoJob && autoJob.phase === 'error'
        ? `<p>自动解析失败：${esc(autoJob.error || '未知错误')}。可手动重试，或确认脚本是否需要更新。</p>`
        : '<p>导入后会自动解析能力并体检；如果队列还没开始，也可以手动触发一次。</p>'));
  $('sourceDrawerBody').innerHTML = `
    <section class="drawer-section"><h4>音源信息</h4>${description}<div class="drawer-grid" style="margin-top:12px">${facts.map(([key, value]) => `<span class="k">${key}</span><span class="v">${value}</span>`).join('')}</div></section>
    <section class="drawer-section"><h4>当前状态</h4><div class="drawer-grid">${status.map(([key, value]) => `<span class="k">${key}</span><span class="v">${value}</span>`).join('')}</div></section>
    <section class="drawer-section"><h4>平台与音质</h4>${sourceCapabilitiesHtml(source)}</section>
    <section class="drawer-section"><h4>建议操作</h4>${next}</section>`;
  const actions = [];
  const autoBusy = autoJob && ['queued', 'inspecting', 'testing'].includes(autoJob.phase);
  if (!source.capabilities && autoBusy) actions.push('<button class="btn primary small" disabled>自动解析中…</button>');
  else if (!source.capabilities) actions.push('<button class="btn primary small" data-detail-act="inspect-test">解析能力并测试</button>');
  else actions.push('<button class="btn primary small" data-detail-act="test">测试音源</button>');
  actions.push('<button class="btn ghost small" data-detail-act="check-update">检查更新</button>');
  actions.push(`<button class="btn ghost small" data-detail-act="rename">重命名</button>`);
  actions.push(`<button class="btn ghost small" data-detail-act="disable">停用</button>`);
  actions.push(`<button class="btn danger small" data-detail-act="delete">删除</button>`);
  $('sourceDrawerActions').innerHTML = actions.join('');
  $('sourceDrawerActions').querySelectorAll('button[data-detail-act]').forEach(button => {
    button.onclick = () => runSourceAction(button.getAttribute('data-detail-act'), name);
  });
  $('sourceDrawerMask').hidden = false;
}

function closeSourceDrawer() {
  drawerSourceName = null;
  $('sourceDrawerMask').hidden = true;
}

function openImportModal() {
  renderImportResults([]);
  $('importModalMask').hidden = false;
}

function closeImportModal() {
  $('importModalMask').hidden = true;
}

function openOnlineModal() {
  $('onlineModalMask').hidden = false;
  ghRefreshSync().catch(() => {});
}

function closeOnlineModal() {
  ghStopHarvestWatch();
  $('onlineModalMask').hidden = true;
}

function renderImportResults(results) {
  lastImportResults = results;
  const box = $('importResults');
  const successful = results.filter(item => item.ok);
  if (!results.length) { box.hidden = true; box.innerHTML = ''; return; }
  box.hidden = false;
  box.innerHTML = `<div class="status-line">导入完成：成功 ${successful.length} / ${results.length}</div>` + results.map(item => `
    <div class="import-result">
      <span class="${item.ok ? 'ok' : 'bad'}">${item.ok ? '✓' : '×'}</span>
      <div><div class="name">${esc(item.name || item.url || item.file || '未知音源')}</div><div class="reason">${esc(item.ok ? '已导入，正在自动解析能力并体检' : (item.error || '导入失败'))}</div></div>
    </div>`).join('') + (successful.length ? `<div class="import-next"><button class="btn primary small" id="importNextBtn">去测试</button><button class="btn ghost small" id="importDoneBtn">完成</button></div>` : '');
  if (successful.length) {
    $('importNextBtn').onclick = () => startSourceTest(successful[0].name, false);
    $('importDoneBtn').onclick = closeImportModal;
  }
}

// ---- 在线音源（GitHub） ----
// 音质中文名与排序档位由后端 /api/state 的 qualityMeta 统一下发（单一来源），
// 前端不再各自硬编码一份，避免与 provider/lx/quality.js 的 QUALITY_RANK 漂移。
const qualityMeta = () => (state && state.qualityMeta) || { rank: {}, label: {}, order: [] };
const qualityRank = q => {
  const value = String(q || '');
  if (!value) return 999;
  const rank = qualityMeta().rank[value];
  return rank === undefined ? 900 : rank;
};

function ghStatus(text, isErr, id) {
  const el = $(id || 'ghDiscoverStatus');
  if (!el) return;
  el.textContent = text;
  el.classList.toggle('err', Boolean(isErr));
}

function qualityBadges(platforms) {
  const meta = qualityMeta();
  const labelOf = meta.label || {};
  const rankOf = meta.rank || {};
  const best = {};
  Object.values(platforms || {}).forEach(list => (list || []).forEach(q => {
    const hasLabel = Object.prototype.hasOwnProperty.call(labelOf, q);
    if (!hasLabel) return;
    const label = labelOf[q];
    const rank = Object.prototype.hasOwnProperty.call(rankOf, q) ? rankOf[q] : 6;
    if (!best[label] || rank > best[label]) best[label] = rank;
  }));
  const labels = Object.keys(best).sort((a, b) => best[b] - best[a]);
  if (!labels.length) return '<span class="badge">未声明音质</span>';
  return labels.map(label => `<span class="badge on">${esc(label)}</span>`).join(' ');
}

function renderGithubRepos(data) {
  const wrap = $('ghResults');
  if (!wrap) return;
  const items = (data && Array.isArray(data.items)) ? data.items : [];
  ghLastDiscoverItems = items;
  const analyzeBtn = $('ghAnalyzeResultsBtn');
  if (analyzeBtn) analyzeBtn.disabled = !items.length;
  if (!items.length) {
    wrap.innerHTML = '<div class="empty">没有检索到仓库。可以稍后再试，或在上方手动输入 owner/repo。</div>';
    return;
  }
  wrap.innerHTML = `<div class="gh-list">${items.map(item => `
    <div class="gh-item" data-repo="${esc(item.fullName)}">
      <h3>${esc(item.fullName)}</h3>
      <p class="gh-desc">${esc(item.description || '无描述')}</p>
      <div class="gh-facts">
        <span>★ ${item.stars}</span>
        <span>关键词命中 ${item.hits}</span>
        <span>评分 ${item.score}</span>
        <span>更新 ${item.updatedAt ? fmtTime(new Date(item.updatedAt).getTime()) : '-'}</span>
        <a href="${esc(safeHttpUrl(item.htmlUrl))}" target="_blank" rel="noopener">GitHub ↗</a>
        <button class="btn ghost small" data-repo-analyze="${esc(item.fullName)}">只分析这个</button>
      </div>
    </div>`).join('')}</div>`;
  wrap.querySelectorAll('button[data-repo-analyze]').forEach(btn => {
    btn.onclick = () => ghAnalyzeRepo(btn.getAttribute('data-repo-analyze'), btn);
  });
  ghUpdateAnalysisControls(ghLastAnalysisJob);
}

async function ghDiscover() {
  const btn = $('ghDiscoverBtn');
  if (btn && btn.disabled) return;
  if (btn) btn.disabled = true;
  const analyzeBtn = $('ghAnalyzeResultsBtn');
  if (analyzeBtn) analyzeBtn.disabled = true;
  ghLastDiscoverItems = [];
  ghStatus('正在用一组候选关键词检索 GitHub…', false, 'ghDiscoverStatus');
  $('ghResults').innerHTML = '';
  const searchStartedAt = Date.now();
  try {
    const data = await api('/api/github/discover', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ limit: 20, autoImport: true }),
    });
    renderGithubRepos(data);
    ghShowRate(data.rate, data.mirrors);
    const errs = (data.errors || []).length;
    const cacheText = data.cached ? '；命中 15 分钟检索缓存，未消耗接口额度' : '';
    const stale = data.stale ? '当前展示的是上次缓存结果：' + (data.note || '接口暂时不可用') : '';
    ghStatus(`检索完成：命中 ${data.total || 0} 个仓库，展示 ${(data.items || []).length} 个${errs ? `（${errs} 组关键词受限）` : ''}${cacheText}。正在自动分析并导入可用脚本…${stale}`, false, 'ghDiscoverStatus');
    ghWatchHarvest(searchStartedAt);
  } catch (e) {
    ghStatus(e.message, true, 'ghDiscoverStatus');
  } finally {
    if (btn) btn.disabled = false;
  }
}

let ghHarvestTimer = null;

function ghStopHarvestWatch() {
  if (ghHarvestTimer) clearInterval(ghHarvestTimer);
  ghHarvestTimer = null;
}

// 检索后轮询 harvest：服务端会串行分析仓库、自动导入可用脚本，前端只读进度。
// searchStartedAt 用来区分“本次检索触发的 harvest”和上一次残留的完成状态。
function ghWatchHarvest(searchStartedAt) {
  ghStopHarvestWatch();
  const tick = async () => {
    try {
      const data = await api('/api/github/status');
      const h = data.harvest || {};
      if (h.running) {
        const imported = (h.imported || []).length;
        ghStatus(`自动处理中 ${h.repoIndex || 0}/${h.totalRepos || 0}${h.currentRepo ? `：${h.currentRepo}` : ''}｜已导入 ${imported} 个｜跳过 ${h.skipped || 0}`, false, 'ghDiscoverStatus');
        return;
      }
      if ((h.finishedAt || 0) >= searchStartedAt) {
        ghStopHarvestWatch();
        const names = (h.imported || []).map(item => item.name).filter(Boolean);
        const failed = (h.failed || []).length;
        ghStatus(`自动处理完成：分析 ${h.totalRepos || 0} 个仓库，导入 ${names.length} 个${names.length ? `（${names.slice(0, 5).join('、')}${names.length > 5 ? ' 等' : ''}）` : ''}，跳过 ${h.skipped || 0} 个，失败 ${failed} 个。`, false, 'ghDiscoverStatus');
        loadState().catch(() => {});
        return;
      }
      // 15 秒还没开始，通常是自动导入被配置关掉了，退回手动流程。
      if (Date.now() - searchStartedAt > 15000) {
        ghStopHarvestWatch();
        ghStatus('检索完成。自动导入未启动（可能被 LX_GITHUB_AUTO_IMPORT 关闭），可以手动分析或导入。', false, 'ghDiscoverStatus');
      }
    } catch (e) { /* 网络抖动时下一轮再试 */ }
  };
  setTimeout(tick, 1200);
  ghHarvestTimer = setInterval(tick, 2000);
}

function ghRateSummary(rate, mirrors) {
  if (!rate) return '';
  const limit = Number(rate.limit) || 60;
  const used = Number(rate.used) || 0;
  const windowSec = Math.max(1, Math.round((Number(rate.windowMs) || 60000) / 1000));
  const parts = [`本地请求预算已用 ${used}/${limit} 次（${windowSec} 秒窗口）`];
  if (Number(rate.retryAfterMs) > 0) parts.push(`接口冷却约 ${Math.ceil(Number(rate.retryAfterMs) / 1000)} 秒`);
  const baseList = Array.isArray(rate.bases) ? rate.bases : [];
  const baseCount = baseList.length;
  if (baseCount > 1) {
    const available = Number(rate.available);
    parts.push(`API 线路 ${Number.isFinite(available) ? available : baseCount}/${baseCount} 可用`);
    if (Number(rate.cooling) > 0) parts.push(`${Number(rate.cooling)} 条冷却中`);
  }
  if (Number(mirrors) > 0) parts.push(`下载镜像 ${mirrors} 个`);
  return parts.join('｜');
}

function ghShowRate(rate, mirrors) {
  const el = $('ghRateStatus');
  if (!el) return;
  el.textContent = ghRateSummary(rate, mirrors) || 'GitHub API 状态未知';
  el.classList.toggle('err', Number(rate && rate.retryAfterMs) > 0);
}

// 分析结果 → 脚本清单。只有用户勾选的脚本才会进入导入请求。
let ghAnalysisData = null;
let ghAnalysisBusy = false;
let ghSelectedPaths = new Set();
let ghShowInvalid = false;
let ghLastDiscoverItems = [];
let ghAnalysisBatchWatching = false;
let ghLastAnalysisJob = null;
let ghRegistryItems = [];

function ghCanImport(item) {
  return Boolean(item && item.valid && item.probe && item.probe.ok);
}

function ghTrackedName(item) {
  return String((item && item.trackedName) || '').trim();
}

function ghSetAnalysisStatus(text, isErr) {
  ghStatus(text, isErr, 'ghAnalysisStatus');
}

function ghRefreshSelectionState() {
  const boxes = Array.from(document.querySelectorAll('#ghAnalysis [data-gh-select]'));
  const enabled = boxes.filter(box => !box.disabled);
  const selected = enabled.filter(box => box.checked).map(box => box.getAttribute('data-gh-select'));
  ghSelectedPaths = new Set(selected);
  const importBtn = $('ghImportSelectedBtn');
  if (importBtn) {
    importBtn.disabled = !selected.length;
    importBtn.textContent = selected.length ? `导入选中（${selected.length}）` : '导入选中';
  }
  const allBtn = $('ghSelectAllBtn');
  if (allBtn) {
    allBtn.disabled = !enabled.length;
    allBtn.textContent = enabled.length && enabled.every(box => box.checked) ? '取消全选' : '全选可用';
  }
  const clearBtn = $('ghAnalysisClearBtn');
  if (clearBtn) clearBtn.disabled = !ghAnalysisData;
}

function renderGhAnalysis(data) {
  ghAnalysisData = data;
  ghSelectedPaths = new Set();
  const wrap = $('ghAnalysis');
  if (!wrap) return;
  const items = (data && Array.isArray(data.items)) ? data.items : [];
  const usable = items.filter(ghCanImport);
  const importable = usable.filter(item => !ghTrackedName(item));
  const tracked = usable.length - importable.length;
  const bad = items.length - usable.length;
  const total = Math.max(Number(data && data.candidateTotal) || 0, items.length);
  const analyzedText = total > items.length ? `共 ${total} 个候选脚本｜已分析前 ${items.length} 个` : `共 ${items.length} 个脚本`;
  // 默认只展示真正可用的脚本；没有可用脚本时先给 3 个错误示例，
  // 其余不可用项折叠起来，避免一打开就是几十行红字。
  const visibleItems = ghShowInvalid
    ? items
    : (usable.length ? usable : items.filter(item => !ghCanImport(item)).slice(0, 3));
  const hiddenCount = Math.max(0, items.length - visibleItems.length);
  const rows = visibleItems.map(item => {
    const trackedName = ghTrackedName(item);
    const ok = ghCanImport(item);
    const name = (item.meta && item.meta.name) || item.path || '未命名脚本';
    const version = (item.meta && item.meta.version) ? item.meta.version : '';
    const score = Number(item.score) || 0;
    const caps = ok ? qualityBadges(item.probe.platforms) : '<span class="badge mute">—</span>';
    let state = '<span class="badge on">可用</span>';
    let detail = '';
    if (trackedName) {
      state = '<span class="badge mute">已导入</span>';
      detail = `<span class="gh-inline-mute">${esc(trackedName)}</span>`;
    }
    else if (!item.valid) {
      state = '<span class="badge bad">不可用</span>';
      detail = item.error ? `<span class="gh-inline-err">${esc(item.error)}</span>` : '';
    }
    else if (!ok) {
      state = '<span class="badge warn">加载失败</span>';
      detail = item.error ? `<span class="gh-inline-err">${esc(item.error)}</span>` : '';
    }
    const disabled = !ok || Boolean(trackedName);
    const action = trackedName
      ? '<span class="badge mute">已跟踪</span>'
      : `<button class="btn ghost small" data-gh-import-one="${esc(item.path)}" ${disabled ? 'disabled' : ''}>导入</button>`;
    return `<tr>
      <td class="gh-check"><input type="checkbox" data-gh-select="${esc(item.path)}" aria-label="选择 ${esc(name)}" ${disabled ? 'disabled' : ''} /></td>
      <td class="gh-script"><strong>${esc(name)}</strong><span class="src-file">${esc(version || '未声明版本')}</span></td>
      <td class="gh-path" title="${esc(item.path)}">${esc(item.path)}</td>
      <td class="gh-caps">${caps}</td>
      <td class="num">${score}</td>
      <td class="gh-state">${state}${detail}</td>
      <td class="nowrap">${action}</td>
    </tr>`;
  }).join('');
  if (!items.length) {
    wrap.innerHTML = '<div class="empty">仓库里没有可识别的 .js 音源脚本。</div>';
  } else {
    const foot = hiddenCount
      ? `<div class="gh-analysis-foot"><span>默认只显示可用脚本；已折叠 ${hiddenCount} 个不可用脚本。</span><button class="btn ghost small" id="ghToggleInvalid">显示不可用（${bad}）</button></div>`
      : (bad && ghShowInvalid
        ? '<div class="gh-analysis-foot"><span>已显示全部不可用脚本。</span><button class="btn ghost small" id="ghToggleInvalid">收起不可用</button></div>'
        : '');
    wrap.innerHTML = `<div class="gh-analysis-head">
      <strong>${esc(data.repo || '')}</strong>
      <span>分支 ${esc(data.branch || '—')}｜${analyzedText}｜可用 ${usable.length} 个${tracked ? `（已导入 ${tracked} 个）` : ''}${bad ? `｜不可用 ${bad} 个` : ''}</span>
    </div>
    <div class="table-wrap"><table class="res gh-analysis">
      <thead><tr><th class="gh-check"></th><th>脚本</th><th>仓库路径</th><th>平台 / 音质</th><th class="num">评分</th><th>状态</th><th></th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>${foot}`;
    const toggle = $('ghToggleInvalid');
    if (toggle) {
      toggle.onclick = () => {
        ghShowInvalid = !ghShowInvalid;
        renderGhAnalysis(ghAnalysisData);
      };
    }
    wrap.querySelectorAll('[data-gh-select]').forEach(box => { box.onchange = ghRefreshSelectionState; });
    wrap.querySelectorAll('button[data-gh-import-one]').forEach(btn => {
      btn.onclick = () => ghImportPaths([btn.getAttribute('data-gh-import-one')], btn);
    });
  }
  ghRefreshSelectionState();
}

async function ghAnalyzeRepo(repo, trigger) {
  const raw = String(repo || '').trim();
  if (!raw) {
    ghSetAnalysisStatus('请先选择仓库，或手动输入 owner/repo。', true);
    return;
  }
  if (ghAnalysisBusy) return;
  ghAnalysisBusy = true;
  const label = trigger ? trigger.textContent : '';
  if (trigger) {
    trigger.disabled = true;
    trigger.textContent = '分析中…';
  }
  ghSetAnalysisStatus(`正在读取 ${raw} 的仓库文件并逐个探测脚本能力…`, false);
  const startedAt = Date.now();
  const progressTimer = setInterval(() => {
    if (!ghAnalysisBusy) return;
    const seconds = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
    ghSetAnalysisStatus(`正在读取 ${raw} 的仓库文件并探测脚本能力… 已等待 ${seconds} 秒；仓库较大或 GitHub 直连慢时会久一点。`, false);
  }, 3000);
  try {
    const data = await api('/api/github/analyze', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repo: raw }),
    });
    if (!data || !Array.isArray(data.items)) throw new Error('分析接口没有返回脚本清单');
    ghShowInvalid = false;
    renderGhAnalysis(data);
    const stale = data.stale ? `（${data.warn || '接口暂时不可用'}，这是上次保存的分析结果）` : '';
    const usable = data.items.filter(ghCanImport).length;
    const total = Math.max(Number(data.candidateTotal) || 0, data.items.length);
    const coverage = total > data.items.length ? `共 ${total} 个候选脚本，已分析前 ${data.items.length} 个，可用 ${usable} 个` : `共 ${data.items.length} 个脚本，可用 ${usable} 个`;
    const next = usable ? '请勾选可用脚本后导入。' : '没有可用脚本；这条仓库记录可以直接移除。';
    ghSetAnalysisStatus(`分析完成：${data.repo || raw} ${coverage}。${next}${stale}`, Boolean(data.stale));
    if (data.stale) toast(data.warn || '当前展示缓存分析结果', true);
    await loadRepoRegistry();
  } catch (e) {
    ghSetAnalysisStatus(e.message, true);
  } finally {
    clearInterval(progressTimer);
    ghAnalysisBusy = false;
    if (trigger) {
      trigger.disabled = false;
      trigger.textContent = label || '分析脚本';
    }
  }
}

async function ghImportPaths(paths, trigger) {
  if (!ghAnalysisData || !ghAnalysisData.repo) {
    ghSetAnalysisStatus('请先分析一个仓库。', true);
    return;
  }
  const unique = Array.from(new Set((paths || []).filter(Boolean)));
  if (!unique.length) return;
  if (trigger && trigger.disabled) return;
  const label = trigger ? trigger.textContent : '';
  if (trigger) {
    trigger.disabled = true;
    trigger.textContent = '导入中…';
  }
  const selectedItems = unique.map(filePath => {
    const item = (ghAnalysisData.items || []).find(entry => entry.path === filePath) || { path: filePath };
    const meta = item.meta || {};
    return { path: filePath, label: meta.name || undefined };
  });
  ghSetAnalysisStatus(`正在导入 ${unique.length} 个脚本…`, false);
  try {
    const data = await api('/api/github/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        repo: ghAnalysisData.repo,
        branch: ghAnalysisData.branch || undefined,
        items: selectedItems,
        dedupeHash: true,
      }),
    });
    const imported = data.imported || [];
    const failed = data.failed || [];
    for (const saved of imported) {
      const item = (ghAnalysisData.items || []).find(entry => entry.path === saved.path);
      if (item) {
        item.tracked = true;
        item.trackedName = saved.name;
      }
    }
    renderGhAnalysis(ghAnalysisData);
    const names = imported.map(item => item.name + (item.version ? ` ${item.version}` : '')).join('、');
    let text = imported.length ? `导入完成：成功 ${imported.length} 个${names ? `（${names}）` : ''}` : '没有导入任何脚本';
    if (failed.length) text += `；${failed.length} 个失败：${failed.slice(0, 2).map(item => (item.path || '') + ' ' + (item.error || '')).join('；')}`;
    ghSetAnalysisStatus(text, !imported.length);
    if (imported.length) {
      toast(`已导入 ${imported.length} 个音源`);
      await loadState().catch(() => {});
      await loadRepoRegistry().catch(() => {});
      await ghRefreshSync().catch(() => {});
    } else if (failed.length) {
      toast(failed[0].error || '导入失败', true);
    }
  } catch (e) {
    ghSetAnalysisStatus(e.message, true);
    toast(e.message, true);
  } finally {
    if (trigger && trigger.id === 'ghImportSelectedBtn') {
      ghRefreshSelectionState();
    } else if (trigger) {
      trigger.disabled = false;
      trigger.textContent = label || '导入';
    }
  }
}

function ghImportSelected() {
  return ghImportPaths(Array.from(ghSelectedPaths), $('ghImportSelectedBtn'));
}

function ghClearAnalysis() {
  ghAnalysisData = null;
  ghSelectedPaths = new Set();
  ghShowInvalid = false;
  const wrap = $('ghAnalysis');
  if (wrap) wrap.innerHTML = '';
  ghSetAnalysisStatus('已清空。可以点「分析全部结果」或「分析未分析」批量分析。', false);
  ghRefreshSelectionState();
}

const ghHasAnalysis = item => Boolean(item && item.analysis && Array.isArray(item.analysis.items));
const ghAnalysisFailed = item => Boolean(item && item.analysisError && !ghHasAnalysis(item));
const ghPendingAnalysisItems = () => ghRegistryItems.filter(item => !ghHasAnalysis(item) && !ghAnalysisFailed(item));
const ghCleanableAnalysisItems = () => ghRegistryItems.filter(item => !ghHasAnalysis(item));
const ghMissingAnalysisCount = () => ghPendingAnalysisItems().length;
const ghCleanableAnalysisCount = () => ghCleanableAnalysisItems().length;

function ghUpdateAnalysisControls(job) {
  const running = Boolean(job && job.running);
  const missing = ghMissingAnalysisCount();
  const cleanable = ghCleanableAnalysisCount();
  const analyzeBtn = $('ghAnalyzeMissingBtn');
  if (analyzeBtn) {
    analyzeBtn.disabled = running || !missing;
    analyzeBtn.textContent = running
      ? `分析中 ${Number(job.repoIndex) || 0}/${Number(job.totalRepos) || 0}`
      : (missing ? `分析未分析（${missing}）` : '没有待分析记录');
  }
  const cleanBtn = $('ghCleanUnanalyzedBtn');
  if (cleanBtn) {
    cleanBtn.disabled = running || !cleanable;
    cleanBtn.textContent = cleanable ? `清理未分析（${cleanable}）` : '清理未分析';
  }
  const stopBtn = $('ghStopAnalysisBtn');
  if (stopBtn) stopBtn.hidden = !running;
  const resultsBtn = $('ghAnalyzeResultsBtn');
  if (resultsBtn) resultsBtn.disabled = running || !ghLastDiscoverItems.length;
}

function ghRenderAnalysisBatch(job) {
  if (job) ghLastAnalysisJob = job;
  const el = $('ghAnalysisBatchStatus');
  if (el) {
    if (!job) el.textContent = '';
    else if (job.running) {
      const done = (job.analyzed || []).length;
      const failed = (job.failed || []).length;
      const current = job.currentRepo || '准备中';
      el.textContent = `批量分析中 ${Number(job.repoIndex) || 0}/${Number(job.totalRepos) || 0}：${current}｜完成 ${done} 个${failed ? `，失败 ${failed} 个` : ''}`;
      el.classList.remove('err');
    }
    else if (job.finishedAt && job.totalRepos) {
      const done = (job.analyzed || []).length;
      const failed = (job.failed || []).length;
      const status = job.cancelled ? '已停止' : '完成';
      el.textContent = `批量分析${status}：完成 ${done}/${job.totalRepos} 个${failed ? `，失败 ${failed} 个` : ''}。`;
      el.classList.toggle('err', failed > 0);
    }
    else if (job.message) {
      el.textContent = job.message;
      el.classList.remove('err');
    }
  }
  ghUpdateAnalysisControls(job);
}

async function ghStartBatchAnalysis(options) {
  const payload = options || {};
  try {
    const data = await api('/api/github/repos/analyze-all', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload.onlyMissing ? { onlyMissing: true } : { repos: payload.repos || [] }),
    });
    const job = (data && data.analysis) || (data && data.status && data.status.analysis) || null;
    ghRenderAnalysisBatch(job);
    const text = data.message || (data.started === false ? '没有开始新的分析任务' : '已开始批量分析');
    ghStatus(text, false, 'ghAnalysisBatchStatus');
    if (data.started !== false) {
      toast(text);
      ensureAnalysisBatchWatch();
    }
  } catch (e) {
    ghStatus(e.message, true, 'ghAnalysisBatchStatus');
    toast(e.message, true);
  }
}

async function ghStopBatchAnalysis() {
  try {
    const data = await api('/api/github/repos/analyze-all/stop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    const job = (data && data.analysis) || (data && data.status && data.status.analysis) || null;
    ghRenderAnalysisBatch(job);
    ghStatus(data.message || '已请求停止', false, 'ghAnalysisBatchStatus');
    if (job && job.running) ensureAnalysisBatchWatch();
  } catch (e) {
    ghStatus(e.message, true, 'ghAnalysisBatchStatus');
  }
}

async function ghCleanUnanalyzed() {
  const count = ghCleanableAnalysisCount();
  if (!count) return;
  if (typeof window !== 'undefined' && typeof window.confirm === 'function'
    && !window.confirm(`将移除 ${count} 条未分析/分析失败仓库记录；不会删除已保存的音源文件。继续？`)) return;
  const btn = $('ghCleanUnanalyzedBtn');
  const label = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = '清理中…'; }
  try {
    const data = await api('/api/github/repos/remove-unanalyzed', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    const removed = Array.isArray(data.removed) ? data.removed.length : 0;
    toast(`已清理 ${removed} 条未分析记录`);
    await loadRepoRegistry();
    ghStatus(`已清理 ${removed} 条未分析记录；已保存的音源不受影响。`, false, 'ghAnalysisBatchStatus');
  } catch (e) {
    toast(e.message, true);
    ghStatus(e.message, true, 'ghAnalysisBatchStatus');
  } finally {
    if (btn && btn.isConnected) { btn.disabled = false; btn.textContent = label || '清理未分析'; }
  }
}

async function ensureAnalysisBatchWatch() {
  if (ghAnalysisBatchWatching) return;
  ghAnalysisBatchWatching = true;
  watchAnalysisBatch()
    .catch(() => {})
    .finally(() => { ghAnalysisBatchWatching = false; });
}

async function watchAnalysisBatch() {
  const deadline = Date.now() + 15 * 60 * 1000;
  let last = ghLastAnalysisJob;
  while (Date.now() < deadline) {
    let data;
    try { data = await api('/api/github/status'); } catch (e) { return; }
    const job = data && data.analysis ? data.analysis : null;
    if (job) {
      last = job;
      ghRenderAnalysisBatch(job);
    }
    if (!job || !job.running) {
      if (job && job.finishedAt && job.totalRepos) {
        await loadRepoRegistry();
        ghRenderAnalysisBatch(job);
        const done = (job.analyzed || []).length;
        const failed = (job.failed || []).length;
        toast(`批量分析${job.cancelled ? '已停止' : '完成'}：${done}/${job.totalRepos} 个${failed ? `，失败 ${failed} 个` : ''}`, failed > 0);
      }
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 2200));
  }
  if (last && last.running) {
    ghStatus('批量分析仍在后台运行，可以稍后刷新查看。', false, 'ghAnalysisBatchStatus');
  }
}

async function ghPullRepo(repo, btn) {
  if (!repo || (btn && btn.disabled)) return;
  const originText = btn ? btn.textContent : '';
  if (btn) {
    btn.disabled = true;
    btn.textContent = '检查中…';
  }
  ghStatus(`正在检查 ${repo} 已跟踪音源的上游版本…`, false, 'ghPullStatus');
  try {
    const data = await api('/api/github/repos/pull', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repo }),
    });
    if (data.skipped === true || (data.skipped && typeof data.skipped === 'object' && !Array.isArray(data.skipped))) {
      ghStatus(data.message || '已有拉取任务正在运行，请稍候…', false, 'ghPullStatus');
      return;
    }
    if (data.mode === 'analyze') {
      // 未导入的仓库不再整仓导入；直接展示脚本清单让用户选择。
      ghShowInvalid = false;
      renderGhAnalysis(data);
      ghSetAnalysisStatus(`该仓库尚未导入过，已返回 ${(data.items || []).length} 个脚本。请勾选后导入。`, false);
      ghStatus('未导入的仓库只做分析，不自动保存。', false, 'ghPullStatus');
      await loadRepoRegistry();
      return;
    }
    const updated = data.updated || [];
    const failed = data.failed || [];
    const text = updated.length
      ? `${repo}：更新 ${updated.length} 个音源${updated.map(item => item.name + (item.version ? ` ${item.version}` : '')).join('、')}`
      : `${repo}：已是最新（检查 ${data.checked || 0} 个）`;
    ghStatus(text + (failed.length ? `；${failed.length} 个失败` : ''), false, 'ghPullStatus');
    toast(updated.length ? `已更新 ${updated.length} 个音源` : '没有需要更新的音源');
    await loadState().catch(() => {});
    await loadRepoRegistry();
    await ghRefreshSync();
  } catch (e) {
    ghStatus(e.message, true, 'ghPullStatus');
    toast(e.message, true);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = originText;
    }
  }
}

async function ghPull() {
  const btn = $('ghPullBtn');
  if (btn && btn.disabled) return;
  if (btn) btn.disabled = true;
  ghStatus('正在检查已保存仓库音源的上游版本…', false, 'ghPullStatus');
  try {
    const data = await api('/api/github/pull', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    if (data.skipped) {
      ghStatus(data.message || '已有拉取任务正在运行，请稍候…', false, 'ghPullStatus');
      return;
    }
    const upd = data.updated || [];
    const failed = data.failed || [];
    ghStatus(upd.length
      ? `已更新 ${upd.length} 个音源：${upd.map(item => item.name).join('、')}；${data.unchanged || 0} 个已是最新${failed.length ? `；${failed.length} 个失败` : ''}`
      : `全部已是最新（检查 ${data.checked || 0} 个）${failed.length ? `；${failed.length} 个失败` : ''}`, false, 'ghPullStatus');
    toast(upd.length ? `更新 ${upd.length} 个音源` : (failed.length ? '部分音源拉取失败' : '已是最新'));
    await loadState();
    await loadRepoRegistry();
    await ghRefreshSync();
  } catch (e) {
    ghStatus(e.message, true, 'ghPullStatus');
  } finally {
    if (btn) btn.disabled = false;
  }
}

let ghLastIntervalMs = 21600000;
let harvestWatching = false;
const ghIntervalLabel = ms => {
  const minutes = Math.round(Number(ms) / 60000);
  if (!Number.isFinite(minutes) || minutes <= 0) return '定时拉取';
  if (minutes === 1440) return '每天';
  return minutes % 60 === 0 ? `每 ${minutes / 60} 小时` : `每 ${minutes} 分钟`;
};
const ensureGhIntervalOption = ms => {
  const sel = $('ghPullInterval');
  const value = String(ms);
  if (!Array.from(sel.options).some(option => option.value === value)) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = ghIntervalLabel(ms);
    sel.appendChild(option);
  }
  return value;
};
async function ghRefreshSync() {
  try {
    const data = await api('/api/github/status');
    const sel = $('ghPullInterval');
    const enabled = Boolean(data.enabled);
    const intervalMs = Number(data.intervalMs) || ghLastIntervalMs;
    if (intervalMs > 0) ghLastIntervalMs = intervalMs;
    $('ghAutoPull').checked = enabled;
    if (enabled) {
      sel.value = ensureGhIntervalOption(intervalMs);
    } else {
      sel.value = '0';
    }
    const last = data.lastRunAt ? fmtTime(data.lastRunAt) : '尚未拉取';
    $('ghSyncHint').textContent = `已保存音源文件 ${data.tracked || 0} 个｜定时检查：${enabled ? '开启（' + ghIntervalLabel(intervalMs) + '）' : '已停止后续定时'}｜上次拉取：${last}`;
    ghShowRate(data.rate, data.mirrors);
    if (data.analysis) ghRenderAnalysisBatch(data.analysis);
    if (data.harvest && (data.harvest.running || data.harvest.queued)) ensureHarvestWatch();
    if (data.analysis && data.analysis.running) ensureAnalysisBatchWatch();
  } catch (e) {}
}

async function ghSaveAuto(enabled, intervalMs, doneText) {
  try {
    const body = enabled ? { enabled: true, intervalMs: Number(intervalMs) || ghLastIntervalMs } : { enabled: false };
    await api('/api/github/auto', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (enabled) ghLastIntervalMs = body.intervalMs;
    await ghRefreshSync();
    toast(doneText || (enabled ? `定时拉取已开启（${ghIntervalLabel(body.intervalMs)}）` : '已停止后续定时拉取'));
  } catch (e) {
    toast(e.message, true);
    await ghRefreshSync();
  }
}

$('ghDiscoverBtn').onclick = ghDiscover;
$('ghAnalyzeResultsBtn').onclick = () => {
  if (!ghLastDiscoverItems.length) return;
  ghStartBatchAnalysis({ repos: ghLastDiscoverItems.map(item => item.fullName) });
};
$('ghAnalyzeMissingBtn').onclick = () => ghStartBatchAnalysis({ onlyMissing: true });
$('ghCleanUnanalyzedBtn').onclick = ghCleanUnanalyzed;
$('ghStopAnalysisBtn').onclick = ghStopBatchAnalysis;
$('ghPullBtn').onclick = ghPull;
$('ghManualAnalyzeBtn').onclick = () => ghAnalyzeRepo($('ghManualRepo').value, $('ghManualAnalyzeBtn'));
$('ghManualRepo').addEventListener('keydown', event => {
  if (event.key === 'Enter') {
    event.preventDefault();
    ghAnalyzeRepo($('ghManualRepo').value, $('ghManualAnalyzeBtn'));
  }
});
$('ghSelectAllBtn').onclick = () => {
  const boxes = Array.from(document.querySelectorAll('#ghAnalysis [data-gh-select]')).filter(box => !box.disabled);
  const allChecked = boxes.length > 0 && boxes.every(box => box.checked);
  boxes.forEach(box => { box.checked = !allChecked; });
  ghRefreshSelectionState();
};
$('ghImportSelectedBtn').onclick = ghImportSelected;
$('ghAnalysisClearBtn').onclick = ghClearAnalysis;
$('ghAutoPull').onchange = () => {
  const enabled = $('ghAutoPull').checked;
  const current = Number($('ghPullInterval').value);
  const interval = enabled ? (current > 0 ? current : ghLastIntervalMs) : 0;
  ghSaveAuto(enabled, interval);
};
$('ghPullInterval').onchange = () => {
  const interval = Number($('ghPullInterval').value);
  if (!interval) {
    $('ghAutoPull').checked = false;
    ghSaveAuto(false, 0);
    return;
  }
  const wasEnabled = $('ghAutoPull').checked;
  $('ghAutoPull').checked = true;
  ghSaveAuto(true, interval, wasEnabled ? '拉取间隔已更新' : null);
};
ghRefreshSync();
ghRefreshSelectionState();

const fmtDay = ts => {
  if (!ts) return '—';
  const d = new Date(ts);
  const p = n => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

async function loadRepoRegistry() {
  try {
    const data = await api('/api/github/repos');
    renderRepoRegistry(data);
  } catch (e) {}
}

function renderRepoRegistry(data) {
  const list = (data && data.items) || [];
  ghRegistryItems = list;
  const hint = $('ghRegistryHint');
  const wrap = $('ghRegistry');
  if (!hint || !wrap) return;
  const saved = list.filter(item => Number(item.originCount) > 0).length;
  const sources = list.reduce((sum, item) => sum + (Number(item.originCount) || 0), 0);
  const missing = list.filter(item => !ghHasAnalysis(item) && !ghAnalysisFailed(item)).length;
  const failedCount = list.filter(item => ghAnalysisFailed(item)).length;
  if (!list.length) {
    hint.textContent = '已收录仓库：0 个。先在上方检索，或手动输入仓库地址后点「分析该仓库」。';
    wrap.innerHTML = '';
    ghUpdateAnalysisControls(ghLastAnalysisJob);
    return;
  }
  hint.textContent = `已收录仓库：${list.length} 个，其中 ${saved} 个已导入过音源（共 ${sources} 个音源文件）${missing ? `｜未分析 ${missing} 个` : ''}${failedCount ? `｜分析失败 ${failedCount} 个` : ''}${!missing && !failedCount ? '｜全部已分析' : ''}。定时检查只更新已导入并登记来源的音源。`;
  const rows = list.map(item => {
    const analysis = item.analysis || null;
    const failedAnalysis = ghAnalysisFailed(item);
    const scripts = analysis ? (analysis.items || []) : [];
    const usable = scripts.filter(s => s.valid && s.probe && s.probe.ok);
    const best = usable.slice().sort((a, b) => (b.score || 0) - (a.score || 0))[0];
    const failMessage = failedAnalysis ? String((item.analysisError && item.analysisError.message) || '分析失败') : '';
    const caps = best
      ? qualityBadges(best.probe.platforms)
      : `<span class="badge bad"${failMessage ? ` title="${esc(failMessage)}"` : ''}>${failedAnalysis ? '分析失败' : (analysis ? '无可用脚本' : '未分析')}</span>`;
    const analyzed = analysis ? `上次分析 ${fmtDay(analysis.at)}` : (failedAnalysis ? '分析失败（无 .js）' : '未分析');
    const tracked = Number(item.originCount) || 0;
    const lastPull = item.lastPullAt ? `｜上次检查 ${fmtDay(item.lastPullAt)}` : '';
    const state = tracked
      ? `已导入 ${tracked} 个音源${lastPull}`
      : '尚未导入音源';
    return `<tr>
      <td><a href="${esc(safeHttpUrl(item.htmlUrl) || safeHttpUrl('https://github.com/' + item.fullName) || '#')}" target="_blank" rel="noopener">${esc(item.fullName)}</a>
        <div class="src-file">★${item.stars || 0}｜${state}｜${analyzed}${analysis ? `｜${usable.length}/${scripts.length} 个可用` : ''}${failMessage ? `｜${esc(failMessage.slice(0, 80))}` : ''}</div></td>
      <td>${caps}</td>
      <td style="white-space:nowrap">
        <button class="btn ghost small" data-reg-analyze="${esc(item.fullName)}">${failedAnalysis ? '重试' : (analysis ? '重新分析' : '分析')}</button>
        ${tracked ? `<button class="btn ghost small" data-reg-pull="${esc(item.fullName)}">检查更新</button>` : ''}
        <button class="btn ghost small" data-reg-remove="${esc(item.fullName)}" title="只移除仓库记录，不删除已保存音源">移除</button>
      </td>
    </tr>`;
  }).join('');
  wrap.innerHTML = `<div class="table-wrap"><table class="res gh-registry">
    <thead><tr><th>仓库</th><th>上次分析的音质能力</th><th></th></tr></thead>
    <tbody>${rows}</tbody>
  </table></div>`;
  wrap.querySelectorAll('button[data-reg-analyze]').forEach(btn => {
    btn.onclick = () => ghAnalyzeRepo(btn.getAttribute('data-reg-analyze'), btn);
  });
  wrap.querySelectorAll('button[data-reg-pull]').forEach(btn => {
    btn.onclick = () => ghPullRepo(btn.getAttribute('data-reg-pull'), btn);
  });
  wrap.querySelectorAll('button[data-reg-remove]').forEach(btn => {
    btn.onclick = async () => {
      if (btn.disabled) return;
      const label = btn.textContent;
      btn.disabled = true;
      btn.textContent = '移除中…';
      try {
        const data = await api('/api/github/repos/remove', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ repo: btn.getAttribute('data-reg-remove') }),
        });
        toast(data && data.removed ? '已移除仓库记录；已保存的音源不受影响' : '记录已不存在，已刷新列表');
        await loadRepoRegistry();
      } catch (e) {
        toast(e.message, true);
        if (btn.isConnected) { btn.disabled = false; btn.textContent = label; }
      }
    };
  });
  ghUpdateAnalysisControls(ghLastAnalysisJob);
}

loadRepoRegistry();

// 检索后后端会自动分析并导入，这里轮询状态把进度显示出来。
// 页面刷新时 ghRefreshSync 会重新调用 ensureHarvestWatch，恢复后台任务的进度。
function ensureHarvestWatch() {
  if (harvestWatching) return;
  harvestWatching = true;
  watchHarvest()
    .catch(() => {})
    .finally(() => { harvestWatching = false; });
}

async function watchHarvest() {
  const deadline = Date.now() + 8 * 60 * 1000;
  let last = null;
  while (Date.now() < deadline) {
    let st;
    try { st = await api('/api/github/status'); } catch (e) { return; }
    const h = st.harvest || null;
    last = h;
    if (!h || !(h.running || h.queued)) {
      if (h && h.finishedAt && (h.totalRepos || h.imported.length || h.failed.length)) {
        const names = h.imported.map(item => item.name + (item.version ? ' ' + item.version : '')).join('、');
        const failed = h.failed || [];
        const doneText = `自动分析完成：导入 ${h.imported.length} 个音源${names ? '（' + names + '）' : ''}${failed.length ? `，${failed.length} 个失败` : ''}；已跳过 ${h.skipped || 0} 个重复/低质脚本`;
        await loadState().catch(() => {});
        await loadRepoRegistry();
        await ghRefreshSync();
        // ghRefreshSync 会写通用的定时拉取提示，完成摘要必须放在它之后，否则会被覆盖。
        ghStatus(doneText);
      }
      return;
    }
    $('ghSyncHint').textContent = `自动分析中 ${h.repoIndex}/${h.totalRepos}：${h.currentRepo || ''}${h.currentScript ? ' · ' + h.currentScript : ''}｜已导入 ${h.imported.length} 个`;
    await new Promise(resolve => setTimeout(resolve, 2500));
  }
  if (last && (last.running || last.queued)) {
    $('ghSyncHint').textContent = '自动分析仍在后台运行，可稍后刷新页面查看结果。';
  }
}

function renderDisabled() {
  const card = $('disabledCard');
  const list = state.disabled || [];
  const jump = $('srcDisabledBtn');
  if (jump) {
    jump.style.display = list.length ? '' : 'none';
    jump.textContent = showDisabled ? `隐藏已停用 ${list.length} 个` : `已停用 ${list.length} 个`;
    jump.classList.toggle('primary', showDisabled);
    jump.classList.toggle('ghost', !showDisabled);
  }
  card.hidden = !showDisabled || !list.length;
  const title = card.querySelector('h2');
  if (title) title.textContent = `已停用音源${list.length ? `（${list.length}）` : ''}`;
  if (!list.length) { $('disabledList').innerHTML = ''; return; }
  $('disabledList').innerHTML = `<div class="table-wrap"><table class="res">
    <thead><tr><th>音源</th><th>大小</th><th>停用原因</th><th>停用时间</th><th></th></tr></thead>
    <tbody>${list.map(item => {
      const job = autoJobOf(item.name);
      const reason = job && job.phase === 'quarantined' ? '自动体检未通过' : '手动停用 / 重复清理';
      return `<tr>
      <td>${esc(item.name)}</td>
      <td>${fmtSize(item.size)}</td>
      <td>${esc(reason)}</td>
      <td>${fmtTime(item.mtime)}</td>
      <td><button class="btn ghost small" data-enable="${esc(item.name)}">恢复</button>
        <button class="btn danger small" data-remove-disabled="${esc(item.name)}">删除</button></td>
    </tr>`;
    }).join('')}</tbody>
  </table></div>`;
  $('disabledList').querySelectorAll('button[data-remove-disabled]').forEach(btn => {
    btn.onclick = async () => {
      const name = btn.getAttribute('data-remove-disabled');
      if (!confirm('永久删除停用音源「' + name + '」？删除后无法恢复。')) return;
      try {
        await api('/api/sources/delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name, disabled: true }),
        });
        toast('已删除：' + name);
        await loadState();
      } catch (e) { toast(e.message, true); }
    };
  });
  $('disabledList').querySelectorAll('button[data-enable]').forEach(btn => {
    btn.onclick = async () => {
      try {
        await api('/api/sources/enable', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: btn.getAttribute('data-enable') }),
        });
        toast('已恢复：' + btn.getAttribute('data-enable'));
        await loadState();
      } catch (e) { toast(e.message, true); }
    };
  });
}

// 统一入口：/api/github/discover 检索后由服务端自动分析、自动导入，前端只负责展示结果与拉取状态。
$('ghPruneBtn').onclick = async () => {
  if (!confirm('把所有最近测试“全失败”的音源移到 .disabled/？可随时恢复。')) return;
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
  item = Object.assign({}, item, { updateUrl, canAuto: Boolean(updateUrl && item.canAuto) });
  updateModalItem = item;
  const official = Boolean(item.official || item.officialAlert);
  $('updateModalTitle').textContent = official ? '音源脚本更新提示' : '发现音源更新';
  $('updateModalStatus').textContent = official ? '脚本提示' : (item.hasUpdate ? '可更新' : '版本信息');
  $('updateOpen').href = updateUrl || '#';
  $('updateOpen').style.display = updateUrl ? '' : 'none';
  $('updateOpen').className = 'btn small ' + (item.canAuto ? 'ghost' : 'primary');
  $('updateNow').style.display = item.canAuto ? '' : 'none';
  $('updateNow').disabled = !item.hasUpdate || !item.canAuto;
  $('updateNow').textContent = item.canAuto ? '立即更新（直链）' : '需手动更新';
  $('updateModalBody').innerHTML = [
    `<div class="kv"><span class="k">音源</span><span class="v">${esc(item.localName || item.name)}</span></div>`,
    official
      ? `<div class="kv"><span class="k">当前版本</span><span class="v">${esc(item.version || '未知')}</span></div>`
      : `<div class="kv"><span class="k">版本</span><span class="v">${esc(item.version || '未知')} → ${esc(item.remoteVersion || '未知')}</span></div>`,
    `<div class="kv"><span class="k">来源</span><span class="v">${official ? '脚本 lx.updateAlert 事件（官方）' : '项目扩展 @update_url 清单'}</span></div>`,
    `<div class="kv"><span class="k">更新方式</span><span class="v">${item.canAuto ? '直链 .js，自动下载替换并备份旧文件' : (official ? '脚本提示，请按提示地址手动更新' : '非直链页面，需要打开更新页手动下载')}</span></div>`,
    item.description ? `<div class="kv"><span class="k">更新说明</span><span class="v">${esc(item.description)}</span></div>` : '',
    item.updateUrl ? `<div class="kv"><span class="k">更新地址</span><span class="v">${esc(item.updateUrl)}</span></div>` : '',
  ].join('');
  updateModalMask.hidden = false;
}

function openOfficialAlertModal(source, alert) {
  if (!source || !alert) return;
  openUpdateModal({
    name: source.name,
    localName: source.displayName || source.name,
    version: source.version,
    updateUrl: alert.updateUrl || null,
    description: alert.log || '',
    hasUpdate: true,
    canAuto: true,
    official: true,
    officialAlert: alert,
  });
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
    const updates = data.updates || [];
    if (prompt) {
      const next = updates.find(item => !updatePrompted.has(updatePromptedKey(item)));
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
  try { await checkSourceUpdates(false, true); } catch (e) {}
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
  if (!item.hasUpdate) { toast((item.localName || name) + ' 已是最新版本' + (item.remoteVersion ? '：' + item.remoteVersion : '')); return; }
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
  const btn = $('updateNow');
  btn.disabled = true;
  btn.textContent = '更新中…';
  try {
    const data = await api('/api/sources/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: item.name }),
    });
    if (!data.ok) {
      const updateUrl = safeHttpUrl(data.updateUrl);
      if (data.manual && updateUrl) window.open(updateUrl, '_blank', 'noopener');
      throw new Error(data.message || data.error || '更新未完成');
    }
    toast(`已自动更新 ${data.name}：${data.oldVersion || '?'} → ${data.version || data.remoteVersion || '?'}，旧文件已备份`);
    closeUpdateModal();
    await loadState();
    await checkSourceUpdates(true, false);
  }
  catch (e) {
    toast(e.message, true);
  }
  finally {
    btn.disabled = false;
    btn.textContent = item.canAuto ? '立即更新（直链）' : '需手动更新';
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
$('openImportBtn').onclick = openImportModal;
$('openOnlineBtn').onclick = openOnlineModal;
document.querySelectorAll('[data-close]').forEach(button => {
  button.onclick = () => {
    const id = button.getAttribute('data-close');
    if (id === 'sourceDrawerMask') closeSourceDrawer();
    else if (id === 'importModalMask') closeImportModal();
    else if (id === 'onlineModalMask') closeOnlineModal();
  };
});
['importModalMask', 'onlineModalMask', 'sourceDrawerMask'].forEach(id => {
  $(id).addEventListener('click', event => {
    if (event.target !== $(id)) return;
    if (id === 'sourceDrawerMask') closeSourceDrawer();
    else if (id === 'importModalMask') closeImportModal();
    else closeOnlineModal();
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

$('srcPickAll').onclick = () => {
  const boxes = document.querySelectorAll('#sourceList input[data-pick]');
  const allPicked = pickedSources.size >= boxes.length && boxes.length > 0;
  pickedSources.clear();
  boxes.forEach(box => {
    box.checked = !allPicked;
    if (!allPicked) pickedSources.add(box.getAttribute('data-pick'));
  });
  updatePickHint();
};

$('srcBulkDisableBtn').onclick = async () => {
  if (!pickedSources.size) { toast('先勾选要停用的音源', true); return; }
  const names = Array.from(pickedSources);
  if (!confirm(`停用选中的 ${names.length} 个音源？文件会移到 .disabled/，可随时恢复。`)) return;
  try {
    const result = await api('/api/sources/disable', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ names }),
    });
    toast(`已停用 ${result.disabled.length} 个音源${result.failed.length ? `，${result.failed.length} 个失败` : ''}`);
    if (result.failed.length) console.warn('批量停用失败项', result.failed);
    pickedSources.clear();
    await loadState();
  } catch (e) { toast(e.message, true); }
};

$('srcBulkDeleteBtn').onclick = async () => {
  if (!pickedSources.size) { toast('先勾选要删除的音源', true); return; }
  const names = Array.from(pickedSources);
  if (!confirm(`确定删除选中的 ${names.length} 个音源？文件会被直接删除，无法恢复。`)) return;
  try {
    const result = await api('/api/sources/delete-batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ names }),
    });
    toast(`已删除 ${result.removed.length} 个音源${result.failed.length ? `，${result.failed.length} 个失败` : ''}`);
    if (result.failed.length) console.warn('批量删除失败项', result.failed);
    pickedSources.clear();
    await loadState();
  } catch (e) { toast(e.message, true); }
};

$('runtimeResetAllBtn').onclick = async () => {
  if (!confirm('清空所有“音源×平台×音质”的列尾记录和失败计数？')) return;
  try {
    await api('/api/cells/reset', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    toast('已清空所有列尾记录');
    await loadState();
  } catch (e) { toast(e.message, true); }
};

$('srcDedupeBtn').onclick = async () => {
  try {
    const scan = await api('/api/sources/duplicates');
    if (!scan.groups.length) { toast('没有发现重复音源'); return; }
    const detail = scan.groups.slice(0, 6).map(group => `保留 ${group.keep}，多余 ${group.extras.length} 份`).join('\n');
    if (!confirm(`发现 ${scan.groups.length} 组重复，共 ${scan.extras} 个多余文件：\n${detail}${scan.groups.length > 6 ? '\n…' : ''}\n\n多余文件会移到 .disabled/dedupe-*/ 目录保留，但不会出现在可恢复列表。继续？`)) return;
    const result = await api('/api/sources/dedupe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    toast(`去重完成：移动 ${result.moved.length} 个重复文件${result.failed.length ? `，${result.failed.length} 个失败` : ''}`);
    await loadState();
  } catch (e) { toast(e.message, true); }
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

function renderControls() {  const srcSel = $('testSource');
  const opts = ['<option value="all">全部音源</option>'];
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

function renderRoutingColumns() {
  const wrap = $('routingColumns');
  if (!wrap) return;
  const payload = state.qualityBans || {};
  const failedAt = new Map();
  const failureCount = new Map();
  const keyOf = (quality, source, platform) => `${quality}|${source}|${platform || ''}`;
  for (const item of (payload.cells || [])) {
    if (!item || !item.quality || !item.source) continue;
    failedAt.set(keyOf(item.quality, item.source, item.platform), item.failedAt || 1);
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
  // 客户端档位 -> 实际取链档位。jymaster 列挂 master 的格子（请求会折叠成
  // master 取链），jyeffect 列挂 flac24bit 的格子（按 24bit/96kHz 实测抬档
  // 回显），否则这两列会长期空白，看起来像“没有音源支持”。
  const stageOf = quality => (qualityMeta().stage || {})[quality] || quality;
  const columns = qualities.map(quality => {
    const stage = stageOf(quality);
    const cells = [];
    state.sources.forEach((source, index) => {
      const platforms = (source.capabilities && source.capabilities.platforms) || {};
      for (const code of Object.keys(platforms)) {
        const declared = (platforms[code] || {}).qualitys;
        if (!Array.isArray(declared) || !declared.includes(stage)) continue;
        cells.push({ source: source.name, label: labelOf.get(source.name) || source.name, platform: code, index, key: keyOf(stage, source.name, code) });
      }
    });
    for (const key of failedAt.keys()) {
      const parts = key.split('|');
      if (parts[0] !== stage) continue;
      if (cells.some(cell => cell.key === key)) continue;
      cells.push({ source: parts[1], label: parts[1], platform: parts[2], index: 999, key });
    }
    cells.sort((a, b) => {
      const fa = failedAt.has(a.key) ? 1 : 0;
      const fb = failedAt.has(b.key) ? 1 : 0;
      if (fa !== fb) return fa - fb;
      const ia = a.index - b.index;
      if (ia) return ia;
      const pa = platformOrder.indexOf(a.platform);
      const pb = platformOrder.indexOf(b.platform);
      return (pa < 0 ? 999 : pa) - (pb < 0 ? 999 : pb) || String(a.platform).localeCompare(String(b.platform));
    });
    return { quality, cells };
  }).filter(column => column.cells.length);
  if (!columns.length) {
    wrap.innerHTML = '<div class="empty">还没有音源能力数据，先在“音源管理”读取能力。</div>';
    return;
  }
  const qualityLabelCount = new Map();
  for (const column of columns) {
    const label = qualityLabel(column.quality);
    qualityLabelCount.set(label, (qualityLabelCount.get(label) || 0) + 1);
  }
  const shortSource = label => {
    const seq = /^(.*) (#\d+)$/.exec(label);
    const base = seq ? seq[1] : label;
    let short = base
      .replace(/[（(][^）)]*[）)]/g, '')
      .replace(/\[[^\]]*\]/g, '')
      .replace(/(聚合音源|音源|赞助版|公益版|永久|客户端)/g, '')
      .trim();
    if (!short) short = base;
    if (short.length > 8) short = `${short.slice(0, 7)}…`;
    return seq ? `${short}${seq[2]}` : short;
  };
  const rowCount = columns.reduce((max, column) => Math.max(max, column.cells.length), 0);
  const head = columns.map(column => {
    const heading = qualityLabel(column.quality);
    const code = (qualityLabelCount.get(heading) || 0) > 1 ? `<em>${esc(column.quality)}</em>` : '';
    const stage = stageOf(column.quality);
    const stageNote = stage !== column.quality ? ` · 取链 ${esc(stage)}` : '';
    return `<th><span class="rt-qhead">${esc(heading)}${code}<small>${column.cells.length} 个${stageNote}</small></span></th>`;
  }).join('');
  const rows = [];
  for (let r = 0; r < rowCount; r++) {
    const tds = columns.map(column => {
      const cell = column.cells[r];
      if (!cell) return '<td class="rt-empty"></td>';
      const failed = failedAt.has(cell.key);
      const count = failureCount.get(cell.key) || 0;
      const tail = failed ? `已排到列尾${count ? `（连续失败 ${count} 次）` : ''}` : '本列前排';
      const sourceNote = cell.label === cell.source ? '' : `（${cell.source}）`;
      const title = `${cell.label}${sourceNote} · ${platformNameOf(cell.platform)} · ${qualityLabel(column.quality)} · 第 ${r + 1} 顺位；${tail}`;
      return `<td><span class="rt-chip${failed ? ' tail' : ''}" title="${esc(title)}">${esc(shortSource(cell.label))}<b>${esc(platformShortNameOf(cell.platform))}</b></span></td>`;
    }).join('');
    rows.push(`<tr><th class="rt-rownum">${r + 1}</th>${tds}</tr>`);
  }
  wrap.innerHTML = `<div class="routing-table-wrap"><table class="routing-table"><thead><tr><th class="rt-rownum">顺位</th>${head}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`;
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

  $('runtimeStats').innerHTML = [
    { label: '参与路由', value: list.length, cls: '' },
    { label: '列尾单元格', value: tailCells.size, cls: tailCells.size ? 'is-attention' : '' },
    { label: '涉及音源', value: affected, cls: affected ? 'is-attention' : '' },
    { label: '直链缓存', value: fmtDuration((state.runtimeConfig || {}).urlCacheTtlMs || 300000), cls: '' },
  ].map(item => `<div class="stat ${item.cls}"><span>${item.label}</span><b>${item.value}</b></div>`).join('');

  const filters = [
    { key: 'all', label: '全部音源', count: list.length },
    { key: 'banned', label: '有列尾', count: list.filter(s => (cellsBySource.get(s.name) || []).length).length },
    { key: 'healthy', label: '无列尾', count: list.filter(s => !(cellsBySource.get(s.name) || []).length).length },
  ];
  $('runtimeSummary').innerHTML = filters.map(item =>
    `<button type="button" class="runtime-pill filter${runtimeFilter === item.key ? ' active' : ''}" data-rfilter="${item.key}" aria-pressed="${runtimeFilter === item.key ? 'true' : 'false'}">${item.label} <b>${item.count}</b></button>`
  ).join('');

  if (!list.length) {
    wrap.innerHTML = '<div class="runtime-empty">还没有音源，请先在“音源管理”导入音源脚本。</div>';
    return;
  }

  const visible = list.filter(s => {
    const cells = cellsBySource.get(s.name) || [];
    if (runtimeFilter === 'banned') return cells.length > 0;
    if (runtimeFilter === 'healthy') return cells.length === 0;
    return true;
  });
  if (!visible.length) {
    wrap.innerHTML = '<div class="runtime-empty">当前筛选没有匹配的音源，点“全部音源”恢复。</div>';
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
          + (item.failures ? ` 连续失败 ${item.failures}/${limit}，已排到列尾` : ' 已排到列尾')).join('；');
        return `<span class="rt-platform-badge warn" title="${esc(platformNameOf(platform) + '：' + hint)}">${esc(platformShortNameOf(platform))}<b>${items.length}</b></span>`;
      }).join('');

      const health = sourceCells.length
        ? `<div class="rt-ban-summary">
            <div class="rt-ban-line">
              <span class="rt-ban-number"><b>${sourceCells.length}</b> 个列尾单元格</span>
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
              <small>${item.failures ? `连续 ${item.failures}/${limit}，已排到列尾` : '已排到列尾'}</small>
            </button>`).join('')}</div>
          <button type="button" class="btn ghost small rt-platform-reset" data-rreset-platform data-source="${esc(s.name)}" data-platform="${esc(platform)}">清空平台记录</button>
        </div>`).join('');
      const detail = sourceCells.length ? `
        <div class="rt-detail" ${expanded ? '' : 'hidden'}>
          <div class="rt-platforms">${detailRows}</div>
          <p class="rt-detail-hint">点击音质标签探测该单元格是否可用；探测只验证当前状态，不改变列尾顺序。要让整列恢复原序，点“清空记录”。</p>
        </div>` : '';

      const actions = sourceCells.length
        ? `<button type="button" class="btn ghost small" data-rprobe-source="${esc(s.name)}" title="逐个探测该音源当前排在列尾的单元格">探测列尾单元格</button>
           <button type="button" class="btn ghost small" data-ract="reset" data-name="${esc(s.name)}" title="清空该音源所有列尾记录">清空记录</button>`
        : '';
      return `
        <div class="runtime-item${sourceCells.length ? ' has-ban' : ''}${expanded ? ' expanded' : ''}">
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
          <div class="rt-cell rt-health" data-label="列尾概览">${health}</div>
          <div class="rt-actions">${actions}</div>
          ${detail}
        </div>`;
    }).join('');
    wrap.innerHTML = `<div class="runtime-head">
      <span>音源</span><span>评分</span><span>成功率</span><span>耗时</span><span>最近活动</span><span>列尾概览</span><span>操作</span>
    </div>` + rows;
  }

  const probe = state.qualityProbe || {};
  $('switchHint').innerHTML = `取链严格按音质列推进：客户端请求哪一档，就只在该档这一列里按“音源 → 平台”顺序尝试；某个单元格这次失败，只把它排到本列最后，下次请求先试同列其他单元格，不做任何跨请求封禁。整列都取不到，才进入下一档。后台探测${probe.enabled === false ? '已关闭' : `每 ${fmtDuration(probe.intervalMs || 300000)} 跑 ${probe.batch || 3} 个单元格`}。直链缓存 <b>${fmtDuration((state.runtimeConfig || {}).urlCacheTtlMs || 300000)}</b>。`;
}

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
      <div class="sub">${storageText}</div>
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
  return value >= 1000 ? (value / 1000).toFixed(2) + ' s' : value + ' ms';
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
    const chain = steps.map(step => `${step.source || '?'}:${step.platform || '?'}/${step.quality || '?'}${step.ok ? '✓' : '✗'}`);
    const short = steps.slice(0, 3).map(step => `${step.platform || '?'}/${step.quality || '?'}${step.ok ? '✓' : '✗'}`);
    if (steps.length > 3) short.push('…');
    return `<div class="log-tried" title="${esc(chain.join(' → '))}">尝试: ${esc(short.join(' → '))}</div>`;
  }
  if (!names.length) return '';
  const short = names.slice(0, 4).join(' → ') + (names.length > 4 ? ' → …' : '');
  return `<div class="log-tried" title="${esc(names.join(' → '))}">尝试: ${esc(short)}</div>`;
}

function renderLogs(data) {
  const page = Number(data && data.page) || 1;
  if (page !== logLastPage) {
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
    `累计请求 <b>${events}</b> 次`,
    `记录 <b>${records}</b> 条${aggregated ? ` · 聚合 <b>${aggregated}</b> 组` : ''}`,
    playback
      ? `播放取链 <b>${playback}</b> 次 · 原曲直出 <b>${playbackDirect}</b> · 外部音源 <b>${playbackSuccess}</b> · 播放失败 <b>${playbackFailed}</b>`
      : '',
    `最后 <b>${stats.lastAt ? esc(fmtTime(stats.lastAt)) : '—'}</b>`,
    `配额 <b>音源 ${esc(limits.source)} / 其他 ${esc(limits.other)}</b>`,
    storage && storage.mode === 'jsonl' ? `存储 <b>JSONL · ${Number(storage.files) || 0} 文件 · ${fmtSize(storage.bytes)}</b>` : '',
  ].filter(Boolean).map(text => `<span class="log-stat">${text}</span>`).join('');

  if (!items.length) {
    const emptyText = {
      source: '当前没有调用外部音源的播放请求。若“全部请求”里显示“原曲直出 / 网易原曲可用”，说明网易直接返回了可播放地址，未触发换源；“换源成功”只统计外部音源实际替换并交付的请求。',
      playback: '还没有播放取链请求。客户端切歌/播放时会请求 /song/enhance/player/url，这里会记录每一次，包括原曲直出。',
      success: '暂无换源成功日志。',
      failed: '暂无换源失败日志。只有真正调用了外部音源却没取到地址的请求才会出现在这里；网易上游报错请到“上游失败”查看。',
      upstream: '暂无上游失败日志。这里只记录从未调用外部音源的失败请求（网易 4xx/5xx、解析失败、客户端中断等）。',
      blocked: '暂无 403 拦截日志。',
      direct: '暂无未触发换源的请求。普通接口透传和高频轮询仍会记录，供后续分析。',
      pending: '暂无处理中的请求。',
      all: '还没有客户端请求日志。播放器连接代理后，歌单/搜索/播放/下载请求都会显示在这里。',
    }[logFilter] || '暂无日志。';
    const scope = [logSource && `音源「${logSource}」`, logError && `错误「${logError}」`].filter(Boolean).join(' · ');
    const scopeText = scope
      ? ` 当前筛选：${esc(scope)}；该筛选在当前范围没有匹配记录，可点上方标签取消。`
      : '';
    $('logBody').innerHTML = `<tr><td colspan="6" class="empty">${emptyText}${scopeText}</td></tr>`;
    return;
  }

  $('logBody').innerHTML = items.map(logRowHtml).join('');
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
        : `Master → ${item.quality || '—'}（兼容）`)
      : [
        item.quality ? item.quality : '',
        requestedLevel ? '请求 ' + requestedLevel : '',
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
          <span class="log-path" title="${esc(item.path || '')}">${esc(shortPath(item.path))}</span>
          <div class="log-subline">${esc(item.method || '')}${item.status ? ' · HTTP ' + item.status : ''}${uaLabel ? ' · ' + esc(uaLabel) : ''}</div>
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
          <div class="log-subline">${duration}${item.error ? ' · ' + esc(item.error) : ''}</div>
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
      renderLogs(data);
      renderLogFilters(data.counts, data.stats);
      renderLogPager(data);
    }
  }
  catch (e) {
    if (!silent) toast(e.message, true);
  }
  finally {
    if (seq === logLoadSeq) logLoading = false;
  }
}

function setLogPolling(on) {
  if (on && !logPaused && !logStreamOpen && !logTimer) {
    logTimer = setInterval(() => {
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

function responseSectionHtml(item, fallback, isAggregate, samples) {
  const text = responseBodyText(item);
  let html = '<div class="detail-section"><h3>响应内容</h3><div class="detail-grid">';
  if (item.status) html += detailRow('HTTP 状态', String(item.status));
  if (item.responseContentType) html += detailRow('Content-Type', item.responseContentType);
  if (item.responseBytes != null) html += detailRow('响应大小', fmtSize(item.responseBytes));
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
    if (match.cached) html += detailRow('交付方式', '成功直链缓存命中（未再次请求音源、不扣音源次数）', 'ok');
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
logModalMask.addEventListener('click', event => { if (event.target === logModalMask) closeLogDetail(); });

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
  if (!ok) throw new Error('浏览器拒绝了复制操作');
}

async function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    }
    catch (e) {}
  }
  legacyCopyText(text);
}

$('logModalCopy').onclick = async () => {
  if (!logDetail) return;
  try {
    await copyText(JSON.stringify(logDetail, null, 2));
    toast('诊断包 JSON 已复制');
  }
  catch (e) { toast('复制失败：' + (e.message || '浏览器不允许访问剪贴板'), true); }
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
  applyLogFilters();
}

function logExportUrl(format) {
  const query = new URLSearchParams({
    format,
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
    const disposition = response.headers.get('Content-Disposition') || '';
    const match = /filename="([^"]+)"/.exec(disposition);
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const filename = match ? match[1] : `lx-logs-${stamp}.${format}`;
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
  if (!confirm('确定清空客户端请求日志？')) return;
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

function revealImportedSources(results) {
  if (!results.some(item => item.ok)) return;
  sourceQuery = '';
  sourceFilter = 'all';
  if ($('srcSearch')) $('srcSearch').value = '';
  if ($('srcFilter')) $('srcFilter').value = 'all';
  clearPickedSources();
}

async function importFiles(files) {
  const results = [];
  for (const file of files) {
    try {
      const text = await file.text();
      const data = await api('/api/sources?name=' + encodeURIComponent(file.name), { method: 'PUT', body: text });
      results.push({ file: file.name, ok: true, ...data });
    } catch (e) { results.push({ file: file.name, ok: false, error: e.message }); }
  }
  renderImportResults(results);
  revealImportedSources(results);
  await loadState();
}

async function importUrls() {
  const raw = $('urlInput').value.split('\n').map(s => s.trim()).filter(Boolean);
  if (!raw.length) { toast('请先填写链接', true); return; }
  const btn = $('importUrlBtn'); btn.disabled = true; btn.textContent = '导入中…';
  try {
    const data = await api('/api/sources/import-url', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ urls: raw }) });
    renderImportResults(data.results || []);
    revealImportedSources(data.results || []);
    if (raw.every(url => (data.results || []).some(item => item.url === url && item.ok))) $('urlInput').value = '';
    await loadState();
  } catch (e) { toast(e.message, true); }
  finally { btn.disabled = false; btn.textContent = '从链接导入'; }
}

// ---- tabs ----
function switchTab(view) {
  if (!importModalMask.hidden) closeImportModal();
  if (!onlineModalMask.hidden) closeOnlineModal();
  if (drawerSourceName) closeSourceDrawer();
  if (!modalMask.hidden) closeModal();
  if (!logModalMask.hidden) closeLogDetail();
  if (!updateModalMask.hidden) closeUpdateModal();
  document.querySelectorAll('.tab').forEach(t => {
    const active = t.getAttribute('data-view') === view;
    t.classList.toggle('active', active);
    t.setAttribute('aria-selected', active ? 'true' : 'false');
    t.tabIndex = active ? 0 : -1;
  });
  document.querySelectorAll('.view').forEach(v => v.classList.toggle('active', v.id === 'view-' + view));
  if (location.hash !== '#' + view) history.replaceState(null, '', '#' + view);
  window.scrollTo({ top: 0, behavior: 'smooth' });
  if (view === 'logs') {
    openLogStream();
    loadLogs(true);
    setLogPolling(true);
  }
  else {
    closeLogStream();
    setLogPolling(false);
  }
  if (view === 'manage') maybeAutoCheckUpdates();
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
window.addEventListener('hashchange', () => {
  const view = location.hash.replace('#', '');
  if (['manage', 'test', 'switch', 'logs'].includes(view) && document.querySelector('.tab[data-view="' + view + '"]')) switchTab(view);
});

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
  if (message) $('statusLine').textContent = message;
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

async function loadTestResults() {
  if (testResultsLoaded || testResultsRestoring || groups.size || es) return;
  const seq = ++testLoadSeq;
  testResultsRestoring = true;
  try {
    const data = await api('/api/test/results');
    if (seq !== testLoadSeq || groups.size || es) return;
    if (!data || !Array.isArray(data.results) || !data.results.length) {
      testResultsLoaded = true;
      return;
    }
    restoreTestResults(data);
    testResultsLoaded = true;
  }
  catch (error) {
    testResultsLoaded = true;
  }
  finally {
    testResultsRestoring = false;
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
  prepareGrid(sources, platforms, plan.quality || 'all');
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
    const summary = `可用 ${usable} / 已测 ${Number(done.total) || 0}（通过 ${passed} · 降级 ${degraded} · 失败 ${failed}）`;
    $('statusLine').textContent = aborted
      ? `已恢复上次中止的测试：完成 ${completed} / 计划约 ${planned} · 失败 ${failed}${skipped ? ` · 跳过 ${skipped}` : ''} · 耗时 ${(Number(done.ms || 0) / 1000).toFixed(1)}s`
      : `已恢复上次测试：${summary}${skipped ? ` · 跳过 ${skipped}` : ''} · 耗时 ${(Number(done.ms || 0) / 1000).toFixed(1)}s`;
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
  groups.clear();
  testSearches.clear();
  renderTestMeta();
  groupCount = 0;
  testColumns = [];
  testSourceCount = 0;
  latestTestResults.clear();
  const table = $('resultTable');
  if (table) table.querySelector('thead').innerHTML = '<tr><th class="tm-source">音源</th><th class="tm-platform">平台</th><th>音质（开始测试后按音质展开）</th></tr>';
  $('resultBody').innerHTML = '<tr><td colspan="3" class="empty">暂无结果，点击“开始测试”。</td></tr>';
  $('progressBar').style.width = '0%';
  $('statusLine').textContent = '就绪。';
  updateTestCounts();
}

async function clearTestResults() {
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
  if (hasUrl) $('mOpen').href = url;
  modalMask.hidden = false;
}

function closeModal() {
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
  else if (layer.id === 'onlineModalMask') closeOnlineModal();
  else if (layer.id === 'modalMask') closeModal();
  else if (layer.id === 'updateModalMask') closeUpdateModal();
});
$('mCopy').onclick = async () => {
  if (!modalResult || !modalResult.url) return;
  try {
    await copyText(modalResult.url);
    toast('直链已复制');
  }
  catch (e) {
    toast('复制失败，请点“打开直链”', true);
  }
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
  if (r.skipped) return { cls: 'skip', text: '跳过', sub: testFailureLabel(r) || '' };
  if (r.degraded) return { cls: 'warn', text: '降级', sub: r.actualQuality ? matrixQualityLabel(r.actualQuality) : (r.kbps ? r.kbps + 'k' : '') };
  if (r.ok) return { cls: 'ok', text: '通过', sub: r.kbps ? r.kbps + 'k' : '' };
  return { cls: 'bad', text: testFailureLabel(r) || '失败', sub: r.kbps ? r.kbps + 'k' : '' };
}

function renderTestCell(cell, r) {
  const st = testStatusOf(r);
  cell.td.className = 'tm-cell' + (st ? ' ' + st.cls : '');
  if (!st) { cell.td.innerHTML = ''; cell.td.removeAttribute('title'); return; }
  cell.td.innerHTML = `<span class="tm-pill ${st.cls}">${esc(st.text)}</span>${st.sub ? `<small>${esc(st.sub)}</small>` : ''}`;
  cell.td.title = [
    matrixQualityLabel(r.quality),
    r.actualQuality ? `实际 ${matrixQualityLabel(r.actualQuality)}` : '',
    testFailureLabel(r),
    r.format,
    r.kbps ? r.kbps + ' kbps' : '',
    r.error,
    r.hint,
  ].filter(Boolean).join(' · ');
}

function rebuildTestHead() {
  const table = $('resultTable');
  if (!table) return;
  const head = testColumns.map(q => `<th class="tm-q" title="${esc(q)}">${esc(matrixQualityLabel(q))}</th>`).join('');
  table.querySelector('thead').innerHTML = `<tr><th class="tm-source">音源</th><th class="tm-platform">平台</th>${head}</tr>`;
}

function openTestCell(td) {
  const tr = td.closest('tr');
  if (!tr) return;
  const key = (tr.dataset.source || '') + '\u0000' + (tr.dataset.platform || '');
  const g = groups.get(key);
  const cell = g && g.cells.get(td.dataset.quality);
  if (!cell || !cell.result) return;
  document.querySelectorAll('.tm-cell.open').forEach(el => el.classList.remove('open'));
  td.classList.add('open');
  openModal(cell.result);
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
function ensureTestRow(source, platform, platformName) {
  const key = (source || '') + '\u0000' + (platform || '');
  let g = groups.get(key);
  if (g) return g;
  const tbody = $('resultBody');
  if (tbody.querySelector('td.empty')) tbody.innerHTML = '';
  const tr = document.createElement('tr');
  tr.dataset.source = source || '';
  tr.dataset.platform = platform || '';
  tr.innerHTML = `<td class="tm-source" title="${esc(source || '')}">${esc(source || '')}</td>`
    + `<td class="tm-platform">${esc(platformName || platformNameOf(platform))}</td>`;
  tbody.appendChild(tr);
  g = { source, platform, row: tr, cells: new Map(), results: [] };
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
function prepareGrid(sources, platforms, quality) {
  groups.clear();
  groupCount = 0;
  testSourceCount = sources.length;
  testColumns = matrixQualityList(quality);
  rebuildTestHead();
  const tbody = $('resultBody');
  tbody.innerHTML = '';
  sources.forEach(source => {
    platforms.forEach((code, index) => {
      const tr = document.createElement('tr');
      tr.dataset.source = source || '';
      tr.dataset.platform = code || '';
      const sourceCell = index === 0
        ? `<td class="tm-source" rowspan="${platforms.length}" title="${esc(source || '')}">${esc(source || '')}</td>`
        : '';
      const cells = testColumns.map(q => `<td class="tm-cell" data-quality="${esc(q)}"></td>`).join('');
      tr.innerHTML = `${sourceCell}<td class="tm-platform">${esc(platformNameOf(code))}</td>${cells}`;
      tbody.appendChild(tr);
      const g = { source, platform: code, row: tr, cells: new Map(), results: [] };
      testColumns.forEach(q => {
        g.cells.set(q, { td: tr.querySelector(`td[data-quality="${q}"]`), result: null });
      });
      groups.set((source || '') + '\u0000' + (code || ''), g);
      groupCount += 1;
    });
  });
  if (!groupCount) {
    tbody.innerHTML = `<tr><td colspan="${testColumns.length + 2}" class="empty">没有可测试的音源或平台。</td></tr>`;
  }
  updateTestCounts();
}

function addResult(r) {
  const key = (r.source || '') + '\u0000' + (r.platform || '');
  let g = groups.get(key);
  if (!g) g = ensureTestRow(r.source, r.platform, r.platformName || platformNameOf(r.platform));
  rememberTestResult(r);
  g.results.push(r);
  const cell = g.cells.get(r.quality);
  if (cell) {
    cell.result = r;
    renderTestCell(cell, r);
  }
  updateTestCounts();
}

function updateTestCounts() {
  const count = $('testResultCount');
  if (!count) return;
  if (!groupCount) { count.textContent = ''; return; }
  count.textContent = `${testSourceCount} 个音源 · ${groupCount} 行（音源×平台） · ${testColumns.length} 个音质 · 点击单元格看详情`;
}

const testResultBody = $('resultBody');
if (testResultBody) {
  testResultBody.addEventListener('click', e => {
    const td = e.target.closest('td.tm-cell');
    if (td) openTestCell(td);
  });
}

function startTest() {
  const source = $('testSource').value;
  if (!source) {
    toast('请选择要测试的音源；若列表为空，请先在音源管理里启用一个音源', true);
    return;
  }
  stopActiveTest();
  testLoadSeq++;
  testResultsLoaded = true;
  clearResults();
  const params = new URLSearchParams({
    source,
    platform: $('testPlatform').value,
    quality: $('testQuality').value,
    keyword: $('testKeyword').value || '晴天',
    keywordWy: $('testKeywordWy').value || '十年',
    replace: replacePending ? 'true' : 'false',
  });
  $('startTest').disabled = true;
  $('statusLine').textContent = '正在准备测试…';
  let stream;
  try { stream = new EventSource('/api/test/stream?' + params.toString()); }
  catch (error) {
    $('startTest').disabled = false;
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
    if (message) $('statusLine').textContent = message;
    return true;
  };

  stream.addEventListener('plan', e => {
    if (!isCurrent()) return;
    const p = JSON.parse(e.data);
    prepareGrid(p.sources, p.platforms, p.quality);
    total = Number(p.planned) || p.sources.length * p.platforms.length * (p.quality === 'all' ? (state.qualities.length || 4) : 1);
    const qualityHint = p.quality === 'all' ? `全部音质（最多 ${p.qualityCount || state.qualities.length} 档）` : (qualityMeta().label || {})[p.quality] || p.quality;
    $('statusLine').textContent = `计划：${p.sources.length} 个音源 × ${p.platforms.length} 个平台 × ${qualityHint} · 最多 ${total} 项 · 并发 ${p.concurrency || 6}`;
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
    const s = JSON.parse(e.data);
    const passed = Number(s.passed) || 0;
    const degraded = Number(s.degraded) || 0;
    const failed = Number(s.failed) || 0;
    const skipped = Number(s.skipped) || 0;
    const testedTotal = Number(s.total) || 0;
    const usable = passed + degraded;
    const completed = Number(s.completed) || testedTotal + skipped;
    const planned = Number(s.planned) || total || completed;
    const aborted = Boolean(s.aborted);
    const kindTop = Object.entries(s.failureKinds || {})
      .filter(([kind]) => kind && kind !== 'degraded')
      .sort((a, b) => b[1] - a[1]).slice(0, 3)
      .map(([kind, count]) => `${testFailureLabels[kind] || kind} ${count}`).join(' · ');
    const summary = `可用 ${usable} / 已测 ${testedTotal}（通过 ${passed} · 降级 ${degraded} · 失败 ${failed}）`;
    $('progressBar').style.width = (aborted ? Math.min(100, Math.round(completed / Math.max(1, planned) * 100)) : 100) + '%';
    const message = aborted
      ? `已中止：完成 ${completed} / 计划约 ${planned}${skipped ? ` · 跳过 ${skipped}` : ''} · 失败 ${failed} · 剩余约 ${Number(s.remaining) || Math.max(0, planned - completed)} · 耗时 ${(s.ms / 1000).toFixed(1)}s${kindTop ? ` · 分类 ${kindTop}` : ''}`
      : `完成：${summary}${skipped ? ` · 跳过 ${skipped}` : ''} · 耗时 ${(s.ms / 1000).toFixed(1)}s${kindTop ? ` · 分类 ${kindTop}` : ''}`;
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

// ---- 命令面板（Ctrl / ⌘ + K）----
const cmdkMask = $('cmdkMask');
const cmdkInput = $('cmdkInput');
const cmdkList = $('cmdkList');
const CMDK_ITEMS = [
  { label: '音源管理', hint: '导入 / 在线音源 / 停用', run: () => switchTab('manage') },
  { label: '音源测试', hint: '按音源、平台、音质测试', run: () => switchTab('test') },
  { label: '取链顺序', hint: '音质列与列尾单元格', run: () => switchTab('switch') },
  { label: '客户端日志', hint: '请求、耗时、失败分析', run: () => switchTab('logs') },
  { label: '检查音源更新', hint: '拉取脚本更新提示', run: () => { switchTab('manage'); $('checkAllUpdates').click(); } },
  { label: '停用不可用音源', hint: '按最近测试结果清理', run: () => { switchTab('manage'); $('ghPruneBtn').click(); } },
  { label: '检索 GitHub 音源', hint: '一键跑多关键词检索', run: () => { switchTab('manage'); openOnlineModal(); ghDiscover(); } },
  { label: '刷新状态', hint: '重新读取 /api/state', run: () => { loadState().then(() => toast('状态已刷新')).catch(e => toast('刷新失败：' + e.message, true)); } },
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
  cmdkMatches = CMDK_ITEMS.filter(item => !q || (item.label + ' ' + item.hint).toLowerCase().includes(q));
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
    if (!name || !confirm('清空「' + name + '」所有平台、所有音质的列尾记录与失败计数？')) return;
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
    if (!source || !platform || !confirm(`只清空「${source}」在 ${platformNameOf(platform)} 平台的列尾记录？`)) return;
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
    toast(recovered ? `探测完成，${recovered} 个单元格当前可用（列尾顺序未变）` : '探测完成，暂未恢复，仍在列尾');
    await loadState();
  } catch (e) { toast(e.message, true); }
  finally { trigger.disabled = false; }
});

loadState();
$('runtimeExpandAllBtn').onclick = () => {
  const allExpanded = state.sources.length > 0 && state.sources.every(source => expandedRuntimeSources.has(source.name));
  expandedRuntimeSources.clear();
  if (!allExpanded) state.sources.forEach(source => expandedRuntimeSources.add(source.name));
  renderSwitch();
};
$('refreshRuntime').onclick = async () => {
  try { await loadState(); toast('运行时状态已刷新'); }
  catch (e) { toast('刷新失败：' + e.message, true); }
};
const initialView = location.hash.replace('#', '');
if (['manage', 'test', 'switch', 'logs'].includes(initialView)) switchTab(initialView);
else maybeAutoCheckUpdates();
