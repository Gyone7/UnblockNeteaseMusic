const { normalizeSourceQualities } = require('./quality')
const meta = require('../../quality-meta')

const PLATFORM_KEYS = new Set(['kg', 'kw', 'tx', 'wy', 'mg', 'local'])
const OFFICIAL_QUALITIES = new Set(['128k', '320k', 'flac', 'flac24bit'])

const cleanText = (value, max) => String(value == null ? '' : value).trim().slice(0, max)

const ACTION_ALIASES = {
	musicurl: 'musicUrl',
	musicsearch: 'musicSearch',
	lyric: 'lyric',
	pic: 'pic',
}

const normalizeActionList = actions => {
	const result = []
	const seen = new Set()
	for (const item of (Array.isArray(actions) ? actions : [])) {
		if (typeof item !== 'string') continue
		const raw = item.trim()
		if (!raw) continue
		const action = ACTION_ALIASES[raw.toLowerCase()] || cleanText(raw, 20)
		if (!action || seen.has(action)) continue
		seen.add(action)
		result.push(action)
		if (result.length >= 10) break
	}
	return result
}

const normalizeRawQualitys = qualitys => {
	const result = []
	const seen = new Set()
	for (const item of (Array.isArray(qualitys) ? qualitys : [])) {
		if (typeof item !== 'string') continue
		const raw = cleanText(item, 20)
		if (!raw || seen.has(raw)) continue
		seen.add(raw)
		result.push(raw)
		if (result.length >= 24) break
	}
	return result
}

const safeUrl = value => {
	try {
		const parsed = new URL(String(value || '').trim())
		return parsed.protocol === 'http:' || parsed.protocol === 'https:'
	}
	catch (error) {
		return false
	}
}

const normalizePlatformEntry = (key, item) => {
	const source = Array.isArray(item) ? { qualitys: item } : item
	if (!source || typeof source !== 'object') return null
	const rawQualitys = normalizeRawQualitys(source.qualitys)
	const qualitys = normalizeSourceQualities(rawQualitys).slice(0, 12)
	// 原始别名保留用于排查别名/大小写；退役档位名（jyeffect / spatial*）
	// 不留在 rawQualitys 里，避免泄漏到接口/页面。
	const retired = new Set(meta.RETIRED_CLIENT_LEVELS)
	const rawSanitized = []
	const rawSeen = new Set()
	for (const raw of rawQualitys) {
		const lower = raw.trim().toLowerCase()
		const clean = retired.has(lower) ? meta.normalizeLegacyQuality(raw) : raw
		if (!rawSeen.has(clean)) { rawSeen.add(clean); rawSanitized.push(clean) }
	}
	const actions = normalizeActionList(source.actions)
	const entry = {
		name: cleanText(source.name || key, 80),
		type: cleanText(source.type || '', 20),
		actions,
		// true=明确声明可取链；false=声明了动作列表但没有 musicUrl；null=旧脚本未声明动作。
		supportsMusicUrl: actions.length ? actions.includes('musicUrl') : null,
		qualitys,
	}
	// 原始写法只在规范化后发生变化时保留，方便排查别名/大小写问题，不增加常态体积。
	const changed = rawSanitized.length !== qualitys.length
		|| rawSanitized.some((quality, index) => quality !== qualitys[index])
	if (changed) entry.rawQualitys = rawSanitized
	return entry
}

const normalizePlatforms = (declared, options = {}) => {
	const result = {}
	Object.keys(declared || {}).forEach(key => {
		if (!PLATFORM_KEYS.has(key)) return
		if (options.skipLocal && key === 'local') return
		const entry = normalizePlatformEntry(key, declared[key])
		if (entry) result[key] = entry
	})
	return result
}

// 兼容旧能力表（actions 缺失/为空）与新版显式标记；用于测试、路由等判断。
const supportsMusicUrl = info => {
	if (!info || typeof info !== 'object') return false
	if (typeof info.supportsMusicUrl === 'boolean') return info.supportsMusicUrl
	const actions = normalizeActionList(info.actions)
	// 旧脚本没有声明 actions 时按“未知”处理，仍允许尝试；显式列表里没有 musicUrl 才拒绝。
	return !(actions.length && !actions.includes('musicUrl'))
}

const normalizeAlerts = alerts => {
	const seen = new Set()
	return (Array.isArray(alerts) ? alerts : []).map(alert => {
		if (!alert || typeof alert !== 'object') return null
		const log = cleanText(alert.log, 1024)
		const updateUrl = safeUrl(alert.updateUrl) ? cleanText(alert.updateUrl, 1024) : null
		if (!log && !updateUrl) return null
		const key = log + '\n' + (updateUrl || '')
		if (seen.has(key)) return null
		seen.add(key)
		return { log, updateUrl }
	}).filter(Boolean).slice(0, 5)
}

const snapshot = runtime => {
	const platforms = normalizePlatforms(runtime && runtime.sources)
	const updateAlerts = normalizeAlerts(runtime && runtime.updateAlerts)
	const info = (runtime && runtime.lx && runtime.lx.currentScriptInfo) || {}
	const allOfficial = Object.keys(platforms).every(key => {
		if (key === 'local') return true
		return platforms[key].qualitys.every(quality => OFFICIAL_QUALITIES.has(quality))
	})
	return {
		scriptName: cleanText(info.name, 80) || null,
		version: cleanText(info.version, 40) || null,
		platforms,
		updateAlerts,
		officialQualitys: allOfficial,
	}
}

module.exports = {
	PLATFORM_KEYS,
	OFFICIAL_QUALITIES,
	normalizeActionList,
	normalizePlatformEntry,
	normalizePlatforms,
	supportsMusicUrl,
	normalizeAlerts,
	snapshot,
}