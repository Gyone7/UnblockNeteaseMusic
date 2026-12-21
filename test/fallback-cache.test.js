const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

// 缓存落盘目录指向临时目录，测试结束自动清理。
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'unm-fallback-'))
process.env.LX_SOURCES_DIR = tmp
process.env.LX_FALLBACK_PERSIST = '1'

const {createCache, loginHash, paramHash, stableValue} = require('../src/fallback-cache')

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

test('stableValue drops volatile keys and sorts object keys', () => {
	const a = stableValue({b: 1, a: 2, timestamp: 111, header: {x: 1}})
	const b = stableValue({a: 2, b: 1, timestamp: 999, header: {x: 2}})
	assert.deepEqual(a, {a: 2, b: 1})
	assert.deepEqual(a, b)
	assert.equal(paramHash({id: 1, timestamp: 1}), paramHash({id: 1, timestamp: 2}))
	assert.notEqual(paramHash({id: 1}), paramHash({id: 2}))
	// eapi header 只保留稳定字段，requestId/timestamp 不能影响缓存键。
	assert.deepEqual(
		stableValue({header: {os: 'pc', appver: '3.1.43', requestId: 'abc', timestamp: 1}}),
		{header: {appver: '3.1.43', os: 'pc'}}
	)
	assert.equal(
		paramHash({id: 1, header: {os: 'pc', appver: '3.1.43', requestId: 'a'}}),
		paramHash({id: 1, header: {os: 'pc', appver: '3.1.43', requestId: 'b'}})
	)
	assert.notEqual(
		paramHash({id: 1, header: {os: 'pc', appver: '3.1.43'}}),
		paramHash({id: 1, header: {os: 'android', appver: '3.1.43'}})
	)
})

test('loginHash isolates sessions and falls back to the whole cookie', () => {
	const one = {req: {headers: {cookie: 'MUSIC_U=aaa; os=pc'}}}
	const two = {req: {headers: {cookie: 'MUSIC_U=bbb; os=pc'}}}
	assert.notEqual(loginHash(one), loginHash(two))
	assert.equal(loginHash(one), loginHash({req: {headers: {cookie: 'MUSIC_U=aaa; os=web'}}}))
})

test('remember/recall works and survives a new cache instance', async () => {
	const cache = createCache('persist', {maxEntryBytes: 1024, maxTotalBytes: 4096})
	assert.equal(cache.remember('k1', '{"code":200}', {path: '/x'}), true)
	assert.equal(cache.recall('k1').body, '{"code":200}')
	// 默认 3s 防抖；用 flush 立即落盘，模拟重启前主动保存。
	cache.flush()
	const restarted = createCache('persist', {maxEntryBytes: 1024, maxTotalBytes: 4096})
	const entry = restarted.recall('k1')
	assert.ok(entry)
	assert.equal(entry.body, '{"code":200}')
	assert.equal(entry.meta.path, '/x')
})

test('oversized entries are rejected instead of being truncated', () => {
	const cache = createCache('limits', {maxEntryBytes: 8, maxTotalBytes: 64})
	assert.equal(cache.remember('big', '123456789'), false)
	assert.equal(cache.recall('big'), null)
	assert.equal(cache.remember('small', '12345678'), true)
})

test('expired entries are not served', async () => {
	const cache = createCache('ttl', {ttlMs: 5})
	assert.equal(cache.remember('k', 'v'), true)
	await wait(20)
	assert.equal(cache.recall('k'), null)
})
