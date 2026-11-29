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
	const req = new EventEmitter()
	req.method = 'GET'
	req.url = '/api/test/stream?' + new URLSearchParams(query).toString()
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

const uiScript = fs.readFileSync(path.join(__dirname, '../src/admin/public/assets/admin.js'), 'utf8').replace(/\r\n/g, '\n')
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
		if (!elements.has(id)) elements.set(id, { value: '', textContent: '', innerHTML: '', style: {}, disabled: false, checked: false })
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
		state: { qualities: ['flac'] },
		es: null,
		replacePending: false,
		testLoadSeq: 0,
		testResultsLoaded: false,
		groups: new Map(),
		sourceGroups: new Map(),
		groupCount: 0,
		latestTestResults: new Map(),
		updateTestToggles() {},
		clearResults() { sandbox.stopActiveTest() },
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
