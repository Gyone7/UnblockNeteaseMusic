const test = require('node:test')
const assert = require('node:assert')

const quality = require('../src/provider/lx/quality')
const audit = require('../src/admin/quality-audit')
const kw = require('../src/provider/lx/search/kw')
const tx = require('../src/provider/lx/search/tx')
const mg = require('../src/provider/lx/search/mg')
const tester = require('../src/admin/tester')

const MB = 1024 * 1024

test('quality tiers match the reference project plus flac24bit', () => {
	assert.deepEqual(quality.QUALITY_TIERS, [
		'master', 'atmos_plus', 'atmos', 'hires', 'jyeffect', 'flac24bit', 'flac', '320k', '128k',
	])
	assert.equal(quality.qualityLabel('master'), 'Master')
	assert.equal(quality.qualityLabel('atmos_plus'), 'Atmos+')
	assert.equal(quality.qualityLabel('hires'), 'Hi-Res')
	assert.equal(quality.qualityLabel('flac24bit'), '24bit FLAC')
})

test('client level aliases resolve like hook.js', () => {
	for (const [level, expected] of [
		['standard', '128k'],
		['higher', '192k'],
		['exhigh', '320k'],
		['lossless', 'flac'],
		['dolby', 'atmos'],
		['sq', 'flac'],
		['hi-res', 'hires'],
		['master', 'jymaster'],
	]) {
		assert.equal(quality.toStandardQuality(level), expected, level)
	}
	// 源声明 master 时优先原样返回，不应被别名改写成 jymaster。
	assert.equal(quality.resolveQuality(['master', 'flac'], 'master'), 'master')
	assert.equal(quality.resolveQuality(['jymaster', 'flac24bit'], 'master'), 'jymaster')
	assert.equal(quality.resolveQuality(['flac24bit', '320k'], 'lossless'), null)
})

test('kw N_MINFO parses every declared tier', () => {
	const minfo = [
		'level:20900,bitrate:20900,format:flac,size:121.21MB',
		'level:20501,bitrate:20501,format:flac,size:72.12MB',
		'level:20201,bitrate:20201,format:flac,size:60.03MB',
		'level:4000,bitrate:4000,format:flac,size:55.31MB',
		'level:2000,bitrate:2000,format:flac,size:31.63MB',
		'level:320,bitrate:320,format:mp3,size:10.79MB',
		'level:128,bitrate:128,format:mp3,size:4.31MB',
	].join(';')
	const parsed = kw.parseMinfo(minfo)
	assert.deepEqual(Object.keys(parsed._types).sort(), [
		'128k', '320k', 'atmos', 'atmos_plus', 'flac', 'hires', 'master',
	])
	assert.equal(parsed._types.master.mb, 121.21)
	assert.equal(parsed._types['128k'].mb, 4.31)
	assert.equal(parsed.types[0].type, '128k')
})

test('tx file sizes map to every QQ tier', () => {
	const parsed = tx.parseTypes({
		size_128mp3: 4.3 * MB,
		size_320mp3: 10.7 * MB,
		size_flac: 31.6 * MB,
		size_hires: 55.4 * MB,
		size_new: [186.9 * MB, 31.1 * MB, 80.4 * MB],
	})
	for (const tier of ['128k', '320k', 'flac', 'hires', 'atmos', 'atmos_plus', 'master']) {
		assert.ok(parsed._types[tier], `missing ${tier}`)
	}
	assert.equal(Math.round(parsed._types.master.mb), 187)
})

test('mg audioFormats map to 128k/320k/flac/hires', () => {
	const parsed = mg.parseTypes([
		{ formatType: 'PQ', asize: String(4.3 * MB) },
		{ formatType: 'HQ', asize: String(10.7 * MB) },
		{ formatType: 'SQ', asize: String(31.6 * MB) },
		{ formatType: 'ZQ24', isize: String(55.4 * MB) },
	])
	assert.deepEqual(Object.keys(parsed._types).sort(), ['128k', '320k', 'flac', 'hires'])
	assert.equal(parsed._types.hires.mb, 55.4)
})

test('kg hires falls back to the 24bit hash instead of the 128k base hash', () => {
	const info = quality.musicInfoFor('kg', {
		hash: 'default-128k',
		hashes: { '128k': 'default-128k', flac: 'flac', flac24bit: 'res' },
	}, 'hires')
	assert.equal(info.hash, 'res')
	// 没有 hires/24bit 时仍保留原来的 atmos_plus → atmos → 默认 回退链。
	assert.equal(quality.musicInfoFor('kg', {
		hash: 'd', hashes: { atmos: 'a' },
	}, 'vivid').hash, 'a')
})

test('qualitySizesOf merges _types and types entries', () => {	const sizes = audit.qualitySizesOf({
		_types: { hires: { size: '55.31 MB' }, master: { mb: 186.98, size: '186.98 MB' } },
		types: [{ type: 'flac', size: '31.63 MB' }],
	})
	assert.deepEqual(Object.keys(sizes).sort(), ['flac', 'hires', 'master'])
	assert.equal(Math.round(sizes.master.mb * 100) / 100, 186.98)
	assert.equal(sizes.hires.mb, 55.31)
})

test('matchQualityBySize confirms exactly, otherwise reports closest', () => {
	const sizes = audit.qualitySizesOf({
		_types: {
			'128k': { size: '4.31 MB' },
			'320k': { size: '10.79 MB' },
			flac: { size: '31.63 MB' },
			hires: { size: '55.31 MB' },
		},
	})
	const exact = audit.matchQualityBySize(31.63, sizes)
	assert.equal(exact.matchedQuality, 'flac')
	const suspected = audit.matchQualityBySize(29.8, sizes)
	assert.equal(suspected.matchedQuality, null)
	assert.equal(suspected.closestQuality, 'flac')
	const unmatched = audit.matchQualityBySize(500, sizes)
	assert.equal(unmatched.matchedQuality, null)
	assert.equal(unmatched.closestQuality, null)
})

test('auditBySize marks a lower delivered tier as a downgrade', () => {
	const sizes = audit.qualitySizesOf({
		_types: {
			flac: { size: '31.63 MB' },
			hires: { size: '55.31 MB' },
			master: { size: '186.98 MB' },
		},
	})
	const downgraded = audit.auditBySize({ size: 31.63 * MB }, 'hires', sizes)
	assert.equal(downgraded.ok, true)
	assert.equal(downgraded.degraded, true)
	assert.equal(downgraded.bucket, 'downgrade')
	assert.equal(downgraded.actualQuality, 'flac')
	assert.match(downgraded.reason, /降级/)

	const matched = audit.auditBySize({ size: 55.31 * MB }, 'hires', sizes)
	assert.equal(matched.ok, true)
	assert.equal(matched.bucket, 'pass')
	assert.equal(matched.actualQuality, 'hires')
})

test('validateQuality prefers declared sizes and falls back to bitrate', () => {
	const sizes = audit.qualitySizesOf({
		_types: {
			'320k': { size: '10.79 MB' },
			flac: { size: '31.63 MB' },
			hires: { size: '55.31 MB' },
		},
	})
	const downgraded = tester.validateQuality(
		{ size: 31.63 * MB, type: 'audio/flac', url: 'https://x/song.flac' },
		'hires', 272, sizes,
	)
	assert.equal(downgraded.ok, true)
	assert.equal(downgraded.degraded, true)
	assert.equal(downgraded.actualQuality, 'flac')

	// 没有声明大小时沿用码率区间；无损 128kbps 会被判失败。
	const bitrateOnly = tester.validateQuality(
		{ size: 4.3 * MB, type: 'audio/mpeg', url: 'https://x/song.mp3' },
		'flac', 272,
	)
	assert.equal(bitrateOnly.ok, false)
	assert.match(bitrateOnly.reason, /音质不符/)
})

test('validateQuality labels the actual tier when lossless falls back to mp3', () => {
	const sizes = audit.qualitySizesOf({
		_types: {
			'320k': { size: '10.29 MB' },
			flac: { size: '30.17 MB' },
			hires: { size: '52.83 MB' },
		},
	})
	const result = tester.validateQuality(
		{ size: 10.29 * MB, type: 'audio/mpeg', url: 'https://x/song.mp3' },
		'flac24bit', 272, sizes,
	)
	assert.equal(result.ok, true)
	assert.equal(result.degraded, true)
	assert.equal(result.verified, true)
	assert.equal(result.actualQuality, '320k')
	assert.match(result.reason, /降级/)
})

test('validateQuality flags kw anti-theft and non-audio stubs', () => {
	const kwSmall = tester.validateQuality(
		{ size: 0.15 * MB, type: 'audio/mpeg', url: 'https://x/song.mp3' },
		'320k', 272, null, 'kw',
	)
	assert.equal(kwSmall.ok, false)
	assert.match(kwSmall.reason, /防盗/)

	const stub = tester.validateQuality(
		{ size: 0.005 * MB, type: 'audio/mpeg', url: 'https://x/song.mp3' },
		'320k', 272,
	)
	assert.equal(stub.ok, false)
	assert.match(stub.reason, /不是音频/)
})
