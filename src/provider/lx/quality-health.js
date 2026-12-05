// Source × platform × quality circuit breaker.
//
// A single source can be healthy on one platform/quality and broken on another.
// Banning the whole source or the whole platform hides that difference and,
// when every source is wounded at once, leaves the client with no playable URL.
// This ledger keeps one record per `source|platform|quality`: after N
// consecutive failed attempts the cell is banned; a playable URL resets the
// counter. Normal client traffic skips banned cells, while the admin test page
// and the background prober still call them and unban them on success.
//
// Older files only contain `source|quality` entries. Their platform was never
// recorded, so they cannot be mapped to a precise cell. Version 2 drops those
// legacy entries instead of silently banning every platform for that quality.
const fs = require('fs')
const path = require('path')

const SOURCE_DIR = () => path.resolve(process.cwd(), process.env.LX_SOURCES_DIR || 'sources')
const STATE_FILE = () => process.env.LX_QUALITY_HEALTH_FILE || path.join(SOURCE_DIR(), '.quality-health.json')
const FAILURE_LIMIT = () => {
	const value = Number(process.env.LX_QUALITY_BAN_FAILURES)
	return Number.isFinite(value) && value >= 1 ? Math.min(20, Math.trunc(value)) : 3
}
// 大量封禁来自候选超时、上游 5xx 这类瞬时失败，一封就永久跳过会让母带/Hi-Res
// 阶梯长期无源可试。封禁必须有寿命：到期自动解封并清零失败计数，让这格重新
// 参与尝试。
const BAN_TTL = () => {
	const value = Number(process.env.LX_QUALITY_BAN_TTL_MS)
	return Number.isFinite(value) && value >= 0 ? value : 10 * 60 * 1000
}

const now = () => Date.now()
const clean = value => String(value == null ? '' : value).trim()
const keyOf = (source, platform, quality) => `${clean(source)}|${clean(platform)}|${clean(quality)}`
const emptyEntry = (source, platform, quality) => ({
	source: clean(source),
	platform: clean(platform),
	quality: clean(quality),
	consecutiveFailures: 0,
	banned: false,
	banCount: 0,
	firstFailureAt: 0,
	lastFailureAt: 0,
	bannedAt: 0,
	lastSuccessAt: 0,
	lastError: null,
	probeAttempts: 0,
	lastProbeAt: 0,
})

let loaded = false
let state = { version: 2, pairs: {} }
let saveTimer = null

const normalizeEntry = (source, platform, quality, raw) => {
	const base = emptyEntry(source, platform, quality)
	const entry = Object.assign(base, raw && typeof raw === 'object' ? raw : {})
	entry.source = clean(source)
	entry.platform = clean(platform)
	entry.quality = clean(quality)
	entry.consecutiveFailures = Math.max(0, Number(entry.consecutiveFailures) || 0)
	entry.banCount = Math.max(0, Number(entry.banCount) || 0)
	entry.banned = Boolean(entry.banned)
	return entry
}

const load = () => {
	if (loaded) return state
	loaded = true
	try {
		const raw = JSON.parse(fs.readFileSync(STATE_FILE(), 'utf8'))
		const pairs = raw && raw.pairs && typeof raw.pairs === 'object' ? raw.pairs : {}
		const next = {}
		for (const [key, value] of Object.entries(pairs)) {
			if (!value || typeof value !== 'object') continue
			const parts = String(key).split('|')
			const source = clean(value.source || parts[0])
			const platform = clean(value.platform || (parts.length >= 3 ? parts[1] : ''))
			const quality = clean(value.quality || (parts.length >= 3 ? parts[2] : ''))
			// version 1 key format is `source|quality`; it has no platform and is
			// intentionally discarded.
			if (!source || !platform || !quality) continue
			next[keyOf(source, platform, quality)] = normalizeEntry(source, platform, quality, value)
		}
		state = { version: 2, pairs: next }
	}
	catch (error) {
		state = { version: 2, pairs: {} }
	}
	return state
}

const persistNow = () => {
	if (saveTimer) {
		clearTimeout(saveTimer)
		saveTimer = null
	}
	load()
	try {
		fs.mkdirSync(path.dirname(STATE_FILE()), { recursive: true })
		const tmp = STATE_FILE() + '.tmp'
		fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8')
		fs.renameSync(tmp, STATE_FILE())
	}
	catch (error) {}
}

// Writes are small and infrequent (only when an attempt crosses the threshold or
// recovers), but debouncing keeps a burst of parallel failures from rewriting
// the same file dozens of times.
const persist = () => {
	if (saveTimer) return
	saveTimer = setTimeout(persistNow, 150)
	if (typeof saveTimer.unref === 'function') saveTimer.unref()
}

const getEntry = (source, platform, quality) => {
	load()
	return state.pairs[keyOf(source, platform, quality)] || null
}

// 到期封禁按「失效」处理，避免管理台和取链路径对同一格给出两种结论。
const banExpired = entry => {
	const ttl = BAN_TTL()
	return Boolean(entry && entry.banned && ttl > 0 && entry.bannedAt && now() - entry.bannedAt >= ttl)
}
const releaseExpired = entry => {
	if (!banExpired(entry)) return false
	entry.banned = false
	entry.consecutiveFailures = 0
	entry.firstFailureAt = 0
	return true
}

const isBanned = (source, platform, quality) => {
	const entry = getEntry(source, platform, quality)
	if (!entry || !entry.banned) return false
	if (releaseExpired(entry)) {
		persist()
		return false
	}
	return true
}

const record = (source, platform, quality, detail = {}) => {
	load()
	const sourceName = clean(source)
	const platformName = clean(platform)
	const qualityName = clean(quality)
	if (!sourceName || !platformName || !qualityName) return null
	const key = keyOf(sourceName, platformName, qualityName)
	const entry = state.pairs[key] || normalizeEntry(sourceName, platformName, qualityName)
	const at = Number(detail.at) || now()
	if (detail.ok === true || detail.probeOk === true) {
		entry.consecutiveFailures = 0
		entry.banned = false
		entry.lastSuccessAt = at
		entry.lastError = null
	}
	else {
		entry.consecutiveFailures += 1
		entry.firstFailureAt = entry.firstFailureAt || at
		entry.lastFailureAt = at
		entry.lastError = clean(detail.error) || '取链失败'
		if (detail.probe) {
			entry.probeAttempts = Math.max(0, Number(entry.probeAttempts) || 0) + 1
			entry.lastProbeAt = at
		}
		if (!entry.banned && entry.consecutiveFailures >= FAILURE_LIMIT()) {
			entry.banned = true
			entry.bannedAt = at
			entry.banCount = Math.max(0, Number(entry.banCount) || 0) + 1
		}
	}
	state.pairs[key] = entry
	persist()
	return Object.assign({}, entry)
}

// Explicit success path: used by tests/probes once this exact platform cell
// produced a playable URL.
const recordSuccess = (source, platform, quality, detail = {}) =>
	record(source, platform, quality, Object.assign({}, detail, { ok: true }))

const recordFailure = (source, platform, quality, detail = {}) =>
	record(source, platform, quality, Object.assign({}, detail, { ok: false }))

const migrate = (from, to) => {
	load()
	const oldName = clean(from)
	const newName = clean(to)
	if (!oldName || !newName || oldName === newName) return
	for (const [key, entry] of Object.entries(state.pairs)) {
		if (entry.source !== oldName) continue
		delete state.pairs[key]
		entry.source = newName
		state.pairs[keyOf(newName, entry.platform, entry.quality)] = entry
	}
	persist()
}

const reset = (source, platform, quality) => {
	load()
	if (source && platform && quality) {
		delete state.pairs[keyOf(source, platform, quality)]
	}
	else if (source && platform) {
		for (const [key, entry] of Object.entries(state.pairs)) {
			if (entry.source === clean(source) && entry.platform === clean(platform)) delete state.pairs[key]
		}
	}
	else if (source && quality) {
		for (const [key, entry] of Object.entries(state.pairs)) {
			if (entry.source === clean(source) && entry.quality === clean(quality)) delete state.pairs[key]
		}
	}
	else if (source) {
		for (const [key, entry] of Object.entries(state.pairs)) {
			if (entry.source === clean(source)) delete state.pairs[key]
		}
	}
	else {
		state.pairs = {}
	}
	persist()
}

const snapshot = () => {
	load()
	let changed = false
	const pairs = Object.values(state.pairs)
		.filter(entry => {
			if (releaseExpired(entry)) changed = true
			return entry.banned || entry.consecutiveFailures > 0
		})
		.map(entry => Object.assign({}, entry))
		.sort((a, b) => {
			if (a.banned !== b.banned) return a.banned ? -1 : 1
			return (b.lastFailureAt || 0) - (a.lastFailureAt || 0)
		})
	if (changed) persist()
	return {
		version: 2,
		failureLimit: FAILURE_LIMIT(),
		banTtlMs: BAN_TTL(),
		banned: pairs.filter(entry => entry.banned).length,
		pairs,
	}
}

const listBanned = () => snapshot().pairs.filter(entry => entry.banned)

// Drop records whose source file no longer exists. Capabilities/health are
// checked lazily so tests can use temporary source directories.
const prune = sourceNames => {
	load()
	const allowed = sourceNames ? new Set(Array.from(sourceNames).map(clean)) : null
	for (const [key, entry] of Object.entries(state.pairs)) {
		if (allowed && !allowed.has(entry.source)) delete state.pairs[key]
	}
	persist()
}

module.exports = {
	keyOf,
	getEntry,
	isBanned,
	record,
	recordSuccess,
	recordFailure,
	reset,
	migrate,
	snapshot,
	listBanned,
	prune,
	failureLimit: FAILURE_LIMIT,
	banTtl: BAN_TTL,
	flush: persistNow,
}
