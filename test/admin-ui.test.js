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

test('测试表单、进度和日志详情具有可访问名称与状态语义', () => {
	for (const id of ['testSource', 'testPlatform', 'testQuality', 'testKeyword', 'testKeywordWy', 'testSkipCooling']) {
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

test('平台顺序保存会忽略过期响应', async () => {
	let codes = ['wy', 'kg']
	const requests = []
	const box = { querySelectorAll: () => codes.map(code => ({ dataset: { code } })) }
	const sandbox = {
		$: () => box,
		state: { platformOrder: [] },
		toast() {},
		renderSwitch() {},
		api: (url, options) => new Promise(resolve => requests.push({ order: JSON.parse(options.body).order, resolve })),
	}
	vm.runInNewContext(extract('let platformOrderSaveSeq = 0;', '\n\n// ---- 客户端请求日志'), sandbox)

	const first = sandbox.savePlatformOrder()
	codes = ['kg', 'wy']
	const second = sandbox.savePlatformOrder()
	requests[1].resolve({ order: ['kg', 'wy'] })
	await second
	requests[0].resolve({ order: ['wy', 'kg'] })
	await first
	assert.deepEqual(Array.from(sandbox.state.platformOrder), ['kg', 'wy'])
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

test('平台顺序支持 Alt 加方向键调整并保存', () => {
	const handlers = new Map()
	const moves = []
	let saves = 0
	const previous = { classList: { contains: () => false } }
	const next = { classList: { contains: () => false }, nextSibling: null }
	const item = {
		dataset: { code: 'wy' },
		previousElementSibling: previous,
		nextElementSibling: next,
		getAttribute: () => 'true',
		addEventListener(name, handler) { handlers.set(name, handler) },
		focus() {},
	}
	const box = {
		dataset: {},
		querySelectorAll(selector) { return selector.includes('[draggable]') ? [item] : [item, previous, next] },
		addEventListener() {},
		insertBefore(...args) { moves.push(args) },
	}
	const sandbox = {
		refreshPlatformOrderLabels() {},
		savePlatformOrder() { saves += 1 },
	}
	vm.runInNewContext(extract('function initPlatformDrag(box) {', '\n\nlet platformOrderSaveSeq'), sandbox)
	sandbox.initPlatformDrag(box)

	let prevented = 0
	handlers.get('keydown')({ key: 'ArrowLeft', altKey: false, preventDefault() { prevented += 1 } })
	assert.equal(moves.length, 0)
	assert.equal(saves, 0)

	handlers.get('keydown')({ key: 'ArrowLeft', altKey: true, preventDefault() { prevented += 1 } })
	assert.deepEqual(moves, [[item, previous]])
	assert.equal(saves, 1)
	assert.equal(prevented, 1)
})
