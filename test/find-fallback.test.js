'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')

const cachePath = require.resolve('../src/cache')
const requestPath = require.resolve('../src/request')
const findPath = require.resolve('../src/provider/find')

const freshFind = requestImpl => {
	const saved = {}
	for (const key of [cachePath, requestPath, findPath]) saved[key] = require.cache[key]
	require.cache[cachePath] = { id: cachePath, filename: cachePath, loaded: true, exports: (fn, ...args) => fn(...args) }
	require.cache[requestPath] = { id: requestPath, filename: requestPath, loaded: true, exports: requestImpl }
	delete require.cache[findPath]
	const find = require(findPath)
	return {
		find,
		restore() {
			for (const [key, value] of Object.entries(saved)) {
				if (value) require.cache[key] = value
				else delete require.cache[key]
			}
			delete require.cache[findPath]
		},
	}
}

test('find falls back to v3 detail when the legacy detail API is rate-limited', async () => {
	const calls = []
	const ctx = freshFind((method, url) => {
		calls.push(url)
		const body = url.includes('/api/v3/song/detail')
			? {
				songs: [{
					id: 347230, name: '海阔天空', alia: ['测试别名'], dt: 326000,
					al: { id: 34209, name: '海阔天空' }, ar: [{ id: 11127, name: 'Beyond' }],
				}],
			}
			: { code: 405, msg: '操作频繁，请稍候再试', message: '操作频繁，请稍候再试' }
		return Promise.resolve({ json: () => Promise.resolve(body) })
	})
	try {
		const info = await ctx.find(347230)
		assert.equal(calls.length, 2)
		assert.match(calls[0], /\/api\/song\/detail\?ids=\[347230\]/)
		assert.match(calls[1], /\/api\/v3\/song\/detail\?c=/)
		assert.equal(info.name, '海阔天空')
		assert.equal(info.duration, 326000)
		assert.equal(info.album.name, '海阔天空')
		assert.deepEqual(info.artists, [{ id: 11127, name: 'Beyond' }])
		assert.equal(info.keyword, '海阔天空 - Beyond')
	}
	finally {
		ctx.restore()
	}
})

test('find keeps using the legacy detail API when it succeeds', async () => {
	const calls = []
	const ctx = freshFind((method, url) => {
		calls.push(url)
		return Promise.resolve({
			json: () => Promise.resolve({
				songs: [{
					id: 1, name: '歌曲', alias: [], duration: 240000,
					album: { id: 2, name: '专辑' }, artists: [{ id: 3, name: '歌手' }],
				}],
			}),
		})
	})
	try {
		const info = await ctx.find(1)
		assert.equal(calls.length, 1)
		assert.equal(info.name, '歌曲')
		assert.equal(info.duration, 240000)
	}
	finally {
		ctx.restore()
	}
})