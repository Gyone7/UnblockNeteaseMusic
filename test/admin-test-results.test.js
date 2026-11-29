'use strict'

// The tester must always emit a terminal `done` frame, even when the run is
// aborted by the total-timeout guard. Without it the SSE UI never re-enables
// the Start button and test-results.state.running stays true forever.

const test = require('node:test')
const assert = require('node:assert/strict')

test('tester.run emits one terminal done event with aborted=true when the deadline passes', async () => {
	process.env.LX_SEARCH_WARM = 'false'
	const tester = require('../src/admin/tester')
	const events = []
	const emit = (event, payload) => events.push({ event, payload })

	const entry = { name: 'test-source', path: '/nonexistent', enabled: true }
	// A pre-aborted control is deterministic; a 0ms deadline can race with the
	// strict `Date.now() > deadline` comparison depending on clock granularity.
	const control = { aborted: true }
	const summary = await tester.run({
		scope: 'test-source',
		platform: 'kg',
		quality: '128k',
		__resolveTargets: () => [entry],
		__searchMusicInfo: async () => null,
	}, emit, control)

	const done = events.filter(item => item.event === 'done')
	assert.equal(done.length, 1, 'exactly one terminal done event is required')
	assert.equal(done[0].payload.aborted, true)
	assert.equal(done[0].payload.ms >= 0, true)
	assert.deepEqual(summary, { total: 0, passed: 0, degraded: 0, failed: 0, skipped: 0 })
})

test('tester skips production cooldown before loading or searching, force still diagnoses', async t => {
	const tester = require('../src/admin/tester')
	const sourceRuntime = require('../src/provider/lx/source-runtime')
	const runtimeHealth = require('../src/provider/lx/runtime-health')
	const sources = require('../src/admin/sources')
	const declarations = require('../src/provider/lx/declarations')
	const events = []
	let loads = 0
	let searches = 0
	const entry = { name: 'test-source', path: '/nonexistent', enabled: true }
	t.mock.method(runtimeHealth, 'snapshotOne', () => ({ circuit: 'open', remainingMs: 50000 }))
	t.mock.method(sourceRuntime, 'getRuntime', () => {
		loads += 1
		return { sources: { kg: { qualitys: ['320k'], actions: ['musicUrl'] } } }
	})
	t.mock.method(sourceRuntime, 'waitReady', async () => {})
	t.mock.method(declarations, 'snapshot', () => ({ platforms: {} }))
	t.mock.method(sources, 'recordCapabilities', () => ({ platforms: {} }))
	t.mock.method(sources, 'recordHealth', (_name, stat) => stat)
	const options = {
		scope: 'test-source', platform: 'kg', quality: '320k',
		__resolveTargets: () => [entry],
		__searchMusicInfo: async () => { searches += 1; return null },
	}
	await tester.run(options, (event, payload) => events.push({ event, payload }))
	assert.equal(loads, 0)
	assert.equal(searches, 0)
	const skipped = events.find(item => item.event === 'result').payload
	assert.equal(skipped.skipReason, 'circuit')
	assert.equal(skipped.skipped, true)
	assert.match(skipped.error, /熔断冷却/)

	await tester.run(Object.assign({}, options, { skipCooling: false }), () => {})
	assert.equal(loads, 1)
	assert.equal(searches, 1)
})

test('tester.run reuses one runtime across platform jobs', async t => {
	const tester = require('../src/admin/tester')
	const sourceRuntime = require('../src/provider/lx/source-runtime')
	const runtimeHealth = require('../src/provider/lx/runtime-health')
	const platformHealth = require('../src/provider/lx/platform-health')
	const sources = require('../src/admin/sources')
	const declarations = require('../src/provider/lx/declarations')
	let loads = 0
	const entry = { name: 'test-source', path: '/nonexistent', enabled: true }
	t.mock.method(runtimeHealth, 'snapshotOne', () => ({ circuit: 'closed', remainingMs: 0 }))
	t.mock.method(platformHealth, 'snapshotOne', () => ({ remainingMs: 0 }))
	t.mock.method(sourceRuntime, 'getRuntime', () => {
		loads += 1
		return { sources: { kg: { qualitys: ['320k'], actions: ['musicUrl'] }, kw: { qualitys: ['320k'], actions: ['musicUrl'] } } }
	})
	t.mock.method(sourceRuntime, 'waitReady', async () => {})
	t.mock.method(declarations, 'snapshot', () => ({ platforms: {} }))
	t.mock.method(sources, 'recordCapabilities', () => ({ platforms: {} }))
	await tester.run({
		scope: 'test-source', platform: 'all', quality: '320k', totalTimeout: 1000,
		__resolveTargets: () => [entry], __searchMusicInfo: async () => null,
	}, () => {})
	assert.equal(loads, 1)
})

test('tester reports platform and cell cooldown separately without counting failures', async t => {
	const tester = require('../src/admin/tester')
	const sourceRuntime = require('../src/provider/lx/source-runtime')
	const runtimeHealth = require('../src/provider/lx/runtime-health')
	const platformHealth = require('../src/provider/lx/platform-health')
	const cellHealth = require('../src/provider/lx/cell-health')
	const sources = require('../src/admin/sources')
	const declarations = require('../src/provider/lx/declarations')
	const events = []
	const entry = { name: 'test-source', path: '/nonexistent', enabled: true }
	t.mock.method(runtimeHealth, 'snapshotOne', () => ({ circuit: 'closed', remainingMs: 0 }))
	t.mock.method(platformHealth, 'snapshotOne', () => ({ remainingMs: 10000 }))
	t.mock.method(sourceRuntime, 'getRuntime', () => ({ sources: { kg: { qualitys: ['320k'], actions: ['musicUrl'] } } }))
	t.mock.method(sourceRuntime, 'waitReady', async () => {})
	t.mock.method(declarations, 'snapshot', () => ({ platforms: {} }))
	t.mock.method(sources, 'recordCapabilities', () => ({ platforms: {} }))
	const options = {
		scope: 'test-source', platform: 'kg', quality: '320k',
		__resolveTargets: () => [entry], __searchMusicInfo: async () => null,
	}
	const summary = await tester.run(options, (event, payload) => events.push({ event, payload }))
	assert.equal(summary.skipped, 1)
	assert.equal(events.find(item => item.event === 'result').payload.skipReason, 'platform')
	platformHealth.snapshotOne.mock.mockImplementation(() => ({ remainingMs: 0 }))
	t.mock.method(cellHealth, 'snapshotOne', () => ({ cooling: true, remainingMs: 20000 }))
	const second = await tester.run(options, (event, payload) => events.push({ event, payload }))
	assert.equal(second.skipped, 1)
	assert.equal(events.filter(item => item.event === 'result').at(-1).payload.skipReason, 'cell')
})

test('quickTest skips an open source without initializing it', async t => {
	const tester = require('../src/admin/tester')
	const sourceRuntime = require('../src/provider/lx/source-runtime')
	const runtimeHealth = require('../src/provider/lx/runtime-health')
	const sources = require('../src/admin/sources')
	let loads = 0
	t.mock.method(runtimeHealth, 'snapshotOne', () => ({ circuit: 'open', remainingMs: 30000 }))
	t.mock.method(sourceRuntime, 'getRuntime', () => { loads += 1; return {} })
	t.mock.method(sources, 'resolveEntry', () => ({ name: 'test-source', path: '/nonexistent' }))
	const report = await tester.quickTest('test-source', { platforms: ['kg'] })
	assert.equal(report.skipped, true)
	assert.equal(loads, 0)
	assert.match(report.error, /熔断冷却/)
})

test('quickTest does not turn platform cooldown skips into health failures', async t => {
	const tester = require('../src/admin/tester')
	const sourceRuntime = require('../src/provider/lx/source-runtime')
	const runtimeHealth = require('../src/provider/lx/runtime-health')
	const platformHealth = require('../src/provider/lx/platform-health')
	const sources = require('../src/admin/sources')
	const declarations = require('../src/provider/lx/declarations')
	let healthWrites = 0
	t.mock.method(runtimeHealth, 'snapshotOne', () => ({ circuit: 'closed', remainingMs: 0 }))
	t.mock.method(platformHealth, 'snapshotOne', () => ({ remainingMs: 30000 }))
	t.mock.method(sourceRuntime, 'getRuntime', () => ({ sources: {} }))
	t.mock.method(sourceRuntime, 'waitReady', async () => {})
	t.mock.method(declarations, 'snapshot', () => ({ platforms: {} }))
	t.mock.method(sources, 'recordCapabilities', () => ({ platforms: {} }))
	t.mock.method(sources, 'resolveEntry', () => ({ name: 'test-source', path: '/nonexistent' }))
	t.mock.method(sources, 'recordHealth', () => { healthWrites += 1 })
	const report = await tester.quickTest('test-source', { platforms: ['kg', 'kw'] })
	assert.equal(report.total, 0)
	assert.equal(report.skipped, 2)
	assert.equal(report.results.every(item => item.skipReason === 'platform'), true)
	assert.equal(healthWrites, 0)
})

test('tester.run exposes all required exports and helper categories', () => {
	process.env.LX_SEARCH_WARM = 'false'
	const tester = require('../src/admin/tester')
	for (const name of ['run', 'quickTest', 'inspectSource', 'probeUrl', 'validateQuality']) {
		assert.equal(typeof tester[name], 'function', `missing export ${name}`)
	}
	for (const name of ['mapLimit', 'withTimeout', 'qualitiesFor', 'rangeOf']) {
		assert.equal(typeof tester.__testing[name], 'function', `missing __testing.${name}`)
	}
	assert.deepEqual(tester.PLATFORMS, ['kg', 'kw', 'tx', 'mg', 'wy'])
	assert.deepEqual(tester.QUALITIES, ['128k', '320k', 'flac', 'flac24bit'])
})
