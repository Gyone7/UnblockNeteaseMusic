const assert = require('assert')
const {test} = require('node:test')
const {isPlaybackPath, shouldGuard, parsePorts} = require('../src/startup')
const hook = require('../src/hook')

test('port configuration rejects partial numbers and extra listeners', () => {
	assert.deepEqual(parsePorts('8080:8081'), [8080, 8081])
	assert.deepEqual(parsePorts('8080'), [8080])
	for (const value of ['8080abc', '8080:', '8080:8081:8082', '0', '65536', '1.5', '']) {
		assert.equal(parsePorts(value), null, value)
	}
})

test('recognises playback url paths', () => {
	assert.equal(isPlaybackPath('/api/song/enhance/player/url/v1'), true)
	assert.equal(isPlaybackPath('/api/song/enhance/player/url'), true)
	assert.equal(isPlaybackPath('/api/song/enhance/download/url/v1'), true)
	assert.equal(isPlaybackPath('/api/song/enhance/privilege'), false)
	assert.equal(isPlaybackPath('/api/v1/search/get'), false)
	assert.equal(isPlaybackPath(''), false)
})

test('guards playback only while startup is not ready', () => {
	assert.equal(shouldGuard(false, '/api/song/enhance/player/url/v1'), true)
	assert.equal(shouldGuard(false, '/api/song/enhance/download/url'), true)
	assert.equal(shouldGuard(false, '/api/song/enhance/privilege'), false)
	assert.equal(shouldGuard(false, '/api/v1/search/get'), false)
	assert.equal(shouldGuard(true, '/api/song/enhance/player/url/v1'), false)
})

test('blocks a 30-second trial when no full source is available', () => {
	const item = {
		code: 200,
		url: 'https://m801.music.126.net/trial.mp3',
		freeTrialInfo: {fragmentType: 6, start: 0, end: 30},
		freeTrialPrivilege: {resConsumable: false},
		freeTimeTrialPrivilege: {type: 0},
	}
	assert.equal(hook._internal.blockTrial(item), true)
	assert.equal(item.url, '')
	assert.equal(item.code, 404)
	assert.equal(item.freeTrialInfo, null)
	assert.equal(item.freeTrialPrivilege, null)
	assert.equal(item.freeTimeTrialPrivilege, null)

	const full = {code: 200, url: 'https://m801.music.126.net/full.mp3', freeTrialInfo: null}
	assert.equal(hook._internal.blockTrial(full), false)
	assert.equal(full.url, 'https://m801.music.126.net/full.mp3')
})

test('hook recognises the five desktop quality levels and aliases', () => {
	const cases = {
		lossless: 'flac',
		hires: 'hires',
		// 已下线的臻音旧名归一为 hires。
		jyeffect: 'hires',
		sky: 'sky',
		vivid: 'vivid',
		jymaster: 'jymaster',
		sq: 'flac',
		hq: '320k',
		'hi-res': 'hires',
		spatial: 'hires',
		'spatial audio': 'hires',
		surround: 'sky',
		audio_vivid: 'vivid',
		master: 'jymaster',
	}
	for (const [level, quality] of Object.entries(cases)) {
		assert.equal(hook._internal.qualityFromLevel(level), quality, level)
		assert.equal(hook._internal.requestedQualityOf({level}), quality, level)
	}
})

test('hook treats a plain atmos/flac24bit as lower than the exact spatial tier', () => {
	assert.equal(hook._internal.actualQualityOf({level: 'atmos', type: 'audio/mpeg'}), 'atmos')
	assert.equal(hook._internal.actualQualityOf({level: 'vivid', type: 'audio/mpeg'}), 'vivid')
	assert.equal(hook._internal.actualQualityOf({level: 'jyeffect', type: 'audio/mpeg'}), 'hires')
	assert.equal(hook._internal.actualQualityOf({level: 'jymaster', type: 'audio/mpeg'}), 'jymaster')
})

test('certificate validation rejects malformed material before listening', () => {
	const certificate = require('../src/certificate')
	assert.throws(() => certificate.validate('not a private key', 'not a certificate'), error => error.code === 'CERT_INVALID')
})

test('certificate validation rejects a private key that does not match the leaf', () => {
	const fs = require('fs')
	const path = require('path')
	const crypto = require('crypto')
	const certPath = path.join(__dirname, '..', 'certs', 'server.crt')
	if (!fs.existsSync(certPath)) return
	const certificate = require('../src/certificate')
	const {privateKey} = crypto.generateKeyPairSync('rsa', {modulusLength: 2048})
	const pem = privateKey.export({type: 'pkcs8', format: 'pem'})
	assert.throws(() => certificate.validate(pem, fs.readFileSync(certPath)), error => error.code === 'CERT_INVALID')
})

test('hook asks for a source when origin only has the lower same-family tier', () => {
	const playable = level => ({code: 200, url: 'https://m801.music.126.net/full.flac', level})
	assert.equal(hook._internal.needsSource(playable('atmos'), 'sky'), true)
	assert.equal(hook._internal.needsSource(playable('atmos'), 'vivid'), true)
	assert.equal(hook._internal.needsSource(playable('atmos_plus'), 'vivid'), true)
	assert.equal(hook._internal.needsSource(playable('flac24bit'), 'jyeffect'), true)
	// 臻音旧名等价于 hires：hires 本体满足，母带更高也满足，不再重复换源。
	assert.equal(hook._internal.needsSource(playable('hires'), 'jyeffect'), false)
	assert.equal(hook._internal.needsSource(playable('jymaster'), 'jyeffect'), false)
	assert.equal(hook._internal.needsSource(playable('jyeffect'), 'jyeffect'), false)
	// master/jymaster 是同一顶档：不要每首歌都重取。
	assert.equal(hook._internal.needsSource(playable('master'), 'jymaster'), false)
	assert.equal(hook._internal.needsSource(playable('jymaster'), 'jymaster'), false)
})
