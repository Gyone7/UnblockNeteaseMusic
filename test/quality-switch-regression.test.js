'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const quality = require('../src/provider/lx/quality')
const urlCache = require('../src/provider/lx/url-cache')

test('音质 rank 和客户端别名只有一个实现', () => {
	assert.equal(quality.rankOf('flac'), 6)
	assert.equal(quality.rankOf('flac24bit'), 7)
	assert.equal(quality.rankOf('24bit'), 7)
	assert.equal(quality.rankOf('master'), quality.rankOf('jymaster'))
	assert.equal(quality.normalizeClientLevel({ level: 'lossless' }), 'flac')
	assert.equal(quality.normalizeClientLevel({ level: 'hires' }), 'hires')
	assert.equal(quality.normalizeClientLevel({ level: 'master' }), 'jymaster')
	assert.equal(quality.normalizeClientLevel({ level: 'jyeffect', br: 999000 }), 'jyeffect')
})

test('档位解析只接受精确声明，降级由阶梯显式负责', () => {
	assert.equal(quality.resolveQuality(['vivid', 'atmos_plus'], 'atmos_plus'), 'atmos_plus')
	assert.equal(quality.resolveQuality(['atmos', 'vivid'], 'atmos_plus'), null)
	assert.equal(quality.resolveQuality(['master', 'jymaster'], 'master'), 'master')
	assert.equal(quality.resolveQuality(['hires'], 'jymaster'), null)
	assert.deepEqual(quality.qualityLadder('jymaster'), ['master', 'hires', 'flac24bit', 'flac'])
	assert.deepEqual(quality.qualityLadder('hires'), ['hires', 'flac24bit', 'flac', '320k'])
})

test('早期阶梯不允许低档或跨效果档冒充', () => {
	assert.equal(quality.acceptsForStage('flac24bit', 'jyeffect', false), false)
	assert.equal(quality.acceptsForStage('hires', 'jyeffect', false), false)
	assert.equal(quality.acceptsForStage('jyeffect', 'jyeffect', false), true)
	assert.equal(quality.acceptsForStage('master', 'hires', false), false)
	assert.equal(quality.acceptsForStage('jymaster', 'master', false), true)
	assert.equal(quality.acceptsForStage('flac', 'hires', false), false)
	assert.equal(quality.acceptsForStage('flac', 'hires', true), true)
	assert.equal(quality.acceptsForStage('atmos_plus', 'atmos', false), true)
	assert.equal(quality.acceptsForStage('vivid', 'atmos_plus', false), false)
})

test('高标签只有在下一档实测分辨率合格时才允许重试', () => {
	assert.equal(quality.probeQualityForStage(['flac24bit', 'flac'], 'jyeffect'), null)
	assert.equal(quality.probeQualityForStage(['flac24bit'], 'flac'), 'flac24bit')
	const cd24 = { flac: true, bitsPerSample: 24, sampleRate: 44100 }
	assert.ok(quality.flacResolutionError(cd24, 'hires', 'hires'))
	assert.equal(quality.flacResolutionError(cd24, 'hires', 'flac24bit'), null)
})

test('交付满足判定同时用于缓存和客户端回显', () => {
	assert.equal(quality.qualitySatisfies('flac', 'jyeffect'), false)
	assert.equal(quality.qualitySatisfies('hires', 'jyeffect'), false)
	assert.equal(quality.qualitySatisfies('jyeffect', 'jyeffect'), true)
	assert.equal(quality.qualitySatisfies('master', 'hires'), true)
	assert.equal(quality.qualitySatisfies('flac', 'flac'), true)
	assert.equal(quality.qualitySatisfies('atmos', 'atmos_plus'), true)
	assert.equal(quality.qualitySatisfies('flac', 'hires'), false)
})

test('降级缓存不会锁死高音质切换', () => {
	const info = { id: 12345, name: '测试歌曲' }
	urlCache.clear()
	urlCache.set(info, 'jyeffect', {
		url: 'https://cdn.example/flac.flac', quality: 'flac', source: 'src', platform: 'wy',
	})
	assert.equal(urlCache.get(info, 'jyeffect', { minQuality: null }), null)
	urlCache.set(info, 'hires', {
		url: 'https://cdn.example/master.flac', quality: 'master', source: 'src', platform: 'wy',
	})
	assert.equal(quality.qualitySatisfies('master', 'hires'), true)
	urlCache.clear()
})
