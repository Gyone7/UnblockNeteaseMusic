'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const cachePath = require.resolve('../src/provider/lx/url-cache')

process.env.LX_URL_CACHE_MAX = '2'
process.env.LX_URL_CACHE_TTL_MS = '60000'
delete require.cache[cachePath]
const cache = require(cachePath)

test.beforeEach(() => cache.clear())

test('keys distinguish quality and identity', () => {
	const info = { id: 'song-1', name: '晴天', artists: [{ name: '周杰伦' }] }
	assert.match(cache.keyOf(info, '320k'), /song-1/)
	assert.notEqual(cache.keyOf(info, '320k'), cache.keyOf(info, 'flac'))
	assert.notEqual(cache.keyOf(info, '320k'), cache.keyOf({ name: '晴天' }, '320k'))
})

test('stores and retrieves a cached url without changing the value', () => {
	const info = { id: 'song-1' }
	const value = { url: 'https://cdn.example/song.mp3', source: 'test.js', platform: 'kw' }
	cache.set(info, '320k', value)
	const hit = cache.get(info, '320k')
	assert.equal(hit.url, value.url)
	assert.equal(hit.source, 'test.js')
	assert.equal(cache.get(info, 'flac'), null)
	cache.remove(info, '320k')
	assert.equal(cache.get(info, '320k'), null)
})

test('prunes the oldest entry when the cache exceeds its limit', () => {
	cache.set({ id: 'a' }, '320k', { url: 'a' })
	cache.set({ id: 'b' }, '320k', { url: 'b' })
	cache.set({ id: 'c' }, '320k', { url: 'c' })
	assert.equal(cache.get({ id: 'a' }, '320k'), null)
	assert.equal(cache.get({ id: 'b' }, '320k').url, 'b')
	assert.equal(cache.get({ id: 'c' }, '320k').url, 'c')
})
