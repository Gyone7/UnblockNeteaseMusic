const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'unm-log-master-compat-'))
process.env.LX_SOURCES_DIR = tmp
process.env.LX_UPGRADE_LOSSLESS_TO_MASTER = 'true'
const logs = require('../src/admin/logs')

test('无损请求即使实际交付母带也不再标成母带兼容', () => {
	logs.clear()
	const record = logs.begin({
		kind: 'request',
		method: 'POST',
		path: '/song/enhance/player/url',
		param: { ids: '["66842"]', level: 'lossless', encodeType: 'aac' },
	})
	logs.appendMatch(record.rid, {
		source: '测试音源',
		platform: 'kw',
		quality: 'master',
		requestedQuality: 'master',
		ok: true,
	})
	logs.finish(record.rid, { status: 200 })

	const item = logs.paged({ filter: 'all', pageSize: 10 }).items[0]
	assert.strictEqual(item.requestedLevel, 'lossless')
	assert.strictEqual(item.quality, 'master')
	assert.strictEqual(item.masterCompat, false)
})

test('exhigh 请求不会被误标成母带兼容', () => {
	logs.clear()
	const record = logs.begin({
		kind: 'request',
		method: 'POST',
		path: '/song/enhance/player/url',
		param: { ids: '["82187"]', level: 'exhigh', encodeType: 'aac' },
	})
	logs.appendMatch(record.rid, { source: '测试音源', platform: 'kw', quality: '320k', ok: true })
	logs.finish(record.rid, { status: 200 })

	const item = logs.paged({ filter: 'all', pageSize: 10 }).items[0]
	assert.strictEqual(item.masterCompat, false)
})

test('开启开关前产生的历史 lossless 记录不会被误标成母带兼容', () => {
	logs.clear()
	const record = logs.begin({
		kind: 'request',
		method: 'POST',
		path: '/song/enhance/player/url',
		param: { ids: '["66842"]', level: 'lossless', encodeType: 'aac' },
	})
	logs.appendMatch(record.rid, {
		source: '测试音源',
		platform: 'kw',
		quality: 'flac',
		requestedQuality: 'flac',
		ok: true,
	})
	logs.finish(record.rid, { status: 200 })

	const item = logs.paged({ filter: 'all', pageSize: 10 }).items[0]
	assert.strictEqual(item.masterCompat, false)
})
