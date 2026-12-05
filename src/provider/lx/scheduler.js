// Global source-call gate.
//
// Playback and background tests share the same Node process and the same
// upstream accounts. Without a global budget a full-source test can hold every
// source slot at once, so a client URL request waits behind dozens of probes.
// Playback is "high" priority and keeps a reserved share; admin tests, searches
// and background warmups are "low" and can never consume the reserved slots.
//
// The low pool also pauses completely while the client is active. Admin batch
// testing used to keep four low-priority scripts running even when the user was
// loading a playlist, which made the proxy look frozen. Pausing maintenance for
// a few seconds is invisible to the test page (its SSE stream stays open) and
// keeps playback instant.
const activity = require('./activity')

const MAX = () => {
	const raw = Number(process.env.LX_GLOBAL_SOURCE_SLOTS)
	return Number.isFinite(raw) && raw >= 2 ? Math.min(16, Math.trunc(raw)) : 6
}
const RESERVED = () => {
	const raw = Number(process.env.LX_GLOBAL_RESERVED_SLOTS)
	return Number.isFinite(raw) && raw >= 1 ? Math.min(MAX() - 1, Math.trunc(raw)) : 2
}
const CLIENT_ACTIVE_MS = () => {
	const raw = Number(process.env.LX_GLOBAL_CLIENT_ACTIVE_MS)
	return Number.isFinite(raw) && raw >= 500 ? Math.min(30000, Math.trunc(raw)) : 2500
}

let highActive = 0
let lowActive = 0
const highQueue = []
const lowQueue = []
let wakeTimer = null

const clientBusy = () => {
	try { return activity.recent(CLIENT_ACTIVE_MS()) }
	catch (error) { return false }
}
const lowCap = () => clientBusy() ? 0 : Math.max(0, MAX() - RESERVED())

const stats = () => ({
	max: MAX(),
	reserved: RESERVED(),
	highActive,
	lowActive,
	highQueued: highQueue.length,
	lowQueued: lowQueue.length,
	lowCapacity: lowCap(),
	clientBusy: clientBusy(),
	lowPaused: lowQueue.length > 0 && lowCap() === 0,
})

const scheduleWake = () => {
	if (wakeTimer || !lowQueue.length) return
	wakeTimer = setTimeout(() => {
		wakeTimer = null
		dispatch()
	}, 750)
	if (wakeTimer && typeof wakeTimer.unref === 'function') wakeTimer.unref()
}

const release = priority => {
	if (priority === 'low') lowActive = Math.max(0, lowActive - 1)
	else highActive = Math.max(0, highActive - 1)
	dispatch()
}

const dispatch = () => {
	while (highQueue.length && highActive < MAX()) {
		highActive += 1
		highQueue.shift()()
	}
	const cap = lowCap()
	while (lowQueue.length && lowActive < cap) {
		lowActive += 1
		lowQueue.shift()()
	}
	if (lowQueue.length && lowCap() === 0) scheduleWake()
}

const acquire = (priority = 'high') => new Promise(resolve => {
	const queue = priority === 'low' ? lowQueue : highQueue
	queue.push(resolve)
	dispatch()
})

const run = async (priority, action) => {
	const gate = await acquire(priority)
	try {
		return await action()
	}
	finally {
		release(priority)
	}
}

module.exports = { acquire, run, stats, release }
