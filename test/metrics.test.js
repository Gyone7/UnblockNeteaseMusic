'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const sourcesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'unm-metrics-'))
process.env.LX_SOURCES_DIR = sourcesDir
process.env.LX_QUALITY_BAN_FAILURES = '1'
process.env.LX_URL_CACHE_TTL_MS = '60000'
fs.writeFileSync(path.join(sourcesDir, 'unit.js'), '// fixture source\n')

const metrics = require('../src/metrics')
const cache = require('../src/provider/lx/url-cache')
const runtimeHealth = require('../src/provider/lx/runtime-health')
const qualityHealth = require('../src/provider/lx/quality-health')

test.after(() => fs.rmSync(sourcesDir, {recursive: true, force: true}))

test('renders prometheus text format with HELP and TYPE lines', () => {
	const out = metrics.render()
	assert.match(out, /# HELP unm_http_requests_total /)
	assert.match(out, /# TYPE unm_http_requests_total counter/)
	assert.match(out, /# TYPE unm_admin_requests_total counter/)
	assert.match(out, /# TYPE unm_source_failures_total counter/)
	assert.match(out, /# TYPE unm_quality_banned gauge/)
	assert.match(out, /# TYPE unm_quality_consecutive_failures gauge/)
	assert.match(out, /# TYPE unm_url_cache_hits_total counter/)
	assert.match(out, /# TYPE unm_url_cache_misses_total counter/)
	assert.match(out, /# TYPE unm_url_cache_hit_ratio gauge/)
	assert.match(out, /unm_sources_total 1/)
})

test('counts proxy requests by method and host', () => {
	metrics.recordRequest({method: 'GET', headers: {host: 'music.example.com:8080'}})
	metrics.recordRequest({method: 'GET', headers: {host: 'music.example.com:8080'}})
	metrics.recordRequest({method: 'post', headers: {host: 'api.example.com'}})
	metrics.recordRequest({method: 'GET', headers: {}})

	const out = metrics.render()
	assert.match(out, /unm_http_requests_total{host="music\.example\.com",method="GET"} 2/)
	assert.match(out, /unm_http_requests_total{host="api\.example\.com",method="POST"} 1/)
	assert.match(out, /unm_http_requests_total{host="unknown",method="GET"} 1/)
})

test('escapes label values', () => {
	metrics.recordRequest({method: 'GET', headers: {host: 'weird"host\\name'}})
	const out = metrics.render()
	assert.match(out, /host="weird\\"host\\\\name"/)
})

test('counts admin requests and buckets overflow paths', () => {
	metrics.recordAdmin('/health', 'GET')
	metrics.recordAdmin('/health', 'GET')
	const out = metrics.render()
	assert.match(out, /unm_admin_requests_total{method="GET",path="\/health"} 2/)
})

test('url cache hits and misses feed counters and ratio', () => {
	cache.set({id: 'metric-1'}, '320k', {url: 'https://cdn.example/a.mp3'})
	assert.ok(cache.get({id: 'metric-1'}, '320k'))
	assert.equal(cache.get({id: 'metric-2'}, '320k'), null)

	const stats = cache.stats()
	assert.equal(stats.hits, 1)
	assert.equal(stats.misses, 1)

	const out = metrics.render()
	assert.match(out, /unm_url_cache_hits_total 1/)
	assert.match(out, /unm_url_cache_misses_total 1/)
	assert.match(out, /unm_url_cache_entries 1/)
	assert.match(out, /unm_url_cache_hit_ratio 0\.5/)
})

test('a banned source×platform×quality cell is exported as state 1', () => {
	runtimeHealth.recordFailure('unit.js', {error: 'boom'})
	qualityHealth.recordFailure('unit.js', 'kg', 'flac', {error: 'boom'})
	const out = metrics.render()
	assert.match(out, /unm_quality_banned{platform="kg",quality="flac",source="unit\.js"} 1/)
	assert.match(out, /unm_quality_consecutive_failures{platform="kg",quality="flac",source="unit\.js"} 1/)
	assert.match(out, /unm_source_failures_total{source="unit\.js"} 1/)
})

test('caps request series so a hostile Host header cannot inflate cardinality', () => {
	for (let i = 0; i < 80; i++)
		metrics.recordRequest({method: 'GET', headers: {host: `bulk-${i}.example.com:8080`}})

	const out = metrics.render()
	const series = out.split('\n').filter(line => line.startsWith('unm_http_requests_total{'))
	assert.ok(series.length <= 42, `request series not capped: ${series.length}`)
	assert.match(out, /unm_http_requests_total{host="other",method="GET"} /)
})
