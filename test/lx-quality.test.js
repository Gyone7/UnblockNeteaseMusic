const test = require('node:test')
const assert = require('node:assert')
const lx = require('../src/provider/lx')
const quality = require('../src/provider/lx/quality')

test('client quality menu matches the five actual desktop entries', () => {
	assert.deepEqual(quality.CLIENT_QUALITIES, ['128k', '320k', 'flac', 'hires', 'jymaster'])
	assert.deepEqual([...quality.CLIENT_QUALITIES].reverse(), ['jymaster', 'hires', 'flac', '320k', '128k'])
	assert.equal(quality.CLIENT_STAGE.hires, 'hires')
	assert.equal(quality.CLIENT_STAGE.jymaster, 'master')
})

test('maps the client master and legacy spatial levels to exact source qualities', () => {
	assert.equal(lx.config({level: 'jymaster'}).quality, 'jymaster')
	// 已下线的臻音旧名（jyeffect / spatial*）静默归一为 hires，不再作为独立档位。
	assert.equal(lx.config({level: 'jyeffect'}).quality, 'hires')
	assert.equal(lx.config({level: 'spatial'}).quality, 'hires')
})

test('maps the five desktop quality options to exact source qualities', () => {
	const cases = {
		lossless: 'flac',
		hires: 'hires',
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
		spatial: 'hires',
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
	// 严格口径：vivid 只能由 vivid 声明满足，不能拿 atmos_plus 冒充；
	// 阶梯保留 vivid 首列，下面再按真实空间档位逐级下降。
	assert.equal(lx.resolveQuality(['flac', 'atmos', 'atmos_plus'], 'vivid'), null)
	assert.deepEqual(lx.qualityLadder('vivid'), ['vivid', 'atmos_plus', 'atmos', 'flac24bit'])
})

test('resolves Surround Audio through atmos now that sky is retired', () => {
	assert.equal(lx.resolveQuality(['flac', 'atmos', 'sky'], 'sky'), 'sky')
	assert.equal(lx.resolveQuality(['flac', 'atmos'], 'sky'), null)
	// sky 仍保留显式首列（旧客户端会发），没有声明时由空列清理动态跳过。
	assert.deepEqual(lx.qualityLadder('sky'), ['sky', 'atmos_plus', 'atmos', 'flac24bit'])
})

test('keeps hires and 24-bit fallback in explicit route stages', () => {
	assert.equal(lx.resolveQuality(['flac', 'flac24bit'], 'hires'), null)
	assert.deepEqual(lx.qualityLadder('hires'), ['hires', 'flac24bit', 'flac', '320k'])
	assert.equal(lx.resolveQuality(['flac', '24bit'], 'flac24bit'), '24bit')
})

test('prefers jymaster over the generic master tier', () => {
	assert.equal(lx.resolveQuality(['flac', 'master', 'jymaster'], 'jymaster'), 'jymaster')
	assert.equal(lx.resolveQuality(['flac', 'master'], 'jymaster'), 'master')
	assert.equal(lx.resolveQuality(['flac', 'hires'], 'master'), null)
	// 客户端点 master 时先扫 master 列，再按 hires -> flac24bit -> flac 下降。
	assert.deepEqual(lx.qualityLadder('jymaster'), ['master', 'hires', 'flac24bit', 'flac'])
})

test('keeps lossless fallbacks after a spatial quality', () => {
	const ladder = lx.qualityLadder('atmos')
	assert.equal(ladder[0], 'atmos')
	assert.ok(ladder.includes('flac'))
	// 臻音旧名归一到 hires，复用 hires 阶梯。
	const legacy = lx.qualityLadder('jyeffect')
	assert.equal(legacy[0], 'hires')
	assert.ok(legacy.includes('flac'))
	assert.equal(lx.qualityLadder('sky')[0], 'sky')
	assert.equal(lx.qualityLadder('vivid')[0], 'vivid')
	assert.equal(lx.qualityLadder('jymaster')[0], 'master')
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
	assert.equal(lx.musicInfoFor('kg', item, 'hires').hash, 'f')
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
	const master = { flac: true, bitsPerSample: 24, sampleRate: 192000, channels: 2 }
	// 严格口径：Hi-Res / 24bit / 母带都是分辨率承诺，16bit/44.1k
	// 不能冒充；只有实测规格达到当前阶梯档位才放行。
	assert.ok(flacResolutionError(cdFlac, 'hires'))
	assert.ok(flacResolutionError(cd24, 'hires'))
	assert.equal(flacResolutionError(trueHires, 'hires'), null)
	assert.ok(flacResolutionError(cdFlac, 'flac24bit'))
	assert.equal(flacResolutionError(cd24, 'flac24bit'), null)
	assert.ok(flacResolutionError(cdFlac, 'jymaster'))
	assert.ok(flacResolutionError(cd24, 'jymaster'))
	assert.equal(flacResolutionError(master, 'jymaster'), null)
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

test('echoes the requested tier only when the measured resolution really meets it', () => {
	const { deliveredTier } = require('../src/provider/lx/quality')
	const cd16 = { flac: true, bitsPerSample: 16, sampleRate: 44100 }
	const cd24_96 = { flac: true, bitsPerSample: 24, sampleRate: 96000 }
	assert.equal(deliveredTier('flac24bit', 'jyeffect', cd16), 'flac')
	assert.equal(deliveredTier('flac24bit', 'jymaster', cd16), 'flac')
	assert.equal(deliveredTier('flac24bit', 'hires', cd16), 'flac')
	assert.equal(deliveredTier('hires', 'jyeffect', cd24_96), 'hires')
	assert.equal(deliveredTier('hires', 'hires', cd24_96), 'hires')
	// match.js 从 decode() 拿到的是 codec 字段，没有 flac:true；必须同样按
	// 实测规格回显，否则 24bit/192kHz 母带会被误写成 320k。
	assert.equal(deliveredTier('flac', 'jymaster', { codec: 'flac', bitsPerSample: 24, sampleRate: 192000 }), 'jymaster')
	assert.equal(deliveredTier('flac', 'hires', { codec: 'flac', bitsPerSample: 24, sampleRate: 48000 }), 'hires')
	// 非 FLAC（MP3 冒充）不能沿用高档位，只能当 320k 兜底。
	assert.equal(deliveredTier('flac24bit', 'jymaster', { flac: false }), '320k')
	// 低档位请求按实测规格封顶，不做抬档。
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

test('keeps the client tier for master and hires requests regardless of bit depth', () => {
	const { flacResolutionError, deliveredTier } = require('../src/provider/lx/quality')
	const cd24_96 = { flac: true, bitsPerSample: 24, sampleRate: 96000 }
	const cd16_44 = { flac: true, bitsPerSample: 16, sampleRate: 44100 }
	// 严格口径：母带必须 24bit/176.4kHz+；位深/采样率不足时判失败，由阶梯
	// 降级并明确回显真实规格。
	assert.ok(flacResolutionError(cd24_96, 'jymaster'))
	assert.ok(flacResolutionError(cd16_44, 'hires'))
	assert.equal(deliveredTier('master', 'jymaster', cd24_96), 'hires')
	assert.equal(deliveredTier('flac24bit', 'jyeffect', cd16_44), 'flac')
})
