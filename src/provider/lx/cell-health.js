// 音源 × 平台 × 音质 的细粒度运行状态：连续失败会冷却该格子，
// 路由优先已验证的格子，只有没有更优候选时才回头试探冷却中的格子。
// 与 runtime-health（按音源）和 platform-health（按平台）互补，不替代它们。
const fs = require('fs')
const path = require('path')
const config = require('../../config')

const dir = () => config.sources.dir
const stateFile = () => path.join(dir(), '.cell-health.json')

const CONFIG = {
	get enabled() { return config.switch.cellRouting },
	get failures() { return Math.max(1, Math.round(config.switch.cellFailures)) },
	get cooldownMs() { return config.switch.cellCooldownMs },
	get blockedCooldownMs() { return config.switch.cellBlockedCooldownMs },
	get blockedMaxCooldownMs() { return Math.max(config.switch.cellBlockedCooldownMs, config.switch.cellBlockedMaxCooldownMs) },
	get rateMax() { return Math.max(1, Math.round(config.switch.cellRateMax)) },
	get rateWindowMs() { return config.switch.cellRateWindowMs },
	get maxCooldownMs() { return Math.max(config.switch.cellCooldownMs, this.blockedMaxCooldownMs) },
}

let state = {}
let reservationSeq = 0
const reservations = new Map()

const load = () => {
	try {
		const data = JSON.parse(fs.readFileSync(stateFile(), 'utf8'))
		if (data && data.cells && typeof data.cells === 'object') state = data.cells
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
				cells: state,
			}), 'utf8')
			fs.renameSync(tmp, stateFile())
		}
		catch (error) {}
	}, 250)
	if (typeof saveTimer.unref === 'function') saveTimer.unref()
}

const keyOf = (source, platform, quality) => `${source}|${platform}|${quality}`

const blank = (source, platform, quality) => ({
	source,
	platform,
	quality,
	attempts: 0,
	successes: 0,
	failures: 0,
	consecutiveFailures: 0,
	cooldownUntil: 0,
	blockedUntil: 0,
	blockedLevel: 0,
	windowStart: 0,
	windowCount: 0,
	avgLatencyMs: 0,
	lastSuccessAt: 0,
	lastFailureAt: 0,
	lastError: null,
	lastStatus: null,
})

const recordOf = (source, platform, quality) => {
	const key = keyOf(source, platform, quality)
	if (!state[key]) state[key] = blank(source, platform, quality)
	return state[key]
}

// 常见的“连续请求阻断/限流/风控”信号。命中后直接进长冷却，
// 避免继续打同一格导致 IP 或账号被更长时间封禁。
const BLOCKED_RE = /(\b429\b|\b403\b|too\s*many|rate.?limit|频[繁紧]|限流|风控|请求(过|太)多|访问(过|太)于?频|操作(过|太)于?频|稍后再试|blocked|forbidden|access\s*denied)/i

const isBlocked = (error, status) => {
	const code = Number(status) || 0
	if (code === 429 || code === 403) return true
	return BLOCKED_RE.test(String(error || ''))
}

const reservedCount = (source, platform, quality, now) => {
	const key = keyOf(source, platform, quality)
	let count = 0
	for (const reservation of reservations.values()) {
		if (reservation.key !== key) continue
		if (now - reservation.startedAt >= CONFIG.rateWindowMs) reservations.delete(reservation.id)
		else count += 1
	}
	return count
}

// rateMax is enforced before launch, not after concurrent attempts complete.
// Reservations are process-local and intentionally not persisted.
const reserve = (source, platform, quality, options) => {
	if (!source || !platform || !quality) return { ok: false, reason: 'invalid' }
	const record = recordOf(source, platform, quality)
	const now = Date.now()
	if ((record.blockedUntil || 0) > now) return { ok: false, reason: 'blocked', remainingMs: record.blockedUntil - now }
	if (!(options && options.allowCooling) && (record.cooldownUntil || 0) > now) {
		return { ok: false, reason: 'cooldown', remainingMs: record.cooldownUntil - now }
	}
	if (!record.windowStart || now - record.windowStart >= CONFIG.rateWindowMs) {
		record.windowStart = now
		record.windowCount = 0
	}
	if ((record.windowCount || 0) + reservedCount(source, platform, quality, now) >= CONFIG.rateMax) {
		return { ok: false, reason: 'rate-limited', remainingMs: Math.max(0, record.windowStart + CONFIG.rateWindowMs - now) }
	}
	const token = { id: `${keyOf(source, platform, quality)}:${++reservationSeq}`, source, platform, quality, startedAt: now }
	reservations.set(token.id, { id: token.id, key: keyOf(source, platform, quality), startedAt: now })
	return { ok: true, token }
}

const release = (source, platform, quality, token) => {
	if (token && token.id) return reservations.delete(token.id)
	const prefix = keyOf(source, platform, quality)
	let removed = false
	for (const [id, reservation] of reservations) {
		if (reservation.key === prefix) {
			reservations.delete(id)
			removed = true
		}
	}
	return removed
}

// 频率窗口：同一格子在 rateWindowMs 内最多 rateMax 次。超限后视同冷却，
// 到窗口结束才恢复，避免“5 分钟冷却刚过就连续打满”。
const rateRemainingMs = record => {
	if (!record) return 0
	const now = Date.now()
	const start = record.windowStart || 0
	if (!start || now - start >= CONFIG.rateWindowMs) return 0
	if ((record.windowCount || 0) < CONFIG.rateMax) return 0
	return Math.max(0, start + CONFIG.rateWindowMs - now)
}

const isCooling = record => Boolean(record) && (
	record.cooldownUntil > Date.now()
	|| record.blockedUntil > Date.now()
	|| rateRemainingMs(record) > 0
)

const coolingUntil = record => Math.max(
	record.cooldownUntil || 0,
	record.blockedUntil || 0,
	Date.now() + rateRemainingMs(record),
)

// 只查询、不创建记录，供调度器在候选排序/择路时判断是否需要降级。
const cooling = (source, platform, quality) => isCooling(state[keyOf(source, platform, quality)])

// 0 = 测试通过/运行已验证且未冷却；0.5 = 未测试；1.5 = 有失败但未冷却；
// 2.5 = 测试明确不支持该音质；3 = 冷却中。只做同档位软排序，不硬过滤。
// options.tested：导入时探测声明支持该平台+音质；options.unsupported：明确不支持。
const rankPenalty = (source, platform, quality, options) => {
	if (!CONFIG.enabled) return 0
	const opts = options || {}
	const record = state[keyOf(source, platform, quality)]
	if (record && isCooling(record)) return 3
	if (opts.unsupported) return 2.5
	if (!record) return opts.tested ? 0 : 0.5
	if (record.successes > 0) return 0
	if (record.failures > 0) return 1.5
	return opts.tested ? 0 : 0.5
}

const snapshotOne = (source, platform, quality) => {
	const record = recordOf(source, platform, quality)
	return {
		source,
		platform,
		quality,
		attempts: record.attempts,
		successes: record.successes,
		failures: record.failures,
		consecutiveFailures: record.consecutiveFailures,
		cooling: isCooling(record),
		remainingMs: isCooling(record) ? Math.max(0, coolingUntil(record) - Date.now()) : 0,
		blocked: Boolean(record.blockedUntil && record.blockedUntil > Date.now()),
		blockedLevel: record.blockedLevel || 0,
		throttled: rateRemainingMs(record) > 0,
		windowCount: record.windowCount || 0,
		reserved: reservedCount(source, platform, quality, Date.now()),
		avgLatencyMs: record.avgLatencyMs || 0,
		lastSuccessAt: record.lastSuccessAt || 0,
		lastFailureAt: record.lastFailureAt || 0,
		lastError: record.lastError || null,
		lastStatus: record.lastStatus || null,
	}
}

// detail: {ok, error, ms, status}. 失败分两类：
// - 命中限流/403/429：立刻进入 blockedCooldown（默认 5 分钟）；
// - 普通失败：连续 cellFailures 次后进入 cooldown（默认 60 秒）。
const record = (source, platform, quality, detail) => {
	if (!source || !platform || !quality) return null
	const record = recordOf(source, platform, quality)
	const data = detail || {}
	const latency = Math.max(0, Number(data.ms) || 0)
	const now = Date.now()
	const token = data.token && data.token.id ? data.token : null
	if (token) {
		// A timed-out/canceled attempt may finish later. Its reservation has
		// already been consumed by the timeout, so it must not record again.
		if (!reservations.delete(token.id)) return snapshotOne(source, platform, quality)
	}
	if (!record.windowStart || now - record.windowStart >= CONFIG.rateWindowMs) {
		record.windowStart = now
		record.windowCount = 0
	}
	record.windowCount = (record.windowCount || 0) + 1
	record.attempts += 1
	if (data.ok) {
		record.successes += 1
		record.consecutiveFailures = 0
		record.cooldownUntil = 0
		record.blockedUntil = 0
		record.blockedLevel = 0
		record.lastSuccessAt = Date.now()
		record.lastError = null
		record.lastStatus = null
	}
	else {
		record.failures += 1
		record.consecutiveFailures += 1
		record.lastFailureAt = Date.now()
		record.lastError = String(data.error || '取链失败').slice(0, 300)
		record.lastStatus = data.status ? String(data.status).slice(0, 20) : null
		if (isBlocked(data.error, data.status)) {
			// 连续命中限流：5 分钟 → 10 分钟 → 15 分钟逐级加长，减少撞风控。
			record.blockedLevel = (record.blockedLevel || 0) + 1
			const cooldown = Math.min(
				CONFIG.blockedMaxCooldownMs,
				CONFIG.blockedCooldownMs * Math.min(3, record.blockedLevel)
			)
			record.blockedUntil = now + cooldown
			record.cooldownUntil = 0
		}
		else if (record.consecutiveFailures >= CONFIG.failures) {
			record.cooldownUntil = now + Math.min(
				CONFIG.maxCooldownMs,
				CONFIG.cooldownMs * Math.min(4, record.consecutiveFailures)
			)
		}
	}
	record.avgLatencyMs = record.avgLatencyMs
		? Math.round(record.avgLatencyMs * 0.7 + latency * 0.3)
		: latency
	save()
	return snapshotOne(source, platform, quality)
}

const snapshot = () => {
	const result = {}
	for (const key of Object.keys(state)) {
		const record = state[key]
		result[key] = snapshotOne(record.source, record.platform, record.quality)
	}
	return result
}

const reset = (source, platform, quality) => {
	reservations.clear()
	if (!source) {
		state = {}
	}
	else if (!platform || !quality) {
		const prefix = `${source}|`
		for (const key of Object.keys(state)) if (key.startsWith(prefix)) delete state[key]
	}
	else {
		delete state[keyOf(source, platform, quality)]
	}
	save()
}

const migrate = (oldSource, nextSource) => {
	if (!oldSource || !nextSource || oldSource === nextSource) return false
	const prefix = `${oldSource}|`
	let changed = false
	for (const key of Object.keys(state)) {
		if (!key.startsWith(prefix)) continue
		const record = state[key]
		const nextKey = `${nextSource}|${record.platform}|${record.quality}`
		state[nextKey] = Object.assign({}, record, { source: nextSource })
		delete state[key]
		changed = true
	}
	if (changed) save()
	return changed
}

module.exports = {
	CONFIG,
	reserve,
	release,
	record,
	rankPenalty,
	cooling,
	isCooling,
	snapshot,
	snapshotOne,
	reset,
	migrate,
}
