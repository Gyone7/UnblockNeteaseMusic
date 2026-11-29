const fs = require('fs')
const path = require('path')
const config = require('../../config')

// Platform health is isolated by source. A broken QQ implementation in one LX
// source must not park QQ for every other source. The legacy platform-only API
// remains available for the admin tester and aggregates source cells safely.
const dir = () => config.sources.dir
const stateFile = () => path.join(dir(), '.platform-health.json')
const orderFile = () => path.join(dir(), '.platform-order.json')

const CONFIG = {
	get failureThreshold() { return Math.max(2, Math.round(config.platform.failures)) },
	get cooldownMs() { return config.platform.cooldownMs },
	get priorWeight() { return config.platform.priorWeight },
}

const normalizeOrder = (list, fallback) => {
	const base = (Array.isArray(list) && list.length ? list : (Array.isArray(fallback) ? fallback : []))
		.map(item => String(item == null ? '' : item).trim())
		.filter(Boolean)
	const unique = [...new Set(base)]
	const rest = (Array.isArray(fallback) ? fallback : []).map(String)
		.filter(platform => platform && !unique.includes(platform))
	return unique.concat(rest)
}

const loadOrder = () => {
	try {
		const data = JSON.parse(fs.readFileSync(orderFile(), 'utf8'))
		if (data && Array.isArray(data.order)) return data.order.map(String).filter(Boolean)
	}
	catch (error) {}
	return null
}

const getOrder = fallback => normalizeOrder(loadOrder(), fallback)

const setOrder = list => {
	const order = normalizeOrder(list, null)
	fs.mkdirSync(dir(), { recursive: true })
	const tmp = orderFile() + '.tmp'
	fs.writeFileSync(tmp, JSON.stringify({ version: 1, order, updatedAt: Date.now() }), 'utf8')
	fs.renameSync(tmp, orderFile())
	return order
}

let state = {}
let cells = {}
let claimSeq = 0
const claims = new Map()

const load = () => {
	try {
		const data = JSON.parse(fs.readFileSync(stateFile(), 'utf8'))
		state = data && data.platforms && typeof data.platforms === 'object' ? data.platforms : {}
		cells = data && data.cells && typeof data.cells === 'object' ? data.cells : {}
	}
	catch (error) {
		state = {}
		cells = {}
	}
}

load()

let saveTimer = null
const save = () => {
	if (saveTimer) return
	saveTimer = setTimeout(() => {
		saveTimer = null
		try {
			fs.mkdirSync(dir(), { recursive: true })
			const tmp = stateFile() + '.tmp'
			fs.writeFileSync(tmp, JSON.stringify({
				version: 2,
				updatedAt: Date.now(),
				platforms: state,
				cells,
			}), 'utf8')
			fs.renameSync(tmp, stateFile())
		}
		catch (error) {}
	}, 250)
	if (typeof saveTimer.unref === 'function') saveTimer.unref()
}

const blank = platform => ({
	platform,
	attempts: 0,
	successes: 0,
	failures: 0,
	misses: 0,
	consecutiveFailures: 0,
	cooldownUntil: 0,
	avgLatencyMs: 0,
	lastSuccessAt: 0,
	lastFailureAt: 0,
	lastError: null,
})

const cellKey = (source, platform) => `${source}\u0000${platform}`
const recordOf = (platform, source) => {
	if (!source) {
		if (!state[platform]) state[platform] = blank(platform)
		return state[platform]
	}
	const key = cellKey(source, platform)
	if (!cells[key]) cells[key] = Object.assign(blank(platform), { source })
	return cells[key]
}

const clamp = (value, min, max) => Math.max(min, Math.min(max, value))
const isCooling = record => Boolean(record && record.cooldownUntil > Date.now())

const scoreInfo = record => {
	const total = (record.successes || 0) + (record.failures || 0)
	const rate = total
		? ((record.successes || 0) + CONFIG.priorWeight * 0.5) / (total + CONFIG.priorWeight)
		: 0.5
	const latencyPenalty = record.avgLatencyMs ? Math.min(0.15, record.avgLatencyMs / 30000 * 0.15) : 0
	const failurePenalty = Math.min(0.3, (record.consecutiveFailures || 0) * 0.05)
	return {
		successRate: clamp(rate, 0, 1),
		prior: 0.5,
		latencyPenalty,
		failurePenalty,
		score: clamp(rate - latencyPenalty - failurePenalty, 0, 1),
	}
}

const scoreOf = record => scoreInfo(record).score

const aggregate = platform => {
	const records = Object.values(cells).filter(record => record.platform === platform)
	if (!records.length) return recordOf(platform)
	const result = blank(platform)
	let latencyTotal = 0
	for (const record of records) {
		result.attempts += record.attempts || 0
		result.successes += record.successes || 0
		result.failures += record.failures || 0
		result.misses += record.misses || 0
		result.consecutiveFailures = Math.max(result.consecutiveFailures, record.consecutiveFailures || 0)
		result.cooldownUntil = Math.max(result.cooldownUntil, record.cooldownUntil || 0)
		result.lastSuccessAt = Math.max(result.lastSuccessAt, record.lastSuccessAt || 0)
		result.lastFailureAt = Math.max(result.lastFailureAt, record.lastFailureAt || 0)
		result.lastError = record.lastError || result.lastError
		latencyTotal += (record.avgLatencyMs || 0) * (record.attempts || 0)
	}
	result.avgLatencyMs = result.attempts ? Math.round(latencyTotal / result.attempts) : 0
	// A single bad source is not a global outage: aggregation is cooling only
	// when every observed source cell for this platform is cooling.
	if (records.some(record => !isCooling(record))) result.cooldownUntil = 0
	return result
}

const snapshotOne = (platform, options) => {
	const source = options && options.source
	const record = source ? recordOf(platform, source) : aggregate(platform)
	const cooling = isCooling(record)
	const info = scoreInfo(record)
	return {
		platform,
		source: source || null,
		successes: record.successes,
		failures: record.failures,
		attempts: record.attempts,
		misses: record.misses,
		score: Math.round(info.score * 1000) / 1000,
		successRate: Math.round(info.successRate * 1000) / 1000,
		prior: info.prior,
		latencyPenalty: Math.round(info.latencyPenalty * 1000) / 1000,
		available: !cooling,
		remainingMs: cooling ? Math.max(0, record.cooldownUntil - Date.now()) : 0,
		cooldownMs: record.cooldownUntil ? Math.max(0, record.cooldownUntil - (record.lastFailureAt || 0)) : 0,
		avgLatencyMs: record.avgLatencyMs || 0,
		lastSuccessAt: record.lastSuccessAt || 0,
		lastFailureAt: record.lastFailureAt || 0,
		lastError: record.lastError || null,
	}
}

// detail: {ok, ms, error, source}. Misses are song-specific and never park a
// platform. Without source the legacy global record is retained.
const recordAttempt = (platform, detail) => {
	if (!platform) return null
	const data = detail || {}
	const source = data.source ? String(data.source) : null
	const record = recordOf(platform, source)
	const latency = Math.max(0, Number(data.ms) || 0)
	if (data.miss) {
		record.misses += 1
		save()
		return snapshotOne(platform, { source })
	}
	record.attempts += 1
	if (data.ok) {
		record.successes += 1
		record.consecutiveFailures = 0
		record.cooldownUntil = 0
		record.lastSuccessAt = Date.now()
		record.lastError = null
	}
	else {
		record.failures += 1
		record.consecutiveFailures += 1
		record.lastFailureAt = Date.now()
		record.lastError = String(data.error || '取链失败').slice(0, 300)
		if (record.consecutiveFailures >= CONFIG.failureThreshold) {
			record.cooldownUntil = Date.now() + CONFIG.cooldownMs
		}
	}
	record.avgLatencyMs = record.avgLatencyMs
		? Math.round(record.avgLatencyMs * 0.7 + latency * 0.3)
		: latency
	save()
	return snapshotOne(platform, { source })
}

const rank = (list, options) => {
	const platforms = Array.isArray(list) ? list.slice() : Object.keys(state)
	const source = options && options.source
	const order = getOrder(platforms)
	const orderIndex = {}
	order.forEach((platform, index) => { orderIndex[platform] = index + 1 })
	return platforms.map(platform => {
		const record = source ? recordOf(platform, source) : aggregate(platform)
		const item = snapshotOne(platform, { source })
		return Object.assign(item, {
			platform,
			name: platform,
			cooling: isCooling(record),
			manualOrder: orderIndex[platform] || 99,
			score: scoreOf(record) + Math.min(0.05, (record.successes || 0) * 0.005),
		})
	}).sort((a, b) => {
		if (a.available !== b.available) return a.available ? -1 : 1
		if (!a.available) return (a.remainingMs || 0) - (b.remainingMs || 0)
		if (a.manualOrder !== b.manualOrder) return a.manualOrder - b.manualOrder
		return b.score - a.score || (b.lastSuccessAt || 0) - (a.lastSuccessAt || 0)
	})
}

// When all platforms for a source are cooling, allow one controlled half-open
// request per source×platform instead of removing the cooldown for the whole
// concurrent batch.
const claim = (source, platform) => {
	if (!source || !platform) return { ok: false, reason: 'invalid' }
	const record = recordOf(platform, source)
	if (!isCooling(record)) return { ok: true, halfOpen: false }
	const key = cellKey(source, platform)
	if (claims.has(key)) return { ok: false, reason: 'half-open-used' }
	const token = { id: `${key}:${++claimSeq}`, source, platform, startedAt: Date.now() }
	claims.set(key, token)
	return { ok: true, halfOpen: true, token }
}

const releaseClaim = (source, platform, token) => {
	const key = cellKey(source, platform)
	const current = claims.get(key)
	if (!current || (token && current.id !== token.id)) return false
	claims.delete(key)
	return true
}

const snapshot = list => {
	const ranked = rank(list)
	const result = {}
	ranked.forEach((item, index) => {
		result[item.platform] = Object.assign({}, item, {
			order: index + 1,
			score: Math.round(scoreOf(aggregate(item.platform)) * 1000) / 1000,
		})
	})
	return result
}

const reset = () => {
	state = {}
	cells = {}
	claims.clear()
	save()
}

const removeSource = source => {
	if (!source) return false
	const prefix = `${source}\u0000`
	let changed = false
	for (const key of Object.keys(cells)) {
		if (!key.startsWith(prefix)) continue
		delete cells[key]
		changed = true
	}
	for (const [key, token] of claims) {
		if (token.source !== source) continue
		claims.delete(key)
		changed = true
	}
	if (changed) save()
	return changed
}

const migrateSource = (oldSource, nextSource) => {
	if (!oldSource || !nextSource || oldSource === nextSource) return false
	const prefix = `${oldSource}\u0000`
	let changed = false
	for (const key of Object.keys(cells)) {
		if (!key.startsWith(prefix)) continue
		const record = cells[key]
		const nextKey = `${nextSource}\u0000${record.platform}`
		cells[nextKey] = Object.assign({}, record, { source: nextSource })
		delete cells[key]
		changed = true
	}
	for (const [key, token] of claims) {
		if (token.source !== oldSource && token.source !== nextSource) continue
		claims.delete(key)
		changed = true
	}
	if (changed) save()
	return changed
}

module.exports = {
	CONFIG,
	recordAttempt,
	rank,
	snapshot,
	snapshotOne,
	claim,
	releaseClaim,
	getOrder,
	setOrder,
	reset,
	removeSource,
	migrateSource,
}
