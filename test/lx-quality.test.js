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

test('does not let a plain flac source satisfy a master request', () => {
	const declared = ['128k', '320k', 'flac']
	assert.equal(lx.resolveQuality(declared, 'master'), null)
	assert.equal(lx.bestQuality(declared, 'master'), null)
})

test('does not let a plain flac source satisfy 24-bit or hires requests', () => {
	assert.equal(lx.bestQuality(['128k', '320k', 'flac'], 'flac24bit'), null)
	assert.equal(lx.bestQuality(['128k', '320k', 'flac'], 'hires'), null)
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

test('rejects bytes advertised as FLAC when the header is not fLaC', () => {
	const { flacResolutionError } = require('../src/provider/lx/quality')
	assert.ok(flacResolutionError({ flac: false }, 'flac'))
	assert.ok(flacResolutionError({ flac: false }, 'hires'))
	assert.equal(flacResolutionError(null, 'flac'), null)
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

test('requires 24-bit/176.4kHz for master and 24-bit/48kHz for jyeffect', () => {
	const { flacResolutionError } = require('../src/provider/lx/quality')
	const cd24_96 = { flac: true, bitsPerSample: 24, sampleRate: 96000 }
	const master24_192 = { flac: true, bitsPerSample: 24, sampleRate: 192000 }
	const cd24_44 = { flac: true, bitsPerSample: 24, sampleRate: 44100 }
	const cd16_44 = { flac: true, bitsPerSample: 16, sampleRate: 44100 }
	assert.ok(flacResolutionError(cd24_96, 'jymaster'))
	assert.ok(flacResolutionError(cd24_96, 'master'))
	assert.equal(flacResolutionError(master24_192, 'jymaster'), null)
	assert.ok(flacResolutionError(cd16_44, 'jyeffect'))
	assert.ok(flacResolutionError(cd24_44, 'jyeffect'))
	assert.equal(flacResolutionError({ flac: true, bitsPerSample: 24, sampleRate: 48000 }, 'jyeffect'), null)
})

test('reports a 24bit/96kHz file as jyeffect when the client asked for 高清臻音', () => {
	const { deliveredTier } = require('../src/provider/lx/quality')
	const flac96 = { flac: true, bitsPerSample: 24, sampleRate: 96000 }
	const flac48 = { flac: true, bitsPerSample: 24, sampleRate: 48000 }
	const flac16 = { flac: true, bitsPerSample: 16, sampleRate: 44100 }
	assert.equal(deliveredTier('hires', 'jyeffect', flac96), 'jyeffect')
	assert.equal(deliveredTier('flac24bit', 'jyeffect', flac96), 'jyeffect')
	assert.equal(deliveredTier('hires', 'jyeffect', flac48), 'hires')
	assert.equal(deliveredTier('flac', 'hires', flac48), 'hires')
	assert.equal(deliveredTier('flac', 'jymaster', flac96), 'flac')
	assert.equal(deliveredTier('flac', 'lossless', flac16), 'flac')
	assert.equal(deliveredTier('hires', 'jyeffect', null), 'hires')
})
