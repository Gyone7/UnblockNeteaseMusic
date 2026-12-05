'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const publicDir = path.join(__dirname, '../src/admin/public')
const html = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8')
const css = fs.readFileSync(path.join(publicDir, 'assets/admin.css'), 'utf8')
const script = fs.readFileSync(path.join(publicDir, 'assets/admin.js'), 'utf8').replace(/\r\n/g, '\n')
const extract = (start, end) => {
	const from = script.indexOf(start)
	const to = script.indexOf(end, from)
	assert.ok(from >= 0 && to > from, `无法提取前端逻辑: ${start}`)
	return script.slice(from, to)
}

test('管理台保留原生静态资源并提供完整的标签页语义', () => {
	assert.equal((html.match(/class="tab(?:\s|\")/g) || []).length, 4)
	for (const view of ['manage', 'test', 'switch', 'logs']) {
		assert.match(html, new RegExp(`id="tab-${view}"[^>]*aria-controls="view-${view}"`))
		assert.match(html, new RegExp(`id="view-${view}"[^>]*aria-labelledby="tab-${view}"`))
	}
	assert.match(html, /class="skip-link" href="#mainContent"/)
	assert.doesNotMatch(html, /<(?:script|link)[^>]+(?:src|href)="https?:\/\//)
})

test('在线音源提供手动仓库、批量分析和逐条勾选导入', () => {
	for (const id of ['ghManualRepo', 'ghManualAnalyzeBtn', 'ghRateStatus', 'ghAnalysis', 'ghAnalysisStatus', 'ghSelectAllBtn', 'ghImportSelectedBtn', 'ghAnalysisClearBtn', 'ghAnalyzeResultsBtn', 'ghAnalyzeMissingBtn', 'ghCleanUnanalyzedBtn', 'ghStopAnalysisBtn']) {
		assert.ok(html.includes(`id="${id}"`), `缺少在线音源控件 ${id}`)
	}
	assert.match(html, /检索后自动分析并导入可用脚本/)
	assert.match(html, /分析未分析/)
	assert.match(html, /清理未分析/)
	assert.match(script, /data-repo-analyze/)
	assert.match(script, /data-gh-select/)
	assert.match(script, /data-gh-import-one/)
	assert.match(script, /function ghAnalyzeRepo/)
	assert.match(script, /function ghStartBatchAnalysis/)
	assert.match(script, /remove-unanalyzed/)
	assert.match(script, /ghShowInvalid/)
	assert.match(script, /function ghImportPaths/)
	assert.match(script, /ghShowRate/)
	assert.match(script, /candidateTotal/)
	assert.match(script, /命中 15 分钟检索缓存/)
	assert.match(html, /导入后自动解析能力并体检/)
	assert.match(script, /function autoJobOf/)
	assert.match(script, /function scheduleAutoRefresh/)
	assert.match(script, /function ghWatchHarvest/)
	assert.match(script, /autoImport: true/)
})

test('音源卡片显示元数据提示，管理端口不再写死', () => {
	assert.match(script, /const warnings = sourceMetaWarnings\(s\);/)
	assert.match(script, /if \(warnings\) badges\.push\(warnings\);/)
	assert.match(script, /adminPort\.textContent = String\(state\.adminPort/)
	assert.match(script, /proxyPort\.textContent = String\(state\.proxyPort/)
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

test('官方更新提示提供直链更新按钮', () => {
	const elements = new Map()
	const element = id => {
		if (!elements.has(id)) elements.set(id, { style: {}, textContent: '', innerHTML: '', href: '', className: '', disabled: false })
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
		'globalThis.openOfficial = openOfficialAlertModal',
	].join('\n'), sandbox)

	sandbox.openOfficial({ name: 'official.js', displayName: '官方音源', version: '1.0.0' }, {
		updateUrl: 'https://example.com/api/script/lx?key=test-key',
		log: '发现新版本',
	})
	assert.equal(elements.get('updateNow').style.display, '')
	assert.equal(elements.get('updateNow').disabled, false)
	assert.equal(elements.get('updateNow').textContent, '立即更新（直链）')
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

test('测试结果音源摘要支持 Enter 和空格展开', () => {
	const handlers = new Map()
	const attributes = new Map()
	const toggle = { classList: { toggle() {} } }
	const head = {
		className: '',
		dataset: {},
		innerHTML: '',
		classList: { toggle() {} },
		setAttribute(name, value) { attributes.set(name, String(value)) },
		getAttribute(name) { return attributes.get(name) || null },
		querySelector(selector) {
			if (selector === '.src-toggle') return toggle
			if (selector === '.src-head-total') return { textContent: '' }
			if (selector === '.src-head-plats') return {}
			return null
		},
		addEventListener(name, handler) { handlers.set(name, handler) },
	}
	const sandbox = {
		document: { createElement: () => head },
		$: () => ({ appendChild() {} }),
		esc: value => String(value),
		sourceGroups: new Map(),
		updateTestToggles() {},
	}
	vm.runInNewContext([
		extract('function sourceGroupOf(source) {', '\n\nfunction createSourceHead'),
		extract('function createSourceHead(source) {', '\n\nfunction setSourceOpen'),
		extract('function setSourceOpen(sg, open) {', '\n\n// One summary line'),
		'globalThis.create = createSourceHead',
	].join('\n'), sandbox)

	const group = sandbox.create('lx.js')
	assert.equal(head.tabIndex, 0)
	assert.equal(head.getAttribute('role'), 'button')
	assert.equal(head.getAttribute('aria-expanded'), 'false')
	const row = { hidden: false }
	group.rows.push(row)

	let prevented = 0
	handlers.get('keydown')({ key: 'Enter', preventDefault() { prevented += 1 } })
	assert.equal(group.open, true)
	assert.equal(row.hidden, false)
	assert.equal(head.getAttribute('aria-expanded'), 'true')
	assert.match(head.getAttribute('aria-label'), /^收起/)

	handlers.get('keydown')({ key: ' ', preventDefault() { prevented += 1 } })
	assert.equal(group.open, false)
	assert.equal(row.hidden, true)
	assert.equal(head.getAttribute('aria-expanded'), 'false')
	assert.equal(prevented, 2)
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
	assert.match(script, /revealImportedSources\(data\.results \|\| \[\]\)/)
})
