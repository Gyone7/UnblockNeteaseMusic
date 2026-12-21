const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'unm-log-classify-'))
process.env.LX_SOURCES_DIR = tmp
const logs = require('../src/admin/logs')

const clearAll = () => {
	logs.clear()
}

test('未调用音源的失败不能归入“换源失败”', () => {
	clearAll()
	// 1) 普通 API 打到网易 502：没有调用任何外部音源
	const upstream = logs.begin({ kind: 'request', method: 'GET', path: '/api/playlist/detail', status: 502 })
	logs.finish(upstream.rid, { status: 502 })

	// 2) 播放取链，但音源尝试全部失败
	const sourceFail = logs.begin({ kind: 'request', method: 'POST', path: '/song/enhance/player/url' })
	logs.appendMatch(sourceFail.rid, { source: '聆澜音源', platform: 'kg', quality: '320k', ok: false })
	logs.finish(sourceFail.rid, { status: 200 })

	// 3) 普通 API 正常直连
	const passthrough = logs.begin({ kind: 'request', method: 'GET', path: '/api/song/detail', status: 200 })
	logs.finish(passthrough.rid, { status: 200 })

	const failed = logs.paged({ filter: 'failed', pageSize: 50 })
	assert.deepStrictEqual(failed.items.map(item => item.path), ['/song/enhance/player/url'])
	assert.strictEqual(failed.items[0].failureSide, 'source')
	assert.strictEqual(failed.items[0].sourceAttempted, true)

	const upstreamOnly = logs.paged({ filter: 'upstream', pageSize: 50 })
	assert.deepStrictEqual(upstreamOnly.items.map(item => item.path), ['/api/playlist/detail'])
	assert.strictEqual(upstreamOnly.items[0].failureSide, 'upstream')
	assert.strictEqual(upstreamOnly.items[0].sourceAttempted, false)

	// 4) “音源日志”不再收录直连透传请求
	const sourceLogs = logs.paged({ filter: 'source', pageSize: 50 })
	assert.deepStrictEqual(sourceLogs.items.map(item => item.path), ['/song/enhance/player/url'])

	const counts = logs.counted()
	assert.strictEqual(counts.all, 3)
	assert.strictEqual(counts.source, 1)
	assert.strictEqual(counts.failed, 1)
	assert.strictEqual(counts.upstream, 1)
	assert.strictEqual(counts.direct, 1)

	const summary = logs.summary()
	assert.strictEqual(summary.failed, 1)
	assert.strictEqual(summary.upstream, 1)
	assert.strictEqual(summary.source, 1)
	assert.strictEqual(summary.failureRate, 1)
})

test('兜底回包不再统计为请求中断', () => {
	clearAll()
	const record = logs.begin({ kind: 'request', method: 'POST', path: '/api/nuser/account/get' })
	logs.update(record.rid, {
		status: 200,
		fallback: 'vip-cache',
		responsePreview: '{"code":200,"profile":{"userId":10001}}',
		upstreamError: 'connect ECONNREFUSED 127.0.0.1:80',
	})
	logs.finish(record.rid, { status: 200, error: null, matchState: 'fallback', directReason: 'fallback' })

	const list = logs.paged({ filter: 'all', pageSize: 50 })
	const item = list.items.find(entry => entry.rid === record.rid)
	assert.equal(item.outcome, 'direct')
	assert.equal(item.matchState, 'fallback')
	assert.equal(item.fallback, 'vip-cache')
	assert.equal(item.error, null)
	assert.equal(item.failureSide, null)
	assert.equal(logs.counted().failed, 0)
})

test('日志脱敏覆盖 Bearer、数值 JSON 密钥并限制预览大小', () => {
	clearAll()
	const preview = JSON.stringify({ token: 123456, nested: { password: 'secret' }, message: 'Authorization: Bearer abc.def_123' })
	const record = logs.begin({
		kind: 'request', method: 'GET', path: '/api/song/detail', status: 200,
		query: 'token=query-secret', error: 'Bearer error-secret', responsePreview: preview + 'x'.repeat(14000),
	})
	logs.finish(record.rid, { status: 200 })
	const detail = logs.detail(record.rid)
	assert.equal(detail.param, undefined)
	assert.equal(detail.query, 'token=[redacted]')
	assert.equal(detail.error, 'Bearer [redacted]')
	assert.ok(!detail.responsePreview.includes('123456'))
	assert.ok(!detail.responsePreview.includes('secret'))
	assert.ok(!detail.responsePreview.includes('abc.def_123'))
	assert.equal(detail.responsePreview.length, 12 * 1024)
	assert.equal(detail.responseTruncated, true)
})

test('深层参数不会绕过敏感字段脱敏', () => {
	clearAll()
	let param = { password: 'deep-secret' }
	for (let i = 0; i < 10; i++) param = { nested: param }
	const record = logs.begin({ kind: 'request', path: '/api/song/detail', param })
	const detail = logs.detail(record.rid)
	assert.ok(!JSON.stringify(detail.param).includes('deep-secret'))
})

test('成功的换源仍计入“换源成功”与“音源日志”', () => {
	clearAll()
	const ok = logs.begin({ kind: 'request', method: 'POST', path: '/song/enhance/player/url' })
	logs.appendMatch(ok.rid, { source: '聆澜音源', platform: 'kg', quality: '320k', ok: true })
	logs.finish(ok.rid, { status: 200 })

	const success = logs.paged({ filter: 'success', pageSize: 50 })
	assert.strictEqual(success.items.length, 1)
	assert.strictEqual(success.items[0].path, '/song/enhance/player/url')
	assert.strictEqual(success.items[0].failureSide, null)

	const counts = logs.counted()
	assert.strictEqual(counts.success, 1)
	assert.strictEqual(counts.source, 1)
	assert.strictEqual(counts.failed, 0)
	assert.strictEqual(counts.upstream, 0)
})

test('403 拦截既不算换源失败也不算上游失败', () => {
	clearAll()
	const blocked = logs.begin({ kind: 'blocked', method: 'POST', path: '/song/enhance/player/url' })
	logs.finish(blocked.rid, { status: 403 })

	const counts = logs.counted()
	assert.strictEqual(counts.blocked, 1)
	assert.strictEqual(counts.failed, 0)
	assert.strictEqual(counts.upstream, 0)
	assert.strictEqual(counts.source, 0)

	const failed = logs.paged({ filter: 'failed', pageSize: 50 })
	const upstreamOnly = logs.paged({ filter: 'upstream', pageSize: 50 })
	assert.strictEqual(failed.items.length, 0)
	assert.strictEqual(upstreamOnly.items.length, 0)
})

test('后台轮询聚合不计入“未触发换源”', () => {
	clearAll()
	for (let i = 0; i < 3; i++) {
		const noise = logs.begin({ kind: 'request', method: 'GET', path: '/api/autopay/web/sign/status', status: 200, noise: 'autopay-sign-status' })
		logs.finish(noise.rid, { status: 200 })
	}
	const counts = logs.counted()
	assert.ok(counts.noise >= 1)
	assert.strictEqual(counts.direct, 0)
})

test('换源失败但原曲可播时回退原曲，不计入换源失败', () => {
	clearAll()
	const fallback = logs.begin({ kind: 'request', method: 'POST', path: '/song/enhance/player/url' })
	logs.appendMatch(fallback.rid, { source: 'lx-玉宁熙-Pro.js', platform: 'kg', quality: 'master', ok: false })
	logs.update(fallback.rid, {
		delivery: 'origin-degraded',
		matchState: 'not-needed',
		directReason: 'quality-degraded',
	})
	logs.finish(fallback.rid, { status: 200 })

	const counts = logs.counted()
	assert.strictEqual(counts.failed, 0)
	assert.strictEqual(counts.source, 1)
	assert.strictEqual(counts.direct, 1)

	const item = logs.paged({ filter: 'all', pageSize: 50 }).items[0]
	assert.strictEqual(item.outcome, 'direct')
	assert.strictEqual(item.delivery, 'origin-degraded')
	assert.strictEqual(item.directReason, 'quality-degraded')
})
