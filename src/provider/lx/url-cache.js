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

const identityOf = info => (info && (info.id || info.songmid)) ||
	[info && info.name, info && (info.artists || []).map(artist => artist && artist.name).filter(Boolean).join('、')].join('|') ||
	'unknown'

const keyOf = (info, quality) => `${identityOf(info)}\u0000${quality || '320k'}`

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

// 跨档位复用：同一首歌在播放中被切换音质时，客户端会用新的 level 再请求一次。
// 缓存按“请求档位”分键，exact 查找必然 miss，于是每次切档都要把整列音源重扫
// 一遍（4 秒起）。这里按歌曲身份找“实测规格足够高”的那条缓存，直接交付，
// 切换变成秒级。规格不足的不复用，避免把 128k 当成母带。
const best = (info, options) => {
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

const removeKey = key => cache.delete(key)

const clear = () => cache.clear()

const stats = () => ({ hits, misses, entries: cache.size })

module.exports = { TTL, MAX, identityOf, keyOf, validate, get, best, set, remove, removeKey, clear, stats }
