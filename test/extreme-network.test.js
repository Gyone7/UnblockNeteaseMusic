// 极端网络 / 客户端重启场景回归测试：
// 1) VIP 权益接口上游超时且内存缓存为空时合成合法权益响应（避免变灰/弹窗）；
// 2) 失败结果只短缓存，网络恢复后能立即重试；
// 3) 合成响应按 path 覆盖权益 / 账号 / vipauth，且不含真实个人信息泄漏。
const test = require('node:test')
const assert = require('node:assert')

const originalVip = process.env.ENABLE_LOCAL_VIP
const originalUid = process.env.LOCAL_VIP_UID
const originalFailureTtl = process.env.LX_CACHE_FAILURE_TTL_MS
const originalRequestTimeout = process.env.LX_REQUEST_TIMEOUT_MS

process.env.LX_REQUEST_TIMEOUT_MS = '1000'
process.env.ENABLE_LOCAL_VIP = 'svip'
process.env.LOCAL_VIP_UID = '10001'
process.env.LX_CACHE_FAILURE_TTL_MS = '200'

const hook = require('../src/hook')
const vip = require('../src/vip')

const ctxFor = (cookie, path, options = {}) => ({
	req: {headers: {cookie}, body: options.body || '', url: options.url || '/eapi/fallback'},
	res: {writableEnded: false},
	netease: {path, param: options.param || null, encrypted: Boolean(options.encrypted)},
	error: options.error || null,
	log: null,
})

test('synthesizes a valid vip info response when cache misses and upstream timed out', () => {
	const ctx = ctxFor('MUSIC_U=new-session', '/api/music-vip-membership/client/vip/info', {
		error: new Error('vip-upstream-timeout'),
	})
	assert.equal(hook.request.fallback(ctx), true)
	assert.equal(ctx.proxyRes.statusCode, 200)
	const body = JSON.parse(ctx.proxyRes.body.toString('utf8'))
	assert.equal(body.code, 200)
	assert.equal(body.data.musicPackage.rights, true)
	assert.equal(body.data.redplus.vipLevel >= 8, true)
	assert.equal(ctx.log, null)
})

test('synthesizes vipauth grants so quality menus do not grey out', () => {
	const ctx = ctxFor('MUSIC_U=new-session-2', '/api/vipauth/app/auth/query', {
		error: new Error('vip-upstream-timeout'),
		param: {resourceTypeList: '33,31'},
	})
	assert.equal(hook.request.fallback(ctx), true)
	const body = JSON.parse(ctx.proxyRes.body.toString('utf8'))
	assert.equal(body.code, 200)
	assert.deepEqual(body.data.map(x => x.resourceType), [33, 31])
	assert.equal(body.data.every(x => x.canUse === true), true)
})

test('does not synthesize when there is no upstream error (keeps cache isolation)', () => {
	const ctx = ctxFor('MUSIC_U=other-session', '/api/nuser/account/get')
	assert.equal(hook.request.fallback(ctx), false)
})

test('does not synthesize for playback paths', () => {
	const ctx = ctxFor('MUSIC_U=new-session-3', '/api/song/enhance/player/url', {
		error: new Error('vip-upstream-timeout'),
	})
	assert.equal(hook.request.fallback(ctx), false)
})

test('audioLevel recognises hires bitrate instead of collapsing to lossless', () => {
	assert.equal(vip.audioLevel(1999000), 'hires')
	assert.equal(vip.audioLevel(999000), 'lossless')
	assert.equal(vip.audioLevel(320000), 'exhigh')
})

test('synthesizeResponse returns null for unrelated paths', () => {
	assert.equal(vip.synthesizeResponse('/api/song/enhance/player/url'), null)
	assert.equal(vip.synthesizeResponse('/api/playlist/detail'), null)
})

// 失败缓存只保留短暂 TTL，网络恢复后立即重试
test('failed cache entries expire quickly so recovery is not blocked for 30 minutes', async () => {
	const cache = require('../src/cache')
	let calls = 0
	const failing = key => {
		calls++
		return Promise.reject(new Error('offline'))
	}
	const cached = key => cache(failing, key)
	await assert.rejects(cached('song-a'))
	await assert.rejects(cached('song-a'))
	assert.equal(calls, 1, 'rapid failures should be coalesced during the short TTL')
	// 直接把过期时间调到过去，避免测试依赖真实计时及 collector 定时器。
	Object.values(failing.cache)[0].expiration = Date.now() - 1
	await assert.rejects(cached('song-a'))
	assert.equal(calls, 2, 'after the entry expires the job should be retried immediately')
	// 清理 collector 定时器，避免拖延测试进程退出。
	clearTimeout(failing.collector)
	failing.collector = null
})

// 首次调用失败必须正确 reject（旧 bug：返回 .catch handler 的 undefined，导致歌曲变灰）
test('cache propagates the first failure to the caller (no silent undefined)', async () => {
	const cache = require('../src/cache')
	let calls = 0
	const failing = () => { calls++; return Promise.reject(new Error('offline-first')) }
	const cached = key => cache(failing, key)
	const first = cached('first-fail')
	await assert.rejects(first, /offline-first/)
	const second = cached('first-fail')
	await assert.rejects(second, /offline-first/)
	assert.equal(calls, 1, 'failure coalesced during short TTL')
	clearTimeout(failing.collector)
	failing.collector = null
})

// request.js 端到端超时：不可达地址应在合理时间内 ETIMEDOUT，而不是无限挂
test('request has an end-to-end timeout when a connected server never responds', async t => {
	const http = require('http')
	const request = require('../src/request')
	const sockets = new Set()
	const server = http.createServer(() => {})
	server.on('connection', socket => {
		sockets.add(socket)
		socket.once('close', () => sockets.delete(socket))
	})
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
	t.after(() => {
		for (const socket of sockets) socket.destroy()
		return new Promise(resolve => server.close(resolve))
	})
	const started = Date.now()
	const result = await request('GET', `http://127.0.0.1:${server.address().port}/timeout-probe`)
		.then(() => 'resolved')
		.catch(error => error && error.code)
	assert.equal(result, 'ETIMEDOUT')
	assert.ok(Date.now() - started < 3000, 'should time out well under 3s')
})

test('cancelling a pending request closes its connected socket', async t => {
	const http = require('http')
	const request = require('../src/request')
	let socket
	const server = http.createServer(() => {})
	server.on('connection', value => { socket = value })
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
	t.after(() => {
		if (socket) socket.destroy()
		return new Promise(resolve => server.close(resolve))
	})
	const pending = request('GET', `http://127.0.0.1:${server.address().port}/hang`)
	while (!socket) await new Promise(resolve => setImmediate(resolve))
	const closed = new Promise(resolve => socket.once('close', resolve))
	pending.cancel(Object.assign(new Error('cancelled by caller'), {code: 'ECONNRESET'}))
	await assert.rejects(pending, error => error.code === 'ECONNRESET')
	await closed
})

test('cache isolates primitive types, object identities and prototype-like keys', async () => {
	const cache = require('../src/cache')
	let calls = 0
	const job = value => { calls++; return Promise.resolve(value) }
	assert.equal(await cache(job, 1), 1)
	assert.equal(await cache(job, '1'), '1')
	assert.deepEqual(await cache(job, {id: 1}), {id: 1})
	assert.equal(calls, 3)
	assert.deepEqual(await cache(job, {id: 2}), {id: 2})
	assert.equal(await cache(job, '__proto__'), '__proto__')
	assert.equal(calls, 5)
	job.cache['number:1'] = null // collector 会先置 null，下一次调用必须能恢复
	assert.equal(await cache(job, 1), 1)
	assert.equal(calls, 6)
	assert.equal(Object.getPrototypeOf(job.cache), null)
	clearTimeout(job.collector)
})

test('an expired cache execution cannot overwrite its replacement TTL', async () => {
	const cache = require('../src/cache')
	const resolvers = []
	const job = () => new Promise(resolve => { resolvers.push(resolve) })
	const first = cache(job, 'same')
	Object.values(job.cache)[0].expiration = Date.now() - 1
	cache(job, 'same')
	const entry = Object.values(job.cache)[0]
	const expiration = entry.expiration
	resolvers[0]('old')
	await first
	assert.equal(entry.expiration, expiration)
	resolvers[1]('new')
	clearTimeout(job.collector)
})

test('response reads reject aborts and enforce a byte limit', async () => {
	const {PassThrough} = require('stream')
	const request = require('../src/request')
	const stream = new PassThrough()
	stream.headers = {}
	const pending = request.read(stream, true, 4)
	stream.write('12345')
	await assert.rejects(pending, error => error.code === 'ERR_ENTITY_TOO_LARGE')
	const aborted = new PassThrough()
	aborted.headers = {}
	const abortedRead = request.read(aborted, true)
	aborted.emit('aborted')
	await assert.rejects(abortedRead, error => error.code === 'ECONNRESET')
})

test('redirects release the old response and strip credentials across origins', async t => {
	const http = require('http')
	const request = require('../src/request')
	let received = null
	let redirectedClosed = false
	const target = http.createServer((req, res) => {
		received = req.headers
		res.end('ok')
	})
	await new Promise(resolve => target.listen(0, '127.0.0.1', resolve))
	t.after(() => new Promise(resolve => target.close(resolve)))
	const origin = http.createServer((req, res) => {
		res.on('close', () => { redirectedClosed = true })
		res.writeHead(302, {location: `http://127.0.0.1:${target.address().port}/final`})
		res.write('redirect body')
	})
	await new Promise(resolve => origin.listen(0, '127.0.0.1', resolve))
	t.after(() => new Promise(resolve => origin.close(resolve)))
	const response = await request('GET', `http://127.0.0.1:${origin.address().port}/start`, {
		authorization: 'Bearer secret', cookie: 'session=secret',
	})
	assert.equal(await response.body(), 'ok')
	assert.equal(received.authorization, undefined)
	assert.equal(received.cookie, undefined)
	assert.equal(redirectedClosed, true)
})

test('redirect loops are bounded', async t => {
	const http = require('http')
	const request = require('../src/request')
	const server = http.createServer((req, res) => {
		res.writeHead(302, {location: '/loop'})
		res.end()
	})
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
	t.after(() => new Promise(resolve => server.close(resolve)))
	await assert.rejects(request('GET', `http://127.0.0.1:${server.address().port}/loop`), error => error.code === 'ERR_TOO_MANY_REDIRECTS')
})

test('kuwo drains the token response instead of leaking its socket', async () => {
	const requestPath = require.resolve('../src/request')
	const kuwoPath = require.resolve('../src/provider/kuwo')
	const originalRequest = require.cache[requestPath]
	const originalKuwo = require.cache[kuwoPath]
	let resumed = false
	let calls = 0
	try {
		require.cache[requestPath] = {id: requestPath, filename: requestPath, loaded: true, exports: () => {
			calls++
			return Promise.resolve(calls === 1 ? {
				headers: {'set-cookie': ['kw_token=abc; Path=/']},
				resume: () => { resumed = true },
			} : {json: () => Promise.resolve({data: {list: []}})})
		}}
		delete require.cache[kuwoPath]
		const kuwo = require('../src/provider/kuwo')
		await assert.rejects(kuwo.search({keyword: 'test'}))
		assert.equal(calls, 2)
		assert.equal(resumed, true)
	}
	finally {
		require.cache[requestPath] = originalRequest
		if (originalKuwo) require.cache[kuwoPath] = originalKuwo
		else delete require.cache[kuwoPath]
	}
})

test('CONNECT acknowledges before TLS data and bounds handshake wait', async t => {
	const http = require('http')
	const https = require('https')
	const {EventEmitter} = require('events')
	const serverPath = require.resolve('../src/server')
	const certificate = require('../src/certificate')
	const originalCreateServer = https.createServer
	const originalLoad = certificate.load
	try {
		https.createServer = () => http.createServer()
		certificate.load = () => ({key: Buffer.alloc(0), cert: Buffer.alloc(0)})
		delete require.cache[serverPath]
		const server = require('../src/server')
		const socket = new EventEmitter()
		let written = ''
		socket.write = value => { written += value }
		const pending = server._internal.proxy.tunnel.dock({req: {httpVersion: '1.1'}, head: Buffer.alloc(0), socket})
		assert.match(written, /200 Connection established/)
		socket.emit('data', Buffer.from([0x16, 3, 1]))
		await pending
		assert.deepEqual(socket.sni, undefined)
		assert.equal(socket.listenerCount('data'), 0)

		t.mock.timers.enable({apis: ['setTimeout']})
		const idle = new EventEmitter()
		idle.write = () => {}
		const waiting = server._internal.proxy.tunnel.dock({req: {httpVersion: '1.1'}, head: Buffer.alloc(0), socket: idle})
		t.mock.timers.tick(5000)
		await waiting
		assert.equal(idle.listenerCount('data'), 0)
	}
	finally {
		https.createServer = originalCreateServer
		certificate.load = originalLoad
		delete require.cache[serverPath]
	}
})

test('client abort destroys a pending MITM upstream request', async () => {
	const http = require('http')
	const https = require('https')
	const {EventEmitter} = require('events')
	const serverPath = require.resolve('../src/server')
	const certificate = require('../src/certificate')
	const request = require('../src/request')
	const originalCreateServer = https.createServer
	const originalLoad = certificate.load
	const originalCreate = request.create
	try {
		https.createServer = () => http.createServer()
		certificate.load = () => ({key: Buffer.alloc(0), cert: Buffer.alloc(0)})
		delete require.cache[serverPath]
		const server = require('../src/server')
		const upstream = new EventEmitter()
		upstream.end = () => {}
		upstream.destroy = error => upstream.emit('error', error)
		request.create = () => () => upstream
		const req = new EventEmitter()
		req.readable = false
		req.url = 'http://example.com/api'
		req.method = 'POST'
		req.headers = {}
		const res = new EventEmitter()
		res.writableFinished = false
		const pending = server._internal.proxy.mitm.request({req, res})
		req.emit('aborted')
		await assert.rejects(pending, error => error.code === 'ECONNRESET')
	}
	finally {
		https.createServer = originalCreateServer
		certificate.load = originalLoad
		request.create = originalCreate
		delete require.cache[serverPath]
	}
})

test('restores environment', () => {
	if (originalVip === undefined) delete process.env.ENABLE_LOCAL_VIP
	else process.env.ENABLE_LOCAL_VIP = originalVip
	if (originalUid === undefined) delete process.env.LOCAL_VIP_UID
	else process.env.LOCAL_VIP_UID = originalUid
	if (originalFailureTtl === undefined) delete process.env.LX_CACHE_FAILURE_TTL_MS
	else process.env.LX_CACHE_FAILURE_TTL_MS = originalFailureTtl
	if (originalRequestTimeout === undefined) delete process.env.LX_REQUEST_TIMEOUT_MS
	else process.env.LX_REQUEST_TIMEOUT_MS = originalRequestTimeout
})
