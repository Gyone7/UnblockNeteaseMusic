'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const schedulerPath = require.resolve('../src/admin/scheduler')

delete require.cache[schedulerPath]
delete process.env.LX_UPDATE_CHECK_INTERVAL_MS
const scheduler = require(schedulerPath)

test('the scheduler is disabled by default', () => {
	const snapshot = scheduler.start()
	assert.equal(snapshot.enabled, false)
	assert.equal(snapshot.intervalMs, 0)
	scheduler.stop()
})

test('an interval below one minute is rejected', () => {
	process.env.LX_UPDATE_CHECK_INTERVAL_MS = '1000'
	assert.equal(scheduler.intervalMs(), 0)
	process.env.LX_UPDATE_CHECK_INTERVAL_MS = '60000'
	assert.equal(scheduler.intervalMs(), 60000)
	delete process.env.LX_UPDATE_CHECK_INTERVAL_MS
})
