// Prometheus 指标：进程内计数器 + 读取现有健康/缓存状态，渲染为文本格式。
//
// 只做聚合，不改变任何业务状态：
//   - 代理请求数在 server.js 的 request 事件里累加；
//   - 音源×平台×音质封禁状态从 quality-health 快照读；
//   - 缓存命中率由 url-cache 自己的 hits/misses 计数器提供。
const runtimeHealth = require('./provider/lx/runtime-health')
const qualityHealth = require('./provider/lx/quality-health')
const urlCache = require('./provider/lx/url-cache')
const sources = require('./admin/sources')

const startedAt = Date.now()
const requests = new Map()
const adminRequests = new Map()
// The Host header is client-controlled, so both label sets are capped; anything
// past the cap is folded into an "other" bucket to keep series cardinality flat.
const MAX_REQUEST_SERIES = 40
const MAX_ADMIN_PATHS = 40

const escapeLabel = value => String(value == null ? '' : value)
	.replace(/\\/g, '\\\\')
	.replace(/"/g, '\\"')
	.replace(/\n/g, '\\n')

const bump = (map, key, amount = 1) => {
	map.set(key, (map.get(key) || 0) + amount)
}

const hostOf = req => {
	const raw = String((req && req.headers && req.headers.host) || '').trim().toLowerCase()
	if (!raw) return 'unknown'
	return raw.replace(/:\d+$/, '') || 'unknown'
}

const recordRequest = req => {
	const method = String((req && req.method) || 'GET').toUpperCase()
	const key = method + '\u0000' + hostOf(req)
	const bucket = requests.has(key) || requests.size < MAX_REQUEST_SERIES
		? key
		: method + '\u0000other'
	bump(requests, bucket)
}

const recordAdmin = (pathname, method) => {
	const key = String(pathname || '/')
	const bucket = adminRequests.has(key) || adminRequests.size < MAX_ADMIN_PATHS ? key : 'other'
	bump(adminRequests, bucket + '\u0000' + String(method || 'GET').toUpperCase())
}

const metric = (lines, name, type, help, samples) => {
	lines.push(`# HELP ${name} ${help}`)
	lines.push(`# TYPE ${name} ${type}`)
	samples.forEach(sample => {
		const labels = sample.labels || {}
		const keys = Object.keys(labels).sort()
		const rendered = keys.length
			? '{' + keys.map(key => `${key}="${escapeLabel(labels[key])}"`).join(',') + '}'
			: ''
		lines.push(`${name}${rendered} ${sample.value}`)
	})
}

const number = value => {
	const parsed = Number(value)
	return Number.isFinite(parsed) ? parsed : 0
}

const render = () => {
	const lines = []
	const names = (() => {
		try { return sources.entries().map(entry => entry.name) }
		catch (error) { return [] }
	})()

	metric(lines, 'unm_http_requests_total', 'counter', 'Proxy HTTP requests handled, by method and host.', [...requests.entries()]
		.sort((a, b) => a[0].localeCompare(b[0]))
		.map(([key, value]) => {
			const [method, host] = key.split('\u0000')
			return {labels: {method, host}, value}
		}))

	metric(lines, 'unm_admin_requests_total', 'counter', 'Admin UI/API requests handled, by path and method.', [...adminRequests.entries()]
		.sort((a, b) => a[0].localeCompare(b[0]))
		.map(([key, value]) => {
			const [path, method] = key.split('\u0000')
			return {labels: {method, path}, value}
		}))

	const runtime = names.length ? runtimeHealth.snapshot(names) : {}
	const failureSamples = names
		.filter(name => runtime[name])
		.map(name => ({labels: {source: name}, value: number(runtime[name].failures)}))
	metric(lines, 'unm_source_failures_total', 'counter', 'Cumulative failed playback attempts per LX source.', failureSamples)

	const quality = qualityHealth.snapshot()
	const bannedSamples = (quality.pairs || [])
		.filter(item => item.banned)
		.map(item => ({labels: {source: item.source, platform: item.platform, quality: item.quality}, value: 1}))
	metric(lines, 'unm_quality_banned', 'gauge', 'Banned LX source×platform×quality cells: 1=banned.', bannedSamples)
	const qualityFailureSamples = (quality.pairs || [])
		.filter(item => item.consecutiveFailures > 0)
		.map(item => ({
			labels: {source: item.source, platform: item.platform, quality: item.quality},
			value: number(item.consecutiveFailures),
		}))
	metric(lines, 'unm_quality_consecutive_failures', 'gauge', 'Consecutive failures per LX source×platform×quality cell.', qualityFailureSamples)

	const cache = urlCache.stats()
	const total = cache.hits + cache.misses
	const ratio = total ? cache.hits / total : 0
	metric(lines, 'unm_url_cache_hits_total', 'counter', 'URL cache lookups that returned a usable entry.', [
		{value: cache.hits},
	])
	metric(lines, 'unm_url_cache_misses_total', 'counter', 'URL cache lookups with no entry.', [
		{value: cache.misses},
	])
	metric(lines, 'unm_url_cache_entries', 'gauge', 'URLs currently held in the cache.', [
		{value: cache.entries},
	])
	metric(lines, 'unm_url_cache_hit_ratio', 'gauge', 'Hit ratio since process start (0..1).', [
		{value: Number(ratio.toFixed(4))},
	])

	metric(lines, 'unm_uptime_seconds', 'gauge', 'Process uptime in seconds.', [
		{value: Math.round((Date.now() - startedAt) / 1000)},
	])
	metric(lines, 'unm_sources_total', 'gauge', 'Imported LX source scripts.', [
		{value: names.length},
	])

	return lines.join('\n') + '\n'
}

module.exports = { recordRequest, recordAdmin, render, escapeLabel }
