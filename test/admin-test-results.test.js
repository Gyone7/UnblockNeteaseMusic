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
