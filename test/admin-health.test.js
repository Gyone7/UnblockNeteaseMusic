'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { EventEmitter } = require('node:events')

const adminPath = require.resolve('../src/admin/index')

test('测试 SSE 断连立即结束持久状态，并拒绝重叠测试', async t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unm-admin-sse-'))
	const previous = process.env.LX_SOURCES_DIR
	process.env.LX_SOURCES_DIR = dir
	delete require.cache[adminPath]
	const admin = require(adminPath)
	const tester = require('../src/admin/tester')
	const results = require('../src/admin/test-results')
	let control
	let release
	t.mock.method(tester, 'run', async (_options, _emit, current) => {
		control = current
		return new Promise(resolve => { release = resolve })
	})
	const response = () => {
		const res = new EventEmitter()
		res.output = ''
		res.writeHead = code => { res.statusCode = code }
		res.write = data => { res.output += data }
		res.end = data => { if (data) res.output += data; res.writableEnded = true }
		res.writableEnded = false
		return res
	}
	const request = () => Object.assign(new EventEmitter(), { method: 'GET', url: '/api/test/stream', headers: {} })
	try {
		const res = response()
		const running = admin.handle(request(), res)
		while (!control) await new Promise(resolve => setImmediate(resolve))
		assert.equal(results.snapshot().running, true)
		const overlap = response()
		await admin.handle(request(), overlap)
		assert.equal(overlap.statusCode, 200)
		assert.match(overlap.output, /event: error/)
		assert.match(overlap.output, /已有音源测试正在运行/)
		res.emit('close')
		assert.equal(control.aborted, true)
		assert.equal(results.snapshot().running, false, 'disconnect must not wait for source cancellation')
		release({})
		await running
		assert.equal(results.snapshot().running, false)
	}
	finally {
		if (release) release({})
		delete require.cache[adminPath]
		fs.rmSync(dir, { recursive: true, force: true })
		if (previous === undefined) delete process.env.LX_SOURCES_DIR
		else process.env.LX_SOURCES_DIR = previous
	}
})

test('日志 SSE 不随请求体结束提前退订，只在响应关闭时清理', async t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unm-admin-log-sse-'))
	const previous = process.env.LX_SOURCES_DIR
	process.env.LX_SOURCES_DIR = dir
	delete require.cache[adminPath]
	const admin = require(adminPath)
	const logs = require('../src/admin/logs')
	let listener
	let unsubscribed = 0
	t.mock.method(logs, 'subscribe', callback => { listener = callback; return () => { unsubscribed++ } })
	const req = Object.assign(new EventEmitter(), { method: 'GET', url: '/api/logs/stream', headers: {} })
	const res = new EventEmitter()
	let output = ''
	res.writeHead = () => {}
	res.write = chunk => { output += chunk }
	res.end = () => {}
	try {
		admin.handle(req, res)
		req.emit('close')
		listener()
		assert.match(output, /logs-update/)
		assert.equal(unsubscribed, 0)
		res.emit('close')
		res.emit('close')
		assert.equal(unsubscribed, 1)
	}
	finally {
		delete require.cache[adminPath]
		fs.rmSync(dir, { recursive: true, force: true })
		if (previous === undefined) delete process.env.LX_SOURCES_DIR
		else process.env.LX_SOURCES_DIR = previous
	}
})

test('进程崩溃后遗留的 running=true 在加载时恢复为 false', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unm-test-results-'))
	const previous = process.env.LX_SOURCES_DIR
	process.env.LX_SOURCES_DIR = dir
	const resultsPath = require.resolve('../src/admin/test-results')
	fs.writeFileSync(path.join(dir, '.test-results.json'), JSON.stringify({ running: true, plan: { source: 'old' } }))
	delete require.cache[resultsPath]
	try {
		assert.equal(require(resultsPath).snapshot().running, false)
	}
	finally {
		delete require.cache[resultsPath]
		fs.rmSync(dir, { recursive: true, force: true })
		if (previous === undefined) delete process.env.LX_SOURCES_DIR
		else process.env.LX_SOURCES_DIR = previous
	}
})

test('全部删除已停用音源：只清 .disabled 根目录的脚本，归档子目录和在用音源保持不动', async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unm-admin-disabled-clear-'))
	const previous = {
		LX_SOURCES_DIR: process.env.LX_SOURCES_DIR,
		LX_ROUTING_CONFIG_FILE: process.env.LX_ROUTING_CONFIG_FILE,
	}
	process.env.LX_SOURCES_DIR = dir
	process.env.LX_ROUTING_CONFIG_FILE = path.join(dir, '.routing-config.json')
	const sourcesPath = require.resolve('../src/admin/sources')
	const servicePath = require.resolve('../src/admin/source-service')
	for (const file of [adminPath, sourcesPath, servicePath]) delete require.cache[file]
	const admin = require(adminPath)
	const disabledDir = path.join(dir, '.disabled')
	const archiveDir = path.join(disabledDir, '.history-1')
	fs.mkdirSync(archiveDir, { recursive: true })
	fs.writeFileSync(path.join(dir, 'keep.js'), '// keep')
	fs.writeFileSync(path.join(disabledDir, 'a.js'), '// a')
	fs.writeFileSync(path.join(disabledDir, 'b.js'), '// b')
	fs.writeFileSync(path.join(archiveDir, 'a.js'), '// archived a')
	const call = () => new Promise(resolve => {
		const req = Object.assign(new EventEmitter(), { method: 'POST', url: '/api/sources/delete-disabled', headers: { 'content-type': 'application/json' } })
		const res = new EventEmitter()
		res.output = ''
		res.writeHead = code => { res.statusCode = code }
		res.write = data => { res.output += data }
		res.end = data => { if (data) res.output += data; res.writableEnded = true; resolve({ status: res.statusCode, body: res.output ? JSON.parse(res.output) : null }) }
		res.writableEnded = false
		admin.handle(req, res)
		setImmediate(() => {
			req.emit('data', Buffer.from('{}'))
			req.emit('end')
		})
	})
	try {
		const first = await call()
		assert.equal(first.status, 200)
		assert.deepEqual(first.body.removed.sort(), ['a.js', 'b.js'])
		assert.deepEqual(first.body.failed, [])
		assert.equal(fs.existsSync(path.join(disabledDir, 'a.js')), false)
		assert.equal(fs.existsSync(path.join(disabledDir, 'b.js')), false)
		assert.equal(fs.existsSync(path.join(archiveDir, 'a.js')), true, '归档子目录不在清空范围内')
		assert.equal(fs.existsSync(path.join(dir, 'keep.js')), true, '在用音源不能被删除')

		const second = await call()
		assert.equal(second.status, 200)
		assert.equal(second.body.ok, false)
		assert.deepEqual(second.body.removed, [])
		assert.match(second.body.error, /没有已停用的音源/)
	}
	finally {
		for (const file of [adminPath, sourcesPath, servicePath]) delete require.cache[file]
		fs.rmSync(dir, { recursive: true, force: true })
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key]
			else process.env[key] = value
		}
	}
})

test('health payload is cheap and no longer exposes a default source', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unm-health-'))
	process.env.LX_SOURCES_DIR = dir
	delete require.cache[adminPath]
	const admin = require(adminPath)
	const payload = admin.healthPayload()
	assert.equal(payload.ok, true)
	assert.equal(payload.activeSource, undefined)
	assert.equal(payload.sourceCount, 0)
	fs.rmSync(dir, { recursive: true, force: true })
	delete process.env.LX_SOURCES_DIR
	delete require.cache[adminPath]
})
