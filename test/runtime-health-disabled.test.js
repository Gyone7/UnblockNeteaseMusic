'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unm-runtime-health-off-'))
process.env.LX_SOURCES_DIR = dir
process.env.LX_CIRCUIT_ENABLED = 'false'
const healthPath = require.resolve('../src/provider/lx/runtime-health')
delete require.cache[healthPath]
const health = require(healthPath)

test.after(() => {
	fs.rmSync(dir, { recursive: true, force: true })
	delete process.env.LX_SOURCES_DIR
	delete process.env.LX_CIRCUIT_ENABLED
	delete require.cache[healthPath]
})

test.afterEach(() => health.reset('source-a'))

test('disabled circuit never blocks a source after repeated failures', () => {
	for (let i = 0; i < 20; i += 1) {
		assert.equal(health.canAttempt('source-a').ok, true)
		health.recordFailure('source-a', { error: '上游超时', ms: 1000 })
	}
	const state = health.snapshotOne('source-a')
	assert.equal(state.circuit, 'closed')
	assert.equal(state.available, true)
	assert.equal(state.consecutiveFailures, 20)
})
