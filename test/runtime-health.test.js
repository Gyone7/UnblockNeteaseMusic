'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unm-runtime-health-'))
process.env.LX_SOURCES_DIR = dir
process.env.LX_CIRCUIT_ENABLED = 'true'
process.env.LX_CIRCUIT_FAILURES = '2'
process.env.LX_CIRCUIT_COOLDOWN_MS = '60000'
const healthPath = require.resolve('../src/provider/lx/runtime-health')
delete require.cache[healthPath]
const health = require(healthPath)

test.after(() => {
	fs.rmSync(dir, { recursive: true, force: true })
	delete process.env.LX_SOURCES_DIR
	delete process.env.LX_CIRCUIT_ENABLED
	delete process.env.LX_CIRCUIT_FAILURES
	delete process.env.LX_CIRCUIT_COOLDOWN_MS
	delete require.cache[healthPath]
})

test.beforeEach(() => health.reset('source-a'))

test('a blank source can attempt and starts at a neutral score', () => {
	assert.equal(health.canAttempt('source-a').ok, true)
	assert.equal(health.snapshotOne('source-a').score, 0.5)
})

test('repeated failures open the circuit and block attempts', () => {
	health.recordFailure('source-a', { error: 'timeout', ms: 1000 })
	health.recordFailure('source-a', { error: 'timeout', ms: 1000 })
	const state = health.snapshotOne('source-a')
	assert.equal(state.circuit, 'open')
	assert.equal(state.available, false)
	const attempt = health.canAttempt('source-a')
	assert.equal(attempt.ok, false)
	assert.equal(attempt.reason, 'cooldown')
})

test('a success closes the circuit again', () => {
	health.recordFailure('source-a', { error: 'timeout', ms: 1000 })
	health.recordFailure('source-a', { error: 'timeout', ms: 1000 })
	health.recordSuccess('source-a', { ms: 120 })
	const state = health.snapshotOne('source-a')
	assert.equal(state.circuit, 'closed')
	assert.equal(state.available, true)
	assert.equal(health.canAttempt('source-a').ok, true)
})

test('snapshot exposes manual health as a prior', () => {
	const snapshot = health.snapshot(['source-a', 'source-b'], {
		health: { 'source-a': { total: 10, rate: 0.9 } },
	})
	assert.equal(snapshot['source-a'].manualRate, 0.9)
	assert.equal(snapshot['source-a'].active, undefined)
	assert.equal(snapshot['source-b'].manualRate, null)
})
