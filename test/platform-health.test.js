'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unm-platform-health-'))
process.env.LX_SOURCES_DIR = dir
process.env.LX_PLATFORM_FAILURES = '2'
process.env.LX_PLATFORM_COOLDOWN_MS = '60000'
const healthPath = require.resolve('../src/provider/lx/platform-health')
delete require.cache[healthPath]
const health = require(healthPath)

test.after(() => {
	fs.rmSync(dir, { recursive: true, force: true })
	delete process.env.LX_SOURCES_DIR
	delete process.env.LX_PLATFORM_FAILURES
	delete process.env.LX_PLATFORM_COOLDOWN_MS
	delete require.cache[healthPath]
})

test.beforeEach(() => health.reset())

test('successes build a positive score', () => {
	health.recordAttempt('kg', { ok: true, ms: 120 })
	const state = health.snapshotOne('kg')
	assert.equal(state.successes, 1)
	assert.equal(state.available, true)
	assert.ok(state.score > 0.5)
})

test('a miss is not counted as a platform failure', () => {
	health.recordAttempt('kw', { miss: true })
	const state = health.snapshotOne('kw')
	assert.equal(state.attempts, 0)
	assert.equal(state.failures, 0)
	assert.equal(state.misses, 1)
	assert.equal(state.available, true)
})

test('repeated failures park the platform during cooldown', () => {
	health.recordAttempt('tx', { ok: false, error: 'expired', ms: 300 })
	health.recordAttempt('tx', { ok: false, error: 'expired', ms: 300 })
	const state = health.snapshotOne('tx')
	assert.equal(state.failures, 2)
	assert.equal(state.available, false)
	assert.ok(state.remainingMs > 0)
	const ranked = health.rank(['tx', 'kg'])
	assert.equal(ranked[0].platform, 'kg')
})

test('a success clears the cooldown', () => {
	health.recordAttempt('mg', { ok: false, error: 'expired', ms: 300 })
	health.recordAttempt('mg', { ok: false, error: 'expired', ms: 300 })
	health.recordAttempt('mg', { ok: true, ms: 80 })
	const state = health.snapshotOne('mg')
	assert.equal(state.available, true)
	assert.equal(state.successes, 1)
	assert.equal(state.failures, 2)
})
