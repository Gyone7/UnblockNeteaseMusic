const test = require('node:test')
const assert = require('node:assert')
const lx = require('../src/provider/lx')

test('maps the client master and spatial levels to exact source qualities', () => {
	assert.equal(lx.config({level: 'jymaster'}).quality, 'jymaster')
	assert.equal(lx.config({level: 'jyeffect'}).quality, 'jyeffect')
})

test('maps the six desktop quality options to exact source qualities', () => {
	const cases = {
		lossless: 'flac',
		hires: 'hires',
		jyeffect: 'jyeffect',
		sky: 'sky',
		vivid: 'vivid',
		jymaster: 'jymaster',
	}
	for (const [level, quality] of Object.entries(cases))
		assert.equal(lx.config({level}).quality, quality, level)
})

test('accepts display-name aliases the client may send', () => {
	const cases = {
		sq: 'flac',
		'hi-res': 'hires',
		hi_res: 'hires',
		spatial: 'jyeffect',
		surround: 'sky',
		audio_vivid: 'vivid',
		audiovivid: 'vivid',
		master: 'jymaster',
	}
	for (const [level, quality] of Object.entries(cases))
		assert.equal(lx.config({level}).quality, quality, level)
})

test('maps vivid and dolby to the spatial-atmos source quality', () => {
	assert.equal(lx.config({level: 'vivid'}).quality, 'vivid')
	assert.equal(lx.config({level: 'dolby'}).quality, 'atmos')
	assert.equal(lx.resolveQuality(['flac', 'atmos'], 'atmos'), 'atmos')
	assert.equal(lx.resolveQuality(['flac', 'atmos', 'vivid'], 'vivid'), 'vivid')
	assert.equal(lx.resolveQuality(['flac', 'atmos', 'atmos_plus'], 'vivid'), 'atmos_plus')
	// vivid 已退役：阶梯不再为它留首列，直接从能交付的最高档开始。
	assert.deepEqual(lx.qualityLadder('vivid'), ['flac24bit', 'flac', '320k', '256k'])
})

test('resolves Surround Audio through atmos now that sky is retired', () => {
	assert.equal(lx.resolveQuality(['flac', 'atmos', 'sky'], 'sky'), 'sky')
	assert.equal(lx.resolveQuality(['flac', 'atmos'], 'sky'), 'atmos')
	// sky 已退役：阶梯不再以 sky 开头，避免白扫一列永远取不到的空列。
	assert.deepEqual(lx.qualityLadder('sky'), ['flac24bit', 'flac', '320k', '256k'])
})

test('keeps spatial and 24-bit fallback in explicit route stages', () => {
	assert.equal(lx.resolveQuality(['flac', 'flac24bit'], 'jyeffect'), 'flac24bit')
	assert.deepEqual(lx.qualityLadder('jyeffect'), ['jyeffect', 'flac24bit', 'flac', '320k'])
	assert.equal(lx.resolveQuality(['flac', '24bit'], 'flac24bit'), '24bit')
})

test('prefers jymaster over the generic master tier', () => {
	assert.equal(lx.resolveQuality(['flac', 'master', 'jymaster'], 'jymaster'), 'jymaster')
	assert.equal(lx.resolveQuality(['flac', 'master'], 'jymaster'), 'master')
	assert.equal(lx.resolveQuality(['flac', 'hires'], 'master'), 'hires')
	// 母带阶梯两个名字都要在：jymaster 与 master 同 rank，漏掉 master 会让
	// 25 个真正声明母带的单元格永远轮不到。
	assert.deepEqual(lx.qualityLadder('jymaster'), ['jymaster', 'master', 'flac24bit', 'flac'])
})

test('keeps lossless fallbacks after a spatial quality', () => {
	const ladder = lx.qualityLadder('atmos')
	assert.equal(ladder[0], 'atmos')
	assert.ok(ladder.includes('flac'))
	const spatial = lx.qualityLadder('jyeffect')
	assert.equal(spatial[0], 'jyeffect')
	assert.ok(spatial.includes('flac'))
	// sky/vivid 已退役，点名它们时阶梯从最高可达档开始。
	assert.equal(lx.qualityLadder('sky')[0], 'flac24bit')
	assert.equal(lx.qualityLadder('vivid')[0], 'flac24bit')
	assert.equal(lx.qualityLadder('jymaster')[0], 'jymaster')
})

test('does not let a plain flac source satisfy a master request', () => {
	const declared = ['128k', '320k', 'flac']
	assert.equal(lx.resolveQuality(declared, 'master'), null)
	assert.equal(lx.bestQuality(declared, 'master'), null)
})

test('does not let a plain flac source satisfy 24-bit or hires requests', () => {
	assert.equal(lx.bestQuality(['128k', '320k', 'flac'], 'flac24bit'), null)
	assert.equal(lx.bestQuality(['128k', '320k', 'flac'], 'hires'), null)
})

test('high tiers only accept same-family source declarations', () => {
	// 母带请求可以落在同族的高解析声明上（flac24bit/hires），交付时按点名
	// 档位回显；普通 flac 不属于这个族，不能冒充母带。
	assert.equal(lx.bestQuality(['128k', '320k', 'flac', 'flac24bit'], 'master'), 'flac24bit')
	assert.equal(lx.bestQuality(['128k', '320k', 'flac', 'hires'], 'master'), 'hires')
	assert.equal(lx.bestQuality(['128k', '320k', 'flac'], 'master'), null)
	assert.equal(lx.bestQuality(['128k', '320k', 'flac', 'master'], 'master'), 'master')
})

test('still falls back when the requested lossless quality is plain flac', () => {
	assert.equal(lx.bestQuality(['128k', '320k'], 'flac'), '320k')
})

test('keeps the old kg hash fallback for exact client quality names', () => {
	const item = {
		hash: 'default',
		hashes: { master: 'm', flac24bit: 'f', atmos: 'a', atmos_plus: 'ap' },
	}
	assert.equal(lx.musicInfoFor('kg', item, 'jymaster').hash, 'm')
	assert.equal(lx.musicInfoFor('kg', item, 'jyeffect').hash, 'f')
	assert.equal(lx.musicInfoFor('kg', item, 'sky').hash, 'a')
	assert.equal(lx.musicInfoFor('kg', item, 'vivid').hash, 'ap')
})

test('rejects MP3 for every lossless/high-resolution stage', () => {
	const { qualityMismatch } = require('../src/provider/lx/quality')
	const duration = 212.304
	const highMaster = { type: 'audio/mpeg', size: 82645768, url: 'http://example.test/a.mp3' }
	const highHires = { type: 'audio/mpeg', size: 48161942, url: 'http://example.test/b.mp3' }
	const low = { type: 'audio/mpeg', size: 1642440, url: 'http://example.test/c.mp3' }
	assert.ok(qualityMismatch(highMaster, 'master', duration))
	assert.ok(qualityMismatch(highHires, 'hires', duration))
	assert.ok(qualityMismatch(low, 'master', duration))
	assert.ok(qualityMismatch(low, 'flac24bit', duration))
})

test('accepts a complete FLAC for every high tier and records the measured spec', () => {
	const { flacResolutionError, flacSpecLabel } = require('../src/provider/lx/quality')
	const cdFlac = { flac: true, bitsPerSample: 16, sampleRate: 44100, channels: 2 }
	const cd24 = { flac: true, bitsPerSample: 24, sampleRate: 44100, channels: 2 }
	const trueHires = { flac: true, bitsPerSample: 24, sampleRate: 96000, channels: 2 }
	// 位深/采样率不足不再判失败：客户端要的是“点哪档就切到哪档”，
	// 16bit/44.1kHz 的完整无损同样可播，实测规格写进日志 spec。
	assert.equal(flacResolutionError(cdFlac, 'hires'), null)
	assert.equal(flacResolutionError(cd24, 'hires'), null)
	assert.equal(flacResolutionError(trueHires, 'hires'), null)
	assert.equal(flacResolutionError(cdFlac, 'flac24bit'), null)
	assert.equal(flacResolutionError(cdFlac, 'jymaster'), null)
	assert.equal(flacResolutionError(cd24, 'jyeffect'), null)
	assert.equal(flacSpecLabel(cdFlac), '16bit/44.1kHz')
	assert.equal(flacSpecLabel(trueHires), '24bit/96kHz')
	assert.equal(flacSpecLabel(null), null)
})

test('still rejects fake lossless and stereo files posing as surround', () => {
	const { flacResolutionError } = require('../src/provider/lx/quality')
	// 魔数不是 fLaC：源把 AAC/MP3 伪装成 FLAC，仍然拒绝。
	assert.ok(flacResolutionError({ flac: false }, 'flac'))
	assert.ok(flacResolutionError({ flac: false }, 'hires'))
	assert.equal(flacResolutionError(null, 'flac'), null)
	// atmos 是 5.1 起步，2 声道立体声不能冒充。
	assert.ok(flacResolutionError({ flac: true, channels: 2 }, 'atmos'))
	assert.equal(flacResolutionError({ flac: true, channels: 6 }, 'atmos'), null)
})

test('echoes the requested tier whenever a valid FLAC is delivered', () => {
	const { deliveredTier } = require('../src/provider/lx/quality')
	const cd16 = { flac: true, bitsPerSample: 16, sampleRate: 44100 }
	assert.equal(deliveredTier('flac24bit', 'jyeffect', cd16), 'jyeffect')
	assert.equal(deliveredTier('flac24bit', 'jymaster', cd16), 'jymaster')
	assert.equal(deliveredTier('flac24bit', 'hires', cd16), 'hires')
	// 非 FLAC（MP3 冒充）不能沿用高档位，只能当 320k 兜底。
	assert.equal(deliveredTier('flac24bit', 'jymaster', { flac: false }), '320k')
	// 低档位请求保持音源声明，不做抬档。
	assert.equal(deliveredTier('flac', 'flac', cd16), 'flac')
})

test('rejects a 30-second trial masquerading as a full lossless track', () => {
	const { qualityMismatch } = require('../src/provider/lx/quality')
	const trial = { type: 'audio/x-aac', size: 76766, url: 'http://example.test/preview.aac' }
	assert.ok(qualityMismatch(trial, 'flac', 231))
})

test('rejects a 128k mp3 when the client asked for 192k/256k/320k', () => {
	const { qualityMismatch } = require('../src/provider/lx/quality')
	const duration = 178
	const mp3_128k = { type: 'audio/mpeg', size: 2856149, url: 'http://example.test/a.mp3' }
	const mp3_192k = { type: 'audio/mpeg', size: 4420000, url: 'http://example.test/b.mp3' }
	const mp3_320k = { type: 'audio/mpeg', size: 7140021, url: 'http://example.test/c.mp3' }
	assert.ok(qualityMismatch(mp3_128k, '192k', duration))
	assert.ok(qualityMismatch(mp3_128k, '256k', duration))
	assert.ok(qualityMismatch(mp3_128k, '320k', duration))
	assert.equal(qualityMismatch(mp3_192k, '192k', duration), null)
	assert.equal(qualityMismatch(mp3_320k, '320k', duration), null)
})

test('keeps the client tier for master and spatial requests regardless of bit depth', () => {
	const { flacResolutionError, deliveredTier } = require('../src/provider/lx/quality')
	const cd24_96 = { flac: true, bitsPerSample: 24, sampleRate: 96000 }
	const cd16_44 = { flac: true, bitsPerSample: 16, sampleRate: 44100 }
	// 16bit 的无损也能交付母带/臻音，档位按客户端点名回显，不再判失败。
	assert.equal(flacResolutionError(cd24_96, 'jymaster'), null)
	assert.equal(flacResolutionError(cd16_44, 'jyeffect'), null)
	assert.equal(deliveredTier('master', 'jymaster', cd24_96), 'jymaster')
	assert.equal(deliveredTier('flac24bit', 'jyeffect', cd16_44), 'jyeffect')
})
