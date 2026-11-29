const PLATFORM_KEYS = new Set(['kg', 'kw', 'tx', 'wy', 'mg', 'local'])
const OFFICIAL_QUALITIES = new Set(['128k', '320k', 'flac', 'flac24bit'])

const cleanText = (value, max) => String(value == null ? '' : value).trim().slice(0, max)

const safeUrl = value => {
	try {
		const parsed = new URL(String(value || '').trim())
		return parsed.protocol === 'http:' || parsed.protocol === 'https:'
	}
	catch (error) {
		return false
	}
}

const normalizePlatforms = declared => {
	const result = {}
	Object.keys(declared || {}).forEach(key => {
		if (!PLATFORM_KEYS.has(key)) return
		const item = declared[key]
		if (!item || typeof item !== 'object') return
		result[key] = {
			name: cleanText(item.name || key, 80),
			type: cleanText(item.type || '', 20),
			actions: Array.isArray(item.actions) ? item.actions.map(action => cleanText(action, 20)).filter(Boolean).slice(0, 10) : [],
			qualitys: Array.isArray(item.qualitys) ? item.qualitys.map(quality => cleanText(quality, 20)).filter(Boolean).slice(0, 12) : [],
		}
	})
	return result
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

module.exports = { PLATFORM_KEYS, OFFICIAL_QUALITIES, normalizePlatforms, normalizeAlerts, snapshot }
