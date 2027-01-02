const store = require('./log-store')
const qualityMeta = require('../quality-meta')
const retQ = value => (value ? qualityMeta.normalizeRetiredQuality(value) : null)

const FILTERS = ['all', 'source', 'success', 'failed', 'upstream', 'blocked', 'direct', 'playback', 'noise', 'pending']
const PAGE_SIZE = 20

const errorInfo = record => {
	const error = String(record && record.error || '')
	const state = record && record.matchState
	// 换源未命中但网易原曲仍可播放：这是“降级成功”，不是错误，
	// 否则日志错误分组会把正常回退统计成转发异常。
	if (record && (record.delivery === 'origin-degraded' || record.directReason === 'quality-degraded')) return null
	if (state === 'interrupted') return {key: 'interrupted', label: '请求中断'}
	if (state === 'parse-error') return {key: 'parse', label: '响应解析失败'}
	if (record && Number(record.status) >= 500) return {key: 'upstream-5xx', label: '上游 5xx'}
	if (record && Number(record.status) >= 400) return {key: 'upstream-4xx', label: '上游 4xx'}
	if (/超时|timeout/i.test(error)) {
		return store.hasSourceAttempt(record)
			? {key: 'timeout', label: '音源超时'}
			: {key: 'request-timeout', label: '请求超时'}
	}
	if (/探测|probe|格式不符|音质不符|不可用|invalid/i.test(error)) return {key: 'probe', label: '直链探测异常'}
	if (state === 'no-data') return {key: 'no-data', label: '响应无歌曲数据'}
	if (state === 'match-error') return {key: 'match', label: '未拿到可用歌曲信息'}
	if (error) {
		return store.hasSourceAttempt(record)
			? {key: 'source-error', label: '音源错误'}
			: {key: 'forward-error', label: '转发异常'}
	}
	if (record && record.outcome === 'failed') return {key: 'other', label: '其他失败'}
	return null
}

const summarize = record => {
	const matches = record.matches || []
	const firstOk = matches.find(match => match.ok) || matches[matches.length - 1] || null
	const outcome = record.outcome || 'pending'
	const playback = store.isPlaybackPath(record.path)
	const attemptedSources = []
	const attemptedSteps = []
	matches.forEach(match => {
		const sources = Array.isArray(match.triedSources) ? match.triedSources : []
		sources.forEach(source => {
			if (source && !attemptedSources.includes(source)) attemptedSources.push(source)
		})
		const tried = Array.isArray(match.tried) ? match.tried : []
		tried.forEach(step => {
			attemptedSteps.push(step)
			if (step && step.source && !attemptedSources.includes(step.source)) attemptedSources.push(step.source)
		})
	})
	let matchState = record.matchState
	if (!matchState) {
		if (outcome === 'success') matchState = 'matched'
		else if (outcome === 'failed') matchState = 'failed'
		else if (outcome === 'blocked') matchState = 'blocked'
		else if (outcome === 'direct') matchState = playback ? 'not-needed' : 'not-applicable'
		else matchState = 'pending'
	}
	const directReason = record.directReason
		|| (outcome === 'direct' ? (playback ? 'playable' : 'non-playback') : null)
	const delivery = record.delivery
		|| (outcome === 'success' ? 'source'
			: playback && outcome === 'direct' ? 'origin'
				: playback && outcome === 'failed' ? 'failed' : null)
	const tried = firstOk && Array.isArray(firstOk.tried)
		? firstOk.tried.map(step => ({source: step.source, platform: step.platform, quality: retQ(step.quality), ok: step.ok}))
		: []
	const triedSources = firstOk && Array.isArray(firstOk.triedSources) ? firstOk.triedSources : []
	const info = outcome === 'failed' ? errorInfo(record) : null
	return {
		rid: record.rid,
		at: record.at,
		firstAt: record.firstAt || record.at,
		lastAt: record.lastAt || record.at,
		count: store.weightOf(record),
		aggregated: record.kind === 'aggregate',
		noiseLabel: record.noiseLabel || null,
		directKind: outcome === 'direct' ? (playback ? 'playback' : 'passthrough') : null,
		directReason,
		delivery,
		matchState,
		kind: record.kind || 'request',
		method: record.method || '',
		path: record.path || '',
		urlPath: record.urlPath || '',
		host: record.host || '',
		ua: record.ua || '',
		status: record.status || null,
		outcome,
		// 兜底回包方式（vip-cache / vip-batch-parts / state-cache / vip-synthesized）：
		// 列表和详情都要能看到，弱网时一眼区分“真的失败”和“已用本地缓存顶上”。
		fallback: record.fallback || null,
		// 歌词由哪个平台补齐（kw/kg/tx/mg），便于确认歌词链路真的生效。
		lyricSource: record.lyricSource || null,
		lyricLines: record.lyricLines || null,
		failureSide: store.failureKind(record) === 'upstream-fail'
			? 'upstream'
			: (store.failureKind(record) === 'source-fail' ? 'source' : null),
		sourceAttempted: store.hasSourceAttempt(record),
		durationMs: record.durationMs != null ? record.durationMs : null,
		durationMinMs: record.durationMinMs != null ? record.durationMinMs : null,
		durationMaxMs: record.durationMaxMs != null ? record.durationMaxMs : null,
		error: outcome === 'success' ? null : (record.error || null),
		errorKey: info && info.key || null,
		errorLabel: info && info.label || null,
		redacted: Boolean(record.redacted),
		trackIds: Array.isArray(record.trackIds) ? record.trackIds.slice(0, 20) : [],
		source: firstOk ? firstOk.source : null,
		sourceOk: Boolean(firstOk),
		attemptedSource: attemptedSources[0] || null,
		attemptedSources,
		sourceAttempts: attemptedSteps.length,
		platform: firstOk ? firstOk.platform : null,
		platformName: firstOk ? firstOk.platformName : null,
		quality: firstOk ? retQ(firstOk.quality) : null,
		// 透传 provider 标注的"请求档位 vs 实际交付档位"降级标记，
		// 让管理台能区分"精确交付"与"静默降级到低档"。
		degraded: Boolean(firstOk && firstOk.degraded),
		requestedQuality: firstOk ? retQ(firstOk.requestedQuality) : null,
		requestedLevel: record.param && record.param.level
			? qualityMeta.normalizeLegacyQuality(String(record.param.level).toLowerCase())
			: null,
		// 兼容字段：历史上“lossless 请求返回母带”被标成 masterCompat，会把
		// 客户端本来就要无损的请求误报成母带兼容。现在无损就是无损，交付
		// 母带只是升级，统一返回 false；保留字段避免旧前端读取 undefined。
		masterCompat: false,
		requestedEncodeType: record.param && record.param.encodeType
			? String(record.param.encodeType).toLowerCase()
			: null,
		attempts: firstOk ? Math.max(Number(firstOk.attempts) || 0, attemptedSteps.length) : attemptedSteps.length,
		cached: Boolean(firstOk && firstOk.cached),
		tried,
		triedSources,
		matched: firstOk ? firstOk.matched : null,
		name: (firstOk && firstOk.name) || record.name || '',
		singer: (firstOk && firstOk.singer) || record.singer || '',
		album: (firstOk && firstOk.album) || record.album || '',
		metaSource: record.metaSource
			|| (playback && !firstOk && record.name ? 'netease-detail' : null),
		matchCount: matches.length,
	}
}

const matchesFilter = (record, filter) => {
	const outcome = record.outcome || 'pending'
	if (filter === 'all') return true
	if (filter === 'source') return store.isSourceRecord(record)
	if (filter === 'playback') return store.isPlaybackPath(record.path)
	if (filter === 'noise') return store.isNoiseRecord(record)
	// "换源失败" must mean a source was really tried; everything else that
	// failed belongs to "上游失败".
	if (filter === 'failed') return store.failureKind(record) === 'source-fail'
	if (filter === 'upstream') return store.failureKind(record) === 'upstream-fail'
	if (filter === 'success') return outcome === 'success'
	if (filter === 'direct') return outcome === 'direct' && !store.isNoiseRecord(record)
	return outcome === filter
}

const timeBounds = options => {
	let from = Number(options && options.from)
	let to = Number(options && options.to)
	from = Number.isFinite(from) && from > 0 ? from : null
	to = Number.isFinite(to) && to > 0 ? to : null
	if (from != null && to != null && from > to) [from, to] = [to, from]
	return { from, to }
}

const inTimeRange = (record, from, to) => {
	const at = Number(record && record.at) || 0
	if (from != null && at < from) return false
	if (to != null && at > to) return false
	return true
}

const normalizeOptions = options => {
	const source = options && options.source != null ? String(options.source).trim() : ''
	const platform = options && options.platform != null ? String(options.platform).trim() : ''
	const quality = options && options.quality != null ? String(options.quality).trim() : ''
	const error = options && options.error != null ? String(options.error).trim() : ''
	const q = options && options.q != null ? String(options.q).trim().toLowerCase().slice(0, 160) : ''
	const filter = FILTERS.includes(options && options.filter) ? options.filter : 'all'
	const { from, to } = timeBounds(options)
	return {
		filter, q,
		source: source.slice(0, 180),
		platform: platform.slice(0, 20),
		quality: quality.slice(0, 30),
		error: error.slice(0, 40),
		from, to,
	}
}

const sourceNamesOf = record => {
	const names = [record.source]
	for (const match of (Array.isArray(record.matches) ? record.matches : [])) {
		if (match.source) names.push(match.source)
		for (const source of (Array.isArray(match.triedSources) ? match.triedSources : [])) names.push(source)
		for (const step of (Array.isArray(match.tried) ? match.tried : [])) if (step && step.source) names.push(step.source)
	}
	return [...new Set(names.filter(Boolean))]
}
const platformsOf = record => {
	const result = [record.platform]
	for (const match of (Array.isArray(record.matches) ? record.matches : [])) {
		if (match.platform) result.push(match.platform)
		for (const step of (Array.isArray(match.tried) ? match.tried : [])) if (step && step.platform) result.push(step.platform)
	}
	return [...new Set(result.filter(Boolean))]
}
const qualitiesOf = record => {
	const result = [retQ(record.quality)]
	for (const match of (Array.isArray(record.matches) ? record.matches : [])) {
		if (match.quality) result.push(retQ(match.quality))
		for (const step of (Array.isArray(match.tried) ? match.tried : [])) if (step && step.quality) result.push(retQ(step.quality))
	}
	return [...new Set(result.filter(Boolean))]
}
const searchText = record => {
	const parts = [
		record.name, record.singer, record.album, record.source, record.platform, record.platformName,
		record.quality, record.error, record.rid, record.path, record.urlPath, record.host, record.ua,
		record.noiseLabel, record.param ? JSON.stringify(record.param) : '',
	]
	for (const match of (Array.isArray(record.matches) ? record.matches : [])) {
		parts.push(match.source, match.platform, match.platformName, match.quality, match.error)
		if (match.matched) parts.push(match.matched.name, match.matched.singer, match.matched.albumName)
		for (const source of (Array.isArray(match.triedSources) ? match.triedSources : [])) parts.push(source)
		for (const step of (Array.isArray(match.tried) ? match.tried : [])) {
			parts.push(step && step.source, step && step.platform, step && step.quality, step && step.error)
		}
	}
	return parts.filter(Boolean).join(' ').toLowerCase()
}
const recordMatchesOptions = (record, options, precomputedSearch) => {
	if (!inTimeRange(record, options.from, options.to)) return false
	if (options.q) {
		const haystack = precomputedSearch != null ? precomputedSearch : searchText(record)
		if (!haystack.includes(options.q)) return false
	}
	if (options.source && !sourceNamesOf(record).includes(options.source)) return false
	if (options.platform && !platformsOf(record).includes(options.platform)) return false
	if (options.quality && !qualitiesOf(record).includes(options.quality)) return false
	if (options.error) {
		const info = errorInfo(record)
		if (!info || info.key !== options.error) return false
	}
	return true
}

const percentile = (values, ratio) => {
	if (!values.length) return null
	const index = Math.max(0, Math.min(values.length - 1, Math.ceil(values.length * ratio) - 1))
	return values[index]
}
const durationStats = values => {
	if (!values.length) return { count: 0, avgMs: null, p50Ms: null, p95Ms: null, p99Ms: null }
	const sorted = values.slice().sort((a, b) => a - b)
	const sum = sorted.reduce((total, value) => total + value, 0)
	return {
		count: sorted.length,
		avgMs: Math.round(sum / sorted.length),
		p50Ms: percentile(sorted, .5),
		p95Ms: percentile(sorted, .95),
		p99Ms: percentile(sorted, .99),
	}
}

const createAccumulator = opts => {
	const end = Math.floor(Number(opts.to || Date.now()) / (60 * 1000)) * (60 * 1000)
	const start = end - 29 * 60 * 1000
	return {
		total: 0,
		events: 0,
		aggregated: 0,
		source: 0,
		playback: 0,
		playbackDirect: 0,
		playbackSuccess: 0,
		playbackFailed: 0,
		playbackBlocked: 0,
		success: 0,
		failed: 0,
		upstream: 0,
		direct: 0,
		blocked: 0,
		pending: 0,
		noise: 0,
		errorGroups: new Map(),
		sourceGroups: new Map(),
		durations: [],
		lastAt: null,
		seriesStart: start,
		seriesEnd: end,
		series: Array.from({length: 30}, (_, index) => ({
			at: start + index * 60 * 1000,
			all: 0,
			success: 0,
			failed: 0,
		})),
	}
}

const collectSummary = (acc, record) => {
	const weight = store.weightOf(record)
	const outcome = record.outcome || 'pending'
	const fail = store.failureKind(record)
	acc.total++
	acc.events += weight
	if (record.kind === 'aggregate') acc.aggregated++
	if (store.isSourceRecord(record)) acc.source += weight
	if (outcome === 'success') acc.success += weight
	else if (fail === 'source-fail') acc.failed += weight
	else if (fail === 'upstream-fail') acc.upstream += weight
	else if (outcome === 'direct') { if (!store.isNoiseRecord(record)) acc.direct += weight }
	else if (outcome === 'blocked') acc.blocked += weight
	else if (outcome === 'pending') acc.pending += weight
	if (store.isPlaybackPath(record.path)) {
		acc.playback += weight
		if (outcome === 'direct') acc.playbackDirect += weight
		else if (outcome === 'success') acc.playbackSuccess += weight
		else if (outcome === 'failed') acc.playbackFailed += weight
		else if (outcome === 'blocked') acc.playbackBlocked += weight
	}
	if (store.isNoiseRecord(record)) acc.noise += weight
	const info = errorInfo(record)
	if (info) {
		const group = acc.errorGroups.get(info.key) || {key: info.key, label: info.label, count: 0, lastAt: 0}
		group.count += weight
		group.lastAt = Math.max(group.lastAt, Number(record.at) || 0)
		acc.errorGroups.set(info.key, group)
	}
	const sourceName = record.source || sourceNamesOf(record)[0]
	if (sourceName) {
		const group = acc.sourceGroups.get(sourceName)
			|| {name: sourceName, total: 0, success: 0, failed: 0, durationSum: 0, durationCount: 0}
		group.total += weight
		if (outcome === 'success') group.success += weight
		else if (outcome === 'failed') group.failed += weight
		if (Number.isFinite(Number(record.durationMs))) {
			group.durationSum += Number(record.durationMs)
			group.durationCount++
		}
		acc.sourceGroups.set(sourceName, group)
	}
	const duration = Number(record.durationMs)
	if (Number.isFinite(duration) && duration >= 0) acc.durations.push(duration)
	acc.lastAt = Math.max(acc.lastAt || 0, Number(record.at) || 0)
	const at = Number(record.at) || 0
	const bucketIndex = Math.floor((at - acc.seriesStart) / (60 * 1000))
	if (bucketIndex >= 0 && bucketIndex < acc.series.length) {
		const bucket = acc.series[bucketIndex]
		bucket.all += weight
		if (outcome === 'success') bucket.success += weight
		else if (outcome === 'failed') bucket.failed += weight
	}
}

const finishSummary = acc => {
	const errorList = [...acc.errorGroups.values()]
		.sort((a, b) => b.count - a.count || b.lastAt - a.lastAt)
		.slice(0, 10)
	const sourceList = [...acc.sourceGroups.values()]
		.sort((a, b) => b.failed - a.failed || b.total - a.total)
		.slice(0, 10)
		.map(group => ({
			name: group.name,
			total: group.total,
			success: group.success,
			failed: group.failed,
			rate: group.total ? group.success / group.total : 0,
			avgMs: group.durationCount ? Math.round(group.durationSum / group.durationCount) : null,
		}))
	return {
		total: acc.total,
		events: acc.events,
		aggregated: acc.aggregated,
		source: acc.source,
		playback: acc.playback,
		playbackDirect: acc.playbackDirect,
		playbackSuccess: acc.playbackSuccess,
		playbackFailed: acc.playbackFailed,
		playbackBlocked: acc.playbackBlocked,
		lastAt: acc.lastAt,
		success: acc.success,
		failed: acc.failed,
		upstream: acc.upstream,
		direct: acc.direct,
		blocked: acc.blocked,
		pending: acc.pending,
		performance: durationStats(acc.durations),
		errorGroups: errorList,
		sourceStats: sourceList,
		timeseries: acc.series,
		// Only requests that really tried a source are the denominator, and only
		// source-side failures the numerator.
		failureRate: acc.source ? acc.failed / acc.source : 0,
	}
}

const finishCounts = acc => ({
	all: acc.events,
	source: acc.source,
	success: acc.success,
	failed: acc.failed,
	upstream: acc.upstream,
	direct: acc.direct,
	blocked: acc.blocked,
	playback: acc.playback,
	noise: acc.noise,
	pending: acc.pending,
})

const createFacetState = () => ({
	sources: new Set(),
	platforms: new Map(),
	qualities: new Set(),
	errors: new Map(),
	allErrors: new Map(),
})

const collectFacets = (state, record) => {
	sourceNamesOf(record).forEach(name => state.sources.add(name))
	platformsOf(record).forEach(code => {
		if (!state.platforms.has(code)) state.platforms.set(code, record.platformName || record.platform || code)
	})
	qualitiesOf(record).forEach(quality => state.qualities.add(quality))
	const info = errorInfo(record)
	if (info) {
		state.errors.set(info.key, info.label)
		state.allErrors.set(info.key, info.label)
	}
}

const finishFacets = state => ({
	sources: [...state.sources].sort().slice(0, 50).map(value => ({value, label: value})),
	platforms: [...state.platforms.entries()]
		.sort((a, b) => a[0].localeCompare(b[0]))
		.slice(0, 12)
		.map(([value, label]) => ({value, label})),
	qualities: [...state.qualities].sort().slice(0, 30).map(value => ({value, label: value})),
	errors: [...state.errors.entries()].map(([value, label]) => ({value, label})),
	allErrors: [...state.allErrors.entries()].map(([value, label]) => ({value, label})),
})

const buildPaged = (filtered, opts, options) => {
	const pageSize = Math.max(1, Math.min(Number(options.pageSize) || PAGE_SIZE, 100))
	const requestedPage = Math.max(1, Number(options.page) || 1)
	const sorted = filtered.slice().sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0))
	const total = sorted.length
	const events = sorted.reduce((sum, record) => sum + store.weightOf(record), 0)
	const aggregated = sorted.filter(record => record.kind === 'aggregate').length
	const pages = Math.max(1, Math.ceil(total / pageSize))
	const page = Math.min(requestedPage, pages)
	const pageItems = sorted.slice((page - 1) * pageSize, page * pageSize)
	pageItems.forEach(store.enrichTrack)
	return {
		items: pageItems.map(summarize),
		total,
		events,
		aggregated,
		page,
		pageSize,
		pages,
		filter: opts.filter,
	}
}

// One pass over the in-memory list produces the page, counts, facets and
// summary together. `/api/logs` used to call paged/summary/counted/facets
// separately, repeating filtering and search-text work on every refresh.
const scan = (options, flags = {}) => {
	const opts = normalizeOptions(options)
	const wantPage = Boolean(flags.page)
	const wantSummary = flags.summary !== false
	const wantFacets = flags.facets !== false
	const accumulator = wantSummary ? createAccumulator(opts) : null
	const facetState = wantFacets ? createFacetState() : null
	const filtered = wantPage ? [] : null
	for (const record of store.read()) {
		const search = opts.q ? searchText(record) : ''
		if (facetState) {
			const matchesFacetScope = inTimeRange(record, opts.from, opts.to)
				&& (!opts.q || search.includes(opts.q))
			if (matchesFacetScope) collectFacets(facetState, record)
		}
		if (!accumulator && !filtered) continue
		if (!recordMatchesOptions(record, opts, search)) continue
		if (accumulator) collectSummary(accumulator, record)
		if (filtered && matchesFilter(record, opts.filter)) filtered.push(record)
	}
	const result = {}
	if (filtered) result.page = buildPaged(filtered, opts, options)
	if (accumulator) {
		result.summary = finishSummary(accumulator)
		result.counts = finishCounts(accumulator)
	}
	if (facetState) result.facets = finishFacets(facetState)
	return result
}

const paged = (options = {}) => scan(options, {page: true, summary: false, facets: false}).page
const counted = options => scan(options, {summary: true, facets: false}).counts
const summary = options => scan(options, {summary: true, facets: false}).summary
const facets = options => scan(options, {summary: false, facets: true}).facets

const query = (options = {}) => {
	const result = scan(options, {page: true, summary: true, facets: true})
	return Object.assign(result.page, {
		stats: result.summary,
		counts: result.counts,
		facets: result.facets,
	})
}

const detail = rid => {
	const record = store.find(rid)
	if (!record) return null
	// Keep the raw attempt/sample arrays, but add the normalized fields used by
	// the detail modal (delivery, source, meta source, track ids).
	return Object.assign({}, record, summarize(record))
}

// CSV injection guard: a cell starting with = + - @ or a tab/carriage return
// can be evaluated as a formula when the export is opened in a spreadsheet.
// Prefix those cells with a single quote so every field stays inert data.
const csvCell = value => {
	const text = String(value == null ? '' : value)
	const guarded = /^[=+\-@\t\r]/.test(text) ? "'" + text : text
	return `"${guarded.replace(/"/g, '""')}"`
}
const exportData = (options = {}, format = 'json') => {
	const opts = normalizeOptions(options)
	const records = store.read()
		.filter(record => recordMatchesOptions(record, opts))
		.filter(record => matchesFilter(record, opts.filter))
		.slice()
		.sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0))
	const entries = records.map(summarize)
	const stamp = new Date()
	const filename = `unm-logs-${stamp.getFullYear()}${String(stamp.getMonth() + 1).padStart(2, '0')}${String(stamp.getDate()).padStart(2, '0')}-${String(stamp.getHours()).padStart(2, '0')}${String(stamp.getMinutes()).padStart(2, '0')}${String(stamp.getSeconds()).padStart(2, '0')}`
	if (String(format).toLowerCase() === 'csv') {
		const headers = ['time', 'rid', 'method', 'path', 'status', 'outcome', 'matchState', 'delivery', 'source', 'platform', 'quality', 'name', 'singer', 'album', 'durationMs', 'errorKey', 'error']
		const lines = [headers.map(csvCell).join(',')]
		entries.forEach(item => {
			lines.push([
				new Date(Number(item.at) || 0).toISOString(),
				item.rid, item.method, item.path, item.status || '', item.outcome, item.matchState || '',
				item.delivery || '', item.source || '', item.platform || '', item.quality || '',
				item.name, item.singer, item.album, item.durationMs == null ? '' : item.durationMs,
				item.errorKey || '', item.error || '',
			].map(csvCell).join(','))
		})
		return {
			contentType: 'text/csv; charset=utf-8',
			filename: filename + '.csv',
			body: '\uFEFF' + lines.join('\n'),
		}
	}
	return {
		contentType: 'application/json; charset=utf-8',
		filename: filename + '.json',
		body: JSON.stringify({
			generatedAt: stamp.toISOString(),
			filter: opts.filter,
			from: opts.from,
			to: opts.to,
			total: entries.length,
			items: entries,
		}, null, 2),
	}
}

const list = (limit = 200) => {
	const count = Math.max(1, Math.min(Number(limit) || 200, store.limits().max))
	return store.read().slice(-count).reverse().map(summarize)
}

module.exports = {
	FILTERS,
	PAGE_SIZE,
	list,
	paged,
	counted,
	detail,
	summary,
	facets,
	query,
	exportData
}
