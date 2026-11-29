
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

let state = { active: null, sources: [], platforms: [], qualities: [], runtime: {}, runtimeConfig: {}, platformOrder: [], platformRouting: {}, routingConfig: null, qualityMeta: null, routingOptions: null };
let runtimeFilter = 'all';
const pickedSources = new Set();
let sourceQuery = '';
let sourceFilter = 'all';
let showDisabled = false;
let drawerSourceName = null;
let lastImportResults = [];
function updatePickHint() {
  const el = $('srcPickHint');
  if (el) el.textContent = `已选 ${pickedSources.size} 个`;
  const bar = $('srcBulkBar');
  if (bar) bar.hidden = pickedSources.size === 0;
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
}
function latestTestResult(source, platform, quality) {
  return latestTestResults.get(testResultKey(source, platform, quality)) || null;
}
function testResultState(r) {
  if (!r) return { cls: '', text: '' };
  if (r.skipped) return { cls: 'skip', text: '跳过' };
  if (r.degraded) return { cls: 'warn', text: '降级可用' };
  if (r.ok) return { cls: 'ok', text: '通过' };
  return { cls: 'bad', text: '失败' };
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
async function loadState() {
  const seq = ++stateLoadSeq;
  const sourceList = $('sourceList');
  if (sourceList) sourceList.setAttribute('aria-busy', 'true');
  try {
    const next = await api('/api/state');
    if (seq !== stateLoadSeq) return;
    state = next;
    renderSources();
    renderControls();
    renderSwitch();
    renderRoutingPolicy();
    renderDisabled();
    await loadTestResults();
    if (state.sources.length) renderSources();
    if (drawerSourceName) {
      if (state.sources.some(source => source.name === drawerSourceName)) openSourceDetail(drawerSourceName);
      else closeSourceDrawer();
    }
  }
  finally {
    if (seq === stateLoadSeq && sourceList) sourceList.setAttribute('aria-busy', 'false');
  }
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
  const cooling = new Set(Object.values(state.cells || {}).filter(item => item.cooling).map(item => item.source));
  const tested = state.sources.filter(item => item.health && item.health.total > 0).length;
  const available = state.sources.filter(item => !item.runtime || item.runtime.available !== false).length;
  $('statAvailable').textContent = `${available}/${state.sources.length}`;
  $('statTested').textContent = String(tested);
  $('statCooling').textContent = String(cooling.size);
  $('statDisabled').textContent = String((state.disabled || []).length);
  $('statAvailable').parentElement.classList.toggle('is-attention', available < state.sources.length);
  $('statTested').parentElement.classList.toggle('is-attention', tested < state.sources.length);
  $('statCooling').parentElement.classList.toggle('is-danger', cooling.size > 0);
}

function sourceCapabilitySummary(s) {
  const cap = s.capabilities;
  if (!cap) return '<strong>尚未读取能力</strong><small>导入后先解析脚本声明</small>';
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
  const h = s.health;
  const runtime = s.runtime;
  if (runtime && runtime.available === false) {
    return `<strong class="runtime-error">熔断冷却</strong><small>${fmtDuration(runtime.remainingMs)}后恢复探测</small>`;
  }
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
  if (state.active === s.name) badges.push('<span class="badge on">当前默认</span>');
  if (h && h.total > 0) {
    const cls = h.passed === h.total ? 'on' : ((h.passed || h.degraded) ? 'warn' : 'bad');
    badges.push(`<span class="badge ${cls}">通过 ${h.passed}/${h.total}${h.degraded ? ` · 降级 ${h.degraded}` : ''}</span>`);
  }
  const update = sourceUpdateBadge(s);
  if (update) badges.push(update);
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
    if (action === 'activate') {
      await api('/api/sources/activate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) });
      toast('已设为当前默认音源：' + name);
    }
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
  const status = [
    ['路由状态', state.active === source.name ? '当前默认音源' : '参与智能路由'],
    ['手动测试', health && health.total ? `通过 ${health.passed}/${health.total}${health.degraded ? ` · 降级 ${health.degraded}` : ''}` : '尚未测试'],
    ['运行评分', runtime && Number.isFinite(runtime.score) ? esc(runtime.score) : '—'],
    ['熔断状态', !runtime ? '—' : (runtime.available ? (runtime.circuit === 'half-open' ? '半开探测' : '正常') : `冷却 ${fmtDuration(runtime.remainingMs)}`)],
  ];
  const description = source.description ? `<p>${esc(source.description)}</p>` : '<p>脚本未提供描述。</p>';
  const next = source.capabilities
    ? '<p>能力已解析。建议先测试常用平台与音质，系统会根据真实结果调整路由优先级。</p>'
    : '<p>下一步：读取脚本声明的平台与音质，然后执行一次测试。导入本身不会自动执行脚本。</p>';
  $('sourceDrawerBody').innerHTML = `
    <section class="drawer-section"><h4>音源信息</h4>${description}<div class="drawer-grid" style="margin-top:12px">${facts.map(([key, value]) => `<span class="k">${key}</span><span class="v">${value}</span>`).join('')}</div></section>
    <section class="drawer-section"><h4>当前状态</h4><div class="drawer-grid">${status.map(([key, value]) => `<span class="k">${key}</span><span class="v">${value}</span>`).join('')}</div></section>
    <section class="drawer-section"><h4>平台与音质</h4>${sourceCapabilitiesHtml(source)}</section>
    <section class="drawer-section"><h4>建议操作</h4>${next}</section>`;
  const actions = [];
  if (!source.capabilities) actions.push(`<button class="btn primary small" data-detail-act="inspect-test">读取能力并测试</button>`);
  else actions.push(`<button class="btn primary small" data-detail-act="test">测试音源</button>`);
  if (state.active !== source.name) actions.push(`<button class="btn ghost small" data-detail-act="activate">设为当前</button>`);
  actions.push(`<button class="btn ghost small" data-detail-act="check-update">检查更新</button>`);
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
      <div><div class="name">${esc(item.name || item.url || item.file || '未知音源')}</div><div class="reason">${esc(item.ok ? (item.autoActivated ? '已自动设为当前默认音源' : '已导入并参与智能路由') : (item.error || '导入失败'))}</div></div>
    </div>`).join('') + (successful.length ? `<div class="import-next"><button class="btn primary small" id="importNextBtn">读取能力并测试</button><button class="btn ghost small" id="importDoneBtn">完成</button></div>` : '');
  if (successful.length) {
    $('importNextBtn').onclick = () => startSourceTest(successful[0].name, true);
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
  if (!data.items.length) {
    wrap.innerHTML = '<div class="empty">没有检索到仓库，稍后再试。</div>';
    return;
  }
  wrap.innerHTML = `<div class="gh-list">${data.items.map(item => `
    <div class="gh-item" data-repo="${esc(item.fullName)}">
      <h3>${esc(item.fullName)}</h3>
      <p class="gh-desc">${esc(item.description || '无描述')}</p>
      <div class="gh-facts">
        <span>★ ${item.stars}</span>
        <span>关键词命中 ${item.hits}</span>
        <span>评分 ${item.score}</span>
        <span>更新 ${item.updatedAt ? fmtTime(new Date(item.updatedAt).getTime()) : '-'}</span>
        <a href="${esc(safeHttpUrl(item.htmlUrl))}" target="_blank" rel="noopener">GitHub ↗</a>
        <button class="btn ghost small" data-repo-pull="${esc(item.fullName)}">拉取该仓库</button>
      </div>
    </div>`).join('')}</div>`;
  wrap.querySelectorAll('button[data-repo-pull]').forEach(btn => {
    btn.onclick = () => ghPullRepo(btn.getAttribute('data-repo-pull'), btn);
  });
}

async function ghDiscover() {
  const btn = $('ghDiscoverBtn');
  if (btn && btn.disabled) return;
  if (btn) btn.disabled = true;
  ghStatus('正在用一组候选关键词检索 GitHub…', false, 'ghDiscoverStatus');
  $('ghResults').innerHTML = '';
  try {
    const data = await api('/api/github/discover', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ limit: 20, autoImport: false }),
    });
    renderGithubRepos(data);
    const errs = (data.errors || []).length;
    ghStatus(`检索完成：命中 ${data.total} 个仓库，展示前 ${data.items.length} 个${errs ? `（${errs} 组关键词受限）` : ''}。检索不会自动导入；请从下方选择仓库点「拉取该仓库」。${data.stale ? '（' + (data.note || '当前为上次缓存结果') + '）' : ''}`, false, 'ghDiscoverStatus');
  } catch (e) {
    ghStatus(e.message, true, 'ghDiscoverStatus');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function ghPullRepo(repo, btn) {
  if (!repo || (btn && btn.disabled)) return;
  const originText = btn ? btn.textContent : '';
  if (btn) {
    btn.disabled = true;
    btn.textContent = '拉取中…';
  }
  ghStatus(`正在分析 ${repo} 并拉取可用音源…`, false, 'ghPullStatus');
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
    const imported = data.imported || [];
    const updated = data.updated || [];
    const failed = data.failed || [];
    const skipped = Array.isArray(data.skipped) ? data.skipped : [];
    let text;
    if (data.mode === 'import') {
      text = imported.length
        ? `已拉取 ${repo}：导入 ${imported.length} 个音源${imported.map(item => item.name + (item.version ? ` ${item.version}` : '')).join('、')}`
        : `已分析 ${repo}，没有可导入的可用音源${skipped.length ? `（跳过 ${skipped.length} 个）` : ''}`;
    } else {
      text = updated.length
        ? `${repo}：更新 ${updated.length} 个音源${updated.map(item => item.name + (item.version ? ` ${item.version}` : '')).join('、')}`
        : `${repo}：已是最新（检查 ${data.checked || 0} 个）`;
    }
    if (failed.length) text += `；${failed.length} 个失败`;
    ghStatus(text, false, 'ghPullStatus');
    toast(imported.length || updated.length ? `已处理 ${imported.length || updated.length} 个音源` : '没有需要更新的音源');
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
    $('ghSyncHint').textContent = `已保存音源文件 ${data.tracked || 0} 个｜定时拉取：${enabled ? '开启（' + ghIntervalLabel(intervalMs) + '）' : '已停止后续定时'}｜上次拉取：${last}`;
    if (data.harvest && (data.harvest.running || data.harvest.queued)) ensureHarvestWatch();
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
$('ghPullBtn').onclick = ghPull;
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
  const hint = $('ghRegistryHint');
  const wrap = $('ghRegistry');
  if (!hint || !wrap) return;
  const saved = list.filter(item => Number(item.originCount) > 0).length;
  const sources = list.reduce((sum, item) => sum + (Number(item.originCount) || 0), 0);
  if (!list.length) {
    hint.textContent = '已收录仓库：0 个。先在上方检索仓库，再点仓库行的「拉取该仓库」保存音源。';
    wrap.innerHTML = '';
    return;
  }
  hint.textContent = `已收录仓库：${list.length} 个，其中 ${saved} 个已保存（共 ${sources} 个音源文件）。定时拉取只更新已保存音源。`;
  const rows = list.map(item => {
    const analysis = item.analysis || null;
    const scripts = analysis ? (analysis.items || []) : [];
    const usable = scripts.filter(s => s.valid && s.probe && s.probe.ok);
    const best = usable.slice().sort((a, b) => (b.score || 0) - (a.score || 0))[0];
    const caps = best ? qualityBadges(best.probe.platforms) : '<span class="badge bad">未分析</span>';
    const analyzed = analysis ? fmtDay(analysis.at) : '未分析';
    const tracked = Number(item.originCount) || 0;
    const lastPull = item.lastPullAt ? `｜上次拉取 ${fmtDay(item.lastPullAt)}` : '';
    const state = tracked
      ? `已保存 ${tracked} 个音源${lastPull}`
      : '尚未拉取音源';
    return `<tr>
      <td><a href="${esc(safeHttpUrl(item.htmlUrl) || safeHttpUrl('https://github.com/' + item.fullName) || '#')}" target="_blank" rel="noopener">${esc(item.fullName)}</a>
        <div class="src-file">★${item.stars || 0}｜${state}｜上次分析 ${analyzed}${analysis ? `｜${usable.length}/${scripts.length} 个可用` : ''}</div></td>
      <td>${caps}</td>
      <td style="white-space:nowrap">
        <button class="btn ghost small" data-reg-pull="${esc(item.fullName)}">${tracked ? '拉取更新' : '拉取该仓库'}</button>
        <button class="btn ghost small" data-reg-remove="${esc(item.fullName)}" title="只移除仓库记录，不删除已保存音源">移除记录</button>
      </td>
    </tr>`;
  }).join('');
  wrap.innerHTML = `<div class="table-wrap"><table class="res">
    <thead><tr><th>仓库</th><th>上次分析的音质能力</th><th></th></tr></thead>
    <tbody>${rows}</tbody>
  </table></div>`;
  wrap.querySelectorAll('button[data-reg-pull]').forEach(btn => {
    btn.onclick = () => ghPullRepo(btn.getAttribute('data-reg-pull'), btn);
  });
  wrap.querySelectorAll('button[data-reg-remove]').forEach(btn => {
    btn.onclick = async () => {
      try {
        await api('/api/github/repos/remove', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ repo: btn.getAttribute('data-reg-remove') }),
        });
        toast('已从收录列表移除');
        await loadRepoRegistry();
      } catch (e) { toast(e.message, true); }
    };
  });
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
    <thead><tr><th>音源</th><th>大小</th><th>停用时间</th><th></th></tr></thead>
    <tbody>${list.map(item => `<tr>
      <td>${esc(item.name)}</td>
      <td>${fmtSize(item.size)}</td>
      <td>${fmtTime(item.mtime)}</td>
      <td><button class="btn ghost small" data-enable="${esc(item.name)}">恢复</button>
        <button class="btn danger small" data-remove-disabled="${esc(item.name)}">删除</button></td>
    </tr>`).join('')}</tbody>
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
  renderSources();
});
$('srcFilter').addEventListener('change', event => {
  sourceFilter = event.target.value;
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
  if (!confirm('清空所有音源的格子冷却、音源熔断和平台冷却？手动平台顺序不会改变。')) return;
  try {
    await api('/api/cells/reset', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    toast('已清空所有冷却');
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
  const opts = ['<option value="active">默认音源（评分最高）</option>', '<option value="all">全部音源</option>'];
  state.sources.forEach(s => {
    const label = s.displayName && s.displayName !== s.name ? `${s.displayName}（${s.name}）` : s.name;
    opts.push(`<option value="${esc(s.name)}">${esc(label)}</option>`);
  });
  fillSelect(srcSel, opts.join(''), 'active');

  fillSelect($('testPlatform'), '<option value="all">全部平台（5 大）</option>' +
    state.platforms.map(p => `<option value="${esc(p.code)}">${esc(p.name)}</option>`).join(''), 'all');

  fillSelect($('testQuality'), '<option value="all">全部音质</option>' +
    state.qualities.map(q => `<option value="${esc(q)}">${esc(q)}</option>`).join(''), 'all');
}

function fmtDuration(ms) {
  const value = Math.max(0, Number(ms) || 0);
  if (value < 1000) return Math.round(value) + 'ms';
  if (value < 60000) return Math.round(value / 1000) + 's';
  return Math.round(value / 60000) + 'm';
}

function runtimeBadge(r) {
  if (!r) return '';
  if (r.circuit === 'open') return `<span class="badge bad">冷却中 ${fmtDuration(r.remainingMs)}</span>`;
  if (r.circuit === 'half-open') return '<span class="badge warn">半开探测</span>';
  if ((r.successes || 0) + (r.failures || 0) === 0) return '';
  if ((r.successes || 0) === 0) return '<span class="badge bad">暂无成功</span>';
  return '<span class="badge on">正常</span>';
}

function renderSwitch() {
  const wrap = $('switchList');
  const runtime = state.runtime || {};
  const cfg = state.runtimeConfig || {};
  const list = state.sources.slice().sort((a, b) => {
    const ra = runtime[a.name] || {};
    const rb = runtime[b.name] || {};
    const oa = ra.circuit === 'open' ? 1 : 0;
    const ob = rb.circuit === 'open' ? 1 : 0;
    if (oa !== ob) return oa - ob;
    return (rb.score || 0) - (ra.score || 0) || Number(b.active) - Number(a.active);
  });

  const healthy = list.filter(s => (runtime[s.name] || {}).available !== false).length;
  const cooling = list.filter(s => (runtime[s.name] || {}).circuit === 'open').length;
  const half = list.filter(s => (runtime[s.name] || {}).circuit === 'half-open').length;
  const filters = [
    { key: 'all', label: '全部音源', count: list.length },
    { key: 'available', label: '可参与路由', count: healthy },
    { key: 'cooling', label: '冷却中', count: cooling },
    { key: 'half', label: '半开', count: half },
  ];
  $('runtimeSummary').innerHTML = filters.map(item =>
    `<button type="button" class="runtime-pill filter${runtimeFilter === item.key ? ' active' : ''}" data-rfilter="${item.key}" aria-pressed="${runtimeFilter === item.key ? 'true' : 'false'}">${item.label} <b>${item.count}</b></button>`
  ).join('');

  if (!list.length) {
    wrap.innerHTML = '<div class="runtime-empty">还没有音源，请先在“音源管理”导入并设为当前。</div>';
    return;
  }

  const visible = list.filter(s => {
    const r = runtime[s.name] || {};
    if (runtimeFilter === 'available') return r.available !== false;
    if (runtimeFilter === 'cooling') return r.circuit === 'open';
    if (runtimeFilter === 'half') return r.circuit === 'half-open';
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
      const cls = r.circuit === 'open' ? ' open' : r.circuit === 'half-open' ? ' half' : '';
      const last = r.lastSuccessAt || r.lastFailureAt;
      const coolingCells = Object.values(state.cells || {}).filter(c => c.source === s.name && c.cooling);
      const needReset = r.circuit === 'open' || r.circuit === 'half-open' || coolingCells.length > 0;
      return `
        <div class="runtime-item${cls}">
          <div class="runtime-name rt-source">
            <span class="nm" title="${esc(s.name)}">${esc(s.name)}</span>
            ${runtimeBadge(r)}
            <span class="badge on">参与路由</span>
          </div>
          <div class="rt-cell rt-score" data-label="评分">
            <b>${score}%</b>
            <div class="runtime-meter" role="meter" aria-label="路由评分" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.max(0, Math.min(100, score))}"><i style="width:${Math.max(0, Math.min(100, score))}%"></i></div>
            ${total ? '' : '<span class="rt-note">初始</span>'}${r.consecutiveFailures ? `<span class="rt-note">连续失败 ${r.consecutiveFailures}</span>` : ''}
          </div>
          <div class="rt-cell rt-rate" data-label="成功率">
            <b>${rate == null ? '—' : rate + '%'}</b>
            <span>${rate == null ? '无样本' : `${r.successes || 0} 成功 / ${r.failures || 0} 失败`}</span>
          </div>
          <div class="rt-cell rt-latency" data-label="耗时"><b>${r.avgLatencyMs ? fmtDuration(r.avgLatencyMs) : '—'}</b></div>
          <div class="rt-cell rt-last" data-label="最近活动"><b>${last ? fmtTime(last) : '—'}</b></div>
          <div class="rt-cell rt-health" data-label="冷却与错误">
            <b>${r.circuit === 'open' ? fmtDuration(r.remainingMs) + ' / ' + fmtDuration(r.cooldownMs) : '—'}</b>
            ${r.lastError ? `<span class="runtime-error" title="${esc(r.lastError)}">${esc(r.lastError)}</span>` : ''}
          </div>
          ${needReset ? `<div class="rt-actions"><button class="btn ghost small" data-ract="reset" data-name="${esc(s.name)}" title="${esc(coolingCells.length ? `重置该音源的 ${coolingCells.length} 个格子冷却` : '重置该音源熔断与冷却')}">重置冷却</button></div>` : ''}
        </div>`;
    }).join('');
    wrap.innerHTML = `<div class="runtime-head">
      <span>音源</span><span>评分</span><span>成功率</span><span>耗时</span><span>最近活动</span><span>冷却与错误</span><span>操作</span>
    </div>` + rows;
  }

  $('switchHint').innerHTML = `路由先遵守音质档位屏障，再按能力声明、近期成功率、延迟和手动策略评分；平台故障只降低排序，不全局封锁。音源连续失败 <b>${cfg.failureThreshold || 3}</b> 次进入指数冷却（<b>${fmtDuration(cfg.baseCooldownMs || 300000)}</b> 起，最长 <b>${fmtDuration(cfg.maxCooldownMs || 1800000)}</b>），结束后仅放行 <b>1</b> 次半开探测；单元格另有独立冷却与限流。直链缓存 <b>${fmtDuration(cfg.urlCacheTtlMs || 300000)}</b>，命中前重新校验当前策略。`;

  const routingBox = $('platformRouting');
  const routing = state.platformRouting || {};
  const platformNames = {};
  (state.platforms || []).forEach(item => { platformNames[item.code] = item.name; });
  const orderList = (state.platformOrder && state.platformOrder.length)
    ? state.platformOrder.filter(code => routing[code])
    : Object.keys(routing).sort((a, b) => (Number(routing[a] && routing[a].order) || 99) - (Number(routing[b] && routing[b].order) || 99));
  Object.keys(routing).forEach(code => { if (!orderList.includes(code)) orderList.push(code); });
  const platformEnabled = (state.routingConfig && state.routingConfig.platforms) || {};
  if (!orderList.length) {
    routingBox.innerHTML = '';
    return;
  }
  routingBox.innerHTML = orderList.map((code, index) => {
    const item = routing[code] || {};
    const attempts = Number(item.successes || 0) + Number(item.failures || 0);
    const rate = attempts ? Math.round(Number(item.successes || 0) / attempts * 100) : null;
    const score = Math.round(Number(item.score || 0) * 100);
    const cooling = item.available === false;
    const disabled = platformEnabled[code] === false;
    return `
      <div class="platform-item${cooling ? ' cooling' : ''}${disabled ? ' disabled' : ''}" draggable="${disabled ? 'false' : 'true'}" data-code="${esc(code)}"${disabled ? '' : ` tabindex="0" role="group" aria-label="${esc(platformNames[code] || code)}，可拖动或按 Alt 加方向键调整顺序"`}>
        <span class="handle" aria-hidden="true">⠿</span>
        <div class="pname">
          <span>${esc(platformNames[code] || code)}</span>
          <span class="porder">${disabled ? '已关闭' : (cooling ? '冷却' : '第 ' + (index + 1) + ' 顺位')}</span>
        </div>
        <div class="pbar" role="meter" aria-label="${esc(platformNames[code] || code)}评分" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.max(0, Math.min(100, score))}"><i style="width:${Math.max(0, Math.min(100, score))}%"></i></div>
        <div>${disabled ? '取链策略已关闭该平台' : rate == null ? '暂无样本' : `成功率 ${rate}%（${Number(item.successes || 0)}/${attempts}）`}${!disabled && item.avgLatencyMs ? ' · ' + fmtDuration(item.avgLatencyMs) : ''}</div>
        <div>${disabled ? '在“取链策略”里重新启用后恢复参与' : item.lastError ? '最后错误：' + esc(String(item.lastError).slice(0, 42)) : (cooling ? '冷却中，暂不参与路由' : '拖动调整优先级，健康平台按此顺序尝试')}</div>
      </div>`;
  }).join('');
  initPlatformDrag(routingBox);
}

// ---- 路由策略（只保留关键功能）----
function renderRoutingPolicy() {
  const wrap = $('routingPolicy');
  const hint = $('routingPolicyHint');
  if (!wrap) return;
  const cfg = state.routingConfig || {};
  const presets = cfg.presets || {};
  const quality = cfg.quality || {};
  const platformEnabled = cfg.platforms || {};
  const currentPreset = cfg.preset || 'balanced';
  const presetLabel = currentPreset === 'custom' ? '自定义' : ((presets[currentPreset] && presets[currentPreset].label) || currentPreset);
  const presetOptions = Object.entries(presets).map(([key, item]) =>
    `<option value="${esc(key)}"${currentPreset === key ? ' selected' : ''}>${esc(item.label || key)} — ${esc(item.note || '')}</option>`
  ).join('') + (currentPreset === 'custom'
    ? `<option value="custom" selected>当前自定义（仅保留平台与音质）</option>`
    : '');

  const routingOptions = state.routingOptions || { floors: [], preferences: [] };
  const floorOptions = routingOptions.floors.map(item =>
    `<option value="${esc(item.value)}"${(quality.floor || '') === item.value ? ' selected' : ''}>${esc(item.label)}</option>`
  ).join('');

  const preferenceOptions = routingOptions.preferences.map(item =>
    `<option value="${esc(item.value)}"${(quality.preference || 'follow') === item.value ? ' selected' : ''}>${esc(item.label)}</option>`
  ).join('');

  const platformChecks = (state.platforms || []).map(item =>
    `<label class="routing-check"><input type="checkbox" data-rplatform="${esc(item.code)}"${platformEnabled[item.code] !== false ? ' checked' : ''} />${esc(item.name)}</label>`
  ).join('');

  wrap.innerHTML = `
    <div class="routing-top">
      <label>策略预设</label>
      <select id="routingPreset">${presetOptions}</select>
      <button class="btn ghost small" id="applyRoutingPreset" type="button">应用预设</button>
      <span class="runtime-pill">当前 <b>${esc(presetLabel)}</b></span>
      <span class="runtime-pill">音源 <b>${state.sources.length}</b></span>
    </div>
    <div class="routing-grid">
      <div class="routing-box">
        <h3>平台开关</h3>
        <div class="routing-checkline">${platformChecks}</div>
        <div class="routing-empty">关闭的平台不会进入候选生成；至少保留一个平台。</div>
      </div>
      <div class="routing-box">
        <h3>音质策略</h3>
        <div class="field"><label>服务端最低音质</label><select data-rquality-floor>${floorOptions}</select></div>
        <div class="field"><label>无损请求偏好</label><select data-rquality-pref>${preferenceOptions}</select></div>
        <div class="routing-empty">客户端决定请求档位；低于最低音质的请求会从该档开始。把无损请求偏好设为“母带优先”，客户端即使只发 lossless，也会先尝试母带链路。</div>
      </div>
    </div>`;
  if (hint) {
    hint.innerHTML = '保存后立即生效；页面只展示预设、平台开关和音质策略。请求预算、熔断冷却、音源权重、源×平台黑名单已从界面移除，旧导入文件里的这些字段仍由后端兼容，不会覆盖音源文件、平台健康、格子冷却或 URL 缓存。';
  }
}

// ---- 平台顺序拖拽 ----
// The card text is not re-rendered while dragging, so the "第 N 顺位" badge has
// to be recomputed from the live DOM order after every reorder.
function refreshPlatformOrderLabels(box) {
  if (!box) return;
  Array.from(box.querySelectorAll('.platform-item')).forEach((el, index) => {
    const badge = el.querySelector('.porder');
    if (!badge) return;
    badge.textContent = el.classList.contains('disabled') ? '已关闭' : (el.classList.contains('cooling') ? '冷却' : '第 ' + (index + 1) + ' 顺位');
  });
}

function initPlatformDrag(box) {
  if (!box) return;
  box.querySelectorAll('.platform-item[draggable]').forEach(el => {
    if (el.getAttribute('draggable') === 'false') return;
    el.addEventListener('dragstart', e => {
      el.classList.add('dragging');
      try { e.dataTransfer.setData('text/plain', el.dataset.code || ''); } catch (err) {}
      e.dataTransfer.effectAllowed = 'move';
    });
    el.addEventListener('dragend', () => {
      el.classList.remove('dragging');
      box.querySelectorAll('.platform-item').forEach(x => x.classList.remove('over'));
      refreshPlatformOrderLabels(box);
    });
    el.addEventListener('dragover', e => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      const dragging = box.querySelector('.platform-item.dragging');
      if (!dragging || dragging === el) return;
      const rect = el.getBoundingClientRect();
      const before = (e.clientY - rect.top) < rect.height / 2;
      box.querySelectorAll('.platform-item').forEach(x => x.classList.remove('over'));
      el.classList.add('over');
      if (before) box.insertBefore(dragging, el);
      else box.insertBefore(dragging, el.nextSibling);
      refreshPlatformOrderLabels(box);
    });
    el.addEventListener('drop', e => {
      e.preventDefault();
      box.querySelectorAll('.platform-item').forEach(x => x.classList.remove('over'));
      refreshPlatformOrderLabels(box);
      savePlatformOrder();
    });
    el.addEventListener('keydown', e => {
      if (!e.altKey || !['ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown'].includes(e.key)) return;
      e.preventDefault();
      const previous = el.previousElementSibling;
      const next = el.nextElementSibling;
      const moveEarlier = e.key === 'ArrowLeft' || e.key === 'ArrowUp';
      if ((moveEarlier && !previous) || (!moveEarlier && !next)) return;
      if (moveEarlier) box.insertBefore(el, previous);
      else box.insertBefore(el, next.nextSibling);
      refreshPlatformOrderLabels(box);
      savePlatformOrder();
      el.focus();
    });
  });
  // Dropping on empty space inside the grid still commits the new order.
  if (!box.dataset.dropBound) {
    box.dataset.dropBound = '1';
    box.addEventListener('dragover', e => { if (e.target === box) e.preventDefault(); });
    box.addEventListener('drop', e => {
      if (e.target !== box) return;
      e.preventDefault();
      refreshPlatformOrderLabels(box);
      savePlatformOrder();
    });
  }
}

let platformOrderSaveSeq = 0;
async function savePlatformOrder() {
  const box = $('platformRouting');
  const codes = Array.from(box.querySelectorAll('.platform-item'))
    .map(el => el.dataset.code)
    .filter(Boolean);
  if (!codes.length) return;
  const seq = ++platformOrderSaveSeq;
  try {
    const data = await api('/api/platform/order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ order: codes }),
    });
    if (seq !== platformOrderSaveSeq) return;
    state.platformOrder = data.order || codes;
    if (data.state && data.state.platformRouting) state.platformRouting = data.state.platformRouting;
    toast('平台路由顺序已保存');
  }
  catch (err) {
    if (seq !== platformOrderSaveSeq) return;
    toast('保存平台顺序失败', true);
    renderSwitch();
  }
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
    blocked: '未启用音源，播放请求被 403 拦截',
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
    blocked: '未启用音源，请求被 403 拦截',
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
    const qualityLine = [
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
    if (item.outcome === 'blocked') noMatchText = '未启用音源，请求被 403 拦截';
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
        const http = [probe.status ? 'HTTP ' + probe.status : '', size, probe.type || ''].filter(Boolean).join(' · ');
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
  await loadState();
}

async function importUrls() {
  const raw = $('urlInput').value.split('\n').map(s => s.trim()).filter(Boolean);
  if (!raw.length) { toast('请先填写链接', true); return; }
  const btn = $('importUrlBtn'); btn.disabled = true; btn.textContent = '导入中…';
  try {
    const data = await api('/api/sources/import-url', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ urls: raw }) });
    renderImportResults(data.results || []);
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
let groupCount = 0;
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
  const sources = Array.isArray(plan.sources) && plan.sources.length
    ? plan.sources
    : [...new Set(results.map(item => item.source).filter(Boolean))];
  const platforms = Array.isArray(plan.platforms) && plan.platforms.length
    ? plan.platforms
    : [...new Set(results.map(item => item.platform).filter(Boolean))];
  if (!sources.length || !platforms.length) return;
  prepareGrid(sources, platforms);
  results.forEach(item => addResult(item));
  const done = data.done;
  if (done) {
    const degraded = Number(done.degraded) || 0;
    const skipped = Number(done.skipped) || 0;
    const usable = (Number(done.passed) || 0) + degraded;
    const summary = degraded
      ? `可用 ${usable} / 共 ${Number(done.total) || 0}（成功 ${Number(done.passed) || 0} · 降级 ${degraded}）`
      : `成功 ${Number(done.passed) || 0} / 共 ${Number(done.total) || 0}`;
    $('statusLine').textContent = `已恢复上次测试：${summary}${skipped ? ` · 跳过 ${skipped}` : ''} · 耗时 ${(Number(done.ms || 0) / 1000).toFixed(1)}s`;
    $('progressBar').style.width = '100%';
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
  sourceGroups.clear();
  groupCount = 0;
  latestTestResults.clear();
  $('resultBody').innerHTML = '<tr><td colspan="4" class="empty">暂无结果，点击“开始测试”。</td></tr>';
  $('progressBar').style.width = '0%';
  $('statusLine').textContent = '就绪。';
  updateTestToggles();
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
  $('mQuality').textContent = r.quality || '—';
  const st = $('mStatus');

  // Single-source results follow the LX-M checker: open the modal to inspect
  // the probe size, measured bitrate, detected format and validation reason.
  st.className = 'pill ' + (r.skipped ? 'warn' : (r.degraded ? 'warn' : (r.ok ? 'ok' : 'bad')));
  st.textContent = r.skipped ? '跳过' : (r.degraded ? '降级可用' : (r.ok ? '成功' : (/格式不符/.test(r.error || '') ? '格式不符' : (/音质不符/.test(r.error || '') ? '音质不符' : '失败'))));
  const failedLabel = /格式不符/.test(r.error || '') ? '格式不符' : (/音质不符/.test(r.error || '') ? '音质不符' : '不可用');
  const rows = [
    ['大小', r.size ? fmtSize(r.size) : '—'],
    ['实测码率', r.kbps ? `${r.kbps} kbps` : '未测得'],
    ['格式', r.format || '—'],
    ...(r.range ? [['码率区间', r.range]] : []),
    ['耗时', r.ms != null ? r.ms + ' ms' : '—'],
    ['HTTP 状态', r.status ? String(r.status) : '—'],
    ['判定', r.skipped ? '未测试（源未声明或搜索无匹配）' : (r.degraded ? '可播放，但格式/音质与声明不符' : (r.ok ? '音质匹配' : failedLabel)), !r.ok && !r.degraded && !r.skipped],
    ['说明', r.ok ? '音频可正常访问，码率与请求档位匹配' : (r.error || '取链失败'), !r.ok && !r.degraded && !r.skipped],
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
  groups.forEach(g => { g.openIdx = -1; });
  document.querySelectorAll('.qchip.open').forEach(el => el.classList.remove('open'));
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

function updatePass(g) {
  const tested = g.results.filter(item => !item.skipped);
  const skipped = g.results.filter(item => item.skipped).length;
  const total = tested.length;
  if (!total && skipped) {
    g.passCell.innerHTML = `<span class="pass none">跳过<span class="of">${skipped ? ' ' + skipped : ''}</span></span>`;
    refreshSourceHead(g.source);
    return;
  }
  const passed = tested.filter(item => item.ok).length;
  const degraded = tested.filter(item => item.degraded).length;
  const usable = passed + degraded;
  const cls = passed === total ? 'all' : (usable ? 'partial' : 'none');
  g.passCell.innerHTML = `<span class="pass ${cls}">${usable}<span class="of">/${total}</span>${degraded ? `<span class="degraded">降 ${degraded}</span>` : ''}</span>`;
  refreshSourceHead(g.source);
}

function openDetail(g, idx) {
  if (g.openIdx === idx) { closeModal(); return; }
  document.querySelectorAll('.qchip.open').forEach(el => el.classList.remove('open'));
  g.openIdx = idx;
  const target = g.chips.find(chip => Number(chip.dataset.idx) === idx);
  if (target) target.classList.add('open');
  openModal(g.results[idx]);
}

function platformNameOf(code) {
  const item = state.platforms.find(platform => platform.code === code);
  return item ? item.name : (code || '—');
}

// ---- 按音源折叠：一个音源只占一行摘要，默认收起明细 ----
const sourceGroups = new Map();

function sourceGroupOf(source) {
  let sg = sourceGroups.get(source);
  if (!sg) {
    sg = { source, head: null, total: null, platsWrap: null, plats: new Map(), rows: [], lastRow: null, open: false };
    sourceGroups.set(source, sg);
  }
  return sg;
}

function createSourceHead(source) {
  const sg = sourceGroupOf(source);
  if (sg.head) return sg;
  const tr = document.createElement('tr');
  tr.className = 'src-head';
  tr.dataset.source = source || '';
  tr.tabIndex = 0;
  tr.setAttribute('role', 'button');
  tr.setAttribute('aria-expanded', 'false');
  tr.setAttribute('aria-label', `展开 ${source || '音源'} 测试明细`);
  tr.innerHTML = '<td colspan="4" class="src-head-cell"><div class="src-head-inner">'
    + '<span class="src-toggle" aria-hidden="true">▸</span>'
    + `<span class="src-head-name">${esc(source || '')}</span>`
    + '<span class="src-head-total">—</span>'
    + '<span class="src-head-plats"></span>'
    + '</div></td>';
  $('resultBody').appendChild(tr);
  sg.head = tr;
  sg.total = tr.querySelector('.src-head-total');
  sg.platsWrap = tr.querySelector('.src-head-plats');
  tr.addEventListener('click', () => setSourceOpen(sg, !sg.open));
  tr.addEventListener('keydown', event => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    setSourceOpen(sg, !sg.open);
  });
  return sg;
}

function setSourceOpen(sg, open) {
  sg.open = Boolean(open);
  sg.rows.forEach(row => { row.hidden = !sg.open; });
  if (sg.head) {
    sg.head.classList.toggle('open', sg.open);
    sg.head.setAttribute('aria-expanded', sg.open ? 'true' : 'false');
    sg.head.setAttribute('aria-label', `${sg.open ? '收起' : '展开'} ${sg.source || '音源'} 测试明细`);
    const toggle = sg.head.querySelector('.src-toggle');
    if (toggle) toggle.classList.toggle('open', sg.open);
  }
  updateTestToggles();
}

// One summary line per source: usable / tested plus a badge per platform.
function refreshSourceHead(source) {
  const sg = sourceGroups.get(source);
  if (!sg || !sg.head) return;
  let usable = 0;
  let tested = 0;
  let degradedTotal = 0;
  let skippedTotal = 0;
  sg.plats.forEach(entry => {
    const group = entry.g;
    const done = group.results.filter(item => !item.skipped);
    const skipped = group.results.length - done.length;
    const passed = done.filter(item => item.ok).length;
    const degraded = done.filter(item => item.degraded).length;
    usable += passed + degraded;
    tested += done.length;
    degradedTotal += degraded;
    skippedTotal += skipped;
    let cls = '';
    if (done.length) cls = passed === done.length ? 'ok' : ((passed + degraded) ? 'partial' : 'none');
    entry.pill.className = 'src-plat' + (cls ? ' ' + cls : '');
    entry.pill.textContent = entry.name + ' '
      + (done.length ? `${passed + degraded}/${done.length}` : (skipped ? '跳过' : '—'))
      + (degraded ? ` 降${degraded}` : '');
  });
  sg.total.textContent = `可用 ${usable} / ${tested}`
    + (degradedTotal ? ` · 降级 ${degradedTotal}` : '')
    + (skippedTotal ? ` · 跳过 ${skippedTotal}` : '');
}

function updateTestToggles() {
  const values = [...sourceGroups.values()];
  const btn = $('toggleAllTests');
  const count = $('testResultCount');
  const table = $('resultTable');
  const anyOpen = values.some(sg => sg.open);
  if (table) table.classList.toggle('has-open', anyOpen);
  if (!values.length) {
    if (btn) { btn.textContent = '全部展开'; btn.disabled = true; }
    if (count) count.textContent = '';
    return;
  }
  if (btn) {
    btn.disabled = false;
    btn.textContent = values.some(sg => !sg.open) ? '全部展开' : '全部收起';
  }
  if (count) count.textContent = `${values.length} 个音源 · ${groupCount} 组平台 · 点音源行展开明细`;
}

const toggleAllTestsBtn = $('toggleAllTests');
if (toggleAllTestsBtn) {
  toggleAllTestsBtn.disabled = true;
  toggleAllTestsBtn.onclick = () => {
    const values = [...sourceGroups.values()];
    if (!values.length) return;
    const expand = values.some(sg => !sg.open);
    values.forEach(sg => setSourceOpen(sg, expand));
  };
}

function createGroup(source, platform, platformName) {
  if (groupCount === 0 && !sourceGroups.size) $('resultBody').innerHTML = '';
  const sg = createSourceHead(source);
  const key = (source || '') + '\u0000' + (platform || '');
  const tr = document.createElement('tr');
  tr.className = 'detail-row';
  tr.dataset.source = source || '';
  tr.dataset.platform = platform || '';
  tr.innerHTML = `<td class="mono src-cell" data-label="音源" title="${esc(source || '')}">${esc(source || '')}</td>`
    + `<td class="platform-cell" data-label="平台">${esc(platformName)}</td>`
    + `<td class="quality-cell" data-label="音质"><div class="qchips"></div></td>`
    + `<td class="num pass-cell" data-label="通过"></td>`;
  if (sg.lastRow) sg.lastRow.parentNode.insertBefore(tr, sg.lastRow.nextSibling);
  else sg.head.parentNode.insertBefore(tr, sg.head.nextSibling);
  sg.lastRow = tr;
  sg.rows.push(tr);
  tr.hidden = !sg.open;
  const pill = document.createElement('span');
  pill.className = 'src-plat';
  pill.textContent = platformName;
  sg.platsWrap.appendChild(pill);
  const g = { tr, chipsWrap: tr.querySelector('.qchips'), passCell: tr.querySelector('.pass-cell'), results: [], chips: [], openIdx: -1, source, platform };
  sg.plats.set(platform || '', { g, pill, name: platformName });
  g.chipsWrap.addEventListener('click', e => {
    const btn = e.target.closest('.qchip');
    if (!btn) return;
    const idx = Number(btn.dataset.idx);
    if (Number.isNaN(idx)) return;
    openDetail(g, idx);
  });
  groups.set(key, g);
  groupCount += 1;
  return g;
}

// Create one stable row per source × platform before any result arrives, so
// concurrency only changes when a value is filled, never where it is displayed.
function prepareGrid(sources, platforms) {
  groups.clear();
  sourceGroups.clear();
  groupCount = 0;
  $('resultBody').innerHTML = '';
  sources.forEach(source => {
    createSourceHead(source);
    platforms.forEach(code => createGroup(source, code, platformNameOf(code)));
  });
  if (!groupCount) {
    sourceGroups.clear();
    $('resultBody').innerHTML = '<tr><td colspan="4" class="empty">没有可测试的音源或平台。</td></tr>';
  }
  updateTestToggles();
}

function addResult(r) {
  const key = (r.source || '') + '\u0000' + (r.platform || '');
  let g = groups.get(key);
  if (!g) g = createGroup(r.source, r.platform, r.platformName || platformNameOf(r.platform));

  const idx = g.results.push(r) - 1;
  rememberTestResult(r);
  const chip = document.createElement('button');
  chip.type = 'button';
  const skipped = Boolean(r.skipped);
  chip.className = 'qchip ' + (skipped ? 'warn' : (r.degraded ? 'warn' : (r.ok ? 'ok' : 'bad')));
  chip.dataset.idx = String(idx);
  chip.dataset.quality = r.quality || '';
  const noMatch = skipped && /搜索/.test(r.error || '');
  const skipLabels = { circuit: '熔断', 'half-open': '半开', platform: '平台冷却', cell: '格子冷却' };
  const skipLabel = skipLabels[r.skipReason] || (noMatch ? '无匹配' : '不支持');
  const qualityLabel = skipped
    ? (r.quality ? r.quality + ' · ' : '') + skipLabel
    : (r.quality || (/搜索/.test(r.error || '') ? '无结果' : '加载失败'));
  // The small chips stay compact: quality only. Measured bitrate remains
  // available in the tooltip and the detail panel.
  chip.textContent = qualityLabel + (r.degraded ? ' ↓' : '');
  chip.title = [r.format, r.kbps ? `${r.kbps} kbps` : '', r.error].filter(Boolean).join(' · ');
  g.chips.push(chip);

  g.chips.sort((a, b) => {
    const qa = a.dataset.quality || '';
    const qb = b.dataset.quality || '';
    return qualityRank(qa) - qualityRank(qb) || qa.localeCompare(qb);
  });
  g.chipsWrap.innerHTML = '';
  g.chips.forEach(item => g.chipsWrap.appendChild(item));
  updatePass(g);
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
    skipCooling: $('testSkipCooling').checked ? 'true' : 'false',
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
    prepareGrid(p.sources, p.platforms);
    total = p.sources.length * p.platforms.length * (p.quality === 'all' ? (state.qualities.length || 4) : 1);
    $('statusLine').textContent = `计划：${p.sources.length} 个音源 × ${p.platforms.length} 个平台 · 并发 ${p.concurrency || 6}${p.skipCooling ? ' · 跳过生产冷却' : ' · 强制检查'}`;
  });
  stream.addEventListener('search', e => {
    if (!isCurrent()) return;
    const p = JSON.parse(e.data);
    const keyword = p.keyword || (p.platform === 'wy' ? $('testKeywordWy').value : $('testKeyword').value);
    $('statusLine').textContent = `搜索「${keyword}」→ ${p.platformName} ${p.found ? '✓' : '无结果'}`;
  });
  stream.addEventListener('result', e => {
    if (!isCurrent()) return;
    const r = JSON.parse(e.data);
    done++;
    addResult(r);
    if (total) { $('progressBar').style.width = Math.min(100, Math.round(done / total * 100)) + '%'; }
    $('statusLine').textContent = `已测 ${done} 项…`;
  });
  stream.addEventListener('done', e => {
    if (!isCurrent()) return;
    const s = JSON.parse(e.data);
    const degraded = s.degraded || 0;
    const skipped = s.skipped || 0;
    const usable = s.passed + degraded;
    const summary = degraded
      ? `可用 ${usable} / 共 ${s.total}（成功 ${s.passed} · 降级 ${degraded}）`
      : `成功 ${s.passed} / 共 ${s.total}`;
    $('progressBar').style.width = '100%';
    if (finish(`完成：${summary}${skipped ? ` · 跳过 ${skipped}` : ''} · 耗时 ${(s.ms / 1000).toFixed(1)}s`)) {
      loadState().catch(() => {});
    }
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
  { label: '取链路由', hint: '平台顺序、音质保底与熔断状态', run: () => switchTab('switch') },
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
  const btn = event.target.closest('button[data-ract="reset"]');
  if (!btn) return;
  const name = btn.getAttribute('data-name');
  if (!name || !confirm('清空「' + name + '」的所有冷却、失败与熔断记录？')) return;
  btn.disabled = true;
  try {
    await api('/api/cells/reset', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ source: name }) });
    toast('已重置冷却：' + name);
    await loadState();
  } catch (e) { toast(e.message, true); }
  finally { btn.disabled = false; }
});

function collectRoutingPolicy() {
  const quality = {
    floor: (document.querySelector('[data-rquality-floor]') || {}).value || '',
    preference: (document.querySelector('[data-rquality-pref]') || {}).value || 'follow',
  };
  const platforms = {};
  document.querySelectorAll('#routingPolicy [data-rplatform]').forEach(input => {
    platforms[input.getAttribute('data-rplatform')] = Boolean(input.checked);
  });
  if (!Object.values(platforms).some(Boolean)) throw new Error('至少需要启用一个平台');
  const preset = (document.querySelector('#routingPreset') || {}).value || 'balanced';
  return { preset, quality, platforms };
}

async function saveRoutingPolicy() {
  const btn = $('saveRoutingPolicy');
  if (btn) btn.disabled = true;
  try {
    const body = collectRoutingPolicy();
    const data = await api('/api/routing/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (data.state) state = data.state;
    renderSwitch();
    renderRoutingPolicy();
    toast('取链策略已保存，立即生效');
  }
  catch (e) { toast('保存失败：' + e.message, true); }
  finally { if (btn) btn.disabled = false; }
}

async function applyRoutingPreset() {
  const select = $('routingPreset');
  if (!select) return;
  const preset = select.value;
  if (preset === 'custom') { toast('请选择均衡、速度、音质或稳定中的一个预设'); return; }
  try {
    const data = await api('/api/routing/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ preset }),
    });
    if (data.state) state = data.state;
    renderSwitch();
    renderRoutingPolicy();
    toast('已应用预设：' + preset);
  }
  catch (e) { toast('应用预设失败：' + e.message, true); }
}

$('saveRoutingPolicy').onclick = saveRoutingPolicy;
$('routingPolicy').addEventListener('click', event => {
  if (event.target.closest('#applyRoutingPreset')) applyRoutingPreset();
});
$('exportRoutingPolicy').onclick = async () => {
  try {
    const data = await api('/api/routing/config/export');
    const text = JSON.stringify(data.config, null, 2);
    const blob = new Blob([text], { type: 'application/json' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = `routing-policy-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    toast('取链策略已导出');
  }
  catch (e) { toast('导出失败：' + e.message, true); }
};
$('importRoutingPolicy').onclick = () => $('routingImportFile').click();
$('routingImportFile').onchange = async event => {
  const file = event.target.files && event.target.files[0];
  event.target.value = '';
  if (!file) return;
  try {
    const config = JSON.parse(await file.text());
    const data = await api('/api/routing/config/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ config }),
    });
    if (data.state) state = data.state;
    renderSwitch();
    renderRoutingPolicy();
    toast('取链策略已导入，立即生效');
  }
  catch (e) { toast('导入失败：' + e.message, true); }
};
$('resetRoutingPolicy').onclick = async () => {
  if (!confirm('恢复默认取链策略？会清空预设、预算、冷却、平台开关、最低音质、无损请求偏好、源权重和黑名单，但不会删除音源文件。')) return;
  try {
    const data = await api('/api/routing/config/reset', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    if (data.state) state = data.state;
    renderSwitch();
    renderRoutingPolicy();
    toast('已恢复默认取链策略');
  }
  catch (e) { toast('恢复失败：' + e.message, true); }
};

loadState();
$('refreshRuntime').onclick = async () => {
  try { await loadState(); toast('运行时状态已刷新'); }
  catch (e) { toast('刷新失败：' + e.message, true); }
};
const initialView = location.hash.replace('#', '');
if (['manage', 'test', 'switch', 'logs'].includes(initialView)) switchTab(initialView);
else maybeAutoCheckUpdates();
