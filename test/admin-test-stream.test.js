'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const { EventEmitter } = require('node:events')

const adminPath = require.resolve('../src/admin/index')
const testerPath = require.resolve('../src/admin/tester')
const resultsPath = require.resolve('../src/admin/test-results')

const invokeStream = (admin, query) => new Promise(resolve => {
	let status = 0
	let payload = ''
	const res = new EventEmitter()
	res.writableEnded = false
	res.writeHead = code => { status = code }
	res.write = data => { payload += data }
	res.end = data => {
		if (data) payload += data
		res.writableEnded = true
		resolve({ status, payload })
	}
	const params = new URLSearchParams()
	for (const [key, value] of Object.entries(query)) {
		if (Array.isArray(value)) value.forEach(item => params.append(key, item))
		else params.set(key, String(value))
	}
	const req = new EventEmitter()
	req.method = 'GET'
	req.url = '/api/test/stream?' + params.toString()
	req.headers = {}
	admin.handle(req, res)
})

test('测试流可由当前页面替换，旧结果不会污染新测试', async t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unm-admin-test-stream-'))
	const previous = {
		LX_SOURCES_DIR: process.env.LX_SOURCES_DIR,
		LX_ROUTING_CONFIG_FILE: process.env.LX_ROUTING_CONFIG_FILE,
	}
	process.env.LX_SOURCES_DIR = dir
	process.env.LX_ROUTING_CONFIG_FILE = path.join(dir, '.routing-config.json')
	for (const file of [adminPath, testerPath, resultsPath, require.resolve('../src/admin/source-service'), require.resolve('../src/admin/sources')]) {
		delete require.cache[file]
	}
	const tester = require(testerPath)
	const results = require(resultsPath)
	const admin = require(adminPath)
	const runs = []
	let beginCalls = 0
	let finishCalls = 0
	t.mock.method(results, 'begin', () => { beginCalls += 1 })
	t.mock.method(results, 'finish', () => { finishCalls += 1 })
	t.mock.method(results, 'record', () => {})
	t.mock.method(tester, 'run', (options, emit, control) => new Promise(resolve => {
		runs.push({ options, emit, control, finish: () => {
			emit('done', { total: 0, passed: 0, degraded: 0, skipped: 0, ms: 1 })
			resolve()
		} })
	}))
	const waitForRuns = async count => {
		for (let i = 0; i < 100 && runs.length < count; i += 1) {
			await new Promise(resolve => setImmediate(resolve))
		}
		return runs.length
	}
	const pending = []
	try {
		pending.push(invokeStream(admin, { source: 'old.js' }))
		assert.equal(await waitForRuns(1), 1)
		const busy = await invokeStream(admin, { source: 'other.js' })
		assert.equal(busy.status, 200)
		assert.match(busy.payload, /event: error/)
		assert.match(busy.payload, /已有音源测试正在运行/)

		pending.push(invokeStream(admin, { source: 'new.js', replace: 'true' }))
		await waitForRuns(2)
		if (runs.length < 2) assert.fail(JSON.stringify(await pending[1]))
		assert.equal(runs[0].control.aborted, true)
		runs[0].finish()
		assert.doesNotMatch((await pending[0]).payload, /event: done/)
		assert.equal(finishCalls, 0, '旧测试结束不能提前结束新测试')

		const stillBusy = await invokeStream(admin, { source: 'third.js' })
		assert.match(stillBusy.payload, /已有音源测试正在运行/)
		runs[1].finish()
		await pending[1]
		assert.equal(beginCalls, 2)
		assert.equal(finishCalls, 1)
	}
	finally {
		for (const run of runs) run.finish()
		await Promise.race([
			Promise.allSettled(pending),
			new Promise(resolve => setTimeout(resolve, 100)),
		])
		for (const file of [adminPath, testerPath, resultsPath, require.resolve('../src/admin/source-service'), require.resolve('../src/admin/sources')]) {
			delete require.cache[file]
		}
		fs.rmSync(dir, { recursive: true, force: true })
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key]
			else process.env[key] = value
		}
	}
})

const uiDir = path.join(__dirname, '../src/admin/public/assets/js')
const uiScript = fs.readdirSync(uiDir)
	.filter(name => name.endsWith('.js'))
	.sort()
	.map(name => fs.readFileSync(path.join(uiDir, name), 'utf8'))
	.join('\n')
	.replace(/\r\n/g, '\n')
const extract = (start, end) => {
	const from = uiScript.indexOf(start)
	const to = uiScript.indexOf(end, from)
	assert.ok(from >= 0 && to > from, `无法提取前端测试逻辑: ${start}`)
	return uiScript.slice(from, to)
}
const stopSource = extract('const stopActiveTest = message => {', "\n$('testSource').addEventListener")
const clearSource = extract('function clearResults() {', '\n\nasync function clearTestResults')
const startSource = extract('function startTest() {', "\n$('startTest').onclick")

const setupUi = () => {
	const elements = new Map()
	const element = id => {
		if (!elements.has(id)) elements.set(id, { value: '', textContent: '', innerHTML: '', style: {}, disabled: false, checked: false, querySelector: () => ({ innerHTML: '' }) })
		return elements.get(id)
	}
	element('testSource').value = 'old.js'
	element('testPlatform').value = 'all'
	element('testQuality').value = 'all'
	element('testKeyword').value = '晴天'
	element('testKeywordWy').value = '十年'
	element('testSkipCooling').checked = true
	element('startTest').disabled = true
	const streams = []
	class FakeEventSource {
		constructor(url) {
			this.url = url
			this.listeners = new Map()
			this.closed = false
			streams.push(this)
		}
		addEventListener(name, handler) { this.listeners.set(name, handler) }
		close() { this.closed = true }
		emit(name, data) { this.listeners.get(name)?.({ data: JSON.stringify(data) }) }
	}
	const sandbox = {
		$: element,
		URLSearchParams,
		EventSource: FakeEventSource,
		state: { qualities: ['flac'], sources: [] },
		pickedSources: new Set(),
		es: null,
		replacePending: false,
		testLoadSeq: 0,
		testResultsLoaded: false,
		groups: new Map(),
		sourceGroups: new Map(),
		testSearches: new Map(),
		testColumns: [],
		testSourceCount: 0,
		groupCount: 0,
		latestTestResults: new Map(),
		renderTestMeta() {},
		updateTestToggles() {},
		updateTestCounts() {},
		clearResults() { sandbox.stopActiveTest() },
			// 抽屉里的“最近测试”缓存失效钩子，与测试流控制无关，stub 掉即可。
			invalidateSourceTestReport() {},
		prepareGrid() {},
		addResult() {},
		esc: value => String(value),
		loadState: async () => {},
		toast() {},
	}
	vm.runInNewContext(`${stopSource}\n${clearSource}\n${startSource}\nglobalThis.stop = stopActiveTest; globalThis.start = startTest`, sandbox)
	return { sandbox, elements, streams }
}

test('清空进行中的测试会恢复开始按钮', () => {
	const { sandbox, elements, streams } = setupUi()
	let closed = 0
	sandbox.es = { close() { closed += 1 } }
	sandbox.clearResults()
	assert.equal(closed, 1)
	assert.equal(sandbox.es, null)
	assert.equal(sandbox.replacePending, true)
	assert.equal(elements.get('startTest').disabled, false)
	assert.equal(streams.length, 0)
})

test('旧测试的迟到事件不能关闭新音源测试或改变按钮状态', () => {
	const { sandbox, elements, streams } = setupUi()
	sandbox.start()
	elements.get('testSource').value = 'new.js'
	sandbox.start()
	assert.equal(streams.length, 2)
	assert.equal(streams[0].closed, true)
	assert.match(streams[1].url, /source=new\.js/)
	assert.match(streams[1].url, /replace=true/)

	streams[0].emit('done', { total: 0, passed: 0, degraded: 0, skipped: 0, ms: 1 })
	assert.equal(streams[1].closed, false)
	assert.equal(sandbox.es, streams[1])
	assert.equal(elements.get('startTest').disabled, true)

	streams[1].emit('error', { message: '测试失败' })
	assert.equal(sandbox.es, null)
	assert.equal(elements.get('startTest').disabled, false)
	assert.equal(elements.get('statusLine').textContent, '测试失败')
})
test('测试选中音源会作为多个 source 参数启动同一条测试流', () => {
	const { sandbox, elements, streams } = setupUi()
	sandbox.pickedSources = new Set(['a.js', 'b.js'])
	sandbox.state.sources = [{ name: 'a.js' }, { name: 'b.js' }]
	elements.get('testSource').value = '__picked__'
	elements.get('testPlatform').value = 'all'
	elements.get('testQuality').value = 'flac'
	sandbox.start()
	assert.equal(streams.length, 1)
	const url = new URL(streams[0].url, 'http://localhost')
	assert.deepEqual(url.searchParams.getAll('source'), ['a.js', 'b.js'])
	assert.equal(url.searchParams.get('replace'), 'false')
})

test('全量矩阵测试按音源数量放宽总预算，避免测到一半被总超时打断', async t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unm-admin-test-budget-'))
	const previous = {
		LX_SOURCES_DIR: process.env.LX_SOURCES_DIR,
		LX_ROUTING_CONFIG_FILE: process.env.LX_ROUTING_CONFIG_FILE,
	}
	process.env.LX_SOURCES_DIR = dir
	process.env.LX_ROUTING_CONFIG_FILE = path.join(dir, '.routing-config.json')
	const modules = [adminPath, testerPath, resultsPath, require.resolve('../src/admin/source-service'), require.resolve('../src/admin/sources')]
	for (const file of modules) delete require.cache[file]
	const tester = require(testerPath)
	const results = require(resultsPath)
	const admin = require(adminPath)
	const sources = require('../src/admin/sources')
	let captured = null
	t.mock.method(results, 'begin', () => {})
	t.mock.method(results, 'finish', () => {})
	t.mock.method(results, 'record', () => {})
	t.mock.method(sources, 'sortedEntries', () => Array.from({ length: 33 }, (_, index) => ({ name: `source-${index}.js` })))
	t.mock.method(tester, 'run', (options, emit) => {
		captured = options
		emit('done', { total: 0, passed: 0, degraded: 0, failed: 0, skipped: 0, ms: 1 })
		return Promise.resolve()
	})
	try {
		const response = await invokeStream(admin, { source: 'all', platform: 'all', quality: 'all' })
		assert.equal(response.status, 200)
		assert.ok(captured, '应该调用 tester.run')
		assert.equal(captured.totalTimeout, 33 * 90000)
		assert.match(response.payload, /event: done/)
	}
	finally {
		for (const file of modules) delete require.cache[file]
		fs.rmSync(dir, { recursive: true, force: true })
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key]
			else process.env[key] = value
		}
	}
})

test('重复 source 查询参数会作为多音源 scope 传给 tester', async t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unm-admin-test-scope-'))
	const previous = {
		LX_SOURCES_DIR: process.env.LX_SOURCES_DIR,
		LX_ROUTING_CONFIG_FILE: process.env.LX_ROUTING_CONFIG_FILE,
	}
	process.env.LX_SOURCES_DIR = dir
	process.env.LX_ROUTING_CONFIG_FILE = path.join(dir, '.routing-config.json')
	const modules = [adminPath, testerPath, resultsPath, require.resolve('../src/admin/source-service'), require.resolve('../src/admin/sources')]
	for (const file of modules) delete require.cache[file]
	const tester = require(testerPath)
	const results = require(resultsPath)
	const admin = require(adminPath)
	t.mock.method(results, 'begin', () => {})
	t.mock.method(results, 'finish', () => {})
	t.mock.method(results, 'record', () => {})
	let captured = null
	t.mock.method(tester, 'run', (options, emit) => {
		captured = options
		emit('plan', { sources: ['A', 'B'], platforms: ['wy'], quality: 'flac', planned: 2, concurrency: 6 })
		emit('done', { total: 0, passed: 0, degraded: 0, failed: 0, skipped: 0, ms: 1 })
		return Promise.resolve()
	})
	try {
		const response = await invokeStream(admin, { source: ['a.js', 'b.js'], platform: 'all', quality: 'flac' })
		assert.equal(response.status, 200)
		assert.ok(captured, '应该调用 tester.run')
		assert.deepEqual(captured.scope, ['a.js', 'b.js'])
		assert.equal(captured.totalTimeout, 240000)
		assert.match(response.payload, /event: done/)
	}
	finally {
		for (const file of modules) delete require.cache[file]
		fs.rmSync(dir, { recursive: true, force: true })
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key]
			else process.env[key] = value
		}
	}
})
