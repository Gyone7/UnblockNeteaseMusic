const { swallow } = require('../../util/swallow')
// Source × platform × quality circuit breaker / cell exclusion ledger.
//
// A single source can be healthy on one platform/quality and broken on another.
// Banning the whole source or the whole platform hides that difference and,
// when every source is wounded at once, leaves the client with no playable URL.
// This ledger keeps one record per `source|platform|quality`.
//
// A cell that tests as unsupported / failed / degraded, or that fails a real
// client request, is excluded from routing immediately (the routing layer
// skips excluded cells). Exclusions have a TTL so a transient failure can
// recover: expiry, a passing test, a passing client request, a successful
// background probe, or a manual reset all bring the cell back.
//
// Older files only contain `source|quality` entries. Their platform was never
// recorded, so they cannot be mapped to a precise cell. Version 2 drops those
// legacy entries instead of silently banning every platform for that quality.
const fs = require('fs')
const path = require('path')
const qualityMeta = require('../../quality-meta')

// 已下线档位（jyeffect / spatial*）的历史记录归一到 hires；旧缓存读取时
// 不再把它们渲染成独立列，也不崩。
const normalizeQuality = quality => qualityMeta.normalizeRetiredQuality(quality)
const normalizeErrorText = text => qualityMeta.normalizeLegacyText(text)

const SOURCE_DIR = () => path.resolve(process.cwd(), process.env.LX_SOURCES_DIR || 'sources')
const STATE_FILE = () => process.env.LX_QUALITY_HEALTH_FILE || path.join(SOURCE_DIR(), '.quality-health.json')
const FAILURE_LIMIT = () => {
	const value = Number(process.env.LX_QUALITY_BAN_FAILURES)
	return Number.isFinite(value) && value >= 1 ? Math.min(20, Math.trunc(value)) : 3
}
// 大量封禁来自候选超时、上游 5xx 这类瞬时失败，一封就永久跳过会让母带/Hi-Res
// 阶梯长期无源可试。剔除必须有寿命：到期自动恢复并清零失败计数，让这格重新
// 参与尝试。
const BAN_TTL = () => {
	const value = Number(process.env.LX_QUALITY_BAN_TTL_MS)
	return Number.isFinite(value) && value >= 0 ? value : 10 * 60 * 1000
}
// 音源“虚标”与网络抖动要分开：声明 flac24bit/jymaster 却给 128k MP3 或直接
// 不是 FLAC 的，是源本身在骗人，重启不会好，剔除一天；超时/5xx 这类瞬时失败
// 仍按 10 分钟短剔除，避免把可用源一封到底。
const STICKY_TTL = () => 24 * 60 * 60 * 1000
// “不支持”由脚本声明决定，稳定但可能随脚本更新改变；更新音源时会 reset，
// 平时给一天的长 TTL，避免全量测试后每次请求都重复尝试明确的无效格。
const UNSUPPORTED_TTL = () => {
	const value = Number(process.env.LX_CELL_UNSUPPORTED_TTL_MS)
	return Number.isFinite(value) && value >= 0 ? value : 24 * 60 * 60 * 1000
}
// 真实请求撞上限流时只短暂剔除，冷却结束就能重新参与，不把限流当永久故障。
const RATE_LIMIT_TTL = () => {
	const value = Number(process.env.LX_CELL_RATE_LIMIT_TTL_MS)
	return Number.isFinite(value) && value >= 0 ? value : 60 * 1000
}
const isLieError = error => /声明.*实际|交付不是 FLAC|疑似试听|不是 FLAC 容器/.test(String(error || ''))
const RATE_LIMIT_ERROR = /请求过于频繁|请求频繁|操作频繁|rate limit|too many requests|429/i

const now = () => Date.now()
const clean = value => String(value == null ? '' : value).trim()
const keyOf = (source, platform, quality) => `${clean(source)}|${clean(platform)}|${clean(quality)}`
const emptyEntry = (source, platform, quality) => ({
	source: clean(source),
	platform: clean(platform),
	quality: clean(quality),
	consecutiveFailures: 0,
	banned: false,
	excluded: false,
	excludeReason: null,
	excludedBy: null,
	excludedAt: 0,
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
let state = { version: 2, pairs: {}, cellFailures: {} }
let saveTimer = null

const STATE_BACKUP = () => STATE_FILE() + '.bak'

const normalizeEntry = (source, platform, quality, raw) => {
	const base = emptyEntry(source, platform, quality)
	const entry = Object.assign(base, raw && typeof raw === 'object' ? raw : {})
	entry.source = clean(source)
	entry.platform = clean(platform)
	entry.quality = clean(quality)
	entry.consecutiveFailures = Math.max(0, Number(entry.consecutiveFailures) || 0)
	entry.banCount = Math.max(0, Number(entry.banCount) || 0)
	entry.banned = Boolean(entry.banned || entry.excluded)
	entry.excluded = entry.banned
	if (entry.banned) {
		if (!entry.excludeReason) entry.excludeReason = entry.lie ? 'lie' : 'failed'
		if (!entry.excludedBy) entry.excludedBy = 'request'
		if (!entry.excludedAt) entry.excludedAt = Number(entry.bannedAt) || Number(entry.lastFailureAt) || 0
		if (!entry.bannedAt) entry.bannedAt = Number(entry.excludedAt) || Number(entry.lastFailureAt) || 0
	}
	else {
		entry.excludeReason = null
		entry.excludedBy = null
		entry.excludedAt = 0
	}
	entry.lastError = entry.lastError ? normalizeErrorText(String(entry.lastError)) : null
	return entry
}

const readStateFile = file => {
	try {
		const text = fs.readFileSync(file, 'utf8')
		if (!text || !text.trim()) return null
		const raw = JSON.parse(text)
		return raw && typeof raw === 'object' ? raw : null
	}
	catch (error) {
		return null
	}
}

const load = () => {
	if (loaded) return state
	loaded = true
	let raw = readStateFile(STATE_FILE())
	const backup = readStateFile(STATE_BACKUP())
	if ((!raw || !raw.pairs || !Object.keys(raw.pairs).length) && backup && backup.pairs && Object.keys(backup.pairs).length) {
		raw = backup
	}
	try {
		const pairs = raw && raw.pairs && typeof raw.pairs === 'object' ? raw.pairs : {}
		const next = {}
		for (const [key, value] of Object.entries(pairs)) {
			if (!value || typeof value !== 'object') continue
			const parts = String(key).split('|')
			const source = clean(value.source || parts[0])
			const platform = clean(value.platform || (parts.length >= 3 ? parts[1] : ''))
			const quality = normalizeQuality(value.quality || (parts.length >= 3 ? parts[2] : ''))
			// version 1 key format is `source|quality`; it has no platform and is
			// intentionally discarded.
			if (!source || !platform || !quality) continue
			next[keyOf(source, platform, quality)] = normalizeEntry(source, platform, quality, value)
		}
		const cellFailures = {}
		const sourceFailures = raw && raw.cellFailures && typeof raw.cellFailures === 'object' ? raw.cellFailures : {}
		for (const [key, at] of Object.entries(sourceFailures)) {
			const ts = Number(at)
			if (ts > 0) {
				const [cellQuality, cellSource, cellPlatform] = key.split('\u0000')
				cellFailures[cellKey(normalizeQuality(cellQuality), clean(cellSource), clean(cellPlatform))] = ts
			}
		}
		state = { version: 2, pairs: next, cellFailures }
	}
	catch (error) {
		state = { version: 2, pairs: {}, cellFailures: {} }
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
		const text = JSON.stringify(state, null, 2)
		if (!text || text === '{}') return
		// Keep the previous complete file. A container stop exactly between
		// truncate and write used to leave a zero-byte ledger, which made the
		// routing table look empty after a restart.
		try {
			if (fs.statSync(STATE_FILE()).size > 2) fs.copyFileSync(STATE_FILE(), STATE_BACKUP())
		}
		catch (error) { swallow('provider/lx/quality-health.js#1', error) }
		const tmp = `${STATE_FILE()}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
		fs.writeFileSync(tmp, text, 'utf8')
		fs.renameSync(tmp, STATE_FILE())
	}
	catch (error) { swallow('provider/lx/quality-health.js#2', error) }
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

const ttlOf = entry => {
	if (!entry) return 0
	const reason = clean(entry.excludeReason)
	if (reason === 'unsupported') return UNSUPPORTED_TTL()
	if (reason === 'lie' || entry.lie) return STICKY_TTL()
	if (reason === 'rate-limit') return RATE_LIMIT_TTL()
	return BAN_TTL()
}

// 到期剔除按「失效」处理，避免管理台和取链路径对同一格给出两种结论。
const banExpired = entry => {
	if (!entry || !entry.banned || !entry.bannedAt) return false
	const ttl = ttlOf(entry)
	if (ttl <= 0) return false
	return now() - entry.bannedAt >= ttl
}
const releaseExpired = entry => {
	if (!banExpired(entry)) return false
	entry.banned = false
	entry.excluded = false
	entry.excludeReason = null
	entry.excludedBy = null
	entry.excludedAt = 0
	entry.consecutiveFailures = 0
	entry.firstFailureAt = 0
	return true
}

// master / jymaster 是同一档位的两种叫法；测试可能记录在 jymaster 上，而
// 取链列按 master 规划，所以剔除判断必须同时覆盖这对别名。
const qualityAliases = quality => {
	const name = clean(quality)
	if (name === 'master' || name === 'jymaster') return ['master', 'jymaster']
	return [name]
}

// 取链路由据此跳过已剔除的单元格：测试判定的「不支持 / 失败 / 降级」以及
// 真实客户端请求失败都会写进账本，不再让这些无效格占用候选名额。
const isExcluded = (source, platform, quality) => {
	if (source == null || platform == null || quality == null) return false
	load()
	for (const name of qualityAliases(quality)) {
		const entry = getEntry(source, platform, name)
		if (!entry || !entry.banned) continue
		// 到期按“失效”处理：允许它重新参与尝试，成功一次就彻底解封。
		if (releaseExpired(entry)) {
			persist()
			continue
		}
		return true
	}
	return false
}
// 兼容旧调用名。
const isBanned = isExcluded

// 音质列内的单元格顺序：记录每个单元格最近一次失败时间，排序时失败过的
// 排到后面（时间越近越靠后），没失败过的保持原来的“音源 → 平台”顺序。
const cellFailureAt = new Map()
const cellKey = (quality, source, platform) =>
	`${clean(quality)}\u0000${clean(source)}\u0000${clean(platform)}`
const syncCellFailureMap = () => {
	if (cellFailureAt.size) return
	load()
	for (const [key, at] of Object.entries(state.cellFailures || {})) {
		if (Number(at) > 0) cellFailureAt.set(key, Number(at))
	}
}
const bumpCell = (quality, source, platform) => {
	const key = cellKey(quality, source, platform)
	if (!key) return
	const at = now()
	cellFailureAt.set(key, at)
	load()
	state.cellFailures = state.cellFailures || {}
	state.cellFailures[key] = at
	persist()
}
const cellFailureRank = (quality, source, platform) => {
	syncCellFailureMap()
	return cellFailureAt.get(cellKey(quality, source, platform)) || 0
}

const excludeEntry = (entry, reason, by, at) => {
	const already = Boolean(entry.banned || entry.excluded)
	entry.banned = true
	entry.excluded = true
	if (!already) {
		entry.bannedAt = at
		entry.excludedAt = at
		entry.banCount = Math.max(0, Number(entry.banCount) || 0) + 1
		entry.excludeReason = reason
		entry.excludedBy = by
	}
	else {
		// 已剔除的格被后台探测再次确认失败：不延长 TTL，避免“越探越封”；
		// 但更确定的原因（如虚标/不支持）覆盖旧原因，并按新原因重新起算 TTL，
		// 避免旧的 10 分钟短剔除把长 TTL 提前释放。
		const stronger = reason === 'lie' || reason === 'unsupported'
		if (!entry.excludeReason || stronger) {
			const reasonChanged = entry.excludeReason !== reason
			entry.excludeReason = reason
			if (stronger && reasonChanged) {
				entry.bannedAt = at
				entry.excludedAt = at
				entry.excludedBy = by
			}
		}
		if (!entry.excludedBy) entry.excludedBy = by
		if (!entry.bannedAt) entry.bannedAt = at
		if (!entry.excludedAt) entry.excludedAt = at
	}
	entry.excludeReason = entry.excludeReason || 'failed'
	entry.excludedBy = entry.excludedBy || by
	const orderKey = cellKey(entry.quality, entry.source, entry.platform)
	cellFailureAt.set(orderKey, at)
	state.cellFailures = state.cellFailures || {}
	state.cellFailures[orderKey] = at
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
		// master / jymaster 是同一档位的两种叫法：一次成功必须同时恢复两个
		// 别名的剔除状态，否则路由的 isExcluded 会继续被另一个别名的旧记录挡住。
		for (const name of qualityAliases(qualityName)) {
			const target = name === qualityName
				? entry
				: (state.pairs[keyOf(sourceName, platformName, name)] || null)
			if (target) {
				target.consecutiveFailures = 0
				target.banned = false
				target.excluded = false
				target.excludeReason = null
				target.excludedBy = null
				target.excludedAt = 0
				target.bannedAt = 0
				target.lie = false
				target.lastSuccessAt = at
				target.lastError = null
			}
			// 成功后恢复该单元格在音质列内的原始顺位：失败只是临时排到列尾，
			// 不能因为历史上失败过一次就永久钉在队尾。
			const orderKey = cellKey(name, sourceName, platformName)
			cellFailureAt.delete(orderKey)
			if (state.cellFailures) delete state.cellFailures[orderKey]
		}
	}
	else {
		entry.consecutiveFailures += 1
		entry.firstFailureAt = entry.firstFailureAt || at
		entry.lastFailureAt = at
		entry.lastError = clean(detail.error) || '取链失败'
		const lie = isLieError(entry.lastError)
		if (lie) entry.lie = true
		if (detail.probe) {
			entry.probeAttempts = Math.max(0, Number(entry.probeAttempts) || 0) + 1
			entry.lastProbeAt = at
		}
		// 单元格剔除：来源可能是测试（failed / degraded / unsupported）或真实
		// 客户端请求（request / rate-limit）。不再等连续 N 次失败——测试结论
		// 和一次真实失败已经足够说明这格当前不可用，先剔除，再靠 TTL / 探测 /
		// 后续成功恢复。
		let reason = clean(detail.reason)
		if (lie) reason = 'lie'
		else if (RATE_LIMIT_ERROR.test(entry.lastError)) reason = 'rate-limit'
		else if (!reason) reason = 'failed'
		const by = clean(detail.by) || (detail.probe ? 'probe' : 'request')
		excludeEntry(entry, reason, by, at)
	}
	state.pairs[key] = entry
	persist()
	return Object.assign({}, entry)
}

// Explicit success path: used by tests/probes/clients once this exact platform
// cell produced a playable URL.
const recordSuccess = (source, platform, quality, detail = {}) =>
	record(source, platform, quality, Object.assign({}, detail, { ok: true }))

const recordFailure = (source, platform, quality, detail = {}) =>
	record(source, platform, quality, Object.assign({}, detail, { ok: false }))

// 测试发现该音源×平台×音质未声明/不支持：直接剔除，供路由跳过。
const recordUnsupported = (source, platform, quality, detail = {}) => {
	load()
	const sourceName = clean(source)
	const platformName = clean(platform)
	const qualityName = clean(quality)
	if (!sourceName || !platformName || !qualityName) return null
	const key = keyOf(sourceName, platformName, qualityName)
	const entry = state.pairs[key] || normalizeEntry(sourceName, platformName, qualityName)
	const at = Number(detail.at) || now()
	entry.lastFailureAt = at
	entry.lastError = clean(detail.error) || '音源不支持该平台或音质'
	if (!entry.firstFailureAt) entry.firstFailureAt = at
	excludeEntry(entry, 'unsupported', clean(detail.by) || 'test', at)
	state.pairs[key] = entry
	persist()
	return Object.assign({}, entry)
}

// 脚本能力更新后，旧的「不支持」结论可能已经过时，清掉这类剔除。
const clearUnsupported = source => {
	load()
	const target = source ? clean(source) : ''
	if (!target) return 0
	let removed = 0
	for (const [key, entry] of Object.entries(state.pairs)) {
		if (entry.source !== target) continue
		if (entry.excludeReason !== 'unsupported') continue
		delete state.pairs[key]
		removed += 1
	}
	if (removed) persist()
	return removed
}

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
	if (state.cellFailures) {
		for (const [key, at] of Object.entries(state.cellFailures)) {
			const [quality, source, platform] = key.split('\u0000')
			if (source !== oldName) continue
			delete state.cellFailures[key]
			state.cellFailures[cellKey(quality, newName, platform)] = at
		}
	}
	persist()
}

const clearCellOrder = (source, platform, quality) => {
	const targetSource = source ? clean(source) : ''
	const targetPlatform = platform ? clean(platform) : ''
	const targetQuality = quality ? clean(quality) : ''
	for (const key of Array.from(cellFailureAt.keys())) {
		const parts = key.split('\u0000')
		const [cellQuality, cellSource, cellPlatform] = parts
		if (targetQuality && cellQuality !== targetQuality) continue
		if (targetSource && cellSource !== targetSource) continue
		if (targetPlatform && cellPlatform !== targetPlatform) continue
		cellFailureAt.delete(key)
		if (state.cellFailures) delete state.cellFailures[key]
	}
}

const reset = (source, platform, quality) => {
	load()
	clearCellOrder(source, platform, quality)
	if (source && platform && quality) {
		for (const name of qualityAliases(quality)) {
			delete state.pairs[keyOf(source, platform, name)]
			clearCellOrder(source, platform, name)
		}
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
	syncCellFailureMap()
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
	const excluded = pairs
		.filter(entry => entry.banned)
		.map(entry => {
			const ttlMs = ttlOf(entry)
			const excludedAt = Number(entry.excludedAt || entry.bannedAt) || 0
			return {
				source: entry.source,
				platform: entry.platform,
				quality: entry.quality,
				reason: entry.excludeReason || (entry.lie ? 'lie' : 'failed'),
				by: entry.excludedBy || 'request',
				excludedAt,
				ttlMs,
				expiresAt: ttlMs > 0 ? excludedAt + ttlMs : 0,
				lastError: entry.lastError || null,
			}
		})
	const cells = Array.from(cellFailureAt.entries())
		.map(([key, failedAt]) => {
			const [quality, source, platform] = key.split('\u0000')
			return { quality, source, platform, failedAt }
		})
		.filter(item => item.quality && item.source && item.platform)
		.sort((a, b) => a.failedAt - b.failedAt)
	// 每个单元格最近一次成功的时间；只用于取链排序（成功过的排在列前）
	// 与管理台展示顺序，不改变失败记录本身的语义。
	const successes = Object.values(state.pairs)
		.filter(entry => Number(entry.lastSuccessAt) > 0)
		.map(entry => ({
			quality: entry.quality,
			source: entry.source,
			platform: entry.platform,
			lastSuccessAt: Number(entry.lastSuccessAt),
		}))
		.sort((a, b) => b.lastSuccessAt - a.lastSuccessAt)
	if (changed) persist()
	return {
		version: 2,
		failureLimit: FAILURE_LIMIT(),
		banTtlMs: BAN_TTL(),
		banned: excluded.length,
		pairs,
		// 已从取链矩阵剔除的单元格（测试不支持/失败/降级，或真实请求失败），
		// 管理台“取链顺序”按此隐藏并列出原因/恢复时间。
		excluded,
		// 每个“音源×平台×音质”单元格最近一次失败的时间；前端按它渲染
		// 每个音质列的真实取链顺序（失败过的排到列尾）。
		cells,
		successes,
	}
}

const listBanned = () => snapshot().pairs.filter(entry => entry.banned)
const listExcluded = () => snapshot().excluded

// Drop records whose source file no longer exists. Capabilities/health are
// checked lazily so tests can use temporary source directories.
const prune = sourceNames => {
	load()
	const allowed = sourceNames ? new Set(Array.from(sourceNames).map(clean)) : null
	for (const [key, entry] of Object.entries(state.pairs)) {
		if (allowed && !allowed.has(entry.source)) delete state.pairs[key]
	}
	if (allowed && state.cellFailures) {
		for (const key of Object.keys(state.cellFailures)) {
			const source = key.split('\u0000')[1]
			if (source && !allowed.has(source)) {
				delete state.cellFailures[key]
				cellFailureAt.delete(key)
			}
		}
	}
	persist()
}

module.exports = {
	keyOf,
	getEntry,
	isExcluded,
	isBanned,
	record,
	recordSuccess,
	recordFailure,
	recordUnsupported,
	clearUnsupported,
	reset,
	migrate,
	snapshot,
	listBanned,
	listExcluded,
	prune,
	bumpCell,
	cellFailureRank,
	failureLimit: FAILURE_LIMIT,
	flush: persistNow
}
