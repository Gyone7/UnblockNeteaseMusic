'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')

const hook = require('../src/hook')
const { clientLevelOf, responseLevelOf } = hook._internal

test('client quality levels are echoed in the client vocabulary', () => {
	assert.equal(clientLevelOf({ level: 'standard' }), 'standard')
	assert.equal(clientLevelOf({ level: 'exhigh' }), 'exhigh')
	assert.equal(clientLevelOf({ level: 'lossless' }), 'lossless')
	assert.equal(clientLevelOf({ level: 'hires' }), 'hires')
	assert.equal(clientLevelOf({ level: 'jyeffect' }), 'jyeffect')
	assert.equal(clientLevelOf({ level: 'jymaster' }), 'jymaster')
})

test('client aliases normalize to the exact level the desktop client uses', () => {
	assert.equal(clientLevelOf({ level: 'master' }), 'jymaster')
	assert.equal(clientLevelOf({ level: 'spatial' }), 'jyeffect')
	assert.equal(clientLevelOf({ level: 'spatial audio' }), 'jyeffect')
	assert.equal(clientLevelOf({ level: 'spatialaudio' }), 'jyeffect')
	assert.equal(clientLevelOf({ level: 'sq' }), 'lossless')
	assert.equal(clientLevelOf({ level: 'hq' }), 'exhigh')
	assert.equal(clientLevelOf({ level: 'hi-res' }), 'hires')
	assert.equal(clientLevelOf({ level: 'hi_res' }), 'hires')
})

test('unknown levels are left to the source/original response', () => {
	assert.equal(clientLevelOf({ level: '' }), null)
	assert.equal(clientLevelOf({}), null)
	assert.equal(clientLevelOf({ level: 'flac24bit' }), null)
})

test('response level echoes the requested option only when it is actually satisfied', () => {
	assert.equal(responseLevelOf({ level: 'jyeffect' }, { level: 'hires' }, 999000), 'hires')
	assert.equal(responseLevelOf({ level: 'hires' }, { level: 'flac24bit' }, 999000), 'hires')
	assert.equal(responseLevelOf({ level: 'lossless' }, { level: 'master' }, 1999000), 'lossless')
	assert.equal(responseLevelOf({ level: 'jymaster' }, { level: 'master' }, 4999000), 'jymaster')
	assert.equal(responseLevelOf({ level: 'hq' }, { level: '320k' }, 320000), 'exhigh')
})

test('response level reports the actual delivery when the request was downgraded', () => {
	assert.equal(responseLevelOf({ level: 'higher' }, { level: '128k' }, 128000), 'standard')
	assert.equal(responseLevelOf({ level: 'jyeffect' }, { level: 'flac' }, 1014414), 'lossless')
	assert.equal(responseLevelOf({ level: 'hires' }, { level: 'flac' }, 1014414), 'lossless')
})

test('source-only levels are converted to the desktop client vocabulary', () => {
	assert.equal(responseLevelOf({}, { level: 'master' }, 4999000), 'jymaster')
	assert.equal(responseLevelOf({}, { level: 'flac24bit' }, 999000), 'hires')
	assert.equal(responseLevelOf({}, { level: 'flac' }, 999000), 'lossless')
	assert.equal(responseLevelOf({}, {}, 320000), 'exhigh')
	assert.equal(responseLevelOf({}, {}, 128000), 'standard')
})

test('plain /api requests keep the level from the query string', () => {
	const { webParamOf } = hook._internal
	const param = webParamOf('ids=%5B186016%5D&level=hires&encodeType=flac')
	assert.equal(param.level, 'hires')
	assert.equal(param.ids, '[186016]')
	assert.equal(clientLevelOf(param), 'hires')
	// 空 query 不能造出 level，否则会被当成显式请求档位。
	assert.deepEqual(webParamOf(''), {})
	assert.equal(clientLevelOf(webParamOf('')), null)
	// 只保留音质/资源相关键，不把整段 query 当参数回放。
	assert.equal(webParamOf('level=jymaster&cookie=secret').cookie, undefined)
})