// Background quality prefetch.
//
// The client blocks on /song/enhance/player/url until the requested quality is
// resolved. When a user switches 320k → 母带 the first request used to rescan
// the whole column. After a normal play we now warm the next one or two tiers
// in the background (low priority, one at a time). A later switch hits
// urlCache and returns immediately — the parsing is invisible to the client.
const config = require('../../config')
const urlCache = require('./url-cache')
const activity = require('./activity')
const { toStandardQuality } = require('./quality')

const MAX_QUEUE = 40
const queue = []
const queued = new Set()
let running = false
let lastRun = null

const targetsOf = quality => {
	const tier = toStandardQuality(quality)
	if (!tier || tier === 'all') return []
	const map = {
		'128k': ['320k', 'flac'],
		'320k': ['flac', 'master'],
		'flac': ['master', 'jymaster'],
		'flac24bit': ['master', 'jymaster'],
		'hires': ['master', 'jymaster'],
		'master': ['jymaster'],
		'jymaster': [],
		'jyeffect': ['master', 'jymaster'],
		'atmos': ['master'],
		'atmos_plus': ['master'],
	}
	return (map[tier] || []).slice(0, 2)
}

const idOf = info => String((info && (info.id || info.songmid)) || [info && info.name, info && info.singer].join('|') || 'unknown')

const alreadySatisfied = (info, target) => {
	try {
		return Boolean(urlCache.best(info, { minSpecTier: target }))
	}
	catch (error) {
		return false
	}
}

const schedule = (info, requestedQuality) => {
	if (!config.switch.prefetch || !info) return 0
	const targets = targetsOf(requestedQuality)
	let added = 0
	for (const target of targets) {
		if (alreadySatisfied(info, target)) continue
		const key = `${idOf(info)}\u0000${target}`
		if (queued.has(key)) continue
		queued.add(key)
		queue.push({ key, info, target })
		added += 1
	}
	return enqueueTail(added)
}

// Fast delivery returned a lower tier because the requested column was taking
// too long. Continue that exact column in the background with a larger cell
// budget; the next switch to this quality will be a cache hit.
const retry = (info, requestedQuality) => {
	if (!config.switch.prefetch || !info || !requestedQuality || requestedQuality === 'all') return 0
	const key = `${idOf(info)}\u0000retry:${requestedQuality}`
	if (queued.has(key) || alreadySatisfied(info, requestedQuality)) return 0
	queued.add(key)
	queue.push({ key, info, target: requestedQuality })
	return enqueueTail(1)
}

const enqueueTail = added => {
	if (queue.length > MAX_QUEUE) {
		const drop = queue.splice(0, queue.length - MAX_QUEUE)
		for (const item of drop) queued.delete(item.key)
	}
	if (added) {
		const timer = setTimeout(pump, Math.max(0, Number(config.switch.prefetchDelayMs) || 1200))
		if (timer && typeof timer.unref === 'function') timer.unref()
	}
	return added
}

const pump = async () => {
	if (running) return
	running = true
	try {
		while (queue.length) {
			const item = queue.shift()
			queued.delete(item.key)
			// Prefetch is useful only when it is invisible. If the client is in
			// the middle of loading a playlist or switching songs, put the job
			// back and try again after the burst; the scheduler low pool is also
			// paused during that window.
			const idle = await activity.waitIdle(3000, 500)
			if (!idle) {
				queue.push(item)
				queued.add(item.key)
				await new Promise(resolve => {
					const timer = setTimeout(resolve, 4000)
					if (timer && typeof timer.unref === 'function') timer.unref()
				})
				continue
			}
			try {
				const { check } = require('./index')
				await check(item.info, {
					level: item.target,
					path: '/prefetch',
					method: 'GET',
					ua: 'lx-prefetch',
					silent: true,
					prefetch: true,
				}, { prefetch: true, priority: 'low' })
				lastRun = { at: Date.now(), target: item.target, ok: true }
			}
			catch (error) {
				lastRun = { at: Date.now(), target: item.target, ok: false, error: (error && error.message) || String(error) }
			}
			await new Promise(resolve => {
				const timer = setTimeout(resolve, 250)
				if (timer && typeof timer.unref === 'function') timer.unref()
			})
		}
	}
	finally {
		running = false
	}
}

const stats = () => ({ queued: queue.length, running, lastRun })

module.exports = { schedule, retry, stats }
