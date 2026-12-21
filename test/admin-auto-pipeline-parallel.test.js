'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')

const { createPipeline } = require('../src/admin/auto-pipeline')

const tick = () => new Promise(resolve => setImmediate(resolve))

const defer = () => {
	let resolve
	const promise = new Promise(done => { resolve = done })
	return { promise, resolve }
}

const jobOf = (snapshot, name) => (snapshot.jobs || []).find(job => job.name === name) || null

test('解析能力并发执行且不被前一个音源的体检阻塞', async () => {
	const known = new Set(['a.js', 'b.js', 'c.js'])
	const inspectCalls = []
	const healthCalls = []
	const inspectGates = new Map()
	const healthGates = new Map()
	const pipeline = createPipeline({
		config: {
			admin: {
				autoPipeline: true,
				autoInspect: true,
				autoHealthCheck: true,
				autoRecheckFailed: false,
				autoQuarantine: true,
				autoDedupe: false,
				autoRetryMs: 1000,
				autoInspectTimeoutMs: 1000,
				autoHealthTimeoutMs: 3000,
				autoInspectConcurrency: 2,
				autoHealthConcurrency: 1,
			},
		},
		sources: { resolveEntry: name => (known.has(name) ? { name } : null), readHealth: () => ({}) },
		tester: {
			inspectSource: name => {
				inspectCalls.push(name)
				const gate = defer()
				inspectGates.set(name, () => gate.resolve({ ok: true, capabilities: { platforms: { kg: { qualitys: ['flac'] } } } }))
				return gate.promise
			},
			quickTest: name => {
				healthCalls.push(name)
				const gate = defer()
				healthGates.set(name, () => gate.resolve({ passed: 1, degraded: 0, total: 2 }))
				return gate.promise
			},
		},
		sourceService: {
			disableSources: () => ({ disabled: [], failed: [] }),
			dedupeSources: () => ({ groups: 0, moved: [], failed: [] }),
		},
		setTimeout: () => ({ unref() {} }),
		clearTimeout: () => {},
		now: () => 1000,
	})

	pipeline.enqueue(['a.js', 'b.js', 'c.js'])
	let flushing = pipeline.flush()
	await tick()
	// 解析并发上限为 2：前两个一起开始，第三个还在等解析队列。
	assert.deepEqual(inspectCalls, ['a.js', 'b.js'])

	inspectGates.get('a.js')()
	await tick()
	// a 进入体检后，b 仍能继续解析，c 也能补位解析，不会被 a 的体检卡住。
	assert.deepEqual(healthCalls, ['a.js'])
	inspectGates.get('b.js')()
	await tick()
	assert.deepEqual(inspectCalls, ['a.js', 'b.js', 'c.js'])
	let snap = pipeline.snapshot()
	assert.equal(jobOf(snap, 'a.js').phase, 'testing')
	assert.equal(jobOf(snap, 'b.js').phase, 'health-queued')
	assert.equal(jobOf(snap, 'c.js').phase, 'inspecting')

	inspectGates.get('c.js')()
	await tick()
	snap = pipeline.snapshot()
	assert.equal(jobOf(snap, 'c.js').phase, 'health-queued')
	// 体检仍是串行，a 没结束前 b/c 不会同时体检。
	assert.deepEqual(healthCalls, ['a.js'])

	healthGates.get('a.js')()
	await tick()
	assert.deepEqual(healthCalls, ['a.js', 'b.js'])
	healthGates.get('b.js')()
	await tick()
	assert.deepEqual(healthCalls, ['a.js', 'b.js', 'c.js'])
	healthGates.get('c.js')()
	snap = await flushing
	assert.deepEqual(snap.jobs.map(job => job.phase), ['done', 'done', 'done'])
})