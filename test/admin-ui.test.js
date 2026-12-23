'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const publicDir = path.join(__dirname, '../src/admin/public')
const html = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8')
const css = fs.readFileSync(path.join(publicDir, 'assets/admin.css'), 'utf8')
// 前端按功能拆成 assets/js/00..40，测试把全部脚本拼起来再断言。
const jsDir = path.join(publicDir, 'assets/js')
const script = fs.readdirSync(jsDir)
	.filter(name => name.endsWith('.js'))
	.sort()
	.map(name => fs.readFileSync(path.join(jsDir, name), 'utf8'))
	.join('\n')
	.replace(/\r\n/g, '\n')
const extract = (start, end) => {
	const from = script.indexOf(start)
	const to = script.indexOf(end, from)
	assert.ok(from >= 0 && to > from, `无法提取前端逻辑: ${start}`)
	return script.slice(from, to)
}

test('管理台保留原生静态资源并提供完整的标签页语义', () => {
	assert.equal((html.match(/class="tab(?:\s|\")/g) || []).length, 3)
	for (const view of ['sources', 'switch', 'logs']) {
		assert.match(html, new RegExp(`id="tab-${view}"[^>]*aria-controls="view-${view}"`))
		assert.match(html, new RegExp(`id="view-${view}"[^>]*aria-labelledby="tab-${view}"`))
	}
	for (const sub of ['manage', 'test']) {
		assert.match(html, new RegExp(`id="tab-${sub}"[^>]*aria-controls="view-${sub}"`))
		assert.match(html, new RegExp(`id="view-${sub}"[^>]*aria-labelledby="tab-${sub}"`))
	}
	assert.match(html, /class="skip-link" href="#mainContent"/)
	assert.doesNotMatch(html, /<(?:script|link)[^>]+(?:src|href)="https?:\/\//)
})

test('管理台加载本地设计系统与字体资源', () => {
	assert.match(html, /href="\/assets\/design-system\.css\?v=/)
	assert.match(html, /rel="icon" href="\/assets\/favicon\.svg"/)
	assert.match(html, /meta name="theme-color"/)
	const designCss = fs.readFileSync(path.join(publicDir, 'assets/design-system.css'), 'utf8')
	assert.match(designCss, /taste-skill/)
	assert.match(designCss, /font-family:\s*"IBM Plex Sans"/)
	for (const font of ['IBMPlexSans-400.woff2', 'IBMPlexSans-500.woff2', 'IBMPlexSans-600.woff2', 'IBMPlexMono-400.woff2', 'IBMPlexMono-500.woff2']) {
		assert.ok(fs.existsSync(path.join(publicDir, 'assets/fonts', font)), `缺少字体 ${font}`)
	}
	assert.ok(fs.existsSync(path.join(publicDir, 'assets/favicon.svg')))
})

test('管理台视图切换动画不使用 transform，避免固定定位的批量操作栏被裁剪', () => {
	const designCss = fs.readFileSync(path.join(publicDir, 'assets/design-system.css'), 'utf8')
	const viewIn = designCss.match(/@keyframes viewIn \{([\s\S]*?)\}/)
	assert.ok(viewIn, '应定义 viewIn 动画')
	assert.doesNotMatch(viewIn[1], /transform/, 'viewIn 动画不能带 transform，否则 .view 会成为 fixed 子元素的包含块并裁掉批量操作栏')
	assert.match(designCss, /\.log-stat,\s*\.log-filter[\s\S]*?border-radius:\s*var\(--radius-xs\)/)
})

test('在线音源提供自动检索、时间设定、批量重新拉取和删除记录', () => {
	for (const id of ['ghaScanBtn', 'ghaStopBtn', 'ghaEnabled', 'ghaTimes', 'ghaConcurrency', 'ghaRepoLimit', 'ghaScriptLimit', 'ghaRefreshTracked', 'ghaSaveBtn', 'ghaStateLine', 'ghaProgress', 'ghaRepos', 'ghaSelectAllBtn', 'ghaRefreshBtn', 'ghaRemoveBtn']) {
		assert.ok(html.includes(`id="${id}"`), `缺少在线音源控件 ${id}`)
	}
	assert.match(html, /定时自动检索/)
	assert.match(html, /立即检索/)
	assert.match(html, /批量重新拉取/)
	assert.match(html, /只移除记录，不删除已导入的音源/)
	assert.match(script, /\/api\/github\/auto\/state/)
	assert.match(script, /\/api\/github\/auto\/scan/)
	assert.match(script, /\/api\/github\/auto\/refresh/)
	assert.match(script, /\/api\/github\/auto\/settings/)
	assert.match(script, /\/api\/github\/auto\/remove/)
	assert.match(script, /function ghaRenderRepos/)
	assert.match(script, /function ghaStartPoll/)
	assert.match(script, /data-gha-repo/)
	assert.match(script, /data-gha-refresh/)
})

test('在线音源弹窗提供精选源站同步、进度轮询与自定义站点管理', () => {
	for (const id of ['curatedSyncAllBtn', 'curatedStopBtn', 'curatedEnabled', 'curatedIntervalHours', 'curatedConcurrency', 'curatedCandidateLimit', 'curatedSaveBtn', 'curatedStateLine', 'curatedProgress', 'curatedResult', 'curatedSites', 'curatedSiteKind', 'curatedSiteTitle', 'curatedSiteUrl', 'curatedSiteAddBtn']) {
		assert.ok(html.includes(`id="${id}"`), `缺少精选源站控件 ${id}`)
	}
	assert.match(html, /精选源站/)
	assert.match(html, /本地沙箱重新实测/)
	assert.match(script, /\/api\/curated\/state/)
	assert.match(script, /\/api\/curated\/settings/)
	assert.match(script, /\/api\/curated\/sync/)
	assert.match(script, /\/api\/curated\/sites\/save/)
	assert.match(script, /function curatedRenderSites/)
	assert.match(script, /function curatedStartPoll/)
	assert.match(script, /data-curated-toggle/)
	assert.match(script, /data-curated-sync/)
	assert.match(css, /\.curated-site\s*\{/)
})

test('音源列表提供稳定排序，并原位更新动态状态', () => {
	assert.match(html, /id="srcSort"[^>]*aria-label="音源排序"/)
	assert.match(html, /<option value="recent">最近导入<\/option>/)
	assert.match(html, /<option value="name">名称 A-Z<\/option>/)
	assert.match(html, /<option value="health">健康度优先<\/option>/)
	assert.match(script, /function sortSourceList\(list\)/)
	assert.match(script, /localStorage\.setItem\('unm-source-sort'/)
	assert.match(script, /wrap\.dataset\.sourceSig/)
	assert.match(script, /function patchSourceRow\(row, source\)/)
	assert.match(script, /function bindSourceRows\(wrap\)/)
	assert.match(script, /box\.dataset\.disabledSig/)
})

test('默认“最近导入”排序不会因体检结果改变顺序', () => {
	const sandbox = { sourceSort: 'recent' }
	vm.runInNewContext(extract('function compareSourceName(a, b) {', '\nfunction filteredSources()'), sandbox)
	const older = { name: 'older.js', displayName: 'older', mtime: 100, health: { passed: 5, total: 5 } }
	const newer = { name: 'newer.js', displayName: 'newer', mtime: 200, health: { passed: 4, total: 5 } }
	assert.deepEqual(sandbox.sortSourceList([older, newer]).map(item => item.name), ['newer.js', 'older.js'])
	newer.health = { passed: 0, total: 5 }
	assert.deepEqual(sandbox.sortSourceList([older, newer]).map(item => item.name), ['newer.js', 'older.js'])
	sandbox.sourceSort = 'health'
	assert.deepEqual(sandbox.sortSourceList([older, newer]).map(item => item.name), ['older.js', 'newer.js'])
})

test('音源卡片不再显示元数据提示，抽测结果带覆盖范围，管理端口不再写死', () => {
	assert.doesNotMatch(script, /sourceMetaWarnings/)
	assert.match(script, /function healthCoverage/)
	assert.match(script, /function renderDisabled/)
	assert.match(script, /抽测/)
	assert.match(script, /最近失败/)
	assert.match(script, /待复测/)
	assert.match(script, /health\.failures/)
	assert.match(script, /adminPort\.textContent = String\(state\.adminPort/)
	assert.match(script, /proxyPort\.textContent = String\(state\.proxyPort/)
})

test('音源多选底部工具栏覆盖测试、停用、删除与取消选择', () => {
	for (const id of ['srcSelectAll', 'srcBulkBar', 'srcPickHint', 'srcPickAll', 'srcBulkTestBtn', 'srcBulkDisableBtn', 'srcBulkDeleteBtn', 'srcBulkClearBtn']) {
		assert.ok(html.includes(`id="${id}"`), `缺少音源批量操作控件 ${id}`)
	}
	assert.match(html, /操作只作用于当前勾选的音源/)
	assert.match(html, /带入测试矩阵/)
	assert.match(script, /__picked__/)
	assert.match(script, /已选音源（\$\{picked\.length\} 个）/)
	assert.match(script, /function setVisiblePickState/)
	assert.match(css, /position: fixed/)
	assert.match(css, /#view-manage\.has-bulkbar/)
})

test('音源列表与测试矩阵合并为顶部「音源」下的两个独立视图', () => {
	const designCss = fs.readFileSync(path.join(publicDir, 'assets/design-system.css'), 'utf8')
	const topNav = html.match(/<nav class="tabs"[\s\S]*?<\/nav>/)?.[0] || ''
	assert.match(topNav, /id="tab-sources"[^>]*data-view="sources"[^>]*>音源</)
	assert.doesNotMatch(topNav, /tab-manage|tab-test|音源测试/)
	assert.match(html, /id="view-sources"[^>]*>[\s\S]*?class="subtabs"[\s\S]*?id="tab-manage"[\s\S]*?id="tab-test"/)
	assert.match(html, /id="view-manage"[^>]*role="tabpanel"[^>]*aria-labelledby="tab-manage"/)
	assert.match(html, /id="view-test"[^>]*role="tabpanel"[^>]*aria-labelledby="tab-test"/)
	assert.match(script, /let sourcesSubview = 'manage'/)
	assert.match(script, /function syncSubtab/)
	assert.match(script, /TOP_VIEWS = \['sources', 'switch', 'logs'\]/)
	assert.match(designCss, /\.subtabs\s*\{/)
	assert.match(designCss, /\.subview\.active\s*\{\s*display:\s*block/)
})

test('音源列表展示最近测试摘要：通过 / 降级 / 失败 / 未测试', () => {
	const sandbox = {
		autoJobOf: () => null,
		autoJobPhaseText: () => '',
		fmtTime: () => '12-16 12:00',
		esc: value => String(value),
	}
	vm.runInNewContext([
		extract('function declaredPlatformCount(s) {', '\nfunction compareSourceName'),
		'globalThis.summary = sourceHealthSummary',
	].join('\n'), sandbox)
	const untested = sandbox.summary({ name: 'a.js' })
	assert.match(untested, /data-test-summary="untested"[^>]*>未测试/)
	const passed = sandbox.summary({ name: 'a.js', health: { total: 5, passed: 5, degraded: 0, at: 1000 } })
	assert.match(passed, /data-test-summary="passed"[^>]*>通过/)
	assert.match(passed, /5\/5 可用/)
	const degraded = sandbox.summary({ name: 'a.js', health: { total: 5, passed: 0, degraded: 2, at: 1000 } })
	assert.match(degraded, /data-test-summary="degraded"[^>]*>降级/)
	assert.match(degraded, /2\/5 可用/)
	const failed = sandbox.summary({ name: 'a.js', health: { total: 5, passed: 0, degraded: 0, at: 1000 } })
	assert.match(failed, /data-test-summary="failed"[^>]*>失败/)
	assert.match(failed, /0\/5 可用/)
	const platforms = Object.fromEntries(['kg', 'kw', 'tx', 'mg', 'wy'].map(code => [code, { qualitys: ['flac'] }]))
	const partial = sandbox.summary({ name: 'a.js', capabilities: { platforms }, health: { total: 3, passed: 2, degraded: 1, at: 1000, mode: 'quick' } })
	assert.match(partial, /data-test-summary="passed"[^>]*>通过/)
	assert.match(partial, /抽测/)
	assert.match(partial, /覆盖 3\/5 个平台/)
})

test('测试表单、进度和日志详情具有可访问名称与状态语义', () => {
	for (const id of ['testSource', 'testPlatform', 'testQuality', 'testKeyword', 'testKeywordWy']) {
		assert.match(html, new RegExp(`for="${id}"`))
	}
	assert.match(html, /id="testProgress"[^>]*role="progressbar"[^>]*aria-valuemin="0"[^>]*aria-valuemax="100"/)
	assert.match(html, /id="statusLine"[^>]*role="status"[^>]*aria-live="polite"/)
	assert.match(html, /<details class="log-help">/)
	assert.match(html, /id="cmdkInput"[^>]*aria-controls="cmdkList"[^>]*aria-autocomplete="list"/)
})

test('样式统一覆盖搜索与数字输入，并保留减少动态效果支持', () => {
	assert.match(css, /input\[type=search\], input\[type=number\], select/)
	assert.match(css, /:focus-visible/)
	assert.match(css, /@media \(prefers-reduced-motion: reduce\)/)
	assert.match(css, /\.source-row:has\(input\[data-pick\]:checked\)/)
	assert.match(css, /\.progress\[data-running="true"\] > i/)
})

test('弹层位于主内容之外且层级顺序正确', () => {
	const mainStart = html.indexOf('<div class="wrap" id="mainContent">');
	const layerStart = html.indexOf('<!-- ===== 导入向导 ===== -->');
	assert.ok(mainStart >= 0 && layerStart > mainStart);
	assert.match(html.slice(mainStart, layerStart), /\n<\/div>\s*$/);
	for (const id of ['importModalMask', 'onlineModalMask', 'sourceDrawerMask', 'modalMask', 'logModalMask', 'updateModalMask', 'cmdkMask']) {
		assert.ok(html.indexOf(`id="${id}"`) > layerStart, `${id} 必须位于 mainContent 之外`);
	}
	const cssZIndex = selector => Number(css.match(new RegExp(`${selector}[^{]*\\{[^}]*z-index:\\s*(\\d+)`))?.[1]);
	assert.ok(cssZIndex('\\.modal-mask') > cssZIndex('\\.drawer-mask'));
	assert.ok(cssZIndex('\\.cmdk-mask') > cssZIndex('\\.modal-mask'));
	assert.ok(cssZIndex('\\.toast') > cssZIndex('\\.cmdk-mask'));
})

test('测试详情直链只接受 HTTP(S) 协议', () => {
	const elements = new Map()
	const element = id => {
		if (!elements.has(id)) elements.set(id, { style: {}, textContent: '', className: '', innerHTML: '', href: '' })
		return elements.get(id)
	}
	const sandbox = {
		URL,
		$: element,
		esc: value => String(value),
		fmtSize: () => '',
		qualityMeta: () => ({ label: {}, rank: {} }),
		testFailureLabel: () => '',
		modalResult: null,
		modalMask: { hidden: true },
	}
	vm.runInNewContext([
		extract('function safeHttpUrl(value) {', '\n\nfunction sourceCapabilitiesHtml'),
		extract('function openModal(r) {', '\n\nfunction closeModal'),
		'globalThis.open = openModal',
	].join('\n'), sandbox)

	sandbox.open({ quality: 'flac', url: 'javascript:alert(1)' })
	assert.equal(elements.get('mOpen').style.display, 'none')
	assert.equal(elements.get('mCopy').style.display, 'none')
	assert.equal(sandbox.modalResult.url, '')

	sandbox.open({ quality: 'flac', url: 'https://example.com/audio.flac' })
	assert.equal(elements.get('mOpen').style.display, '')
	assert.equal(elements.get('mOpen').href, 'https://example.com/audio.flac')
	assert.equal(sandbox.modalResult.url, 'https://example.com/audio.flac')
})

test('测试结果状态与详情暴露失败分类和可执行建议', () => {
	const elements = new Map()
	const element = id => {
		if (!elements.has(id)) elements.set(id, { style: {}, textContent: '', className: '', innerHTML: '', href: '' })
		return elements.get(id)
	}
	const sandbox = {
		URL,
		$: element,
		esc: value => String(value),
		fmtSize: () => '',
		qualityMeta: () => ({ label: { '128k': '128k' }, rank: {} }),
		modalResult: null,
		modalMask: { hidden: true },
	}
	vm.runInNewContext([
		extract('function safeHttpUrl(value) {', '\n\nfunction sourceCapabilitiesHtml'),
		extract('const testFailureLabels = {', '\nfunction testResultState'),
		extract('function testResultState(r) {', '\ntry {'),
		extract('function openModal(r) {', '\n\nfunction closeModal'),
		'globalThis.stateOf = testResultState',
		'globalThis.open = openModal',
	].join('\n'), sandbox)

	assert.equal(sandbox.stateOf({ skipped: true, failureKind: 'unsupported' }).text, '不支持')
	assert.equal(sandbox.stateOf({ skipped: true, failureKind: 'rate-limit' }).text, '限流')
	assert.equal(sandbox.stateOf({ ok: false, failureKind: 'timeout' }).text, '超时')
	assert.equal(sandbox.stateOf({ ok: true }).text, '通过')

	sandbox.open({
		quality: '128k', skipped: true, failureKind: 'rate-limit',
		error: '请求过于频繁：每60秒最多50次', hint: '音源限流，稍后重试', retryable: true,
	})
	assert.match(elements.get('mStatus').textContent, /跳过 · 限流/)
	assert.match(elements.get('mBody').innerHTML, /原因分类/)
	assert.match(elements.get('mBody').innerHTML, /处理建议/)
	assert.match(elements.get('mBody').innerHTML, /可重试/)
	assert.equal(elements.get('mOpen').style.display, 'none')
})

test('多层弹层隔离焦点且只恢复最上层关闭时的焦点', () => {
	const document = { activeElement: null, querySelectorAll: () => layers, addEventListener() {} }
	const focusable = () => ({
		getClientRects: () => [1],
		focus() { document.activeElement = this },
	})
	const mainButton = focusable()
	const drawerButton = focusable()
	const updateButton = focusable()
	const makeLayer = (id, zIndex, buttons) => {
		const attributes = new Map()
		return {
			id, zIndex, hidden: true, inert: false, buttons,
			querySelector: () => null,
			querySelectorAll: () => buttons,
			contains: target => buttons.includes(target),
			observe() {},
			setAttribute: (name, value) => attributes.set(name, value),
			removeAttribute: name => attributes.delete(name),
			getAttribute: name => attributes.get(name) || null,
		}
	}
	const drawer = makeLayer('sourceDrawerMask', 70, [drawerButton])
	const update = makeLayer('updateModalMask', 90, [updateButton])
	const layers = [drawer, update]
	let observer
	class FakeMutationObserver {
		constructor(callback) { observer = callback }
		observe() {}
	}
	const sandbox = {
		document,
		getComputedStyle: layer => ({ zIndex: String(layer.zIndex) }),
		MutationObserver: FakeMutationObserver,
		$: () => ({ inert: false }),
	}
	vm.runInNewContext(extract('const layerElements =', '\n\n// ---- 外观主题'), sandbox)

	document.activeElement = mainButton
	drawer.hidden = false
	observer([{ target: drawer }])
	assert.equal(document.activeElement, drawerButton)

	update.hidden = false
	observer([{ target: update }])
	assert.equal(document.activeElement, updateButton)
	assert.equal(drawer.inert, true)
	assert.equal(drawer.getAttribute('aria-hidden'), 'true')

	update.hidden = true
	observer([{ target: update }])
	assert.equal(document.activeElement, drawerButton)
	assert.equal(drawer.inert, false)
	assert.equal(drawer.getAttribute('aria-hidden'), null)
})

test('更新网站页面不显示直链更新按钮，脚本直链才提供正常/覆盖更新', () => {
	const elements = new Map()
	const element = id => {
		if (!elements.has(id)) elements.set(id, {
			style: {}, textContent: '', innerHTML: '', href: '', className: '', disabled: false,
			addEventListener() {}, querySelector() { return null },
		})
		return elements.get(id)
	}
	const sandbox = {
		URL,
		$: element,
		esc: value => String(value),
		updateModalItem: null,
		updateModalMask: { hidden: true },
	}
	vm.runInNewContext([
		extract('function safeHttpUrl(value) {', '\n\nfunction sourceCapabilitiesHtml'),
		extract('function openUpdateModal(item) {', '\n\nfunction closeUpdateModal'),
		'globalThis.openUpdate = openUpdateModal',
	].join('\n'), sandbox)

	sandbox.openUpdate({
		name: 'official.js',
		localName: '官方音源',
		version: '1.0.0',
		updateUrl: 'https://example.com/update-page',
		hasUpdate: true,
		canAuto: false,
		updateKind: 'page',
		official: true,
	})
	assert.equal(elements.get('updateNow').style.display, 'none')
	assert.equal(elements.get('updateOpen').style.display, '')
	assert.equal(sandbox.updateModalItem.canAuto, false)
	assert.match(elements.get('updateModalBody').innerHTML, /更新网站页面/)

	sandbox.openUpdate({
		name: 'official.js',
		localName: '官方音源',
		version: '1.0.0',
		remoteVersion: '2.0.0',
		updateUrl: 'https://example.com/api/script/lx?key=test-key',
		hasUpdate: true,
		canAuto: true,
		updateKind: 'script',
		official: true,
	})
	assert.equal(elements.get('updateNow').style.display, '')
	assert.equal(elements.get('updateNow').disabled, false)
	assert.equal(elements.get('updateNow').textContent, '正常更新')
	assert.match(elements.get('updateModalBody').innerHTML, /正常更新（推荐）/)
	assert.match(elements.get('updateModalBody').innerHTML, /覆盖更新/)
	assert.equal(sandbox.updateModalItem.canAuto, true)
})

test('音源删除/更新会触发测试结果重新加载，新增音源不误清历史结果', () => {
	const sandbox = { Map }
	vm.runInNewContext([
		extract('function sourceStateMap(sources) {', 'async function loadState()'),
		'globalThis.sourceStateMap = sourceStateMap',
		'globalThis.testSourcesChanged = testSourcesChanged',
	].join('\n'), sandbox)
	const before = sandbox.sourceStateMap([
		{ name: 'a.js', size: 10, mtime: 100 },
		{ name: 'b.js', size: 20, mtime: 200 },
	])
	assert.equal(sandbox.testSourcesChanged(null, before), false)
	const added = sandbox.sourceStateMap([
		{ name: 'a.js', size: 10, mtime: 100 },
		{ name: 'b.js', size: 20, mtime: 200 },
		{ name: 'c.js', size: 30, mtime: 300 },
	])
	assert.equal(sandbox.testSourcesChanged(before, added), false)
	const removed = sandbox.sourceStateMap([{ name: 'a.js', size: 10, mtime: 100 }])
	assert.equal(sandbox.testSourcesChanged(added, removed), true)
	const updated = sandbox.sourceStateMap([
		{ name: 'a.js', size: 10, mtime: 101 },
		{ name: 'b.js', size: 20, mtime: 200 },
	])
	assert.equal(sandbox.testSourcesChanged(before, updated), true)
})

test('管理台不再显示平台排序、取链策略或冷却开关', () => {
	assert.doesNotMatch(html, /platformRouting/)
	assert.doesNotMatch(html, /取链策略/)
	assert.doesNotMatch(html, /平台顺序/)
	assert.doesNotMatch(html, /testSkipCooling/)
	assert.doesNotMatch(html, /冷却|半开|熔断/)
	assert.match(html, /音质封禁/)
	assert.match(html, /音源×平台×音质/)
	assert.match(script, /data-rreset-platform/)
	assert.match(script, /data-platform="\${esc\(platform\)}"/)
})

test('取链路由页提供路由概览和可展开的封禁详情', () => {
	assert.match(html, /runtimeStats/)
	assert.match(html, /runtimeExpandAllBtn/)
	assert.match(script, /rt-platform-badges/)
	assert.match(script, /data-rtoggle/)
	assert.match(script, /rt-detail/)
	assert.match(script, /data-rprobe-pair/)
})

test('测试结果只保留矩阵表格，不再渲染按音源折叠摘要', () => {
	assert.doesNotMatch(html, /testSourceSummary|test-source-summary/)
	assert.doesNotMatch(script, /renderTestSourceSummary|sourceGroupOf|createSourceHead|setSourceOpen|test-source-summary/)
	assert.doesNotMatch(css, /\.test-source-summary/)
	assert.match(html, /id="resultTable"/)
	assert.match(script, /function prepareGrid\(/)
})

test('管理台不再显示平台顺序拖拽标识', () => {
	assert.doesNotMatch(html, /platform-item|platform-routing/)
	assert.doesNotMatch(html, /拖动调整|第 . 顺位/)
})

test('筛选变更会清空批量勾选，测试中修改条件会停止旧任务', () => {
	assert.match(script, /function clearPickedSources\(\)/)
	assert.match(script, /clearPickedSources\(\)/)
	assert.match(script, /测试条件已更改，已停止上一轮测试/)
	assert.match(script, /发现条件变化就停掉旧任务/)
	assert.match(script, /function revealImportedSources\(/)
	assert.match(script, /revealImportedSources\(results\)/)
	assert.match(script, /const results = data\.results \|\| \[\]/)
})

test('确认输入框空值给出可见错误并保持弹窗，Esc 不连关底层弹窗', async () => {
	const elements = new Map()
	let keydownHandler = null
	const makeElement = id => {
		if (!elements.has(id)) {
			const attrs = new Map()
			const listeners = new Map()
			elements.set(id, {
				id, hidden: false, value: '', textContent: '', className: '', style: {},
				classList: { toggle() {} },
				focus() {},
				select() {},
				addEventListener(type, handler) { listeners.set(type, handler) },
				dispatch(type, event) { if (listeners.has(type)) listeners.get(type)(event) },
				setAttribute(name, value) { attrs.set(name, String(value)) },
				removeAttribute(name) { attrs.delete(name) },
				getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null },
			})
		}
		return elements.get(id)
	}
	const sandbox = {
		$: makeElement,
		document: { addEventListener(type, handler) { if (type === 'keydown') keydownHandler = handler } },
		requestAnimationFrame(callback) { callback() },
	}
	vm.runInNewContext(extract('let appDialogResolve = null;', '\nasync function api(path, opts) {'), sandbox)

	const pending = sandbox.promptDialog('重命名音源', 'old.js', { title: '重命名音源', okText: '重命名' })
	assert.equal(makeElement('appDialogMask').hidden, false)
	makeElement('appDialogInput').value = '   '
	makeElement('appDialogOk').dispatch('click')
	assert.equal(makeElement('appDialogMask').hidden, false)
	assert.equal(makeElement('appDialogError').hidden, false)
	assert.equal(makeElement('appDialogError').textContent, '内容不能为空')
	assert.equal(makeElement('appDialogInput').getAttribute('aria-invalid'), 'true')

	makeElement('appDialogInput').value = ' new.js '
	makeElement('appDialogInput').dispatch('input')
	assert.equal(makeElement('appDialogError').hidden, true)
	assert.equal(makeElement('appDialogInput').getAttribute('aria-invalid'), null)
	makeElement('appDialogOk').dispatch('click')
	assert.equal(await pending, 'new.js')

	const second = sandbox.confirmDialog('确认？', { title: '确认' })
	let immediateStopped = 0
	keydownHandler({
		key: 'Escape', preventDefault() {},
		stopImmediatePropagation() { immediateStopped += 1 },
	})
	assert.equal(immediateStopped, 1)
	assert.equal(await second, false)
})

test('详情按钮打开抽屉期间不禁用，关闭后能保留原触发焦点', async () => {
	let opened = null
	const trigger = { disabled: false }
	const sandbox = {
		document: { activeElement: trigger },
		state: { sources: [{ name: 'a.js' }] },
		toast() {},
		openSourceDetail(name) { opened = name },
	}
	vm.runInNewContext(extract('async function runSourceAction(action, name) {', '\nasync function inspectSource(name) {'), sandbox)
	await sandbox.runSourceAction('details', 'a.js')
	assert.equal(opened, 'a.js')
	assert.equal(trigger.disabled, false)

	let release
	const pending = new Promise(resolve => { release = resolve })
	sandbox.inspectSource = () => pending
	const running = sandbox.runSourceAction('inspect', 'a.js')
	assert.equal(trigger.disabled, true)
	release()
	await running
	assert.equal(trigger.disabled, false)
})

test('在线音源时间校验拒绝越界和空值，全选按钮文字随状态切换', async () => {
	const elements = new Map()
	const element = id => {
		if (!elements.has(id)) {
			elements.set(id, {
				value: '', checked: false, disabled: false, textContent: '',
			})
		}
		return elements.get(id)
	}
	const toasts = []
	let apiCalls = 0
	const sandbox = {
		$: element,
		ghaData: { repos: [{ fullName: 'a/b' }, { fullName: 'c/d' }], progress: { running: false } },
		ghaSelected: new Set(),
		toast(message, isErr) { toasts.push({ message, isErr }) },
		api() { apiCalls += 1; return Promise.resolve({ settings: {}, nextRunAt: 0 }) },
		ghaFillForm() {},
		ghaRenderStateLine() {},
	}
	vm.runInNewContext([
		extract('async function ghaSave() {', '\nasync function ghaScan() {'),
		extract('function ghaSyncButtons() {', '\nfunction ghaRenderRepos() {'),
	].join('\n'), sandbox)

	element('ghaTimes').value = ' '
	await sandbox.ghaSave()
	assert.equal(apiCalls, 0)
	assert.match(toasts[toasts.length - 1].message, /至少填写一个/)

	element('ghaTimes').value = '25:99'
	await sandbox.ghaSave()
	assert.equal(apiCalls, 0)
	assert.match(toasts[toasts.length - 1].message, /时间格式不对/)
	assert.match(toasts[toasts.length - 1].message, /00:00–23:59/)

	sandbox.ghaSelected = new Set(['a/b', 'c/d'])
	sandbox.ghaSyncButtons()
	assert.equal(element('ghaSelectAllBtn').textContent, '取消全选')
	sandbox.ghaSelected = new Set(['a/b'])
	sandbox.ghaSyncButtons()
	assert.equal(element('ghaSelectAllBtn').textContent, '全选')
})

test('已停用音源提供全部删除入口，详情抽屉挂载最近测试区块', () => {
	assert.match(html, /id="ghDisabledClearBtn"[^>]*disabled/)
	assert.match(html, /全部删除/)
	assert.match(script, /\/api\/sources\/delete-disabled/)
	assert.match(script, /data-drawer-tests/)
	assert.match(script, /function mountSourceTestSection\(name\)/)
	assert.match(script, /function renderSourceTestSection\(source, report\)/)
	// 抽屉里先给占位，再由 mountSourceTestSection 异步填充，打开时不能是空白区块。
	assert.match(script, /data-drawer-tests><h4>最近测试<\/h4>/)
	assert.match(css, /\.drawer-test-chip \.tm-tag\s*\{/)
})

test('详情抽屉的最近测试按音源过滤并汇总本轮结果', () => {
	const sandbox = {
		state: { platforms: [{ code: 'tx' }, { code: 'wy' }] },
		testStatusOf(r) {
			if (!r) return null
			if (r.skipped && r.failureKind === 'unsupported') return { cls: 'unsupported', text: '不支持', sub: '' }
			if (r.skipped) return { cls: 'skip', text: '跳过', sub: '' }
			if (r.degraded) return { cls: 'warn', text: '降级', sub: r.actualQuality || '' }
			if (r.ok) return { cls: 'ok', text: '通过', sub: '' }
			return { cls: 'bad', text: '失败', sub: '' }
		},
		clientColumnQuality: quality => quality,
		matrixQualityLabel: quality => ({ flac: '无损', '320k': '320K', '128k': '128K' })[quality] || quality,
		qualityRank: quality => ({ '128k': 0, '320k': 1, flac: 2 })[quality] ?? 9,
		platformNameOf: code => ({ tx: 'QQ音乐', wy: '网易云音乐' })[code] || code,
		fmtTime: ms => 'T' + ms,
		esc: value => String(value),
	}
	vm.runInNewContext(extract('function sourceTestRowsOf(report, source) {', '\nasync function mountSourceTestSection(name) {'), sandbox)
	const report = {
		updatedAt: 1000,
		results: [
			{ source: '甲', sourceFile: 'a.js', platform: 'tx', quality: 'flac', ok: true, kbps: 900 },
			{ source: '甲', sourceFile: 'a.js', platform: 'tx', quality: '320k', degraded: true, actualQuality: '128k', kbps: 128 },
			{ source: '甲', sourceFile: 'a.js', platform: 'wy', quality: '320k', error: '取链失败' },
			{ source: '乙', sourceFile: 'b.js', platform: 'tx', quality: 'flac', ok: true },
		],
		done: { sources: [{ sourceFile: 'a.js', total: 3, passed: 1, degraded: 1, failed: 1, skipped: 0 }] },
	}
	const htmlText = sandbox.renderSourceTestSection({ name: 'a.js', displayName: '甲' }, report)
	assert.match(htmlText, /可用 2\/3/)
	assert.match(htmlText, /通过 1/)
	assert.match(htmlText, /降级 1/)
	assert.match(htmlText, /失败 1/)
	assert.match(htmlText, /T1000/)
	assert.match(htmlText, /QQ音乐/)
	assert.match(htmlText, /网易云音乐/)
	assert.doesNotMatch(htmlText, /乙/, '其它音源的结果不能混进这个音源的详情')
	assert.equal(sandbox.sourceTestRowsOf(report, { name: 'a.js' }).length, 3)
	// 旧报告没有 sourceFile 时按展示名回退匹配
	assert.equal(sandbox.sourceTestRowsOf({ results: [{ source: '甲', platform: 'tx', quality: 'flac' }] }, { name: 'a.js', displayName: '甲' }).length, 1)

	const other = sandbox.renderSourceTestSection({ name: 'c.js', displayName: '丙' }, report)
	assert.match(other, /没有包含这个音源/)
	const empty = sandbox.renderSourceTestSection({ name: 'c.js', displayName: '丙' }, { results: [] })
	assert.match(empty, /还没有测试记录/)
})

test('日志重置会同时恢复顶部请求类型筛选', () => {
	const elements = new Map()
	const element = id => {
		if (!elements.has(id)) elements.set(id, { value: 'stale' })
		return elements.get(id)
	}
	let applied = 0
	const sandbox = {
		$: element,
		applyLogFilters() { applied += 1 },
	}
	vm.runInNewContext([
		"let logFilter = 'failed'; let logQ = 'x'; let logSource = 'x'; let logPlatform = 'x'; let logQuality = 'x'; let logError = 'x';",
		extract('function resetLogFilters() {', '\n\nfunction logExportUrl'),
		'globalThis.getState = () => ({ logFilter, logQ, logSource, logPlatform, logQuality, logError });',
	].join('\n'), sandbox)
	sandbox.resetLogFilters()
	assert.equal(applied, 1)
	const resetState = sandbox.getState()
	assert.equal(resetState.logFilter, 'all')
	assert.equal(resetState.logQ, '')
	assert.equal(resetState.logSource, '')
	assert.equal(resetState.logPlatform, '')
	assert.equal(resetState.logQuality, '')
	assert.equal(resetState.logError, '')
	assert.match(script, /logFilter = 'all';/)
})

test('清空测试结果前会二次确认，取消时不清空也不发请求', async () => {
	let confirmed = null
	let cleared = 0
	let requests = 0
	const sandbox = {
		confirmDialog(message, options) { confirmed = { message, options }; return confirmedReply },
		clearResults() { cleared += 1 },
		api() { requests += 1; return Promise.resolve({}) },
		toast() {}, testLoadSeq: 0, testResultsLoaded: false,
	}
	let confirmedReply = Promise.resolve(false)
	vm.runInNewContext(extract('async function clearTestResults() {', "\n$('clearTest').onclick"), sandbox)
	await sandbox.clearTestResults()
	assert.equal(cleared, 0)
	assert.equal(requests, 0)
	assert.equal(confirmed.options.danger, true)

	confirmedReply = Promise.resolve(true)
	await sandbox.clearTestResults()
	assert.equal(cleared, 1)
	assert.equal(requests, 1)
})

test('重复扫描遮罩只关去重弹窗，Esc 也能关闭它', () => {
	assert.match(script, /if \(id === 'dedupeModalMask'\) closeDedupeModal\(\);\s*else if \(id === 'onlineModalMask'\) closeOnlineModal\(\);/)
	assert.match(script, /layer\.id === 'dedupeModalMask'\) closeDedupeModal\(\)/)
	assert.match(script, /event\.stopImmediatePropagation\(\)/)
})

test('音源勾选支持 Shift 连选、Ctrl 点选和按住滑动多选', async () => {
	const boxes = ['a', 'b', 'c', 'd', 'e'].map(name => {
		const row = {
			closest(selector) { return selector === '.source-row' || selector === '#sourceList .source-row' ? this : null },
			querySelector(selector) { return selector === 'input[data-pick]' ? box : null },
		}
		const box = {
			name,
			checked: false,
			row,
			getAttribute(attr) { return attr === 'data-pick' ? name : null },
			closest(selector) {
				if (selector === 'input[data-pick]') return this
				if (selector === '.source-row') return row
				return null
			},
		}
		return box
	})
	let pointerTarget = null
	const windowListeners = new Map()
	const bodyClasses = new Set()
	const sandbox = {
		$: () => null,
		document: {
			querySelectorAll: () => boxes,
			elementFromPoint: () => pointerTarget,
			body: {
				classList: {
					add: name => bodyClasses.add(name),
					remove: name => bodyClasses.delete(name),
				},
			},
		},
		window: {
			addEventListener: (type, handler) => windowListeners.set(type, handler),
			removeEventListener: type => windowListeners.delete(type),
			getSelection: () => ({ removeAllRanges() {} }),
		},
		setTimeout,
	}
	vm.runInNewContext([
		"let pickedSources = new Set(); let sourcePickAnchor = null; let sourcePickDrag = null; let sourcePickSuppressClick = false; let sourcePickGesturesBound = false; let updateCount = 0; function updatePickHint() { updateCount += 1; }",
		extract('function sourcePickBoxes() {', '\nlet sourceUpdates = {};'),
		"globalThis.snapshot = () => ({ picked: Array.from(pickedSources).sort(), anchor: sourcePickAnchor, checked: Array.from(document.querySelectorAll('x')).map(box => box.checked), updates: updateCount, suppress: sourcePickSuppressClick });",
		"globalThis.boxAt = index => document.querySelectorAll('x')[index];",
		'globalThis.setState = (picked, anchor) => { pickedSources = new Set(picked); sourcePickAnchor = anchor; };',
	].join('\n'), sandbox)

	const wrap = {
		handlers: {},
		addEventListener(type, handler) { this.handlers[type] = handler },
	}
	sandbox.bindSourcePickGestures(wrap)
	const click = (target, options) => wrap.handlers.click(Object.assign({
		target, shiftKey: false, ctrlKey: false, metaKey: false,
		preventDefault() {}, stopPropagation() {},
	}, options || {}))

	const boxAt = index => sandbox.boxAt(index)
	const snap = () => JSON.parse(JSON.stringify(sandbox.snapshot()))
	boxAt(0).checked = true
	click(boxAt(0))
	assert.deepEqual(snap().picked, ['a'])
	assert.equal(snap().anchor, 'a')

	click(boxAt(2).row, { ctrlKey: true })
	assert.deepEqual(snap().picked, ['a', 'c'])
	assert.equal(snap().anchor, 'c')

	boxAt(4).checked = true
	click(boxAt(4), { shiftKey: true })
	assert.deepEqual(snap().picked, ['a', 'c', 'd', 'e'])
	assert.equal(snap().anchor, 'c')
	assert.deepEqual(snap().checked, [true, false, true, true, true])

	sandbox.setState([], null)
	boxes.forEach(box => { box.checked = false })
	pointerTarget = boxAt(0).row
	wrap.handlers.pointerdown({
		pointerType: 'mouse', button: 0, pointerId: 7, clientX: 5, clientY: 10,
		target: boxAt(0), preventDefault() {},
	})
	sandbox.onSourcePickPointerMove({ pointerId: 7, clientX: 5, clientY: 30, preventDefault() {} })
	pointerTarget = boxAt(1).row
	sandbox.onSourcePickPointerMove({ pointerId: 7, clientX: 5, clientY: 50, preventDefault() {} })
	pointerTarget = boxAt(2).row
	sandbox.onSourcePickPointerMove({ pointerId: 7, clientX: 5, clientY: 70, preventDefault() {} })
	assert.ok(bodyClasses.has('source-pick-dragging'))
	sandbox.finishSourcePickDrag({ pointerId: 7 })
	assert.equal(bodyClasses.has('source-pick-dragging'), false)
	assert.deepEqual(snap().picked, ['a', 'b', 'c'])
	assert.equal(snap().suppress, true)

	// 拖动结束后浏览器可能补发 click，不能被它把刚刷出来的状态又改掉。
	boxAt(0).checked = false
	click(boxAt(0))
	assert.deepEqual(snap().picked, ['a', 'b', 'c'])
	assert.equal(boxAt(0).checked, true)
	await new Promise(resolve => setTimeout(resolve, 0))
	assert.equal(snap().suppress, false)
})

test('日志页默认收起高级诊断，导入函数归回音源模块', () => {
	assert.match(html, /<details class="log-advanced" id="logAdvanced">/)
	const logsScript = fs.readFileSync(path.join(jsDir, '30-logs.js'), 'utf8')
	const coreScript = fs.readFileSync(path.join(jsDir, '00-core.js'), 'utf8')
	const advancedAt = html.indexOf('id="logAdvanced"')
	const analyticsAt = html.indexOf('id="logAnalytics"')
	const quotaAt = html.indexOf('id="logSourceLimit"')
	const searchAt = html.indexOf('id="logSearch"')
	assert.ok(advancedAt > 0 && analyticsAt > advancedAt && quotaAt > analyticsAt && searchAt > quotaAt)
	assert.match(logsScript, /const advanced = \$\('logAdvanced'\);[\s\S]*?if \(advanced && !advanced\.open\) return;/)
	assert.match(logsScript, /\$\('logAdvanced'\)\.addEventListener\('toggle'/)
	assert.doesNotMatch(logsScript, /function importFiles\(/)
	assert.doesNotMatch(logsScript, /function importUrls\(/)
	assert.doesNotMatch(logsScript, /function revealImportedSources\(/)
	assert.match(coreScript, /function revealImportedSources\(/)
	assert.match(coreScript, /async function importFiles\(/)
	assert.match(coreScript, /async function importUrls\(/)
})

test('导入后去测试会按当前音源名重新解析，自动替换后不再拿旧文件名报错', () => {
	const coreScript = fs.readFileSync(path.join(jsDir, '00-core.js'), 'utf8')
	assert.match(coreScript, /function resolveCurrentSourceName\(/)
	assert.match(coreScript, /async function startImportedSourceTest\(/)
	assert.match(coreScript, /await loadState\(\);\r?\n    const name = resolveCurrentSourceName\(item\.name, item\.meta && item\.meta\.name\);/)
	const helper = coreScript.slice(
		coreScript.indexOf('function resolveCurrentSourceName('),
		coreScript.indexOf('async function startImportedSourceTest('),
	)
	const sandbox = {
		state: {
			sources: [
				{ name: '星澜聚合音源 (StellarWave).js', displayName: '星澜聚合音源 (StellarWave)' },
				{ name: '墨澜聚合音源.js', displayName: '墨澜聚合音源' },
			],
		},
	}
	vm.runInNewContext(helper, sandbox)
	assert.equal(
		sandbox.resolveCurrentSourceName('星澜聚合音源 (StellarWave)-2.js', '星澜聚合音源 (StellarWave)'),
		'星澜聚合音源 (StellarWave).js',
	)
	assert.equal(
		sandbox.resolveCurrentSourceName('墨澜聚合音源-2.js', null),
		'墨澜聚合音源.js',
	)
	assert.equal(sandbox.resolveCurrentSourceName('已删除音源.js', '不存在'), '已删除音源.js')
	const importUrlsBody = coreScript.slice(
		coreScript.indexOf('async function importUrls()'),
		coreScript.indexOf('async function importUrls()') + 900,
	)
	assert.ok(
		importUrlsBody.indexOf('await loadState()') < importUrlsBody.indexOf('renderImportResults(results)'),
		'链接导入应先刷新音源列表，再渲染“去测试”按钮',
	)
})

test('取链顺序定时刷新不重建未变内容并保留滚动位置', () => {
	const updatesScript = fs.readFileSync(path.join(jsDir, '20-updates.js'), 'utf8')
	assert.match(updatesScript, /function setHtmlKeepingScroll\(/)
	assert.match(updatesScript, /setHtmlKeepingScroll\(wrap, `<div class="routing-table-wrap">/)
	assert.match(updatesScript, /setHtmlKeepingScroll\(wrap, `<div class="runtime-head">/)
	assert.doesNotMatch(updatesScript, /wrap\.innerHTML = `<div class="(?:routing-table-wrap|runtime-head)">/)
	const helper = updatesScript.slice(
		updatesScript.indexOf('const switchHtmlCache'),
		updatesScript.indexOf('function renderRoutingColumns()'),
	)
	const sandbox = {}
	vm.runInNewContext(helper, sandbox)
	const inner = { scrollTop: 120, scrollLeft: 8 }
	let writes = 0
	const el = {
		scrollTop: 260,
		scrollLeft: 0,
		querySelector(selector) { return selector === '.routing-table-wrap' ? inner : null },
		get innerHTML() { return this.html || '' },
		set innerHTML(value) { writes += 1; this.html = value },
	}
	assert.equal(sandbox.setHtmlKeepingScroll(el, '<div class="routing-table-wrap"></div>', '.routing-table-wrap'), true)
	assert.equal(writes, 1)
	assert.equal(inner.scrollTop, 120)
	assert.equal(inner.scrollLeft, 8)
	inner.scrollTop = 200
	assert.equal(sandbox.setHtmlKeepingScroll(el, '<div class="routing-table-wrap"></div>', '.routing-table-wrap'), false)
	assert.equal(writes, 1, '内容未变化时不应重建 DOM')
	assert.equal(inner.scrollTop, 200)
})
