const { swallow } = require('../../util/swallow')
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
// 阶梯长期无源可试。封禁必须有寿命：到期自动解封并清零失败计数，让这格重新
// 参与尝试。
const BAN_TTL = () => {
	const value = Number(process.env.LX_QUALITY_BAN_TTL_MS)
	return Number.isFinite(value) && value >= 0 ? value : 10 * 60 * 1000
}
// 音源“虚标”与网络抖动要分开：声明 flac24bit/jymaster 却给 128k MP3 或直接
// 不是 FLAC 的，是源本身在骗人，重启不会好，封一天；超时/5xx 这类瞬时失败
// 仍按 10 分钟短封，避免把可用源一封到底。
const STICKY_TTL = () => 24 * 60 * 60 * 1000
const isLieError = error => /声明.*实际|交付不是 FLAC|疑似试听|不是 FLAC 容器/.test(String(error || ''))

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
	entry.banned = Boolean(entry.banned)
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

// 到期封禁按「失效」处理，避免管理台和取链路径对同一格给出两种结论。
const banExpired = entry => {
	if (!entry || !entry.banned || !entry.bannedAt) return false
	const ttl = entry.lie ? STICKY_TTL() : BAN_TTL()
	if (ttl <= 0) return false
	return now() - entry.bannedAt >= ttl
}
const releaseExpired = entry => {
	if (!banExpired(entry)) return false
	entry.banned = false
	entry.consecutiveFailures = 0
	entry.firstFailureAt = 0
	return true
}

// 失败记录里的 banned 仅作为后台探测/诊断标记保留；取链路由不再因为
// banned 跳过单元格，失败只通过 bumpCell 把该格排到当前音质列末尾，
// 下一次请求仍然会参与尝试。
const isBanned = (source, platform, quality) => {
	if (source == null || platform == null || quality == null) return false
	const entry = getEntry(source, platform, quality)
	if (!entry || !entry.banned) return false
	// 到期按“失效”处理：允许它重新参与尝试，成功一次就彻底解封。
	if (releaseExpired(entry)) {
		persist()
		return false
	}
	return true
}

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
		entry.lie = false
		entry.lastSuccessAt = at
		entry.lastError = null
		// 成功后恢复该单元格在音质列内的原始顺位：失败只是临时排到列尾，
		// 不能因为历史上失败过一次就永久钉在队尾。
		const orderKey = cellKey(qualityName, sourceName, platformName)
		cellFailureAt.delete(orderKey)
		if (state.cellFailures) delete state.cellFailures[orderKey]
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
		// 虚标（声明 24bit/hires 实际给 16bit、320k 或试听片段）是音源侧的
		// 确定性缺陷，重试不会变好，第一次命中就直接封（24 小时）。
		// 超时、5xx 这类瞬时失败仍按连续失败次数封 10 分钟，避免误杀。
		if (lie && !entry.banned) {
			entry.banned = true
			entry.bannedAt = at
			entry.banCount = entry.banCount + 1
		}
		else if (!entry.banned && entry.consecutiveFailures >= FAILURE_LIMIT()) {
			entry.banned = true
			entry.bannedAt = at
			entry.banCount = entry.banCount + 1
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
		banned: pairs.filter(entry => entry.banned).length,
		pairs,
		// 每个“音源×平台×音质”单元格最近一次失败的时间；前端按它渲染
		// 每个音质列的真实取链顺序（失败过的排到列尾）。
		cells,
		successes,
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
	isBanned,
	record,
	recordSuccess,
	recordFailure,
	reset,
	migrate,
	snapshot,
	listBanned,
	prune,
	bumpCell,
	cellFailureRank,
	failureLimit: FAILURE_LIMIT,
	banTtl: BAN_TTL,
	flush: persistNow,
}
