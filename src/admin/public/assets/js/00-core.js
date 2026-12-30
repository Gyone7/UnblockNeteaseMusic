// 管理台脚本 00：基础工具、主题、toast、api、音源列表与导入/体检动作。
const $ = id => document.getElementById(id);

// 弹窗遮罩“双击穿透”防护：刚打开 400ms 内的背景点击不触发关闭，
// 否则双击按钮（第一击打开弹窗、第二击落在遮罩上）会把弹窗立刻关掉（flow-a F1/F5）。
function markOverlayOpened(mask) { if (mask) mask.dataset.openedAt = String(Date.now()); }
function overlayOpenedRecently(mask) {
  const at = Number(mask && mask.dataset && mask.dataset.openedAt) || 0;
  return at > 0 && Date.now() - at < 400;
}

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
// 元素仍在文档内且不在任何 inert 子树里，否则 focus() 会静默失败。
const returnTargetAccessible = el => Boolean(el && el.isConnected && !el.closest('[inert]'));
const firstFocusableIn = root => {
  if (!root || typeof root.querySelectorAll !== 'function') return null;
  return focusableIn(root)[0] || null;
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
  if (returnTarget && returnTargetAccessible(returnTarget)) returnTarget.focus();
  else if (top && !top.contains(document.activeElement)) {
    const first = focusableIn(top)[0];
    if (first) first.focus();
  }
  else if (!top) {
    // 触发元素已被刷新重建或仍在 inert 子树时，回退到主内容区第一个可聚焦元素，
    // 避免键盘用户关闭弹层后焦点落到 body 丢失位置。
    const first = firstFocusableIn($('mainContent'));
    if (first && document.activeElement !== first) first.focus();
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
  const resolved = resolvedTheme(themePref);
  document.documentElement.setAttribute('data-theme', resolved);
  document.documentElement.setAttribute('data-theme-pref', themePref);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', resolved === 'dark' ? '#111315' : '#f1f0eb');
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

// D-15 统一空态 / 错误态：主文案 + 次文案；错误态带「重试」。
const retryHandlers = new WeakMap();
function emptyStateHtml(title, desc, actionHtml) {
  return `<div class="state-empty"><div class="state-empty-title">${esc(title)}</div>${desc ? `<div class="state-empty-desc">${esc(desc)}</div>` : ''}${actionHtml || ''}</div>`;
}
function errorStateHtml(message) {
  return `<div class="state-error"><div class="state-error-title">暂时没能加载内容</div><div class="state-error-desc">${esc(message || '网络或服务暂时不可用，请稍后重试。')}</div><button type="button" class="btn ghost small" data-retry>重试</button></div>`;
}
function mountErrorState(container, message, retryFn) {
  if (!container) return;
  container.innerHTML = errorStateHtml(message);
  const btn = container.querySelector('[data-retry]');
  if (btn && typeof retryFn === 'function') retryHandlers.set(btn, retryFn);
}
document.addEventListener('click', event => {
  const btn = event.target.closest('[data-retry]');
  if (!btn) return;
  const fn = retryHandlers.get(btn);
  if (typeof fn === 'function') fn();
});
const pad2 = n => String(n).padStart(2, '0');
const logClock = ms => { if (!ms) return '—'; const d = new Date(ms); return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`; };
const logDay = ms => { if (!ms) return ''; const d = new Date(ms); return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; };
// 统一时间规则：当天只显示 HH:mm:ss，跨天显示 MM-DD HH:mm；列表与日志同一口径。
const fmtTime = ms => {
  if (!ms) return '—';
  const d = new Date(ms);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  return sameDay ? logClock(ms) : `${logDay(ms)} ${logClock(ms).slice(0, 5)}`;
};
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
  if (item.fallback) return '本地兜底回包';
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
let sourcePickAnchor = null;
let sourcePickDrag = null;
let sourcePickSuppressClick = false;
let sourcePickGesturesBound = false;
let sourceQuery = '';
let sourceFilter = 'all';
let sourceSort = 'recent';
try {
  const savedSort = localStorage.getItem('unm-source-sort');
  if (['recent', 'name', 'health'].includes(savedSort)) sourceSort = savedSort;
} catch (e) {}
let showDisabled = false;
let drawerSourceName = null;
let drawerSignature = null;
let lastImportResults = [];
let importFileRegistry = new Map();
let lastSourceState = null;
function updatePickHint() {
  const el = $('srcPickHint');
  if (el) el.textContent = `已选 ${pickedSources.size} 个音源`;
  const bar = $('srcBulkBar');
  if (bar) bar.hidden = pickedSources.size === 0;
  const view = $('view-manage');
  if (view) view.classList.toggle('has-bulkbar', pickedSources.size > 0);
  const boxes = Array.from(document.querySelectorAll('#sourceList input[data-pick]'));
  const allPicked = boxes.length > 0 && pickedSources.size >= boxes.length;
  const selectAll = $('srcSelectAll');
  if (selectAll) {
    selectAll.checked = allPicked;
    selectAll.indeterminate = pickedSources.size > 0 && !allPicked;
  }
  const pickAll = $('srcPickAll');
  if (pickAll) pickAll.textContent = allPicked ? '取消全选' : '全选当前';
}
// 搜索/筛选后不再保留筛选外的勾选，避免“看不见的音源”被批量删除或停用。
function clearPickedSources() {
  sourcePickAnchor = null;
  if (!pickedSources.size) return;
  pickedSources.clear();
  document.querySelectorAll('#sourceList input[data-pick]').forEach(box => { box.checked = false; });
  updatePickHint();
}
function sourcePickBoxes() {
  return Array.from(document.querySelectorAll('#sourceList input[data-pick]'));
}
function sourcePickBox(name) {
  return sourcePickBoxes().find(box => box.getAttribute('data-pick') === name) || null;
}
function setSourcePicked(name, checked) {
  if (!name) return;
  if (checked) pickedSources.add(name);
  else pickedSources.delete(name);
  const box = sourcePickBox(name);
  if (box) box.checked = checked;
}
function syncSourcePickBoxes() {
  sourcePickBoxes().forEach(box => {
    box.checked = pickedSources.has(box.getAttribute('data-pick'));
  });
}
function pickSourceRange(fromName, toName, checked) {
  const boxes = sourcePickBoxes();
  const fromIndex = boxes.findIndex(box => box.getAttribute('data-pick') === fromName);
  const toIndex = boxes.findIndex(box => box.getAttribute('data-pick') === toName);
  if (fromIndex < 0 || toIndex < 0) {
    setSourcePicked(toName, checked);
    updatePickHint();
    return false;
  }
  const start = Math.min(fromIndex, toIndex);
  const end = Math.max(fromIndex, toIndex);
  for (let index = start; index <= end; index += 1) {
    const name = boxes[index].getAttribute('data-pick');
    if (checked) pickedSources.add(name);
    else pickedSources.delete(name);
    boxes[index].checked = checked;
  }
  updatePickHint();
  return true;
}
function onSourcePickPointerMove(event) {
  if (!sourcePickDrag || event.pointerId !== sourcePickDrag.pointerId) return;
  if (!sourcePickDrag.moved) {
    const distance = Math.hypot(event.clientX - sourcePickDrag.startX, event.clientY - sourcePickDrag.startY);
    if (distance < 4) return;
    sourcePickDrag.moved = true;
    document.body.classList.add('source-pick-dragging');
    try { window.getSelection().removeAllRanges(); } catch (e) {}
    setSourcePicked(sourcePickDrag.startName, sourcePickDrag.paintChecked);
    sourcePickDrag.lastApplied = sourcePickDrag.startName;
    updatePickHint();
  }
  event.preventDefault();
  const target = document.elementFromPoint(event.clientX, event.clientY);
  const row = target && target.closest ? target.closest('#sourceList .source-row') : null;
  if (!row) return;
  const box = row.querySelector('input[data-pick]');
  if (!box) return;
  const name = box.getAttribute('data-pick');
  if (name === sourcePickDrag.lastApplied) return;
  sourcePickDrag.lastApplied = name;
  setSourcePicked(name, sourcePickDrag.paintChecked);
  updatePickHint();
}
function finishSourcePickDrag(event) {
  if (!sourcePickDrag || (event && event.pointerId !== sourcePickDrag.pointerId)) return;
  const drag = sourcePickDrag;
  sourcePickDrag = null;
  window.removeEventListener('pointermove', onSourcePickPointerMove, true);
  window.removeEventListener('pointerup', finishSourcePickDrag, true);
  window.removeEventListener('pointercancel', finishSourcePickDrag, true);
  document.body.classList.remove('source-pick-dragging');
  if (!drag.moved) return;
  sourcePickSuppressClick = true;
  if (drag.lastApplied) sourcePickAnchor = drag.lastApplied;
  syncSourcePickBoxes();
  updatePickHint();
  setTimeout(() => {
    sourcePickSuppressClick = false;
    syncSourcePickBoxes();
  }, 0);
}
function bindSourcePickGestures(wrap) {
  if (sourcePickGesturesBound) return;
  sourcePickGesturesBound = true;
  wrap.addEventListener('click', event => {
    if (sourcePickSuppressClick) {
      event.preventDefault();
      event.stopPropagation();
      syncSourcePickBoxes();
      setTimeout(syncSourcePickBoxes, 0);
      return;
    }
    const box = event.target.closest ? event.target.closest('input[data-pick]') : null;
    if (box) {
      const name = box.getAttribute('data-pick');
      const checked = box.checked;
      if (event.shiftKey && sourcePickAnchor && sourcePickAnchor !== name) {
        // Shift 连选以原勾选点为锚点；点击项的新状态决定整段选中还是取消。
        event.preventDefault();
        pickSourceRange(sourcePickAnchor, name, checked);
        syncSourcePickBoxes();
        setTimeout(syncSourcePickBoxes, 0);
        return;
      }
      if (checked) pickedSources.add(name);
      else pickedSources.delete(name);
      if (!event.shiftKey || !sourcePickAnchor) sourcePickAnchor = name;
      updatePickHint();
      return;
    }
    if (!(event.shiftKey || event.ctrlKey || event.metaKey)) return;
    if (event.target.closest && event.target.closest('button, a, select, textarea, label')) return;
    const row = event.target.closest ? event.target.closest('.source-row') : null;
    if (!row) return;
    const rowBox = row.querySelector('input[data-pick]');
    if (!rowBox) return;
    const name = rowBox.getAttribute('data-pick');
    const nextChecked = !rowBox.checked;
    event.preventDefault();
    if (event.shiftKey && sourcePickAnchor) {
      pickSourceRange(sourcePickAnchor, name, nextChecked);
    }
    else {
      setSourcePicked(name, nextChecked);
      sourcePickAnchor = name;
      updatePickHint();
    }
  });
  wrap.addEventListener('pointerdown', event => {
    if (event.pointerType === 'touch' || event.button !== 0) return;
    const target = event.target;
    if (target.closest && target.closest('button, a, select, textarea, label')) return;
    const row = target.closest ? target.closest('.source-row') : null;
    if (!row) return;
    const box = row.querySelector('input[data-pick]');
    if (!box) return;
    const fromCheckbox = target === box || Boolean(target.closest && target.closest('input[data-pick]'));
    sourcePickDrag = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startName: box.getAttribute('data-pick'),
      lastApplied: null,
      paintChecked: !box.checked,
      moved: false,
      fromCheckbox,
    };
    if (!fromCheckbox) event.preventDefault();
    window.addEventListener('pointermove', onSourcePickPointerMove, true);
    window.addEventListener('pointerup', finishSourcePickDrag, true);
    window.addEventListener('pointercancel', finishSourcePickDrag, true);
  });
}
let sourceUpdates = {};
let updatePrompted = new Set();
// Latest test results indexed by source/platform/quality. Used by the source
// cards so their capability list can show the last outcome in place.
const latestTestResults = new Map();
const testResultKey = (source, platform, quality) => `${source || ''}\u0000${platform || ''}\u0000${quality || ''}`;
function rememberTestResult(r) {
  if (!r || !r.source || !r.platform || !r.quality) return;
  const mapped = Object.assign({}, r, { quality: clientColumnQuality(r.quality) });
  latestTestResults.set(testResultKey(mapped.source, mapped.platform, mapped.quality), mapped);
  if (mapped.sourceFile && mapped.sourceFile !== mapped.source)
    latestTestResults.set(testResultKey(mapped.sourceFile, mapped.platform, mapped.quality), mapped);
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

// 提示消息改为队列：连续操作（批量导入、批量删除、自动隔离）不会互相顶掉。
// 错误停留 8 秒并带关闭按钮，成功 3.2 秒；最多同时显示 4 条。
function toast(msg, isErr) {
  const stack = $('toastStack');
  if (!stack) return;
  const item = document.createElement('div');
  item.className = 'toast show' + (isErr ? ' err' : '');
  item.setAttribute('role', isErr ? 'alert' : 'status');
  item.setAttribute('aria-live', isErr ? 'assertive' : 'polite');
  const text = document.createElement('span');
  text.className = 'toast-text';
  text.textContent = String(msg == null ? '' : msg);
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'toast-close';
  close.setAttribute('aria-label', '关闭提示');
  close.textContent = '×';
  let removed = false;
  const remove = () => {
    if (removed) return;
    removed = true;
    clearTimeout(timer);
    item.classList.remove('show');
    item.classList.add('hide');
    setTimeout(() => item.remove(), 180);
  };
  close.addEventListener('click', remove);
  item.appendChild(text);
  item.appendChild(close);
  stack.appendChild(item);
  while (stack.children.length > 4) stack.firstElementChild.remove();
  const timer = setTimeout(remove, isErr ? 8000 : 3200);
}

// ---- 统一确认 / 输入弹窗（替代原生 confirm/prompt） ----
// 原生弹窗无法展示影响范围、不能统一样式，移动端也很难按。这里复用页面里的
// modal-mask，键盘焦点交给已有的 layerObserver 处理。
let appDialogResolve = null;
function clearAppDialogError() {
  const input = $('appDialogInput');
  const error = $('appDialogError');
  if (error) { error.textContent = ''; error.hidden = true; }
  if (input) {
    input.removeAttribute('aria-invalid');
    input.removeAttribute('aria-describedby');
  }
}
function showAppDialogError(message) {
  const input = $('appDialogInput');
  const error = $('appDialogError');
  if (error) { error.textContent = message; error.hidden = false; }
  if (input) {
    input.setAttribute('aria-invalid', 'true');
    input.setAttribute('aria-describedby', 'appDialogError');
  }
}
function closeAppDialog(value) {
  const mask = $('appDialogMask');
  const resolve = appDialogResolve;
  appDialogResolve = null;
  if (mask) mask.hidden = true;
  clearAppDialogError();
  if (resolve) resolve(value);
}
function openAppDialog(options) {
  const opts = options || {};
  const mask = $('appDialogMask');
  if (!mask) return Promise.resolve(opts.input ? null : false);
  // 同一时间只允许一个确认框：旧的按“取消”处理，避免 Promise 永远悬着。
  if (appDialogResolve) closeAppDialog(opts.input ? null : false);
  return new Promise(resolve => {
    appDialogResolve = resolve;
    $('appDialogTitle').textContent = opts.title || '确认';
    $('appDialogText').textContent = [opts.message || '', opts.detail || ''].filter(Boolean).join('\n');
    const input = $('appDialogInput');
    input.hidden = !opts.input;
    input.value = opts.input ? (opts.value == null ? '' : String(opts.value)) : '';
    clearAppDialogError();
    const ok = $('appDialogOk');
    ok.textContent = opts.okText || '确定';
    ok.classList.toggle('danger', Boolean(opts.danger));
    $('appDialogCancel').textContent = opts.cancelText || '取消';
    mask.hidden = false;
    if (typeof markOverlayOpened === 'function') markOverlayOpened(mask);
    requestAnimationFrame(() => {
      if (opts.input) { input.focus(); input.select(); }
      else ok.focus();
    });
  });
}
function confirmDialog(message, options) {
  return openAppDialog(Object.assign({}, options, {
    title: (options && options.title) || '确认',
    message,
    detail: options && options.message,
    input: false
  })).then(value => value === true);
}
function promptDialog(message, value, options) {
  return openAppDialog(Object.assign({}, options, { message, input: true, value })).then(result => result == null ? null : String(result));
}
if ($('appDialogOk')) {
  const dialogInput = $('appDialogInput');
  if (dialogInput) {
    dialogInput.addEventListener('input', () => {
      if (dialogInput.value.trim()) clearAppDialogError();
    });
  }
  $('appDialogOk').addEventListener('click', () => {
    const input = $('appDialogInput');
    if (!input.hidden) {
      const value = input.value.trim();
      if (!value) {
        showAppDialogError('内容不能为空');
        input.focus();
        return;
      }
      closeAppDialog(value);
      return;
    }
    closeAppDialog(true);
  });
  $('appDialogCancel').addEventListener('click', () => closeAppDialog(null));
  $('appDialogClose').addEventListener('click', () => closeAppDialog(null));
  $('appDialogMask').addEventListener('click', event => {
    if (event.target !== $('appDialogMask')) return;
    if (typeof overlayOpenedRecently === 'function' && overlayOpenedRecently($('appDialogMask'))) return;
    closeAppDialog(null);
  });
  document.addEventListener('keydown', event => {
    const mask = $('appDialogMask');
    if (!mask || mask.hidden) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      // 阻止事件继续交给全局 Esc 处理，避免连底层抽屉/弹窗一起关掉。
      event.stopImmediatePropagation();
      closeAppDialog(null);
    }
    else if (event.key === 'Enter' && !$('appDialogInput').hidden) {
      event.preventDefault();
      $('appDialogOk').click();
    }
  });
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
let idleRefreshTimer = null;
let lastIdleSyncAt = 0;
const autoNotified = new Set();

// 流水线在跑时每 2 秒刷新一次；队列清空后自动停，不会无休止轮询。
// 流水线空闲时另挂一个 30 秒低频同步：后台探测/别的页面可能改变列尾与计数，
// 页面不可见时暂停；回到前台、从后台切回或切到取链顺序页时先对齐一次。
const ACTIVE_REFRESH_MS = 2000;
const IDLE_REFRESH_MS = 30000;
const IDLE_SYNC_DEBOUNCE_MS = 3000;

function pipelineActive() {
  const auto = state && state.auto;
  return Boolean(auto && (auto.running || (auto.pending || []).length));
}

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
  if (job.phase === 'health-queued') return '能力已解析，等待自动体检';
  if (job.phase === 'testing') return '正在自动体检';
  if (job.phase === 'warning') return '体检未通过，等待复测';
  if (job.phase === 'quarantined') return '已自动隔离';
  if (job.phase === 'error') return '自动处理失败';
  return '';
}

// 流水线在跑时每 2 秒刷新一次；队列清空后自动停，不会无休止轮询。
// 首轮体检失败会有一个 retryAt，到点前不再高频轮询，只挂一个一次性刷新。
function scheduleAutoRefresh() {
  const active = pipelineActive();
  if (active && !autoRefreshTimer) {
    autoRefreshTimer = setInterval(() => { loadState().catch(() => {}); }, ACTIVE_REFRESH_MS);
  }
  if (!active && autoRefreshTimer) {
    clearInterval(autoRefreshTimer);
    autoRefreshTimer = null;
  }
  if (autoRetryTimer) { clearTimeout(autoRetryTimer); autoRetryTimer = null; }
  if (!active && state && state.auto && state.auto.nextRetryAt) {
    const delay = Math.max(1000, Math.min(10 * 60 * 1000, Number(state.auto.nextRetryAt) - Date.now() + 1000));
    autoRetryTimer = setTimeout(() => { autoRetryTimer = null; loadState().catch(() => {}); }, delay);
  }
  scheduleIdleRefresh();
}

// 空闲低频同步：只在页面可见、流水线未跑时挂定时器；不可见时先停掉，避免后台空轮询。
function scheduleIdleRefresh() {
  if (idleRefreshTimer) { clearInterval(idleRefreshTimer); idleRefreshTimer = null; }
  if (pipelineActive()) return;
  if (typeof document !== 'undefined' && document.hidden) return;
  idleRefreshTimer = setInterval(() => {
    if (document.hidden || pipelineActive()) return;
    loadState().catch(() => {});
  }, IDLE_REFRESH_MS);
}

// 回到前台 / 可见性恢复时立刻对齐一次；3 秒防抖避免 focus 与 visibilitychange
// 同时触发重复请求。渲染沿用 loadState 里的 setHtmlIfChanged，值不变不刷 DOM。
function syncOnForeground() {
  if (typeof document !== 'undefined' && document.hidden) return;
  const now = Date.now();
  if (now - lastIdleSyncAt < IDLE_SYNC_DEBOUNCE_MS) return;
  lastIdleSyncAt = now;
  scheduleIdleRefresh();
  loadState().catch(() => {});
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      if (idleRefreshTimer) { clearInterval(idleRefreshTimer); idleRefreshTimer = null; }
      return;
    }
    syncOnForeground();
  });
  if (typeof window !== 'undefined') window.addEventListener('focus', syncOnForeground);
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
    const testSourcesDirty = testSourcesChanged(previousSourceState, nextSourceState);
    if (!testSourcesDirty) await loadTestResults();
    if (state.sources.length) renderSources();
    // 删除、重命名或更新已有音源后，测试页的来源下拉框和结果表也必须跟着变，
    // 不能继续显示已经不存在的文件名。正在跑的测试会先停止，避免旧任务回写；
    // 刷新用 force 重载，等新结果到齐一次性重建表格并保留之前的滚动位置。
    if (testSourcesDirty) {
      testResultsLoaded = false;
      await loadTestResults({ force: true });
      renderSources();
    }
    if (drawerSourceName) {
      if (state.sources.some(source => source.name === drawerSourceName)) openSourceDetail(drawerSourceName);
      else closeSourceDrawer();
    }
  }
  catch (e) {
    if (seq === stateLoadSeq && sourceList) mountErrorState(sourceList, e.message, () => loadState());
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
  if (item.status === 'official-alert') {
    return item.updateKind === 'page'
      ? '<span class="badge warn">脚本提示更新页</span>'
      : '<span class="badge warn">脚本提示更新</span>';
  }
  if (item.updateKind === 'page') return '<span class="badge warn">更新页</span>';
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
    const unsupported = item.supportsMusicUrl === false;
    const label = code === 'local' ? '本地 local（不支持）' : `${platformNameOf(code)}${unsupported ? '（不支持取链）' : ''}`;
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
    const rowTitle = unsupported ? `${label}（脚本声明了动作列表但没有 musicUrl，路由会跳过）` : label;
    return `<div class="cap-row${code === 'local' || unsupported ? ' local' : ''}" title="${esc(rowTitle)}"><span class="cap-name">${esc(label)}</span><span class="cap-qualitys">${qualityHtml}</span></div>`;
  });
  const alert = (cap.updateAlerts || []).length ? '<div class="meta"><span class="badge warn">脚本提示更新</span></div>' : '';
  return `<div class="src-caps">${rows.join('')}</div>${alert}`;
}

function declaredPlatformCount(s) {
  const platforms = s && s.capabilities && s.capabilities.platforms;
  if (!platforms) return 0;
  return Object.keys(platforms).filter(code => code !== 'local').length;
}

function healthCoverage(s, h) {
  const declared = Number(h && h.declared) || declaredPlatformCount(s);
  const total = Number(h && h.total) || 0;
  const skipped = Number(h && h.skipped) || 0;
  const partial = Boolean(declared && total < declared);
  return { declared, total, skipped, partial, text: declared ? `${total}/${declared}` : null };
}

function sourceIsAttention(item) {
  if (item.runtime && item.runtime.available === false) return true;
  const h = item.health;
  return Boolean(h && h.total > 0 && h.passed === 0 && h.degraded === 0);
}
function sourceIsFailedHealth(item) {
  const h = item.health;
  return Boolean(h && h.total > 0 && h.passed === 0 && h.degraded === 0);
}

function renderSourceSummary() {
  const banPayload = state.qualityBans || {};
  const failedCells = new Set(
    (banPayload.cells || []).map(item => `${item.quality}|${item.source}|${item.platform}`)
  );
  for (const item of (banPayload.pairs || [])) {
    if (item.consecutiveFailures > 0) failedCells.add(`${item.quality}|${item.source}|${item.platform}`);
  }
  const sources = state.sources || [];
  const total = sources.length;
  const tested = sources.filter(item => item.health && item.health.total > 0).length;
  const available = sources.filter(item => !item.runtime || item.runtime.available !== false).length;
  const attention = sources.filter(sourceIsAttention);
  const failedHealth = sources.filter(sourceIsFailedHealth);
  const attentionAllFailed = attention.length > 0 && attention.every(item => sourceIsFailedHealth(item));
  const disabled = (state.disabled || []).length;
  const lastHealthAt = sources.reduce((max, item) => Math.max(max, Number(item.health && item.health.at) || 0), 0);

  const setNote = (id, text) => { const el = $(id); if (el) el.textContent = text || ''; };
  $('statAvailable').textContent = `${available}/${total}`;
  $('statTested').textContent = String(tested);
  $('statCooling').textContent = String(failedCells.size);
  $('statDisabled').textContent = String(disabled);

  setNote('statAvailableNote', attention.length ? `待关注 ${attention.length}` : '');
  setNote('statTestedNote', total > tested ? `未测试 ${total - tested}` : '');
  // 停用区可能保留了不在当前列表里的历史文件，此时 disabled > total，
  // “停用 m / 总数”会变成不可能的比例（如 33 / 31），改用条数表达。
  const disabledNote = disabled > total ? `停用 ${disabled} 条` : (total ? `停用 ${disabled} / ${total}` : '');
  setNote('statDisabledNote', disabledNote);

  $('statAvailable').parentElement.classList.toggle('is-attention', attention.length > 0);
  $('statAvailable').parentElement.classList.toggle('is-danger', attentionAllFailed);
  $('statTested').parentElement.classList.toggle('is-attention', tested < total);
  $('statCooling').parentElement.classList.toggle('is-attention', failedCells.size > 0);
  $('statCooling').title = failedCells.size
    ? `${failedCells.size} 个单元格失败过，已排到各自音质列的最后；下次请求先试同列其他单元格（不是封禁）`
    : '没有单元格失败记录，所有列都按“音源 → 平台”原序取链';

  const overview = $('healthOverview');
  if (overview) {
    const parts = [
      `可用 ${available}/${total}`,
      attention.length ? `待关注 ${attention.length}` : '',
      disabled > total ? `停用记录 ${disabled} 条` : `已停用 ${disabled}`,
      lastHealthAt ? `最近体检 ${fmtTime(lastHealthAt)}` : '',
    ].filter(Boolean);
    overview.classList.toggle('has-attention', attention.length > 0);
    overview.innerHTML = `<span class="overview-dot" aria-hidden="true"></span>${esc(parts.join(' · '))}`;
  }
}

function sourceCapabilitySummary(s) {
  const cap = s.capabilities;
  if (!cap) {
    const job = autoJobOf(s.name);
    if (job && (job.phase === 'queued' || job.phase === 'inspecting')) {
      return '<strong>解析中…</strong><small>导入后自动读取平台与音质</small>';
    }
    if (job && job.phase === 'testing') {
      return '<strong>解析完成 · 体检中…</strong><small>正在自动验证链接可用性</small>';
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
  const playable = platforms.filter(code => cap.platforms[code]?.supportsMusicUrl !== false);
  if (!playable.length) return '<strong>未声明可取链平台</strong><small>脚本动作列表里没有 musicUrl</small>';
  const qualities = new Set();
  playable.forEach(code => (cap.platforms[code]?.qualitys || []).forEach(quality => qualities.add(quality)));
  const labels = [...qualities]
    .sort((a, b) => qualityRank(a) - qualityRank(b))
    .map(quality => qualityMeta().label[quality] || quality);
  const chips = playable.map(code => {
    const short = typeof platformShortNameOf === 'function' ? platformShortNameOf(code) : code;
    return `<span class="plat-chip">${esc(short)}</span>`;
  }).join('');
  return `<strong>${playable.length} 个平台</strong><span class="plat-chips">${chips}</span><small>${esc(labels.slice(-4).join(' · ') || '未声明音质')}</small>`;
}

function sourceTestSummary(s) {
  const job = autoJobOf(s.name);
  if (job && ['queued', 'inspecting', 'health-queued'].includes(job.phase)) {
    return { key: 'pending', label: '待检测', cls: 'mute', detail: '', extra: autoJobPhaseText(job), title: autoJobPhaseText(job) };
  }
  if (job && job.phase === 'testing') {
    return { key: 'testing', label: '测试中', cls: 'info', detail: '', extra: '自动验证代表档位', title: '正在自动验证代表档位' };
  }
  if (job && job.phase === 'warning') {
    const timeout = /超时/.test(String(job.note || ''));
    const extra = timeout ? '体检超时，稍后自动复测' : '首轮未通过，稍后自动复测';
    return { key: 'warning', label: '待复测', cls: 'warn', detail: '', extra, title: job.note || extra };
  }
  const h = s.health;
  if (!h || !(Number(h.total) > 0)) {
    return { key: 'untested', label: '未测试', cls: 'mute', detail: '', extra: '参与路由，按默认评分调度', title: '尚无最近一次测试结果' };
  }
  const total = Number(h.total) || 0;
  const passed = Number(h.passed) || 0;
  const degraded = Number(h.degraded) || 0;
  const usable = passed + degraded;
  const coverage = healthCoverage(s, h);
  const extra = [
    (h.mode === 'quick' || coverage.partial) ? '抽测' : '',
    coverage.partial ? `覆盖 ${coverage.text} 个平台` : '',
    degraded ? `含降级 ${degraded}` : '',
    h.at ? fmtTime(h.at) : '',
  ].filter(Boolean).join(' · ');
  if (usable === 0) return { key: 'failed', label: '失败', cls: 'bad', detail: `0/${total} 可用`, extra, title: '最近一次测试失败' };
  if (passed === 0) return { key: 'degraded', label: '降级', cls: 'warn', detail: `${usable}/${total} 可用`, extra, title: '最近一次测试降级可用' };
  return { key: 'passed', label: '通过', cls: 'ok', detail: `${usable}/${total} 可用`, extra, title: '最近一次测试通过' };
}

function sourceHealthSummary(s) {
  const summary = sourceTestSummary(s);
  const strong = `<strong><span class="test-state ${summary.cls}" data-test-summary="${summary.key}" title="${esc(summary.title || '')}">${summary.label}</span>${esc(summary.detail || '')}</strong>`;
  return summary.extra ? `${strong}<small>${esc(summary.extra)}</small>` : strong;
}

function compareSourceName(a, b) {
  const left = String(a || '');
  const right = String(b || '');
  try {
    return left.localeCompare(right, 'zh-Hans-CN', { numeric: true, sensitivity: 'base' }) || left.localeCompare(right);
  } catch (e) {
    return left.localeCompare(right);
  }
}

function sourceHealthRate(source) {
  const h = source && source.health;
  if (!h || !Number(h.total)) return -1;
  return (Number(h.passed) || 0) + (Number(h.degraded) || 0) * 0.75;
}

function sortSourceList(list) {
  const rows = list.slice();
  if (sourceSort === 'name') {
    return rows.sort((a, b) => compareSourceName(a.displayName || a.name, b.displayName || b.name));
  }
  if (sourceSort === 'health') {
    // 这是用户显式选择的排序，才允许体检结果改变位置；同分时仍按名称
    // 固定，避免同一轮多条测试结果反复交换。
    return rows.sort((a, b) => sourceHealthRate(b) - sourceHealthRate(a)
      || compareSourceName(a.displayName || a.name, b.displayName || b.name));
  }
  // 默认“最近导入”：文件修改时间不会因体检/取链而改变，排序稳定。
  return rows.sort((a, b) => (Number(b.mtime) || 0) - (Number(a.mtime) || 0)
    || compareSourceName(a.displayName || a.name, b.displayName || b.name));
}

function filteredSources() {
  const query = sourceQuery.trim().toLowerCase();
  const list = state.sources.filter(source => {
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
  return sortSourceList(list);
}

function sourceBadges(s) {
  const badges = [];
  const job = autoJobOf(s.name);
  if (job && job.phase === 'warning') {
    badges.push(`<span class="badge warn" title="${esc(job.note || '体检未完成，稍后自动复测')}">待复测</span>`);
  }
  const update = sourceUpdateBadge(s);
  if (update) badges.push(update);
  return badges.join(' ');
}

function sourceRowHtml(source) {
  const displayName = source.displayName || source.name;
  return `<div class="source-row" role="listitem" tabindex="0" data-source="${esc(source.name)}" aria-label="${esc(displayName)}">
    <div class="source-identity">
      <input type="checkbox" data-pick="${esc(source.name)}" aria-label="选择 ${esc(displayName)}"${pickedSources.has(source.name) ? ' checked' : ''} />
      <div class="source-main">
        <button class="source-name-btn" type="button" data-act="details" data-name="${esc(source.name)}" title="${esc(displayName)}"><span class="source-name">${esc(displayName)}</span></button>
        <span class="source-file" title="${esc(source.name)}">${esc(source.name)}</span>
        <span class="source-badges">${sourceBadges(source)}</span>
      </div>
    </div>
    <div class="source-capability">${sourceCapabilitySummary(source)}</div>
    <div class="source-health">${sourceHealthSummary(source)}</div>
    <div class="source-actions">
      <button class="btn ghost small source-test-btn" type="button" data-act="test" data-name="${esc(source.name)}" title="立即测试这个音源">测试</button>
      <button class="icon-btn source-more-btn" type="button" data-menu="source" data-name="${esc(source.name)}" aria-haspopup="menu" aria-expanded="false" aria-label="更多操作：${esc(displayName)}" title="更多操作">⋯</button>
    </div>
  </div>`;
}

function patchSourceRow(row, source) {
  if (!row) return;
  const badges = row.querySelector('.source-badges');
  const capability = row.querySelector('.source-capability');
  const health = row.querySelector('.source-health');
  if (badges) badges.innerHTML = sourceBadges(source);
  if (capability) capability.innerHTML = sourceCapabilitySummary(source);
  if (health) health.innerHTML = sourceHealthSummary(source);
}

// 单行次要操作统一收进全局浮层菜单（卡片 overflow:hidden，菜单不能挂在行内）。
let rowMenuSource = null;
let rowMenuTrigger = null;

function closeRowMenu(restoreFocus) {
  const menu = $('rowMenu');
  if (menu && !menu.hidden) menu.hidden = true;
  if (rowMenuTrigger) rowMenuTrigger.setAttribute('aria-expanded', 'false');
  if (restoreFocus && rowMenuTrigger && rowMenuTrigger.isConnected) rowMenuTrigger.focus();
  rowMenuSource = null;
  rowMenuTrigger = null;
}

function sourceRowMenuItems(source) {
  return [
    { act: 'details', label: '打开详情', hint: 'Enter' },
    { act: 'test', label: '测试音源' },
    { act: 'rename', label: '重命名' },
    { act: 'copy-name', label: '复制文件名' },
    { act: 'check-update', label: '检查更新' },
    { act: 'reset-weak', label: '重置弱源跳过' },
    { act: 'disable', label: '停用' },
    { act: 'delete', label: '删除', danger: true },
  ];
}

function openRowMenu(trigger, name) {
  const source = state.sources.find(item => item.name === name);
  const menu = $('rowMenu');
  if (!source || !menu) return;
  if (rowMenuTrigger === trigger && !menu.hidden) { closeRowMenu(); return; }
  closeRowMenu();
  rowMenuSource = name;
  rowMenuTrigger = trigger;
  menu.innerHTML = sourceRowMenuItems(source).map(item =>
    `<button type="button" role="menuitem" class="row-menu-item${item.danger ? ' danger' : ''}" data-menu-act="${item.act}" data-name="${esc(name)}"><span>${esc(item.label)}</span>${item.hint ? `<kbd>${esc(item.hint)}</kbd>` : ''}</button>`
  ).join('');
  menu.hidden = false;
  trigger.setAttribute('aria-expanded', 'true');
  const rect = trigger.getBoundingClientRect();
  const menuRect = menu.getBoundingClientRect();
  let left = rect.right - menuRect.width;
  if (left < 8) left = 8;
  if (left + menuRect.width > window.innerWidth - 8) left = Math.max(8, window.innerWidth - menuRect.width - 8);
  let top = rect.bottom + 4;
  if (top + menuRect.height > window.innerHeight - 8) top = Math.max(8, rect.top - menuRect.height - 4);
  menu.style.left = Math.round(left) + 'px';
  menu.style.top = Math.round(top) + 'px';
  const first = menu.querySelector('.row-menu-item');
  if (first) first.focus();
}

function bindRowMenu() {
  const menu = $('rowMenu');
  if (!menu) return;
  menu.addEventListener('click', event => {
    const item = event.target.closest('.row-menu-item');
    if (!item) return;
    const act = item.getAttribute('data-menu-act');
    const name = item.getAttribute('data-name');
    closeRowMenu(false);
    if (name) runSourceAction(act, name);
  });
  menu.addEventListener('keydown', event => {
    const items = Array.from(menu.querySelectorAll('.row-menu-item'));
    const index = items.indexOf(document.activeElement);
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      event.stopPropagation();
      if (!items.length) return;
      const next = index < 0 ? 0 : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      items[next].focus();
    }
    else if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      if (items.length) items[event.key === 'Home' ? 0 : items.length - 1].focus();
    }
    else if (event.key === 'Tab') {
      closeRowMenu(false);
    }
  });
  document.addEventListener('pointerdown', event => {
    if (menu.hidden) return;
    if (event.target.closest('#rowMenu, [data-menu="source"]')) return;
    closeRowMenu();
  }, true);
  window.addEventListener('scroll', () => { if (!menu.hidden) closeRowMenu(); }, true);
  window.addEventListener('resize', () => { if (!menu.hidden) closeRowMenu(); });
}

function bindSourceRowNav(wrap) {
  wrap.querySelectorAll('.source-row').forEach(row => {
    const name = row.dataset.source;
    row.addEventListener('click', event => {
      if (event.target.closest('button, input, a, label, .row-menu-pop')) return;
      if (sourcePickSuppressClick) return;
      openSourceDetail(name);
    });
    row.addEventListener('keydown', event => {
      if (event.target !== row) return;
      if (event.key === 'Enter') {
        event.preventDefault();
        openSourceDetail(name);
      }
    });
  });
  wrap.querySelectorAll('button[data-menu="source"]').forEach(button => {
    button.addEventListener('click', event => {
      event.stopPropagation();
      openRowMenu(button, button.getAttribute('data-name'));
    });
  });
}

function bindSourceRows(wrap) {
  wrap.querySelectorAll('button[data-act]').forEach(button => {
    button.onclick = () => runSourceAction(button.getAttribute('data-act'), button.getAttribute('data-name'));
  });
  bindSourceRowNav(wrap);
  bindSourcePickGestures(wrap);
}

function renderSources() {
  const wrap = $('sourceList');
  const known = new Set(state.sources.map(source => source.name));
  for (const name of Array.from(pickedSources)) if (!known.has(name)) pickedSources.delete(name);
  renderSourceSummary();
  const list = filteredSources();
  // 筛选条件或“需要关注”的成员因体检结果变化时，勾选集合也可能出现
  // 列表里已经看不见的音源；批量删除/停用绝不能作用在这些隐藏项上。
  const visibleNames = new Set(list.map(source => source.name));
  for (const name of Array.from(pickedSources)) if (!visibleNames.has(name)) pickedSources.delete(name);
  if (sourcePickAnchor && !visibleNames.has(sourcePickAnchor)) sourcePickAnchor = null;
  if (!state.sources.length) {
    pickedSources.clear();
    if (wrap.dataset.sourceSig !== 'empty') {
      wrap.innerHTML = emptyStateHtml('还没有音源', '导入后会先校验脚本，再参与智能路由。', '<button class="btn primary small" data-act="open-import" style="margin-top:12px">导入第一个音源</button>');
      wrap.dataset.sourceSig = 'empty';
      bindSourceRows(wrap);
    }
  }
  else if (!list.length) {
    pickedSources.clear();
    if (wrap.dataset.sourceSig !== 'none') {
      wrap.innerHTML = emptyStateHtml('没有符合当前筛选条件的音源', '调整筛选条件，或在「全部音源」视图下查看。');
      wrap.dataset.sourceSig = 'none';
    }
  }
  else {
    // 列表只在“人员/顺序发生变化”时重建。体检、能力解析、更新徽标每 2 秒
    // 都会变，如果每次都替换整行 DOM，用户正在点的按钮会被换掉，表现为
    // “按钮偶尔失效”，滚动位置也会跳。这里改为原位更新动态字段。
    const signature = list.map(source => `${source.name}\u0000${source.displayName || ''}`).join('\u0001');
    const rows = Array.from(wrap.querySelectorAll('.source-row'));
    if (wrap.dataset.sourceSig !== signature || rows.length !== list.length) {
      wrap.innerHTML = list.map(sourceRowHtml).join('');
      wrap.dataset.sourceSig = signature;
      bindSourceRows(wrap);
    }
    else {
      const rowByName = new Map(rows.map(row => [row.dataset.source, row]));
      list.forEach(source => patchSourceRow(rowByName.get(source.name), source));
    }
  }
  wrap.querySelectorAll('input[data-pick]').forEach(box => {
    box.checked = pickedSources.has(box.getAttribute('data-pick'));
  });
  wrap.setAttribute('aria-busy', 'false');
  updatePickHint();
}

async function buildDeleteImpactMessage(names) {
  const files = (names || []).filter(Boolean);
  const sources = files.map(name => (state.sources || []).find(item => item.name === name)).filter(Boolean);
  const enabledCount = sources.filter(item => !(item.runtime && item.runtime.available === false)).length;
  let testCount = null;
  try {
    const data = await api('/api/test/results');
    const wanted = new Set(files);
    testCount = (data && Array.isArray(data.results) ? data.results : []).filter(item => wanted.has(item.sourceFile)).length;
  } catch (e) { /* 结果条数拿不到不阻塞删除 */ }
  const lines = [];
  if (files.length === 1) {
    const src = sources[0];
    const display = src ? (src.displayName || src.name) : files[0];
    const file = src ? src.name : files[0];
    lines.push(`将删除 1 个音源脚本：${display}${file && file !== display ? `（${file}）` : ''}`);
    lines.push('· 同时移除它的测试结果、健康/剔除记录和取链顺序中的位置');
    if (testCount != null) lines.push(`· 影响测试结果 ${testCount} 条`);
    if (src) lines.push(src.runtime && src.runtime.available === false ? '· 该音源当前已停用/不可用' : '· 该音源当前处于启用状态，删除后不再参与路由');
    lines.push('此操作不可恢复。');
  }
  else {
    lines.push(`将删除选中的 ${files.length} 个音源脚本`);
    lines.push('· 同时移除对应的测试结果、健康/剔除记录，并重排取链顺序');
    if (testCount != null) lines.push(`· 影响测试结果 ${testCount} 条`);
    if (enabledCount) lines.push(`· 其中 ${enabledCount} 个当前启用可用，删除后不再参与路由`);
    lines.push('此操作不可恢复。');
  }
  return lines.join('\n');
}

async function runSourceAction(action, name) {
  if (action === 'open-import') { openImportModal(); return; }
  const source = state.sources.find(item => item.name === name);
  if (!source) { toast('音源已不存在，请刷新列表', true); return; }
  const button = document.activeElement;
  // 只读的详情打开不能禁用触发按钮：否则浏览器会先把焦点丢到 body，
  // 弹层记录到的“返回焦点”就变成 body，关闭抽屉后键盘用户回不到原按钮。
  const lockTrigger = action !== 'details';
  if (lockTrigger && button && button.disabled !== undefined) button.disabled = true;
  try {
    if (action === 'details') { openSourceDetail(name); return; }
    if (action === 'inspect') { await inspectSource(name); return; }
    if (action === 'inspect-test') { await startSourceTest(name, true); return; }
    else if (action === 'show-alert') {
      const alert = source.capabilities?.updateAlerts?.[0];
      if (!alert) { toast('没有找到脚本更新提示', true); return; }
      await openOfficialAlertModal(source, alert);
      return;
    }
    else if (action === 'check-update') { await openUpdateForSource(name); return; }
    else if (action === 'reset-weak') {
      try {
        await api('/api/test/weak/reset', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sourceFile: name }),
        });
        toast('已重置该音源的弱源跳过记录');
        await loadState();
      } catch (e) { toast('重置失败：' + (e.message || '网络错误'), true); }
      return;
    }
    else if (action === 'copy-name') {
      try {
        await copyText(name);
        toast('已复制文件名：' + name);
      }
      catch (e) { toast('复制失败：浏览器未授予剪贴板权限', true); }
      return;
    }
    else if (action === 'rename') {
      const nextName = await promptDialog('重命名音源', name, { title: '重命名音源', okText: '重命名' });
      if (nextName == null) return;
      const value = nextName.trim();
      if (!value) return;
      const data = await api('/api/sources/rename', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, nextName: value }) });
      toast('已重命名：' + name + ' → ' + data.name);
      closeSourceDrawer();
    }
    else if (action === 'disable') {
      if (!await confirmDialog('停用「' + name + '」？文件会移到 .disabled/，可随时恢复。', { title: '停用音源', okText: '停用' })) return;
      await api('/api/sources/disable', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) });
      toast('已停用：' + name);
      closeSourceDrawer();
    }
    else if (action === 'delete') {
      const impact = await buildDeleteImpactMessage([name]);
      if (!await confirmDialog(`删除「${source.displayName || name}」？\n${impact}`, { title: '删除音源', danger: true, okText: '删除' })) return;
      await api('/api/sources/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) });
      toast('已删除：' + (source.displayName || name));
      closeSourceDrawer();
    }
    else if (action === 'test') { await startSourceTest(name, false); return; }
    await loadState();
    if (drawerSourceName) openSourceDetail(drawerSourceName);
  }
  catch (error) { toast(error.message, true); }
  finally { if (lockTrigger && button) button.disabled = false; }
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
  // 从音源列表进入测试固定跑全部音质，不再挑代表音质，避免漏测平台声明的其它档位。
  $('testQuality').value = 'all';
  toast('正在测试音源：' + name + '（全部音质）');
  startTest();
}

function openSourceDetail(name) {
  const source = state.sources.find(item => item.name === name);
  if (!source) return;
  // 叠层互斥：打开音源抽屉前先收起其他弹窗（更新/导入/在线/去重/详情），
  // 避免抽屉被更高 z-index 的弹窗压在下层、Esc 逐层关闭后留下“失效”的抽屉。
  document.querySelectorAll('.modal-mask').forEach(mask => { mask.hidden = true; });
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
  const healthInfo = health && health.total ? healthCoverage(source, health) : null;
  const failureLines = health && Array.isArray(health.failures) && health.failures.length
    ? health.failures.map(item => ({
        platform: platformNameOf(item.platform),
        quality: qualityLabel(item.quality),
        error: item.error || '',
      }))
    : [];
  const healthText = health && health.total
    ? `${(Number(health.passed) || 0) + (Number(health.degraded) || 0) === 0 ? '未通过' : (Number(health.passed) === 0 ? '降级可用' : ((health.mode === 'quick' || (healthInfo && healthInfo.partial)) ? '抽测' : '通过'))} ${health.passed}/${health.total}${health.degraded ? ` · 降级 ${health.degraded}` : ''}${healthInfo && healthInfo.partial ? ` · 覆盖 ${healthInfo.text} 个平台` : ''}`
    : '尚未测试';
  const status = [
    ['最近体检', healthText],
    ['运行评分', runtime && Number.isFinite(runtime.score) ? esc(runtime.score) : '—'],
    ['失败记录', sourceCells.size ? Array.from(sourceCells.values()).map(item => `${platformNameOf(item.platform)} / ${qualityLabel(item.quality)}${item.failures ? `（连续 ${item.failures} 次）` : ''}`).join('、') : '无，全部单元格都在本列前排'],
  ];
  const failureHtml = failureLines.length
    ? `<div class="drawer-failures">${failureLines.map(line => `
        <div class="drawer-failure">
          <span class="df-where">${esc(line.platform)} · ${esc(line.quality)}</span>
          <span class="df-error">${esc(line.error)}</span>
        </div>`).join('')}</div>`
    : '';
  const description = source.description ? `<p>${esc(source.description)}</p>` : '<p>脚本未提供描述。</p>';
  const autoJob = autoJobOf(name);
  const next = source.capabilities
    ? (autoJob && autoJob.phase === 'health-queued'
      ? '<p>能力已解析，正在排队等待自动体检；体检结果会直接写入健康度。</p>'
      : (autoJob && autoJob.phase === 'testing'
        ? '<p>能力已解析，正在自动体检；体检结果会直接写入健康度。</p>'
        : '<p>能力已解析。系统会按真实结果调整路由优先级，也可以手动做一次全量测试。</p>'))
    : (autoJob && ['queued', 'inspecting', 'health-queued', 'testing'].includes(autoJob.phase)
      ? `<p>正在自动处理：${esc(autoJobPhaseText(autoJob))}，完成后无需再点“读取能力”。</p>`
      : (autoJob && autoJob.phase === 'error'
        ? `<p>自动解析失败：${esc(autoJob.error || '未知错误')}。可手动重试，或确认脚本是否需要更新。</p>`
        : '<p>导入后会自动解析能力并体检；如果队列还没开始，也可以手动触发一次。</p>'));
  const drawerSig = JSON.stringify({
    name, displayName: source.displayName, version: source.version, author: source.author,
    homepage: source.homepage, description: source.description, size: source.size,
    health: source.health, runtime: source.runtime, capabilities: source.capabilities,
    cells: Array.from(sourceCells.entries()), autoJob,
  });
  if (drawerSourceName === name && drawerSignature === drawerSig && !$('sourceDrawerMask').hidden) {
    // 内容没变也刷新一次测试记录：抽屉可能停在上一轮测试之前的状态。
    if (typeof mountSourceTestSection === 'function') mountSourceTestSection(name);
    return;
  }
  drawerSignature = drawerSig;
  $('sourceDrawerBody').innerHTML = `
    <section class="drawer-section"><h4>音源信息</h4>${description}<div class="drawer-grid" style="margin-top:12px">${facts.map(([key, value]) => `<span class="k">${key}</span><span class="v">${value}</span>`).join('')}</div></section>
    <section class="drawer-section"><h4>当前状态</h4><div class="drawer-grid">${status.map(([key, value]) => `<span class="k">${key}</span><span class="v">${value}</span>`).join('')}</div>${failureHtml}</section>
    <section class="drawer-section" data-drawer-tests><h4>最近测试</h4><p class="drawer-test-note">正在读取测试结果…</p></section>
    <section class="drawer-section"><h4>平台与音质</h4>${sourceCapabilitiesHtml(source)}</section>
    <section class="drawer-section"><h4>建议操作</h4>${next}</section>`;
  const actions = [];
  const autoBusy = autoJob && ['queued', 'inspecting', 'health-queued', 'testing'].includes(autoJob.phase);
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
  // 关闭抽屉后按音源名重新定位触发按钮：列表可能在抽屉打开期间被后台刷新重建，
  // 旧按钮引用已经断开，直接 focus 会失败；回调在关闭时才解析当前 DOM。
  rememberLayerReturnFallback($('sourceDrawerMask'), () => {
    const trigger = document.querySelector(`#sourceList .source-name-btn[data-name="${CSS.escape(name)}"]`);
    return trigger && trigger.isConnected ? trigger : null;
  });
  $('sourceDrawerMask').hidden = false;
  if (typeof markOverlayOpened === 'function') markOverlayOpened($('sourceDrawerMask'));
  if (typeof mountSourceTestSection === 'function') mountSourceTestSection(name);
}

function closeSourceDrawer() {
  drawerSourceName = null;
  drawerSignature = null;
  $('sourceDrawerMask').hidden = true;
}

function openImportModal() {
  closeSourceDrawer();
  importFileRegistry.clear();
  renderImportResults([]);
  // 重开时回到“选择文件”并清空 URL，避免上次输入残留（flow-a F3）。
  const urlInput = $('urlInput');
  if (urlInput) urlInput.value = '';
  document.querySelectorAll('[data-import-tab]').forEach(button => {
    const tab = button.getAttribute('data-import-tab');
    button.classList.toggle('active', tab === 'file');
  });
  if ($('importFilePane')) $('importFilePane').hidden = false;
  if ($('importUrlPane')) $('importUrlPane').hidden = true;
  $('importModalMask').hidden = false;
  if (typeof markOverlayOpened === 'function') markOverlayOpened($('importModalMask'));
}

function closeImportModal() {
  $('importModalMask').hidden = true;
}

function openOnlineModal() {
  closeSourceDrawer();
  $('onlineModalMask').hidden = false;
  if (typeof markOverlayOpened === 'function') markOverlayOpened($('onlineModalMask'));
  ghaLoad();
  if (typeof curatedLoad === 'function') curatedLoad();
}

function closeOnlineModal() {
  ghaStopPoll();
  if (typeof curatedStopPoll === 'function') curatedStopPoll();
  $('onlineModalMask').hidden = true;
}

function renderImportResults(results) {
  lastImportResults = results;
  const box = $('importResults');
  if (!box) return;
  const successful = results.filter(item => item.ok);
  const failed = results.filter(item => !item.ok && item.status !== 'pending' && item.status !== 'uploading');
  const active = results.some(item => item.status === 'pending' || item.status === 'uploading');
  if (!results.length) { box.hidden = true; box.innerHTML = ''; return; }
  box.hidden = false;
  const finished = results.filter(item => item.status === 'ok' || item.status === 'error' || (item.status == null && item.ok != null)).length;
  const pct = results.length ? Math.round(finished / results.length * 100) : 0;
  const head = active
    ? `<div class="status-line import-progress-line">正在导入 ${finished}/${results.length}…<div class="import-progress" aria-hidden="true"><i style="width:${pct}%"></i></div></div>`
    : `<div class="status-line">导入完成：成功 ${successful.length} / ${results.length}${failed.length ? `，失败 ${failed.length}` : ''}</div>`;
  const rows = results.map(item => {
    const status = item.status || (item.ok ? 'ok' : 'error');
    const isError = status === 'error' || (status !== 'pending' && status !== 'uploading' && item.ok === false);
    const icon = status === 'ok' ? '✓' : (isError ? '×' : '…');
    const cls = status === 'ok' ? 'ok' : (isError ? 'bad' : 'wait');
    let reason = item.ok ? '已导入，正在自动解析能力并体检' : (item.error || '导入失败');
    if (status === 'pending') reason = '等待导入';
    else if (status === 'uploading') reason = '正在上传并校验脚本…';
    else if (item.ok && item.duplicate) reason = '同名音源已存在，已覆盖原文件并重新解析能力';
    const retry = isError && item.id && importFileRegistry.has(item.id)
      ? `<button type="button" class="btn ghost small import-retry" data-retry="${esc(item.id)}">重试</button>` : '';
    const label = item.name || item.url || item.file || '未知音源';
    const dup = item.ok && item.duplicate ? '<span class="import-dup">同名已覆盖</span>' : '';
    return `<div class="import-result">
      <span class="${cls}">${icon}</span>
      <div class="import-result-main"><div class="name">${esc(label)}${dup}</div><div class="reason">${esc(reason)}</div></div>
      ${retry}
    </div>`;
  }).join('');
  box.innerHTML = head + rows + (successful.length && !active ? `<div class="import-next"><button class="btn primary small" id="importNextBtn">去测试</button><button class="btn ghost small" id="importDoneBtn">完成</button></div>` : '');
  if (successful.length && !active) {
    $('importNextBtn').onclick = () => startImportedSourceTest(successful[0]);
    $('importDoneBtn').onclick = closeImportModal;
  }
  box.querySelectorAll('.import-retry').forEach(btn => {
    btn.onclick = () => retryImportFile(btn.getAttribute('data-retry'));
  });
}

async function retryImportFile(id) {
  const file = importFileRegistry.get(id);
  const item = lastImportResults.find(entry => entry.id === id);
  if (!file || !item) { toast('原文件已不可用，请重新选择', true); return; }
  item.status = 'uploading';
  item.ok = null;
  item.error = '';
  renderImportResults(lastImportResults);
  try {
    const text = await file.text();
    const data = await api('/api/sources?name=' + encodeURIComponent(file.name), { method: 'PUT', body: text });
    Object.assign(item, data, { status: 'ok', ok: true, duplicate: (state.sources || []).some(source => source.name === (data.name || file.name)) });
  } catch (e) {
    item.status = 'error';
    item.ok = false;
    item.error = e.message;
  }
  await loadState();
  renderImportResults(lastImportResults);
  revealImportedSources(lastImportResults);
}

function resolveCurrentSourceName(name, metaName) {
  const list = Array.isArray(state.sources) ? state.sources : [];
  if (list.some(source => source.name === name)) return name;
  const target = String(metaName || '').trim().replace(/\.js$/i, '');
  if (target) {
    const hit = list.find(source => {
      const display = String(source.displayName || '').trim().replace(/\.js$/i, '');
      return display === target || String(source.name || '').replace(/\.js$/i, '') === target;
    });
    if (hit) return hit.name;
  }
  const base = String(name || '').replace(/-\d+(\.js)$/i, '$1');
  const fallback = list.find(source => source.name === base);
  return fallback ? fallback.name : name;
}

async function startImportedSourceTest(item) {
  if (!item) return;
  try {
    // 自动检索可能在导入完成后马上替换同名音源，测试前重新拉一次当前列表。
    await loadState();
    const name = resolveCurrentSourceName(item.name, item.meta && item.meta.name);
    if (!Array.from($('testSource')?.options || []).some(option => option.value === name)) {
      toast(`无法测试「${item.name}」：音源已停用或不在当前列表`, true);
      return;
    }
    await startSourceTest(name, false);
  } catch (error) { toast(error.message, true); }
}

function revealImportedSources(results) {
  if (!results.some(item => item.ok)) return;
  sourceQuery = '';
  sourceFilter = 'all';
  if ($('srcSearch')) $('srcSearch').value = '';
  if ($('srcFilter')) $('srcFilter').value = 'all';
  clearPickedSources();
}

async function importFiles(files) {
  const list = Array.from(files || []);
  if (!list.length) { toast('没有选择文件', true); return; }
  const existingNames = new Set((state.sources || []).map(source => source.name));
  const seenNames = new Set();
  const stamp = Date.now();
  const results = list.map((file, index) => ({
    id: `f${stamp}-${index}`,
    file: file.name,
    name: file.name,
    status: 'pending',
    ok: null,
    duplicate: existingNames.has(file.name),
  }));
  results.forEach((item, index) => importFileRegistry.set(item.id, list[index]));
  renderImportResults(results);
  for (let i = 0; i < list.length; i++) {
    const file = list[i];
    const item = results[i];
    if (seenNames.has(file.name)) {
      item.status = 'error';
      item.ok = false;
      item.error = '同一批次里有同名文件，已跳过重复项';
      renderImportResults(results);
      continue;
    }
    seenNames.add(file.name);
    item.status = 'uploading';
    renderImportResults(results);
    try {
      const text = await file.text();
      const data = await api('/api/sources?name=' + encodeURIComponent(file.name), { method: 'PUT', body: text });
      Object.assign(item, data, { status: 'ok', ok: true, duplicate: item.duplicate });
      if (data && data.name && existingNames.has(data.name)) item.duplicate = true;
    } catch (e) {
      item.status = 'error';
      item.ok = false;
      item.error = e.message;
    }
    renderImportResults(results);
  }
  await loadState();
  renderImportResults(results);
  revealImportedSources(results);
}

async function importUrls() {
  const raw = $('urlInput').value.split('\n').map(s => s.trim()).filter(Boolean);
  if (!raw.length) { toast('请先填写链接', true); return; }
  const btn = $('importUrlBtn'); btn.disabled = true; btn.textContent = '导入中…';
  try {
    const data = await api('/api/sources/import-url', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ urls: raw }) });
    const results = data.results || [];
    if (raw.every(url => results.some(item => item.url === url && item.ok))) $('urlInput').value = '';
    await loadState();
    renderImportResults(results);
    revealImportedSources(results);
  } catch (e) { toast(e.message, true); }
  finally { btn.disabled = false; btn.textContent = '从链接导入'; }
}

// ---- 音源列表键盘操作：/ 聚焦搜索，↑↓ 切换行，Enter 打开详情（Esc 已有全局关闭弹层） ----
let manageCurrentSourceName = null;

function bindManageKeyboardShortcuts() {
  document.addEventListener('keydown', event => {
    if (event.defaultPrevented) return;
    const menu = $('rowMenu');
    if (menu && !menu.hidden && event.key === 'Escape') {
      event.preventDefault();
      event.stopImmediatePropagation();
      closeRowMenu(true);
      return;
    }
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target;
    const typing = target && target.matches && target.matches('input, textarea, select, [contenteditable="true"]');
    if (event.key === '/') {
      if (typing) return;
      if (typeof activeLayer === 'function' && activeLayer()) return;
      let input = null;
      if ($('view-manage') && $('view-manage').offsetParent !== null) input = $('srcSearch');
      else if ($('view-test') && $('view-test').offsetParent !== null) input = $('testKeyword');
      else if ($('view-logs') && $('view-logs').offsetParent !== null) input = $('logSearch');
      if (input) {
        event.preventDefault();
        input.focus();
        if (input.select) input.select();
      }
      return;
    }
    if (!$('view-manage') || $('view-manage').offsetParent === null) return;
    if (typeof activeLayer === 'function' && activeLayer()) return;
    if (typing || (target && target.closest && target.closest('a, .row-menu-pop'))) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const rows = Array.from(document.querySelectorAll('#sourceList .source-row'));
      if (!rows.length) return;
      const activeRow = target && target.closest ? target.closest('#sourceList .source-row') : null;
      let index = activeRow ? rows.indexOf(activeRow) : rows.findIndex(row => row.classList.contains('is-current'));
      if (event.key === 'ArrowDown') index = index < 0 ? 0 : Math.min(rows.length - 1, index + 1);
      else index = index < 0 ? rows.length - 1 : Math.max(0, index - 1);
      event.preventDefault();
      const row = rows[index];
      rows.forEach(item => item.classList.toggle('is-current', item === row));
      manageCurrentSourceName = row.dataset.source || null;
      row.focus({ preventScroll: true });
      row.scrollIntoView({ block: 'nearest' });
    }
    else if (event.key === 'Enter') {
      const row = target && target.closest ? target.closest('#sourceList .source-row') : null;
      if (row && target === row) {
        event.preventDefault();
        openSourceDetail(row.dataset.source);
      }
    }
  });
}

bindRowMenu();
bindManageKeyboardShortcuts();
