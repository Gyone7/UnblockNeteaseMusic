// Short-lived cache for URLs that a source already returned successfully.
// A cache hit never calls the external source again, so it does not consume
// any per-source listening quota. The map is also persisted to the mounted
// sources directory: after a container restart the first play/quality switch
// can reuse the same direct URL instead of rescanning every source cell.
const config = require('../../config')
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const routing = require('../../routing-config')
const { rankOf, qualitySatisfies } = require('./quality')
const { runtimeCache } = require('./source-runtime')

const TTL = config.cache.urlTtlMs
const MAX = config.cache.urlMax
const FRESH_MS = config.cache.urlFreshMs
const FILE = () => path.join(config.sources.dir, '.url-cache.json')

const cache = new Map()
let hits = 0
let misses = 0
let loaded = false
let saveTimer = null

const identityOf = info => (info && (info.id || info.songmid)) ||
	[info && info.name, info && (info.artists || []).map(artist => artist && artist.name).filter(Boolean).join('、')].join('|') ||
	'unknown'

const keyOf = (info, quality) => `${identityOf(info)}\u0000${quality || '320k'}`

const persistEnabled = () => process.env.LX_URL_CACHE_PERSIST === 'true' || process.env.NODE_ENV === 'production'

const mtimeOf = value => {
	if (!value || !value.source) return 0
	const file = value.sourceFile || path.join(config.sources.dir, path.basename(value.source))
	try {
		return fs.statSync(file).mtimeMs
	}
	catch (error) {
		return 0
	}
}

const prune = () => {
	const now = Date.now()
	for (const [key, entry] of cache) {
		if (!entry || entry.expiresAt <= now) cache.delete(key)
	}
	while (cache.size > MAX) {
		const oldest = cache.keys().next().value
		if (oldest == null) break
		cache.delete(oldest)
	}
}

const persistNow = () => {
	if (saveTimer) {
		clearTimeout(saveTimer)
		saveTimer = null
	}
	if (!persistEnabled()) return
	prune()
	try {
		fs.mkdirSync(path.dirname(FILE()), { recursive: true })
		const text = JSON.stringify({
			version: 1,
			savedAt: Date.now(),
			entries: Array.from(cache.values()),
		})
		if (!text || text === '{}') return
		try {
			if (fs.statSync(FILE()).size > 2) fs.copyFileSync(FILE(), FILE() + '.bak')
		}
		catch (error) {}
		const temporary = `${FILE()}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
		fs.writeFileSync(temporary, text, 'utf8')
		fs.renameSync(temporary, FILE())
	}
	catch (error) {}
}

const persist = () => {
	if (!persistEnabled() || saveTimer) return
	saveTimer = setTimeout(persistNow, 1200)
	if (saveTimer && typeof saveTimer.unref === 'function') saveTimer.unref()
}

const load = () => {
	if (loaded) return
	loaded = true
	if (!persistEnabled()) return
	const read = file => {
		try {
			const text = fs.readFileSync(file, 'utf8')
			if (!text || !text.trim()) return null
			const data = JSON.parse(text)
			return data && typeof data === 'object' ? data : null
		}
		catch (error) {
			return null
		}
	}
	const data = read(FILE()) || read(FILE() + '.bak')
	if (!data || !Array.isArray(data.entries)) return
	const now = Date.now()
	for (const entry of data.entries) {
		if (!entry || !entry.url || !entry.key || !entry.expiresAt) continue
		if (entry.expiresAt <= now) continue
		if (cache.has(entry.key)) continue
		cache.set(entry.key, entry)
	}
	prune()
}

const validate = (entry, options) => {
	if (!entry || !entry.url) return { ok: false, reason: 'missing' }
	const opts = options || {}
	const requested = opts.quality
	if ((requested && requested !== 'all' || opts.minQuality) && !entry.quality) {
		return { ok: false, reason: 'quality-unknown' }
	}
	if (requested && requested !== 'all' && entry.quality && !qualitySatisfies(entry.quality, requested)) {
		return { ok: false, reason: 'quality' }
	}
	if (opts.minQuality && entry.quality && rankOf(entry.quality) < rankOf(opts.minQuality)) {
		return { ok: false, reason: 'below-floor' }
	}
	if (entry.source && entry.platform && routing.blockedCell(entry.source, entry.platform)) {
		return { ok: false, reason: 'blocked' }
	}
	if (entry.platform && routing.value(`platforms.${entry.platform}`, true) === false) {
		return { ok: false, reason: 'platform-disabled' }
	}
	if (entry.source) {
		const file = entry.sourceFile || path.join(config.sources.dir, path.basename(entry.source))
		const mtime = mtimeOf(entry)
		if (!mtime) return { ok: false, reason: 'source-changed' }
		// A restart empties runtimeCache. The recorded mtime is enough to know the
		// script did not change; waiting for the runtime instance would throw away
		// every persisted URL right when it is most useful.
		const recorded = Number(entry.sourceMtime) || 0
		if (!runtimeCache.has(`${file}:${mtime}`) && (!recorded || Math.abs(recorded - mtime) > 1)) {
			return { ok: false, reason: 'source-changed' }
		}
	}
	return { ok: true }
}

const get = (info, quality, options) => {
	load()
	const key = keyOf(info, quality)
	const entry = cache.get(key)
	if (!entry) {
		misses += 1
		return null
	}
	if (entry.expiresAt <= Date.now()) {
		cache.delete(key)
		misses += 1
		return null
	}
	if (options) {
		const valid = validate(entry, Object.assign({ quality }, options))
		if (!valid.ok) {
			cache.delete(key)
			misses += 1
			return null
		}
	}
	// Refresh LRU position.
	cache.delete(key)
	cache.set(key, entry)
	hits += 1
	return Object.assign({ key }, entry)
}

const set = (info, quality, value) => {
	load()
	const key = keyOf(info, quality)
	cache.delete(key)
	cache.set(key, Object.assign({}, value, {
		key,
		createdAt: Date.now(),
		expiresAt: Date.now() + TTL,
		probeAt: value.probeAt || Date.now(),
		sourceMtime: value.sourceMtime || mtimeOf(value),
	}))
	prune()
	persist()
}

const remove = (info, quality) => {
	load()
	cache.delete(keyOf(info, quality))
	persist()
}

// A cached URL was just probed successfully. Remember when, so a switch made a
// few seconds later can skip the extra HEAD/Range round-trip entirely.
const markProbed = key => {
	load()
	const entry = cache.get(key)
	if (!entry) return false
	entry.probeAt = Date.now()
	return true
}

const isFresh = entry => Boolean(entry && entry.probeAt && Date.now() - Number(entry.probeAt) < FRESH_MS)

// 跨档位复用：同一首歌在播放中被切换音质时，客户端会用新的 level 再请求一次。
// 缓存按“请求档位”分键，exact 查找必然 miss，于是每次切档都要把整列音源重扫
// 一遍（4 秒起）。这里按歌曲身份找“实测规格足够高”的那条缓存，直接交付，
// 切换变成秒级。规格不足的不复用，避免把 128k 当成母带。
const best = (info, options) => {
	load()
	const opts = options || {}
	const nowTs = Date.now()
	const prefix = `${identityOf(info)}\u0000`
	let winner = null
	let winnerRank = -Infinity
	for (const entry of cache.values()) {
		if (!entry || entry.expiresAt <= nowTs || !entry.url) continue
		if (String(entry.key || '').indexOf(prefix) !== 0) continue
		if (!validate(entry, { quality: null, minQuality: null }).ok) continue
		const tier = entry.specTier || entry.quality
		if (opts.minSpecTier && (!tier || rankOf(tier) < rankOf(opts.minSpecTier))) continue
		if (opts.maxSpecTier && (!tier || rankOf(tier) > rankOf(opts.maxSpecTier))) continue
		const rank = rankOf(tier)
		if (rank <= winnerRank) continue
		winner = entry
		winnerRank = rank
	}
	if (!winner) return null
	hits += 1
	return Object.assign({}, winner)
}

const removeKey = key => {
	load()
	cache.delete(key)
	persist()
}

const clear = () => {
	load()
	cache.clear()
	persist()
}

const stats = () => ({ hits, misses, entries: cache.size, freshMs: FRESH_MS, persisted: persistEnabled() })

module.exports = { TTL, MAX, FRESH_MS, identityOf, keyOf, validate, get, best, set, markProbed, isFresh, remove, removeKey, clear, stats, flush: persistNow }
