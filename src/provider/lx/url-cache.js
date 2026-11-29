// Short-lived cache for URLs that a source already returned successfully.
// A cache hit never calls the external source again, so it does not consume
// any per-source listening quota. URLs are re-probed before reuse because
// most CDNs attach a short-lived signature to them.
const config = require('../../config')
const fs = require('fs')
const path = require('path')
const routing = require('../../routing-config')
const { rankOf, qualitySatisfies } = require('./quality')
const { runtimeCache } = require('./source-runtime')

const TTL = config.cache.urlTtlMs
const MAX = config.cache.urlMax

const cache = new Map()
let hits = 0
let misses = 0

const keyOf = (info, quality) => {
	const identity = (info && (info.id || info.songmid)) ||
		[info && info.name, info && (info.artists || []).map(artist => artist && artist.name).filter(Boolean).join('、')].join('|')
	return `${identity || 'unknown'}\u0000${quality || '320k'}`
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
		let mtime = 0
		try { mtime = fs.statSync(file).mtimeMs } catch (error) {}
		if (!mtime || !runtimeCache.has(`${file}:${mtime}`)) {
			return { ok: false, reason: 'source-changed' }
		}
	}
	return { ok: true }
}

const get = (info, quality, options) => {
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
	const key = keyOf(info, quality)
	cache.delete(key)
	cache.set(key, Object.assign({}, value, {
		key,
		createdAt: Date.now(),
		expiresAt: Date.now() + TTL,
	}))
	prune()
}

const remove = (info, quality) => cache.delete(keyOf(info, quality))

const clear = () => cache.clear()

const stats = () => ({ hits, misses, entries: cache.size })

module.exports = { TTL, MAX, keyOf, validate, get, set, remove, clear, stats }
