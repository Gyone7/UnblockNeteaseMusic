// 用户级路由策略：持久化到 sources/.routing-config.json。
// 这里不依赖 src/config.js，避免根配置与本模块循环引用；根配置通过
// value(path, fallback) 读取用户覆盖值，未配置时继续使用环境变量默认值。
const fs = require('fs')
const path = require('path')
const errors = require('./errors')

const PLATFORM_CODES = ['kg', 'kw', 'tx', 'mg', 'wy']
const SOURCE_MODES = ['auto', 'prefer', 'avoid']
const QUALITY_FLOORS = ['128k', '192k', '320k', 'flac', 'flac24bit', 'hires', 'jymaster']
const QUALITY_PREFERENCES = ['follow', 'flac', 'hires', 'master']

const SOURCE_DIR = () => path.resolve(process.cwd(), process.env.LX_SOURCES_DIR || 'sources')
const CONFIG_FILE = () => process.env.LX_ROUTING_CONFIG_FILE || path.join(SOURCE_DIR(), '.routing-config.json')
const clone = value => JSON.parse(JSON.stringify(value))

const BUDGETS = {
	slots: { min: 1, max: 12, integer: true },
	candidateBudgetMs: { min: 1000, max: 15000, integer: true },
	rungBudgetMs: { min: 0, max: 30000, integer: true },
	sourceInflight: { min: 1, max: 4, integer: true },
	readyTimeoutMs: { min: 500, max: 10000, integer: true },
	candidates: { min: 1, max: 3, integer: true },
	qualityTries: { min: 1, max: 8, integer: true },
	sourceTries: { min: 1, max: 32, integer: true },
	timeoutMs: { min: 1000, max: 120000, integer: true },
	rungFailures: { min: 1, max: 20, integer: true },
	atmosTries: { min: 1, max: 10, integer: true },
	maxAttempts: { min: 1, max: 128, integer: true },
	cellInflight: { min: 1, max: 8, integer: true },
	hedge: { min: 1, max: 6, integer: true },
}

const COOLDOWNS = {
	runtimeFailures: { min: 1, max: 20, integer: true },
	runtimeBaseMs: { min: 1000, max: 3600000, integer: true },
	runtimeMaxMs: { min: 1000, max: 7200000, integer: true },
}

const BASE_BUDGETS = {
	slots: 6,
	candidateBudgetMs: 4000,
	rungBudgetMs: 0,
	sourceInflight: 2,
	readyTimeoutMs: 3000,
	candidates: 1,
	qualityTries: 2,
	sourceTries: 3,
	timeoutMs: 15000,
	rungFailures: 2,
	atmosTries: 2,
	maxAttempts: 128,
	cellInflight: 2,
	hedge: 4,
}

// v1 默认预算。老配置文件里的这些值代表“旧默认”，不是用户自定义；
// 升级到 v2 时统一替换成新默认（slots 2 / 串行 hedge / 12 次总预算），
// 而 candidateBudgetMs=1234 这种明显手改过的值必须保留。
const V1_BUDGETS = {
	slots: 6,
	candidateBudgetMs: 4000,
	rungBudgetMs: 0,
	sourceInflight: 2,
	readyTimeoutMs: 3000,
	candidates: 2,
	qualityTries: 2,
	sourceTries: 8,
	timeoutMs: 20000,
	rungFailures: 8,
	atmosTries: 3,
	maxAttempts: 32,
	cellInflight: 2,
}

const BASE_COOLDOWNS = {
	runtimeFailures: 3,
	runtimeBaseMs: 300000,
	runtimeMaxMs: 1800000,
}

// 预设只改预算和冷却参数，不碰平台开关、音源权重和黑名单。
// 用户逐项修改后 preset 会变成 custom，避免下一次保存把修改覆盖回预设。
const PRESETS = {
	balanced: {
		label: '均衡',
		note: '现有默认行为，优先稳定',
		budgets: clone(BASE_BUDGETS),
		cooldowns: clone(BASE_COOLDOWNS),
	},
	speed: {
		label: '速度优先',
		note: '更小超时、更高并发，适合音源多且健康',
		budgets: Object.assign(clone(BASE_BUDGETS), {
			slots: 4,
			candidateBudgetMs: 2500,
			rungBudgetMs: 2000,
			sourceInflight: 3,
			readyTimeoutMs: 1200,
			candidates: 1,
			qualityTries: 1,
			sourceTries: 4,
			timeoutMs: 12000,
			rungFailures: 10,
			atmosTries: 2,
			maxAttempts: 128,
			cellInflight: 3,
			hedge: 4,
		}),
		cooldowns: Object.assign(clone(BASE_COOLDOWNS), {
			runtimeFailures: 2,
			runtimeBaseMs: 180000,
			runtimeMaxMs: 600000,
		}),
	},
	quality: {
		label: '音质优先',
		note: '更多候选与更长时间，优先母带/Hi-Res',
		budgets: Object.assign(clone(BASE_BUDGETS), {
			slots: 4,
			candidateBudgetMs: 6000,
			rungBudgetMs: 6000,
			sourceInflight: 2,
			readyTimeoutMs: 3000,
			candidates: 3,
			qualityTries: 3,
			sourceTries: 12,
			timeoutMs: 40000,
			rungFailures: 6,
			atmosTries: 4,
			maxAttempts: 128,
			cellInflight: 3,
			hedge: 4,
		}),
		cooldowns: Object.assign(clone(BASE_COOLDOWNS), {
			runtimeFailures: 4,
			runtimeBaseMs: 240000,
			runtimeMaxMs: 1200000,
		}),
	},
	stability: {
		label: '稳定优先',
		note: '低并发、长冷却，尽量少撞风控',
		budgets: Object.assign(clone(BASE_BUDGETS), {
			slots: 3,
			candidateBudgetMs: 8000,
			rungBudgetMs: 8000,
			sourceInflight: 1,
			readyTimeoutMs: 5000,
			candidates: 2,
			qualityTries: 2,
			sourceTries: 6,
			timeoutMs: 60000,
			rungFailures: 4,
			atmosTries: 2,
			maxAttempts: 128,
			cellInflight: 1,
			hedge: 1,
		}),
		cooldowns: Object.assign(clone(BASE_COOLDOWNS), {
			runtimeFailures: 3,
			runtimeBaseMs: 600000,
			runtimeMaxMs: 3600000,
		}),
	},
}

const QUALITY_RANK = {
	'32k': 0, '64k': 1, '128k': 2, '192k': 3, '256k': 4, '320k': 5,
	flac: 6, flac24bit: 7, '24bit': 7,
	atmos: 8, atmos_plus: 8.1, sky: 8.2, vivid: 8.3,
	hires: 9, master: 10, jymaster: 10,
}

const rankOf = quality => {
	const value = String(quality || '')
	if (value === '24bit') return QUALITY_RANK.flac24bit
	if (value === 'master') return QUALITY_RANK.jymaster
	return Object.prototype.hasOwnProperty.call(QUALITY_RANK, value) ? QUALITY_RANK[value] : -1
}

// 显式请求 sky/vivid 时仍要保留对应列（旧客户端/管理台测试档位会用到）；
// 没有声明的空列由 index.js 的 deadStages 动态清理，不能在这里静态删除。
const RETIRED_QUALITIES = new Set()
const isRetiredQuality = quality => RETIRED_QUALITIES.has(String(quality || ''))

const floorOf = value => {
	const text = String(value == null ? '' : value).trim().toLowerCase()
	if (!text || text === 'none' || text === 'null') return null
	if (text === 'master') return 'jymaster'
	if (text === '24bit') return 'flac24bit'
	// 旧配置里 floor 写的是已下线的臻音档位（jyeffect / spatial*），归一为 hires，
	// 不再按未知档位报错 500 / 400。
	if (text === 'jyeffect' || text.startsWith('spatial')) return 'hires'
	return QUALITY_FLOORS.includes(text) ? text : null
}

const defaults = () => ({
	version: 2,
	preset: 'balanced',
	budgets: clone(BASE_BUDGETS),
	cooldowns: clone(BASE_COOLDOWNS),
	quality: { floor: null, preference: 'follow' },
	platforms: PLATFORM_CODES.reduce((result, code) => {
		result[code] = true
		return result
	}, {}),
	sources: {},
	blocked: [],
	updatedAt: 0,
})

const normalizeNumber = (value, spec, fallback, strict) => {
	if (strict && (typeof value === 'boolean' || (value && typeof value === 'object')))
		throw new Error('参数必须是数字：' + value)
	const number = Number(value)
	if (!Number.isFinite(number)) {
		if (strict) throw new Error('参数必须是数字：' + value)
		return fallback
	}
	let result = spec.integer ? Math.round(number) : number
	if (strict && (result < spec.min || result > spec.max)) {
		throw new Error(`参数超出范围：${result}（允许 ${spec.min}~${spec.max}）`)
	}
	if (result < spec.min) result = spec.min
	if (result > spec.max) result = spec.max
	return result
}

const normalizeQuality = (raw, strict) => {
	if (strict && raw != null && (!raw || typeof raw !== 'object' || Array.isArray(raw)))
		throw new Error('音质配置格式错误')
	const data = raw && typeof raw === 'object' ? raw : {}
	const floor = floorOf(data.floor)
	if (strict && data.floor != null && String(data.floor).trim() !== '' && floor == null) {
		throw new Error('未知的最低音质：' + data.floor)
	}
	const preference = QUALITY_PREFERENCES.includes(String(data.preference || 'follow'))
		? String(data.preference || 'follow')
		: 'follow'
	if (strict && data.preference != null && !QUALITY_PREFERENCES.includes(String(data.preference))) {
		throw new Error('未知的音质偏好：' + data.preference)
	}
	return { floor, preference }
}

const normalizePlatforms = (raw, base, strict) => {
	if (strict && raw != null && (!raw || typeof raw !== 'object' || Array.isArray(raw)))
		throw new Error('平台配置格式错误')
	const data = raw && typeof raw === 'object' ? raw : {}
	const result = Object.assign({}, base)
	for (const code of PLATFORM_CODES) {
		if (data[code] == null) continue
		if (strict && typeof data[code] !== 'boolean')
			throw new Error('平台开关必须是布尔值：' + code)
		result[code] = Boolean(data[code])
	}
	if (!PLATFORM_CODES.some(code => result[code])) {
		if (strict) throw new Error('至少需要启用一个平台')
		return Object.assign({}, base)
	}
	return result
}

const normalizeSourcePolicy = (raw, strict) => {
	if (strict && (!raw || typeof raw !== 'object' || Array.isArray(raw)))
		throw new Error('音源策略格式错误')
	const data = raw && typeof raw === 'object' ? raw : {}
	const mode = SOURCE_MODES.includes(String(data.mode || 'auto')) ? String(data.mode || 'auto') : 'auto'
	if (strict && data.mode != null && !SOURCE_MODES.includes(String(data.mode))) {
		throw new Error('未知的音源模式：' + data.mode)
	}
	const weight = normalizeNumber(data.weight == null ? 1 : data.weight, { min: 0.2, max: 5 }, 1, strict)
	return { mode, weight: Math.round(weight * 100) / 100 }
}

const normalizeSources = (raw, base, strict) => {
	if (strict && raw != null && (!raw || typeof raw !== 'object' || Array.isArray(raw)))
		throw new Error('音源策略格式错误')
	const data = raw && typeof raw === 'object' ? raw : {}
	const result = Object.assign(Object.create(null), base || {})
	for (const [name, policy] of Object.entries(data)) {
		const key = String(name || '').trim()
		if (!key) continue
		if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
			if (strict) throw new Error('非法音源名称：' + key)
			continue
		}
		if (!policy || typeof policy !== 'object' || Array.isArray(policy)) {
			if (strict) throw new Error('音源策略格式错误：' + key)
			continue
		}
		result[key] = normalizeSourcePolicy(policy, strict)
	}
	return result
}

const normalizeBlocked = (raw, strict) => {
	if (!Array.isArray(raw)) {
		if (strict && raw != null) throw new Error('黑名单必须是数组')
		return []
	}
	const result = new Set()
	for (const item of raw) {
		const text = String(item || '')
		const index = text.lastIndexOf('|')
		if (index <= 0) {
			if (strict) throw new Error('黑名单格式错误：' + text)
			continue
		}
		const source = text.slice(0, index).trim()
		const platform = text.slice(index + 1).trim()
		if (!source || !PLATFORM_CODES.includes(platform)) {
			if (strict) throw new Error('黑名单格式错误：' + text)
			continue
		}
		result.add(source + '|' + platform)
	}
	return Array.from(result)
}

const blockedSourceOf = text => {
	const value = String(text || '')
	const index = value.lastIndexOf('|')
	return index > 0 ? value.slice(0, index) : ''
}

// 音源重命名后，旧文件名下的自定义策略和“源×平台”黑名单必须一起迁移，
// 否则新文件会恢复默认策略，旧键则变成永远看不到的孤儿配置。
const renameSource = (oldName, nextName) => {
	const from = String(oldName || '').trim()
	const to = String(nextName || '').trim()
	if (!from || !to || from === to) return false
	let sourceChanged = false
	let blockedChanged = false
	if (Object.prototype.hasOwnProperty.call(state.sources, from)) {
		const policy = state.sources[from]
		// 新文件名对应的策略可能来自以前删掉的同名音源，必须用当前音源的策略覆盖。
		state.sources[to] = policy
		delete state.sources[from]
		sourceChanged = true
	}
	if (state.blocked.length) {
		const next = new Set()
		for (const item of state.blocked) {
			if (blockedSourceOf(item) === from) {
				const platform = String(item).slice(String(item).lastIndexOf('|') + 1).trim()
				if (platform && PLATFORM_CODES.includes(platform)) next.add(to + '|' + platform)
				blockedChanged = true
			}
			else next.add(item)
		}
		if (blockedChanged) state.blocked = Array.from(next)
	}
	if (sourceChanged || blockedChanged) save()
	return sourceChanged || blockedChanged
}

const forgetSources = names => {
	const list = (Array.isArray(names) ? names : [names])
		.map(name => String(name || '').trim())
		.filter(Boolean)
	if (!list.length) return false
	const target = new Set(list)
	let changed = false
	for (const name of target) {
		if (Object.prototype.hasOwnProperty.call(state.sources, name)) {
			delete state.sources[name]
			changed = true
		}
	}
	const blocked = state.blocked.filter(item => !target.has(blockedSourceOf(item)))
	if (blocked.length !== state.blocked.length) {
		state.blocked = blocked
		changed = true
	}
	if (changed) save()
	return changed
}

const forgetSource = name => forgetSources([name])

const normalizePresetName = name => {
	const value = String(name || '').trim()
	return value === 'custom' || Object.prototype.hasOwnProperty.call(PRESETS, value) ? value : null
}

let state = defaults()

const load = () => {
	try {
		const data = JSON.parse(fs.readFileSync(CONFIG_FILE(), 'utf8'))
		const version = Number(data.version) || 1
		const next = defaults()
		next.preset = normalizePresetName(data.preset) || 'custom'
		if (next.preset === 'balanced' || !Object.prototype.hasOwnProperty.call(PRESETS, next.preset)) {
			next.budgets = clone(BASE_BUDGETS)
			next.cooldowns = clone(BASE_COOLDOWNS)
		}
		else {
			next.budgets = clone(PRESETS[next.preset].budgets)
			next.cooldowns = clone(PRESETS[next.preset].cooldowns)
		}
		for (const [key, spec] of Object.entries(BUDGETS)) {
			if (data.budgets && data.budgets[key] != null) {
				const value = normalizeNumber(data.budgets[key], spec, next.budgets[key], false)
				// v1 默认值不代表用户选择：迁移时用新默认覆盖；只有非默认的
				// 手改值（例如 candidateBudgetMs=1234）才保留。
				const legacyDefault = version < 2 && V1_BUDGETS[key] != null
					&& Number(data.budgets[key]) === V1_BUDGETS[key]
				if (!legacyDefault) next.budgets[key] = value
			}
		}
		for (const [key, spec] of Object.entries(COOLDOWNS)) {
			if (data.cooldowns && data.cooldowns[key] != null) {
				next.cooldowns[key] = normalizeNumber(data.cooldowns[key], spec, next.cooldowns[key], false)
			}
		}
		next.quality = normalizeQuality(data.quality, false)
		next.platforms = normalizePlatforms(data.platforms, next.platforms, false)
		next.sources = normalizeSources(data.sources, {}, false)
		next.blocked = normalizeBlocked(data.blocked, false)
		next.updatedAt = Number(data.updatedAt) || 0
		state = next
	}
	catch (error) {
		state = defaults()
	}
}

const save = (next = state) => {
	const dir = path.dirname(CONFIG_FILE())
	fs.mkdirSync(dir, { recursive: true })
	const tmp = CONFIG_FILE() + '.tmp'
	next.updatedAt = Date.now()
	fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8')
	fs.renameSync(tmp, CONFIG_FILE())
}

const publicSnapshot = () => Object.assign(clone(state), {
	presets: clone(PRESETS),
	file: CONFIG_FILE(),
})

const value = (key, fallback) => {
	const parts = String(key).split('.')
	let cursor = state
	for (const part of parts) {
		if (!cursor || typeof cursor !== 'object' || !Object.prototype.hasOwnProperty.call(cursor, part)) return fallback
		cursor = cursor[part]
	}
	return cursor == null ? fallback : cursor
}

const sourcePolicy = name => {
	const key = String(name || '')
	return Object.prototype.hasOwnProperty.call(state.sources, key) ? state.sources[key] : {mode: 'auto', weight: 1}
}

const blockedCell = (source, platform) => state.blocked.includes(`${source}|${platform}`)

// 同一次请求的音质搜索顺序：最低音质是硬下限；音质偏好只在 lossless/flac
// 请求中向前插一档，不会把 128k 请求强行升级成母带，也不会顶掉 Hi-Res/空间音频。
const qualityList = (requested, base) => {
	const source = Array.isArray(base) ? base.slice() : []
	const floor = state.quality.floor
	const floorRank = floor ? rankOf(floor) : -1
	const requestedRank = rankOf(requested)
	const preference = state.quality.preference
	const preferenceTier = preference === 'master' ? 'jymaster' : (preference === 'hires' ? 'hires' : (preference === 'flac' ? 'flac' : null))
	let result = source
	if (floor && requestedRank < floorRank) result = [floor].concat(result)
	// 仅在 lossless/flac 请求上插入母带预选，避免把 hires/vivid/sky 顶掉
	if (preferenceTier && requestedRank === rankOf('flac')) result = [preferenceTier].concat(result)
	if (floorRank >= 0) result = result.filter(item => rankOf(item) >= floorRank)
	result = result.filter(item => !isRetiredQuality(item))
	result = result.filter((item, index) => result.indexOf(item) === index)
	return result.slice(0, 4)
}

const rejectInvalid = error => {
	if (errors.isAppError(error)) throw error
	throw new errors.AppError('BAD_REQUEST', (error && error.message) || '配置格式错误')
}

const updateUnsafe = body => {
	const raw = body && typeof body === 'object' && !Array.isArray(body) ? body : {}
	const presetName = normalizePresetName(raw.preset)
	if (raw.preset != null && !presetName) throw new errors.AppError('BAD_REQUEST', '未知的策略预设：' + raw.preset)
	// 全部校验通过后才替换内存并落盘，避免非法 PATCH 留下半改的运行时策略。
	const next = clone(state)
	if (presetName && presetName !== 'custom') {
		next.preset = presetName
		next.budgets = clone(PRESETS[presetName].budgets)
		next.cooldowns = clone(PRESETS[presetName].cooldowns)
	}

	let touched = false
	for (const [field, specs] of [['budgets', BUDGETS], ['cooldowns', COOLDOWNS]]) {
		if (raw[field] == null) continue
		if (typeof raw[field] !== 'object' || Array.isArray(raw[field]))
			throw new Error(field + ' 配置格式错误')
		for (const [key, spec] of Object.entries(specs)) {
			if (raw[field][key] == null) continue
			next[field][key] = normalizeNumber(raw[field][key], spec, next[field][key], true)
			touched = true
		}
	}
	if (raw.quality != null) {
		next.quality = normalizeQuality(raw.quality, true)
		touched = true
	}
	if (raw.platforms != null) {
		next.platforms = normalizePlatforms(raw.platforms, next.platforms, true)
		touched = true
	}
	if (raw.sources != null) {
		next.sources = normalizeSources(raw.sources, next.sources, true)
		touched = true
	}
	if (raw.blocked != null) {
		next.blocked = normalizeBlocked(raw.blocked, true)
		touched = true
	}
	if (touched) next.preset = 'custom'
	save(next)
	state = next
	return publicSnapshot()
}

const update = body => {
	try { return updateUnsafe(body) }
	catch (error) { rejectInvalid(error) }
}

const replaceConfigUnsafe = raw => {
	const data = raw && raw.config && typeof raw.config === 'object' ? raw.config : raw
	if (!data || typeof data !== 'object') throw new errors.AppError('BAD_REQUEST', '配置格式错误')
	const presetName = normalizePresetName(data.preset)
	if (data.preset != null && !presetName) throw new errors.AppError('BAD_REQUEST', '未知的策略预设：' + data.preset)
	const next = defaults()
	next.preset = presetName || 'custom'
	if (presetName && presetName !== 'custom') {
		next.budgets = clone(PRESETS[presetName].budgets)
		next.cooldowns = clone(PRESETS[presetName].cooldowns)
	}
	for (const [field, specs] of [['budgets', BUDGETS], ['cooldowns', COOLDOWNS]]) {
		if (data[field] == null) continue
		if (typeof data[field] !== 'object' || Array.isArray(data[field]))
			throw new Error(field + ' 配置格式错误')
		for (const [key, spec] of Object.entries(specs)) {
			if (data[field][key] != null) next[field][key] = normalizeNumber(data[field][key], spec, next[field][key], true)
		}
	}
	next.quality = normalizeQuality(data.quality, true)
	next.platforms = normalizePlatforms(data.platforms, next.platforms, true)
	next.sources = normalizeSources(data.sources, {}, true)
	next.blocked = normalizeBlocked(data.blocked, true)
	save(next)
	state = next
	return publicSnapshot()
}

const replaceConfig = raw => {
	try { return replaceConfigUnsafe(raw) }
	catch (error) { rejectInvalid(error) }
}

const reset = () => {
	const next = defaults()
	save(next)
	state = next
	return publicSnapshot()
}

const exportPolicy = () => {
	const result = clone(state)
	delete result.updatedAt
	return result
}

load()

module.exports = {
	PLATFORM_CODES,
	SOURCE_MODES,
	QUALITY_FLOORS,
	QUALITY_PREFERENCES,
	PRESETS,
	value,
	get: value,
	sourcePolicy,
	blockedCell,
	qualityList,
	update,
	replaceConfig,
	reset,
	exportPolicy,
	normalizeQuality,
	normalizePlatforms,
	normalizeSources,
	normalizeBlocked,
	renameSource,
	forgetSource,
	forgetSources,
	publicSnapshot,
	snapshot: publicSnapshot,
	file: CONFIG_FILE,
}
