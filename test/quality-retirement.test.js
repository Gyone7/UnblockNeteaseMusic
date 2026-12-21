'use strict'

// 高清臻音（jyeffect）下线回归：5 档菜单、legacy 归一、flag 清位、旧配置/旧缓存兼容。

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const meta = require('../src/quality-meta')
const quality = require('../src/provider/lx/quality')
const lx = require('../src/provider/lx')
const vip = require('../src/vip')

test('客户端菜单固定为 5 档，前后端口径一致', () => {
	assert.deepEqual(meta.CLIENT_QUALITIES, ['128k', '320k', 'flac', 'hires', 'jymaster'])
	assert.deepEqual(meta.CLIENT_MENU_ORDER, ['jymaster', 'hires', 'flac', '320k', '128k'])
	assert.deepEqual(quality.CLIENT_QUALITIES, ['128k', '320k', 'flac', 'hires', 'jymaster'])
	const tester = require('../src/admin/tester')
	assert.deepEqual(tester.QUALITIES, ['jymaster', 'hires', 'flac', '320k', '128k'])
	// 已下线档位不出现在活动档位表。
	assert.equal(meta.CLIENT_LEVEL_SET.has('jyeffect'), false)
	assert.equal('jyeffect' in meta.LEVEL_BITRATE, false)
	assert.equal('jyeffect' in quality.QUALITY_RANK, false)
})

test('legacy jyeffect / spatial* 静默归一为 hires，不回显独立档位', () => {
	assert.equal(lx.config({ level: 'jyeffect' }).quality, 'hires')
	assert.equal(lx.config({ level: 'spatial' }).quality, 'hires')
	assert.equal(lx.config({ level: 'spatialaudio' }).quality, 'hires')
	assert.deepEqual(quality.qualityLadder('jyeffect'), quality.qualityLadder('hires'))
	assert.equal(quality.deliveredTier('hires', 'jyeffect', { flac: true, bitsPerSample: 24, sampleRate: 96000 }), 'hires')
	// 归一化后不产生 jyeffect 档位名。
	assert.equal(meta.normalizeLegacyQuality('jyeffect'), 'hires')
	assert.equal(meta.normalizeLegacyQuality('spatial_audio'), 'hires')
})

test('privilege flag 清除臻音位（bit17），hideHires 不回归', () => {
	const item = {
		flag: 3638276,
		pl: 320000, dl: 320000, plLevel: 'exhigh', dlLevel: 'exhigh',
		freeTrialPrivilege: { resConsumable: true, userConsumable: true, listenType: 3 },
	}
	vip.patchItem(item, 'svip')
	assert.equal(item.flag & (1 << 17), 0, '臻音位必须清除')
	assert.equal(item.flag & (1 << 12), 4096, 'hires 位保留')
	assert.notEqual(item.flag & (1 << 16), 0, '母带位保留')
	assert.equal(item.flag & (1 << 18), 0)
	assert.equal(item.flag & (1 << 21), 0)
})

test('旧路由配置 floor=jyeffect 兼容归一为 hires，不报错', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unm-retire-routing-'))
	process.env.LX_SOURCES_DIR = dir
	process.env.LX_ROUTING_CONFIG_FILE = path.join(dir, '.routing-config.json')
	require('../src/routing-config')
	const routing = require('../src/routing-config')
	routing.replaceConfig({ quality: { floor: 'jyeffect' } })
	assert.equal(routing.value('quality.floor'), 'hires')
	const exported = routing.exportPolicy()
	assert.equal(exported.quality.floor, 'hires')
	delete require.cache[require.resolve('../src/routing-config')]
	delete process.env.LX_SOURCES_DIR
	delete process.env.LX_ROUTING_CONFIG_FILE
})

test('旧健康缓存里的 jyeffect 条目读取时迁移到 hires，不显示独立列', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unm-retire-health-'))
	process.env.LX_SOURCES_DIR = dir
	const health = require('../src/provider/lx/quality-health')
	const old = {
		version: 2,
		pairs: {
			'kg|wy|jyeffect': { source: 'kg', platform: 'wy', quality: 'jyeffect', consecutiveFailures: 1, lastFailureAt: 1000 },
			'kw|wy|hires': { source: 'kw', platform: 'wy', quality: 'hires', consecutiveFailures: 1, lastFailureAt: 2000 },
		},
		cellFailures: {},
	}
	fs.writeFileSync(path.join(dir, '.quality-health.json'), JSON.stringify(old))
	const snapshot = health.snapshot()
	const qualities = new Set(snapshot.pairs.map(entry => entry.quality))
	assert.equal(qualities.has('jyeffect'), false)
	assert.equal(qualities.has('hires'), true)
	// 旧条目迁移后并入 hires，可被查到。
	assert.ok(health.getEntry('kg', 'wy', 'hires'))
	delete require.cache[require.resolve('../src/provider/lx/quality-health')]
	delete process.env.LX_SOURCES_DIR
})

test('旧测试报告行里的 jyeffect 归一为 hires', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unm-retire-results-'))
	process.env.LX_SOURCES_DIR = dir
	const testResults = require('../src/admin/test-results')
	fs.writeFileSync(path.join(dir, '.test-results.json'), JSON.stringify({
		version: 1,
		updatedAt: 1,
		results: [{ rid: 'r1', source: 'kg', platform: 'wy', quality: 'jyeffect', ok: false }],
	}))
	const snapshot = testResults.snapshot()
	assert.equal(snapshot.results[0].quality, 'hires')
	delete require.cache[require.resolve('../src/admin/test-results')]
	delete process.env.LX_SOURCES_DIR
})

test('旧错误文案里的退役档位名/展示名读取展示前归一', () => {
	const raw = '音质不符：声明 jyeffect，实测 16bit/48kHz 未达高清臻音（24bit/96kHz）'
	assert.equal(meta.normalizeLegacyText(raw), '音质不符：声明 hires，实测 16bit/48kHz 未达高解析度无损（24bit/96kHz）')
	assert.equal(meta.normalizeLegacyText('spatialaudio / spatial audio 别名'), 'hires / hires 别名')
})

test('音源声明里的退役档位名不进入 rawQualitys 原始别名', () => {
	const decl = require('../src/provider/lx/declarations')
	const platforms = decl.normalizePlatforms({ wy: { qualitys: ['jyeffect', 'spatialaudio', 'flac'] } })
	assert.deepEqual(platforms.wy.qualitys, ['hires', 'flac'])
	assert.equal(JSON.stringify(platforms.wy).includes('jyeffect'), false)
	assert.equal(JSON.stringify(platforms.wy).includes('spatial'), false)
})

test('旧日志记录里的 jyeffect 在读取展示时归一到 hires', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unm-retire-logs-'))
	process.env.LX_SOURCES_DIR = dir
	const logs = require('../src/admin/logs')
	const now = Date.now()
	const record = logs.begin({ at: now, kind: 'request', method: 'POST', path: '/song/enhance/player/url' })
	logs.appendMatch(record.rid, { source: 'kg', platform: 'wy', quality: 'jyeffect', requestedQuality: 'jyeffect', ok: false })
	logs.finish(record.rid, { status: 200 })
	const item = logs.query({ filter: 'playback' }).items.find(x => x.rid === record.rid)
	assert.equal(item.quality, 'hires')
	assert.equal(item.requestedQuality, 'hires')
	delete require.cache[require.resolve('../src/admin/logs')]
	delete process.env.LX_SOURCES_DIR
})

// ISSUE-007：旧日志嵌套 tried[]/matches[].tried[]/param/query/responsePreview/
// 顶层 requestedQuality 等所有字段在读取/展示/facet/JSON+CSV 导出边界归一，
// 不得泄漏退役档位名（jyeffect / spatial*）与旧展示名「高清臻音」。
const RETIRED_TOKENS = ['jyeffect', 'spatial', '高清臻音']
const assertNoRetired = (label, text) => {
	for (const token of RETIRED_TOKENS) {
		assert.equal(String(text).includes(token), false, `${label} 不应含退役名 ${token}`)
	}
}

test('ISSUE-007 旧日志嵌套字段：详情/facet/JSON/CSV 导出全部 0 命中退役名', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unm-retire-legacy-'))
	process.env.LX_SOURCES_DIR = dir
	for (const mod of ['../src/config', '../src/admin/log-store', '../src/admin/log-query', '../src/admin/logs']) {
		delete require.cache[require.resolve(mod)]
	}
	const legacy = {
		rid: 'mxvblgao-m', at: 1000, kind: 'request', method: 'POST',
		path: '/song/enhance/player/url', outcome: 'failed', status: 200,
		quality: 'jyeffect', requestedQuality: 'spatialaudio',
		error: '声明 jyeffect…未达高清臻音（24bit/96kHz）',
		query: 'level=jyeffect&spatial=1 高清臻音',
		responsePreview: '返回 spatial_audio 臻音片段',
		finalVipPreview: 'spatial_audio 臻音片段',
		finalPreview: '高清臻音片段',
		param: { level: 'jyeffect', quality: 'spatial', note: '高清臻音' },
		tried: [{ quality: 'jyeffect', error: '声明 jyeffect，实际只有约 320 kbps MP3' }],
		matches: [{
			source: 'kg', platform: 'wy', quality: 'jyeffect', requestedQuality: 'spatialaudio',
			error: '声明 jyeffect…未达高清臻音（24bit/96kHz）',
			url: 'https://x/?level=jyeffect', detail: '高清臻音',
			tried: [{ quality: 'jyeffect', error: '声明 jyeffect，实际只有约 320 kbps MP3' }],
			matched: { name: '高清臻音之歌', singer: 'spatial 歌手', album: 'jyeffect 专辑' },
		}],
		samples: [{ quality: 'jyeffect', error: '高清臻音' }],
	}
	fs.mkdirSync(path.join(dir, '.request-logs'), {recursive: true})
	fs.writeFileSync(path.join(dir, '.request-log.json'), JSON.stringify([legacy]))
	const logs = require('../src/admin/logs')

	// 详情：原始记录整体带出，必须所有嵌套层都归一。
	const detail = logs.detail('mxvblgao-m')
	assert.ok(detail, '旧 rid 详情应存在')
	assert.equal(detail.quality, 'hires')
	assert.equal(detail.requestedQuality, 'hires')
	assert.equal(detail.param.level, 'hires')
	assert.equal(detail.matches[0].quality, 'hires')
	assert.equal(detail.matches[0].requestedQuality, 'hires')
	assert.equal(detail.matches[0].tried[0].quality, 'hires')
	assert.equal(detail.tried[0].quality, 'hires')
	assertNoRetired('详情', JSON.stringify(detail))

	// facet 聚合不得出现退役档位值/标签。
	const facets = logs.facets({})
	const facetValues = (facets.qualities || []).map(q => `${q.value}|${q.label}`).join('|')
	assertNoRetired('facets.qualities', facetValues)

	// 列表投影。
	const listed = logs.query({}).items.find(x => x.rid === 'mxvblgao-m')
	assertNoRetired('列表项', JSON.stringify(listed))

	// JSON / CSV 导出。
	const json = logs.exportData({}, 'json')
	const csv = logs.exportData({}, 'csv')
	assertNoRetired('JSON 导出', json.body)
	assertNoRetired('CSV 导出', csv.body)

	for (const mod of ['../src/config', '../src/admin/log-store', '../src/admin/log-query', '../src/admin/logs']) {
		delete require.cache[require.resolve(mod)]
	}
	delete process.env.LX_SOURCES_DIR
})

test('ISSUE-007 新产生的 legacy 请求记录：输出/详情/导出不保留退役名', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unm-retire-new-'))
	process.env.LX_SOURCES_DIR = dir
	for (const mod of ['../src/config', '../src/admin/log-store', '../src/admin/log-query', '../src/admin/logs']) {
		delete require.cache[require.resolve(mod)]
	}
	const logs = require('../src/admin/logs')
	const record = logs.begin({
		at: Date.now(), kind: 'request', method: 'POST', path: '/song/enhance/player/url',
		query: 'level=jyeffect 高清臻音 spatial',
		param: { level: 'jyeffect', encodeType: 'flac' },
	})
	logs.appendMatch(record.rid, { source: 'kg', platform: 'wy', quality: 'spatialaudio', requestedQuality: 'jyeffect', ok: false })
	logs.finish(record.rid, { status: 200, error: '声明 jyeffect…未达高清臻音（24bit/96kHz）' })

	const detail = logs.detail(record.rid)
	assertNoRetired('新记录详情', JSON.stringify(detail))
	assert.equal(detail.param.level, 'hires')
	const listed = logs.query({}).items.find(x => x.rid === record.rid)
	assertNoRetired('新记录列表', JSON.stringify(listed))
	assert.equal(logs.exportData({}, 'json').body.includes('jyeffect'), false)
	assert.equal(logs.exportData({}, 'csv').body.includes('jyeffect'), false)

	for (const mod of ['../src/config', '../src/admin/log-store', '../src/admin/log-query', '../src/admin/logs']) {
		delete require.cache[require.resolve(mod)]
	}
	delete process.env.LX_SOURCES_DIR
})

test('归一器只剔退役名，不误改内部档位名 master', () => {
	assert.equal(meta.normalizeRetiredQuality('master'), 'master')
	assert.equal(meta.normalizeRetiredQuality('hires'), 'hires')
	assert.equal(meta.normalizeRetiredQuality('jyeffect'), 'hires')
})
