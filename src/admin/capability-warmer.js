// Startup capability warm-up.
//
// The routing table must never start empty: `.capabilities.json` (plus its
// backup/last-good generations) is loaded synchronously before the admin page
// can be opened. Probing is only a repair path for sources that have *no*
// snapshot at all. It runs in a worker, one source at a time, yields whenever
// the client is active, and never re-probes a known source just because its
// file mtime is newer (the old table keeps routing until the lazy refresh in
// attempt.js learns the new declarations on first use).
const sources = require('./sources')
const probePool = require('./probe-pool')
const activity = require('../provider/lx/activity')

const START_DELAY = () => {
	const raw = Number(process.env.LX_CAPABILITY_WARMUP_DELAY_MS)
	return Number.isFinite(raw) && raw >= 0 ? raw : 12000
}
const STEP_DELAY = () => {
	const raw = Number(process.env.LX_CAPABILITY_WARMUP_STEP_MS)
	return Number.isFinite(raw) && raw >= 0 ? raw : 900
}
const MAX_PER_BOOT = () => {
	const raw = Number(process.env.LX_CAPABILITY_WARMUP_MAX)
	return Number.isFinite(raw) && raw >= 1 ? Math.min(32, Math.trunc(raw)) : 8
}
const IDLE_WAIT_MS = () => {
	const raw = Number(process.env.LX_CAPABILITY_WARMUP_IDLE_WAIT_MS)
	return Number.isFinite(raw) && raw >= 0 ? Math.trunc(raw) : 15000
}

let started = false
let running = false
let timer = null
let retryTimer = null
let status = { startedAt: 0, finishedAt: 0, total: 0, done: 0, failed: 0, last: null }

const hasSnapshot = entry => {
	const capability = sources.capabilitiesOf(entry.name)
	return Boolean(capability && capability.platforms && Object.keys(capability.platforms).length)
}

const sleep = ms => new Promise(resolve => {
	const handle = setTimeout(resolve, Math.max(0, ms))
	if (handle && typeof handle.unref === 'function') handle.unref()
})

const scheduleRetry = () => {
	if (retryTimer || !started) return
	retryTimer = setTimeout(() => {
		retryTimer = null
		run().catch(() => {})
	}, 60 * 1000)
	if (retryTimer && typeof retryTimer.unref === 'function') retryTimer.unref()
}

const run = async () => {
	if (running) return status
	running = true
	status = { startedAt: Date.now(), finishedAt: 0, total: 0, done: 0, failed: 0, last: null, snapshot: null }
	try {
		const snapshot = sources.capabilityStatus()
		status.snapshot = snapshot
		const entries = sources.entries()
		// Only sources without any snapshot need a probe. Sources whose file was
		// replaced keep their previous cells and refresh lazily on first use.
		const pending = entries.filter(entry => !hasSnapshot(entry)).slice(0, MAX_PER_BOOT())
		status.total = pending.length
		status.missing = entries.filter(entry => !hasSnapshot(entry)).length
		for (const entry of pending) {
			// Never compete with a real playback/search request. If the client
			// stays busy for the whole window, stop and try again later.
			const idle = await activity.waitIdle(IDLE_WAIT_MS(), 500)
			if (!idle) {
				status.paused = true
				break
			}
			try {
				const result = await probePool.probe(entry.path, 8000)
				if (result && result.ok) {
					sources.recordCapabilities(entry.name, {
						platforms: result.platforms || {},
						best: result.best || null,
						meta: result.meta || null,
					})
					status.done += 1
				}
				else {
					status.failed += 1
				}
				status.last = {
					name: entry.name,
					ok: Boolean(result && result.ok),
					platforms: result && result.platforms ? Object.keys(result.platforms).length : 0,
					error: result && result.error || null,
				}
			}
			catch (error) {
				status.failed += 1
				status.last = { name: entry.name, ok: false, error: (error && error.message) || String(error) }
			}
			await sleep(STEP_DELAY())
		}
		if (status.paused || sources.entries().some(entry => !hasSnapshot(entry))) scheduleRetry()
	}
	finally {
		running = false
		status.finishedAt = Date.now()
	}
	return status
}

const start = () => {
	if (started) return false
	started = true
	timer = setTimeout(() => {
		timer = null
		run().catch(() => {})
	}, START_DELAY())
	if (timer && typeof timer.unref === 'function') timer.unref()
	return true
}

const stop = () => {
	if (timer) clearTimeout(timer)
	if (retryTimer) clearTimeout(retryTimer)
	timer = null
	retryTimer = null
	started = false
}

const snapshot = () => Object.assign({}, status, {
	running,
	started,
	cells: sources.capabilityStatus().cells,
})

module.exports = { start, stop, run, status: snapshot }
