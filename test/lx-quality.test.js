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
})

test('prefers sky over plain atmos for Surround Audio', () => {
	assert.equal(lx.resolveQuality(['flac', 'atmos', 'sky'], 'sky'), 'sky')
	assert.equal(lx.resolveQuality(['flac', 'atmos'], 'sky'), 'atmos')
})

test('prefers the real 24-bit/jyeffect tier over plain flac24bit', () => {
	assert.equal(lx.resolveQuality(['flac', 'flac24bit', 'jyeffect'], 'jyeffect'), 'jyeffect')
	assert.equal(lx.resolveQuality(['flac', 'flac24bit'], 'jyeffect'), 'flac24bit')
	assert.equal(lx.resolveQuality(['flac', '24bit'], 'jyeffect'), '24bit')
})

test('prefers jymaster over the generic master tier', () => {
	assert.equal(lx.resolveQuality(['flac', 'master', 'jymaster'], 'jymaster'), 'jymaster')
	assert.equal(lx.resolveQuality(['flac', 'master'], 'jymaster'), 'master')
	assert.equal(lx.resolveQuality(['flac', 'hires'], 'jymaster'), 'hires')
})

test('keeps lossless fallbacks after a spatial quality', () => {
	const ladder = lx.qualityLadder('atmos')
	assert.equal(ladder[0], 'atmos')
	assert.ok(ladder.includes('flac'))
	for (const quality of ['sky', 'vivid', 'jyeffect', 'jymaster']) {
		const list = lx.qualityLadder(quality)
		assert.equal(list[0], quality)
		assert.ok(list.includes('flac'))
	}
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

test('accepts a source that actually declares a 24-bit or hires family', () => {
	assert.equal(lx.bestQuality(['128k', '320k', 'flac', 'flac24bit'], 'master'), 'flac24bit')
	assert.equal(lx.bestQuality(['128k', '320k', 'flac', 'hires'], 'master'), 'hires')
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

test('accepts high-bitrate mp3 as a master/hires downgrade, rejects low-bitrate', () => {
	const { qualityMismatch } = require('../src/provider/lx/quality')
	const duration = 212.304
	const highMaster = { type: 'audio/mpeg', size: 82645768, url: 'http://example.test/a.mp3' }
	const highHires = { type: 'audio/mpeg', size: 48161942, url: 'http://example.test/b.mp3' }
	const low = { type: 'audio/mpeg', size: 1642440, url: 'http://example.test/c.mp3' }
	assert.equal(qualityMismatch(highMaster, 'master', duration), null)
	assert.equal(qualityMismatch(highHires, 'hires', duration), null)
	assert.ok(qualityMismatch(low, 'master', duration))
	assert.ok(qualityMismatch(low, 'flac24bit', duration))
})

test('requires real 24-bit/48kHz resolution for Hi-Res FLAC', () => {
	const { flacResolutionError } = require('../src/provider/lx/quality')
	const cdFlac = { flac: true, bitsPerSample: 16, sampleRate: 44100 }
	const highBitrateCdRate = { flac: true, bitsPerSample: 24, sampleRate: 44100 }
	const trueHires = { flac: true, bitsPerSample: 24, sampleRate: 48000 }
	assert.ok(flacResolutionError(cdFlac, 'hires'))
	assert.ok(flacResolutionError(highBitrateCdRate, 'hires'))
	assert.equal(flacResolutionError(trueHires, 'hires'), null)
	assert.equal(flacResolutionError(highBitrateCdRate, 'flac24bit'), null)
	assert.ok(flacResolutionError(cdFlac, 'flac24bit'))
})
