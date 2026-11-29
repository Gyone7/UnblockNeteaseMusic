'use strict'

// Opt-in update-check scheduler. It only checks source update metadata; it
// never replaces a source automatically. Automatic replacement is intentionally
// left out of this upgrade because it can change the active playback source.
//
// Enable with:
//   LX_UPDATE_CHECK_INTERVAL_MS=21600000 docker compose up -d
// The default is 0 (disabled), so an upgrade deployment behaves exactly like
// before unless the operator explicitly turns it on.
const updates = require('./updates')
const config = require('../config')

const intervalMs = () => config.scheduler.intervalMs

let timer = null
let running = false
let lastRunAt = 0
let lastResult = null
let lastError = null

const snapshot = () => ({
	enabled: Boolean(timer),
	intervalMs: intervalMs(),
	running,
	lastRunAt,
	lastError,
	lastResult: lastResult ? {
		checkedAt: lastResult.checkedAt,
		checked: (lastResult.items || []).length,
		updates: (lastResult.updates || []).map(item => ({
			name: item.name,
			version: item.version,
			remoteVersion: item.remoteVersion,
			canAuto: item.canAuto,
		})),
	} : null,
})

const run = async () => {
	if (running) return null
	running = true
	lastError = null
	try {
		lastResult = await updates.checkAll({ force: false })
		lastRunAt = Date.now()
		return lastResult
	}
	catch (error) {
		lastError = (error && error.message) || String(error)
		lastRunAt = Date.now()
		return null
	}
	finally {
		running = false
	}
}

const start = () => {
	const ms = intervalMs()
	if (!ms || timer) return snapshot()
	timer = setInterval(() => { run() }, ms)
	if (typeof timer.unref === 'function') timer.unref()
	return snapshot()
}

const stop = () => {
	if (timer) clearInterval(timer)
	timer = null
	return snapshot()
}

module.exports = { start, stop, run, snapshot, intervalMs }
