const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'unm-log-query-'))
process.env.LX_SOURCES_DIR = tmp
const logs = require('../src/admin/logs')

const seed = () => {
	logs.clear()
	const now = Date.now()
	const upstream = logs.begin({ at: now - 5000, kind: 'request', method: 'GET', path: '/api/playlist/detail', status: 502 })
	logs.finish(upstream.rid, { status: 502 })
	const parseFail = logs.begin({ at: now - 4500, kind: 'request', method: 'POST', path: '/song/enhance/player/url' })
	logs.update(parseFail.rid, { matchState: 'parse-error' })
	logs.finish(parseFail.rid, { status: 200 })
	const failed = logs.begin({ at: now - 4000, kind: 'request', method: 'POST', path: '/song/enhance/player/url' })
	logs.appendMatch(failed.rid, { source: '聆澜音源', platform: 'kg', quality: '320k', ok: false })
	logs.finish(failed.rid, { status: 200 })
	const success = logs.begin({ at: now - 3000, kind: 'request', method: 'POST', path: '/song/enhance/player/url' })
	logs.appendMatch(success.rid, { source: '三音源融合.js', platform: 'kw', quality: 'flac', ok: true })
	logs.finish(success.rid, { status: 200 })
	const direct = logs.begin({ at: now - 2000, kind: 'request', method: 'GET', path: '/api/song/detail', status: 200 })
	logs.finish(direct.rid, { status: 200 })
	return now
}

test('日志单次聚合查询与分项查询结果一致', () => {
	const now = seed()
	const variants = [
		{ to: now + 1000 },
		{ to: now + 1000, filter: 'failed' },
		{ to: now + 1000, filter: 'success', pageSize: 1 },
		{ to: now + 1000, q: '聆澜' },
		{ to: now + 1000, platform: 'kg', quality: '320k' },
		{ to: now + 1000, source: '三音源融合.js', filter: 'playback' },
		{ to: now + 1000, error: 'parse' },
		{ to: now + 1000, filter: 'upstream', page: 2, pageSize: 2 },
	]
	for (const options of variants) {
		const combined = logs.query(options)
		const paged = logs.paged(options)
		assert.deepEqual(combined.items, paged.items, `items 不一致: ${JSON.stringify(options)}`)
		assert.equal(combined.total, paged.total)
		assert.equal(combined.events, paged.events)
		assert.equal(combined.aggregated, paged.aggregated)
		assert.equal(combined.page, paged.page)
		assert.equal(combined.pages, paged.pages)
		assert.equal(combined.filter, paged.filter)
		assert.deepEqual(combined.stats, logs.summary(options), `summary 不一致: ${JSON.stringify(options)}`)
		assert.deepEqual(combined.counts, logs.counted(options), `counts 不一致: ${JSON.stringify(options)}`)
		assert.deepEqual(combined.facets, logs.facets(options), `facets 不一致: ${JSON.stringify(options)}`)
	}
})

test('日志查询在组合筛选下仍返回正确的计数与列表', () => {
	const now = seed()
	const result = logs.query({ to: now + 1000, filter: 'failed' })
	assert.equal(result.total, 1)
	assert.equal(result.items[0].source, '聆澜音源')
	assert.equal(result.counts.failed, 1)
	assert.equal(result.counts.upstream, 2)
	assert.equal(result.counts.success, 1)
	assert.equal(result.facets.sources.some(item => item.value === '聆澜音源'), true)
	const parseOnly = logs.query({ to: now + 1000, filter: 'failed', error: 'parse' })
	assert.equal(parseOnly.total, 0)
	assert.equal(parseOnly.stats.failed, 0)
	assert.equal(parseOnly.stats.upstream, 1)
})