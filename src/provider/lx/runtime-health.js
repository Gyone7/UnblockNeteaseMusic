const { swallow } = require('../../util/swallow')
const fs = require('fs')
const path = require('path')
const config = require('../../config')
const qualityMeta = require('../../quality-meta')

// Runtime routing state for LX sources. Manual test results are only a prior;
// this module records what actually happened while serving playback requests.
const dir = () => config.sources.dir
const stateFile = () => path.join(dir(), '.runtime-health.json')

const CONFIG = {
	get enabled() { return config.circuit.enabled },
	get failureThreshold() { return Math.max(1, Math.round(config.circuit.failures)) },
	get baseCooldownMs() { return config.circuit.cooldownMs },
	get maxCooldownMs() { return Math.max(config.circuit.cooldownMs, config.circuit.maxCooldownMs) },
	get priorWeight() { return 3 },
	get halfLifeMs() { return 30 * 60 * 1000 },
}

let state = {}
let tokenSeq = 0
const activeTokens = new Map()

const load = () => {
	try {
		const data = JSON.parse(fs.readFileSync(stateFile(), 'utf8'))
		if (data && data.sources && typeof data.sources === 'object') {
			state = data.sources
			for (const record of Object.values(state)) {
				if (record && record.lastError) record.lastError = qualityMeta.normalizeLegacyText(String(record.lastError))
			}
		}
		else state = {}
	}
	catch (error) {
		state = {}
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
				version: 1,
				updatedAt: Date.now(),
				sources: state,
			}), 'utf8')
			fs.renameSync(tmp, stateFile())
		}
		catch (error) { swallow('provider/lx/runtime-health.js#1', error) }
	}, 250)
	if (typeof saveTimer.unref === 'function') saveTimer.unref()
}

const blank = name => ({
	name,
	successes: 0,
	failures: 0,
	recentSuccesses: 0,
	recentFailures: 0,
	consecutiveFailures: 0,
	circuit: 'closed',
	epoch: 1,
	stateChangedAt: 0,
	activePermit: null,
	openUntil: 0,
	cooldownMs: 0,
	opens: 0,
	halfOpenAttempts: 0,
	avgLatencyMs: 0,
	lastSuccessAt: 0,
	lastFailureAt: 0,
	lastError: null,
})

const recordOf = name => {
	if (!state[name]) state[name] = blank(name)
	const record = state[name]
	for (const [key, value] of Object.entries(blank(name))) {
		if (record[key] === undefined) record[key] = value
	}
	return record
}

const clamp = (value, min, max) => Math.max(min, Math.min(max, value))

const decayRecent = (record, now) => {
	const latest = Math.max(record.lastSuccessAt || 0, record.lastFailureAt || 0)
	if (!latest) return
	const age = Math.max(0, now - latest)
	const weight = Math.exp(-Math.LN2 * age / CONFIG.halfLifeMs)
	record.recentSuccesses = (record.recentSuccesses || 0) * weight
	record.recentFailures = (record.recentFailures || 0) * weight
}

// Manual health is a shrinking prior, not a permanent ranking bonus. Runtime
// samples decay with a 30 minute half-life so an old lucky run cannot pin a
// source ahead of untested alternatives forever.
const scoreInfo = (record, seed) => {
	const prior = Number.isFinite(seed) ? clamp(seed, 0, 1) : 0.5
	const now = Date.now()
	decayRecent(record, now)
	const recentSuccesses = record.recentSuccesses || 0
	const recentFailures = record.recentFailures || 0
	const recentTotal = recentSuccesses + recentFailures
	const priorWeight = CONFIG.priorWeight
	const successRate = (recentSuccesses + prior * priorWeight) / (recentTotal + priorWeight)
	const latest = Math.max(record.lastSuccessAt || 0, record.lastFailureAt || 0)
	const recencyWeight = latest ? Math.exp(-Math.LN2 * Math.max(0, now - latest) / CONFIG.halfLifeMs) : 1
	const latencyPenalty = record.avgLatencyMs ? Math.min(0.12, record.avgLatencyMs / 60000 * 0.12) : 0
	return {
		successRate: clamp(successRate, 0, 1),
		prior,
		priorWeight,
		latencyPenalty,
		recencyWeight,
		recentAttempts: recentTotal,
		score: clamp(successRate - latencyPenalty, 0, 1),
	}
}

const scoreOf = (record, seed) => scoreInfo(record, seed).score

const isOpen = record => CONFIG.enabled && record.circuit === 'open' && Date.now() < record.openUntil

const invalidatePermits = record => {
	record.epoch = (record.epoch || 1) + 1
	record.stateChangedAt = Date.now()
	record.activePermit = null
	record.halfOpenAttempts = 0
	activeTokens.delete(record.name)
}

const transitionExpired = name => {
	const record = recordOf(name)
	// With the circuit disabled, old persisted open/half-open states must not keep
	// a source out of routing after a restart or a config toggle.
	if (!CONFIG.enabled) {
		if (record.circuit !== 'closed') {
			record.circuit = 'closed'
			record.openUntil = 0
			record.cooldownMs = 0
			record.opens = 0
			record.halfOpenAttempts = 0
			invalidatePermits(record)
			save()
		}
		return record
	}
	if (record.circuit === 'open' && Date.now() >= record.openUntil) {
		record.circuit = 'half-open'
		invalidatePermits(record)
		save()
	}
	return record
}

const canAttempt = name => {
	const record = transitionExpired(name)
	if (record.circuit === 'open') {
		return { ok: false, reason: 'cooldown', remainingMs: Math.max(0, record.openUntil - Date.now()) }
	}
	if (record.circuit === 'half-open') {
		if (record.halfOpenAttempts >= 1) return { ok: false, reason: 'half-open-used' }
		record.halfOpenAttempts += 1
	}
	const token = {
		id: `${name}:${++tokenSeq}`,
		name,
		startedAt: Date.now(),
		epoch: record.epoch || 1,
		halfOpen: record.circuit === 'half-open',
	}
	if (token.halfOpen) record.activePermit = token.id
	if (!activeTokens.has(name)) activeTokens.set(name, new Set())
	activeTokens.get(name).add(token.id)
	save()
	return { ok: true, halfOpen: token.halfOpen, token }
}

const tokenOf = detail => detail && detail.token && typeof detail.token === 'object' ? detail.token : null

const permitIsCurrent = (record, token) => Boolean(token
	&& token.name === record.name
	&& token.epoch === (record.epoch || 1)
	&& activeTokens.get(record.name)?.has(token.id)
	&& (!token.halfOpen || record.activePermit === token.id))

// A candidate can be skipped before the source is actually invoked. Only the
// permit that was actually issued may be returned; a late skip cannot release a
// newer half-open probe's permit.
const releaseHalfOpen = (name, token) => {
	const record = recordOf(name)
	if (record.circuit !== 'half-open' || !token || !permitIsCurrent(record, token)) return false
	activeTokens.get(name).delete(token.id)
	if (!activeTokens.get(name).size) activeTokens.delete(name)
	record.halfOpenAttempts = Math.max(0, (record.halfOpenAttempts || 0) - 1)
	record.activePermit = null
	save()
	return true
}

const openCircuit = record => {
	record.opens = (record.opens || 0) + 1
	const cooldown = Math.min(
		CONFIG.maxCooldownMs,
		CONFIG.baseCooldownMs * Math.pow(2, Math.max(0, record.opens - 1))
	)
	record.circuit = 'open'
	record.openUntil = Date.now() + cooldown
	record.cooldownMs = cooldown
	invalidatePermits(record)
}

const consume = (name, detail) => {
	const token = tokenOf(detail)
	if (!token) return { record: recordOf(name), token: null }
	const record = recordOf(name)
	if (!permitIsCurrent(record, token)) return { record: null, token }
	activeTokens.get(name).delete(token.id)
	if (!activeTokens.get(name).size) activeTokens.delete(name)
	if (token.halfOpen) record.activePermit = null
	return { record, token }
}

const recordSuccess = (name, detail, explicitToken) => {
	if (!name) return null
	const data = detail || {}
	const token = explicitToken || tokenOf(data)
	const permitted = consume(name, { token })
	if (!permitted.record) return snapshotOne(name)
	const record = permitted.record
	const latency = Math.max(0, Number(data.ms) || 0)
	const now = Date.now()
	decayRecent(record, now)
	record.successes += 1
	record.recentSuccesses = (record.recentSuccesses || 0) + 1
	record.consecutiveFailures = 0
	if (record.circuit === 'half-open') invalidatePermits(record)
	record.circuit = 'closed'
	record.openUntil = 0
	record.opens = 0
	record.halfOpenAttempts = 0
	record.lastSuccessAt = now
	record.lastError = null
	record.avgLatencyMs = record.avgLatencyMs
		? Math.round(record.avgLatencyMs * 0.7 + latency * 0.3)
		: latency
	save()
	return snapshotOne(name)
}

const recordFailure = (name, detail, explicitToken) => {
	if (!name) return null
	const data = detail || {}
	const token = explicitToken || tokenOf(data)
	const permitted = consume(name, { token })
	if (!permitted.record) return snapshotOne(name)
	const record = permitted.record
	const latency = Math.max(0, Number(data.ms) || 0)
	const now = Date.now()
	decayRecent(record, now)
	record.failures += 1
	record.recentFailures = (record.recentFailures || 0) + 1
	record.consecutiveFailures += 1
	record.lastFailureAt = now
	record.lastError = String((data.error) || '取链失败').slice(0, 300)
	record.avgLatencyMs = record.avgLatencyMs
		? Math.round(record.avgLatencyMs * 0.7 + latency * 0.3)
		: latency
	if (CONFIG.enabled && (record.circuit === 'half-open' || record.consecutiveFailures >= CONFIG.failureThreshold)) {
		openCircuit(record)
	}
	save()
	return snapshotOne(name)
}

const snapshotOne = name => {
	const record = transitionExpired(name)
	const open = isOpen(record)
	const info = scoreInfo(record, 0.5)
	return {
		name,
		score: Math.round(info.score * 1000) / 1000,
		successRate: Math.round(info.successRate * 1000) / 1000,
		prior: info.prior,
		priorWeight: info.priorWeight,
		latencyPenalty: Math.round(info.latencyPenalty * 1000) / 1000,
		recencyWeight: Math.round(info.recencyWeight * 1000) / 1000,
		successes: record.successes,
		failures: record.failures,
		consecutiveFailures: record.consecutiveFailures,
		circuit: record.circuit,
		remainingMs: open ? Math.max(0, record.openUntil - Date.now()) : 0,
		cooldownMs: record.cooldownMs || 0,
		available: !open,
		avgLatencyMs: record.avgLatencyMs || 0,
		lastSuccessAt: record.lastSuccessAt || 0,
		lastFailureAt: record.lastFailureAt || 0,
		lastError: record.lastError || null,
	}
}

const snapshot = (names, options) => {
	const health = (options && options.health) || {}
	const list = names || Object.keys(state)
	const result = {}
	list.forEach(name => {
		const record = transitionExpired(name)
		const manual = health[name]
		const seed = manual && manual.total ? Number(manual.rate) : 0.5
		const info = scoreInfo(record, seed)
		result[name] = Object.assign(snapshotOne(name), {
			score: Math.round(info.score * 1000) / 1000,
			successRate: Math.round(info.successRate * 1000) / 1000,
			prior: info.prior,
			latencyPenalty: Math.round(info.latencyPenalty * 1000) / 1000,
			recencyWeight: Math.round(info.recencyWeight * 1000) / 1000,
			available: !isOpen(record),
			manualRate: manual && manual.total ? manual.rate : null,
		})
	})
	return result
}

const rank = (names, options) => {
	const health = (options && options.health) || {}
	return (names || Object.keys(state)).map(name => {
		const record = transitionExpired(name)
		const manual = health[name]
		const seed = manual && manual.total ? Number(manual.rate) : 0.5
		const info = scoreInfo(record, seed)
		const open = isOpen(record)
		return {
			name,
			file: name,
			score: info.score,
			baseScore: info.score,
			successRate: info.successRate,
			prior: info.prior,
			latencyPenalty: info.latencyPenalty,
			recencyWeight: info.recencyWeight,
			available: !open,
			openUntil: open ? record.openUntil : 0,
			lastSuccessAt: record.lastSuccessAt || 0,
			lastFailureAt: record.lastFailureAt || 0,
		}
	}).sort((a, b) => {
		if (a.available !== b.available) return a.available ? -1 : 1
		if (a.available) return b.score - a.score || b.lastSuccessAt - a.lastSuccessAt
		return a.openUntil - b.openUntil
	})
}

const reset = name => {
	if (!name) return
	delete state[name]
	activeTokens.delete(name)
	save()
}

const migrate = (oldName, newName) => {
	if (!oldName || !newName || oldName === newName) return
	activeTokens.delete(oldName)
	activeTokens.delete(newName)
	if (state[oldName]) {
		const migrated = Object.assign({}, state[oldName], {
			name: newName, activePermit: null, halfOpenAttempts: 0,
		})
		if (migrated.circuit === 'half-open') migrated.circuit = 'closed'
		state[newName] = migrated
		delete state[oldName]
		save()
	}
}

const remove = name => {
	delete state[name]
	activeTokens.delete(name)
	save()
}

module.exports = {
	CONFIG,
	canAttempt,
	releaseHalfOpen,
	recordSuccess,
	recordFailure,
	snapshot,
	snapshotOne,
	rank,
	reset,
	migrate,
	remove,
}
