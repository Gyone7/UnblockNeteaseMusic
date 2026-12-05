// Playback activity tracker.
//
// Background maintenance (GitHub repository analysis, capability warm-up,
// auto-pipeline) is useful, but it must never make the client feel that the
// proxy has stopped responding. The hook marks every song-url request here;
// maintenance loops can then yield while a track is being fetched or switched.
let lastClientAt = 0
let lastSongAt = 0
let requests = 0

const markClientRequest = () => {
	lastClientAt = Date.now()
	requests += 1
}

const markSongRequest = () => {
	lastSongAt = Date.now()
	markClientRequest()
}

const recent = (windowMs = 8000) => Date.now() - Math.max(lastClientAt, lastSongAt) < windowMs

const idleFor = () => Date.now() - Math.max(lastClientAt, lastSongAt)

const waitIdle = (maxWaitMs = 30000, pollMs = 750) => new Promise(resolve => {
	const deadline = Date.now() + Math.max(0, maxWaitMs)
	const tick = () => {
		if (!recent() || Date.now() >= deadline) return resolve(!recent())
		const timer = setTimeout(tick, pollMs)
		if (timer && typeof timer.unref === 'function') timer.unref()
	}
	tick()
})

const snapshot = () => ({
	lastClientAt,
	lastSongAt,
	requests,
	idleForMs: idleFor(),
	clientActive: recent(),
})

module.exports = { markClientRequest, markSongRequest, recent, idleFor, waitIdle, snapshot }
