// 歌词来源注册表：记录“某个网易歌曲这次是从哪个平台取到的音频”，
// 客户端来要歌词时，按同一条平台记录去拿歌词，再交给代理回写。
// 当前平台取不到时按 LX Music 的做法换源找词（见 fallback.js）。
const fs = require('fs')
const path = require('path')
const { swallow } = require('../../util/swallow')
const config = require('../../config')
const fallback = require('./fallback')
const wy = require('./wy')
const kw = require('./kw')
const tx = require('./tx')
const kg = require('./kg')
const mg = require('./mg')

const fetchers = { wy, kw, tx, kg, mg }
const DELIVERY_TTL_MS = 12 * 60 * 60 * 1000
const NEGATIVE_TTL_MS = 60 * 1000
const MAX_DELIVERIES = 3000

// trackId -> { platform, track, quality, song, at }
const deliveries = new Map()
// trackId -> { platform, lrc, yrc, tlyric, romalrc, at, negative }
const cache = new Map()
const inflight = new Map()
let loaded = false
let persistTimer = null

const storeFile = () => path.join(config.sources.dir, '.lyric-deliveries.json')

const persistNow = () => {
	if (persistTimer) {
		clearTimeout(persistTimer)
		persistTimer = null
	}
	if (!config.lyrics.persist) return
	try {
		const dir = config.sources.dir
		if (!dir || !fs.existsSync(dir)) return
		const now = Date.now()
		const rows = []
		for (const [id, entry] of deliveries) {
			if (entry && now - Number(entry.at || 0) <= DELIVERY_TTL_MS) rows.push({ id, entry })
		}
		const file = storeFile()
		const tmp = file + '.tmp'
		fs.writeFileSync(tmp, JSON.stringify({ version: 1, updatedAt: now, deliveries: rows }))
		fs.renameSync(tmp, file)
	}
	catch (error) { swallow('provider/lyrics/index.js#persist', error) }
}

const persistSoon = () => {
	if (!config.lyrics.persist || persistTimer) return
	persistTimer = setTimeout(persistNow, 150)
	if (typeof persistTimer.unref === 'function') persistTimer.unref()
}

const loadPersisted = () => {
	if (loaded) return
	loaded = true
	if (!config.lyrics.persist) return
	try {
		const file = storeFile()
		if (!fs.existsSync(file)) return
		const data = JSON.parse(fs.readFileSync(file, 'utf8'))
		const now = Date.now()
		for (const row of (data && Array.isArray(data.deliveries) ? data.deliveries : [])) {
			const id = row && row.id != null ? String(row.id) : ''
			const entry = row && row.entry
			if (!id || !entry || !entry.platform || !fetchers[entry.platform]) continue
			if (now - Number(entry.at || 0) > DELIVERY_TTL_MS) continue
			deliveries.set(id, entry)
		}
	}
	catch (error) { swallow('provider/lyrics/index.js#load', error) }
}

const remember = (trackId, delivery) => {
	loadPersisted()
	const id = String(trackId || '')
	if (!id || !delivery || !delivery.platform) return
	if (!fetchers[delivery.platform]) return
	deliveries.set(id, {
		platform: delivery.platform,
		track: delivery.track || null,
		quality: delivery.quality || null,
		song: delivery.song || null,
		at: Date.now(),
	})
	while (deliveries.size > MAX_DELIVERIES) {
		const oldest = deliveries.keys().next().value
		deliveries.delete(oldest)
	}
	persistSoon()
}

const deliveryOf = trackId => {
	loadPersisted()
	const id = String(trackId || '')
	const entry = deliveries.get(id)
	if (!entry) return null
	if (Date.now() - entry.at > DELIVERY_TTL_MS) {
		deliveries.delete(id)
		return null
	}
	return entry
}

const normalize = (lyric, platform) => {
	if (!lyric || typeof lyric.lrc !== 'string') return null
	const lrc = lyric.lrc.trim()
	// 没有时间轴就不算拿到歌词，直接回退客户端原本的网易云歌词。
	if (!/\[\d{1,3}:\d{1,2}/.test(lrc)) return null
	return {
		platform,
		lrc,
		yrc: typeof lyric.yrc === 'string' ? lyric.yrc : '',
		tlyric: typeof lyric.tlyric === 'string' ? lyric.tlyric : '',
		romalrc: typeof lyric.romalrc === 'string' ? lyric.romalrc : '',
		at: Date.now(),
	}
}

const trimCache = () => {
	while (cache.size > config.lyrics.cacheMax) {
		const oldest = cache.keys().next().value
		cache.delete(oldest)
	}
}

// 返回 { platform, lrc, yrc, tlyric, romalrc } 或 null（让调用方原样透传）。
const resolve = async trackId => {
	if (!config.lyrics.platform) return null
	loadPersisted()
	const id = String(trackId || '')
	const entry = deliveryOf(id)
	if (!entry) return null
	// 网易云音频：客户端拿到的就是网易官方歌词，不需要再抓一遍。
	if (entry.platform === 'wy') return null
	const cached = cache.get(id)
	if (cached && cached.platform === entry.platform) {
		if (cached.negative && Date.now() - cached.at < NEGATIVE_TTL_MS) return null
		if (!cached.negative && Date.now() - cached.at < config.lyrics.cacheTtlMs) return cached
	}
	if (inflight.has(id)) {
		try { return await inflight.get(id) }
		catch (error) { return null }
	}
	const task = Promise.resolve()
		.then(() => fallback.resolve(entry, fetchers))
		.then(result => (result ? normalize(result.lyric, result.platform) : null))
		.then(lyric => {
			if (lyric) {
				cache.set(id, lyric)
				trimCache()
				return lyric
			}
			cache.set(id, { platform: entry.platform, negative: true, at: Date.now() })
			return null
		})
		.catch(error => {
			swallow('provider/lyrics/index.js#resolve', error)
			cache.set(id, { platform: entry.platform, negative: true, at: Date.now() })
			return null
		})
		.finally(() => { inflight.delete(id) })
	inflight.set(id, task)
	return task
}

const snapshot = () => ({
	enabled: config.lyrics.platform,
	deliveries: deliveries.size,
	cached: cache.size,
	platforms: Object.keys(fetchers),
})

const clear = () => {
	if (persistTimer) {
		clearTimeout(persistTimer)
		persistTimer = null
	}
	deliveries.clear()
	cache.clear()
	inflight.clear()
}

module.exports = { remember, deliveryOf, resolve, snapshot, clear, fetchers, persistNow, storeFile }
