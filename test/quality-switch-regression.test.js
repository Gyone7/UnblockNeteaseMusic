'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const quality = require('../src/provider/lx/quality')
const urlCache = require('../src/provider/lx/url-cache')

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
