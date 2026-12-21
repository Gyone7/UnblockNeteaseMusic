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
	assert.equal(done[0].payload.planned, 1)
	assert.equal(done[0].payload.completed, 0)
	assert.equal(done[0].payload.remaining, 1)
	assert.deepEqual(summary, { total: 0, passed: 0, degraded: 0, failed: 0, skipped: 0, failureKinds: {} })
})

test('tester.run ignores legacy circuit state and still loads the source', async t => {
	const tester = require('../src/admin/tester')
	const sourceRuntime = require('../src/provider/lx/source-runtime')
	const runtimeHealth = require('../src/provider/lx/runtime-health')
	const sources = require('../src/admin/sources')
	const declarations = require('../src/provider/lx/declarations')
	const events = []
	let loads = 0
	let searches = 0
	const entry = { name: 'test-source', path: '/nonexistent', enabled: true }
	// Even an old persisted open circuit must no longer short-circuit the test.
	t.mock.method(runtimeHealth, 'snapshotOne', () => ({ circuit: 'open', remainingMs: 50000 }))
	t.mock.method(sourceRuntime, 'getRuntime', () => {
		loads += 1
		return { sources: { kg: { qualitys: ['320k'], actions: ['musicUrl'] } } }
	})
	t.mock.method(sourceRuntime, 'waitReady', async () => {})
	t.mock.method(declarations, 'snapshot', () => ({ platforms: {} }))
	t.mock.method(sources, 'recordCapabilities', () => ({ platforms: {} }))
	t.mock.method(sources, 'recordHealth', (_name, stat) => stat)
	await tester.run({
		scope: 'test-source', platform: 'kg', quality: '320k',
		__resolveTargets: () => [entry],
		__searchMusicInfo: async () => { searches += 1; return null },
	}, (event, payload) => events.push({ event, payload }))
	assert.equal(loads, 1)
	assert.equal(searches, 1)
	const result = events.find(item => item.event === 'result').payload
	assert.equal(result.skipReason, undefined)
	assert.equal(result.skipped, true)
	assert.match(result.error, /搜索无匹配/)
})

test('tester.run retries a thrown search once and marks the search event as retried', async t => {
	process.env.LX_SEARCH_WARM = 'false'
	const tester = require('../src/admin/tester')
	const sourceRuntime = require('../src/provider/lx/source-runtime')
	const runtimeHealth = require('../src/provider/lx/runtime-health')
	const sources = require('../src/admin/sources')
	const declarations = require('../src/provider/lx/declarations')
	const events = []
	let searches = 0
	const entry = { name: 'test-source', path: '/nonexistent', enabled: true }
	t.mock.method(runtimeHealth, 'snapshotOne', () => ({ circuit: 'closed', remainingMs: 0 }))
	t.mock.method(sourceRuntime, 'getRuntime', () => ({ sources: { kg: { qualitys: ['320k'], actions: ['musicUrl'] } } }))
	t.mock.method(sourceRuntime, 'waitReady', async () => {})
	t.mock.method(declarations, 'snapshot', () => ({ platforms: {} }))
	t.mock.method(sources, 'recordCapabilities', () => ({ platforms: {} }))
	t.mock.method(sources, 'recordHealth', (_name, stat) => stat)
	await tester.run({
		scope: 'test-source', platform: 'kg', quality: '320k',
		__resolveTargets: () => [entry],
		__searchMusicInfo: async () => { searches += 1; throw new Error('search down') },
	}, (event, payload) => events.push({ event, payload }))
	assert.equal(searches, 2, 'a thrown search must be retried exactly once')
	const search = events.find(item => item.event === 'search').payload
	assert.equal(search.found, false)
	assert.equal(search.retried, true)
})

test('tester.run reuses one runtime across platform jobs', async t => {
	const tester = require('../src/admin/tester')
	const sourceRuntime = require('../src/provider/lx/source-runtime')
	const runtimeHealth = require('../src/provider/lx/runtime-health')
	const sources = require('../src/admin/sources')
	const declarations = require('../src/provider/lx/declarations')
	let loads = 0
	const entry = { name: 'test-source', path: '/nonexistent', enabled: true }
	t.mock.method(runtimeHealth, 'snapshotOne', () => ({ circuit: 'closed', remainingMs: 0 }))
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

test('quickTest no longer returns a circuit/platform skip and still initializes', async t => {
	const tester = require('../src/admin/tester')
	const sourceRuntime = require('../src/provider/lx/source-runtime')
	const runtimeHealth = require('../src/provider/lx/runtime-health')
	const sources = require('../src/admin/sources')
	const declarations = require('../src/provider/lx/declarations')
	let loads = 0
	t.mock.method(runtimeHealth, 'snapshotOne', () => ({ circuit: 'open', remainingMs: 30000 }))
	t.mock.method(sourceRuntime, 'getRuntime', () => {
		loads += 1
		return { sources: {} }
	})
	t.mock.method(sourceRuntime, 'waitReady', async () => {})
	t.mock.method(declarations, 'snapshot', () => ({ platforms: {} }))
	t.mock.method(sources, 'recordCapabilities', () => ({ platforms: {} }))
	t.mock.method(sources, 'resolveEntry', () => ({ name: 'test-source', path: '/nonexistent' }))
	const report = await tester.quickTest('test-source', { platforms: ['kg'] })
	assert.equal(report.skipped, 0)
	assert.equal(report.total, 0)
	assert.equal(loads, 1)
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
	// 管理台音质下拉与客户端菜单同口径：桌面客户端 3.1.43 实测 5 档。
	assert.deepEqual(tester.QUALITIES, ['jymaster', 'hires', 'flac', '320k', '128k'])
})
